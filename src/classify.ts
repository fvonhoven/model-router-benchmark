// Task complexity classifier. Heuristic first (free, microseconds). An optional model call
// is used only for borderline scores, so the classifier's own cost stays near zero.
import { estimateTokens } from "./pricing.ts";
import type { ChatClient, ChatRequest } from "./types.ts";

export const Complexity = { Simple: "simple", Moderate: "moderate", Complex: "complex" } as const;
export type Complexity = (typeof Complexity)[keyof typeof Complexity];

export type Classification = {
  complexity: Complexity;
  tier: 1 | 2 | 3;
  score: number;
  signals: string[];
  borderline: boolean;
};

const CODE = /```|\bfunction\s+\w+\s*\(|=>\s*[{(]|\bconst\s+\w+\s*=|\bdef\s+\w+\(|\bclass\s+\w+\s*[{(:]/;
const REASONING_CUES = [
  /\bstep by step\b/i,
  /\bcalculate\b/i,
  /\bcompute\b/i,
  /\bhow (many|much|long|far|old)\b/i,
  /\bprove\b/i,
  /\bsolve\b/i,
  /\bprobability\b/i,
  /\baverage\b/i,
  /\bremainder\b/i,
  /\bper (hour|day|week|month|year)\b/i,
];
const SCHEMA = /\bJSON\b|\bschema\b|\bfields?\b|\bkeys?\b/;

export function requestText(req: Pick<ChatRequest, "system" | "messages">): string {
  return [req.system ?? "", ...req.messages.map((m) => m.content)].join("\n");
}

export function tierFor(c: Complexity): 1 | 2 | 3 {
  return c === Complexity.Simple ? 1 : c === Complexity.Moderate ? 2 : 3;
}

export function classifyHeuristic(req: Pick<ChatRequest, "system" | "messages">): Classification {
  const text = requestText(req);
  const signals: string[] = [];
  let score = 0;

  const tokens = estimateTokens(text);
  if (tokens > 800) {
    score += 2;
    signals.push(`long input (~${tokens} tokens)`);
  } else if (tokens > 300) {
    score += 1;
    signals.push(`medium input (~${tokens} tokens)`);
  }

  if (CODE.test(text)) {
    score += 2;
    signals.push("code present");
  }

  const cues = REASONING_CUES.filter((re) => re.test(text)).length;
  if (cues > 0) {
    const add = Math.min(3, cues + 1);
    score += add;
    signals.push(`${cues} reasoning cue${cues === 1 ? "" : "s"}`);
    const numbers = (text.match(/\d+(\.\d+)?/g) ?? []).length;
    if (numbers >= 3) {
      score += 1;
      signals.push(`${numbers} quantities`);
    }
  }

  if (SCHEMA.test(text)) {
    score += 1;
    signals.push("output schema required");
  }

  const complexity: Complexity = score >= 4 ? Complexity.Complex : score >= 2 ? Complexity.Moderate : Complexity.Simple;
  // Within one point of a threshold: the cheap signals disagree enough that a model opinion is worth a call.
  const borderline = score === 1 || score === 3;
  return { complexity, tier: tierFor(complexity), score, signals, borderline };
}

export type Classifier = (req: Pick<ChatRequest, "system" | "messages">) => Promise<Classification>;

const CLASSIFIER_SYSTEM =
  "You rate how hard a request is for a language model. Reply with exactly one word: simple, moderate, or complex. " +
  "simple: labeling, lookup, short rewrite. moderate: code changes, structured extraction from messy text. " +
  "complex: multi-step reasoning, math, anything where a wrong intermediate step ruins the answer.";

// Heuristic, then a small model for borderline cases when a client is supplied.
export function createClassifier(escalate?: { client: ChatClient; model: string }): Classifier {
  return async (req) => {
    const h = classifyHeuristic(req);
    if (!h.borderline || !escalate) return h;
    const res = await escalate.client({
      model: escalate.model,
      system: CLASSIFIER_SYSTEM,
      messages: [{ role: "user", content: requestText(req).slice(0, 4000) }],
      maxTokens: 5,
      temperature: 0,
    });
    const word = res.text.trim().toLowerCase();
    const picked = (Object.values(Complexity) as string[]).includes(word) ? (word as Complexity) : undefined;
    if (!picked) return { ...h, signals: [...h.signals, `model classifier gave unusable answer "${word}"`] };
    return { ...h, complexity: picked, tier: tierFor(picked), signals: [...h.signals, `model classifier said ${picked}`] };
  };
}
