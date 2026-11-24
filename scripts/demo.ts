// Routes three requests of different difficulty and prints each decision, then shows the
// fallback chain handling a rate limit, and a cost ceiling excluding the preferred model.
// Offline it answers from the replay fixture; with both API keys set it calls the real APIs.
import { classifyHeuristic } from "../src/classify.ts";
import { ErrorKind, ProviderError } from "../src/errors.ts";
import { MODELS } from "../src/models.ts";
import { createAnthropicClient } from "../src/providers/anthropic.ts";
import { createOpenAIClient } from "../src/providers/openai.ts";
import { createReplayClient, loadReplay, type KeyFor } from "../src/providers/replay.ts";
import { createRouter, type RouteDecision, type RouteRequest } from "../src/router.ts";
import { loadTasks } from "../src/tasks.ts";
import type { ChatClient } from "../src/types.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const tasks = loadTasks(`${ROOT}data/tasks`);
const pick = (id: string) => tasks.find((t) => t.id === id)!;
const live = Boolean(process.env.ANTHROPIC_API_KEY && process.env.OPENAI_API_KEY);

let anthropic: ChatClient;
let openai: ChatClient;
let replaySource = "";
if (live) {
  anthropic = createAnthropicClient({ apiKey: process.env.ANTHROPIC_API_KEY! });
  openai = createOpenAIClient({ apiKey: process.env.OPENAI_API_KEY! });
} else {
  const idByPrompt = new Map(tasks.map((t) => [t.prompt, t.id]));
  const keyFor: KeyFor = (req) => `${req.model}|${idByPrompt.get(req.messages[0]!.content)}`;
  const file = loadReplay(`${ROOT}data/replay/replay.json`);
  replaySource = `${file.mode} ${file.recordedAt ?? ""}`.trim();
  anthropic = openai = createReplayClient(file, keyFor);
}
console.log(`mode: ${live ? "live" : `replay (${replaySource})`}\n`);

function printDecision(d: RouteDecision): void {
  console.log(`  classified: ${d.classification.complexity} (score ${d.classification.score}${d.classification.signals.length ? ": " + d.classification.signals.join(", ") : ""})`);
  for (const x of d.excluded) console.log(`  excluded:   ${x.model}: ${x.reason}`);
  console.log(`  chosen:     ${d.chosen} because ${d.reason}`);
  console.log(`  chain:      ${d.candidates.join(" -> ")}`);
  for (const a of d.attempts) {
    console.log(`  attempt:    ${a.model} #${a.attempt} ${a.outcome}${a.error ? ` (${a.error})` : ""}${a.waitedMs !== undefined ? `, backoff ${a.waitedMs}ms` : ""}`);
  }
}

const toReq = (id: string): RouteRequest => {
  const t = pick(id);
  return { system: t.system ?? "You are a precise assistant. Follow the output format in the request exactly and do not add commentary.", messages: [{ role: "user", content: t.prompt }], maxTokens: t.maxTokens };
};

const sleep = async () => {}; // no real waiting in the demo; the backoff value is still logged
const base = { chain: MODELS, classify: async (r: RouteRequest) => classifyHeuristic(r), sleep };

console.log("1. Three requests through the default policy\n");
const router = createRouter({ ...base, clients: { anthropic, openai } });
for (const id of ["cls-02", "code-04", "rsn-01"]) {
  const t = pick(id);
  console.log(`task ${id} (${t.type}): ${t.prompt.split("\n")[0]!.slice(0, 90)}`);
  const { response, decision } = await router(toReq(id));
  printDecision(decision);
  console.log(`  answer:     ${response.text.split("\n").filter((l) => !l.startsWith("```")).at(-1)!.slice(0, 90)}  [${response.usage.inputTokens} in / ${response.usage.outputTokens} out, ${response.latencyMs}ms]\n`);
}

console.log("2. Rate limit on the chosen model, then success on retry\n");
let calls = 0;
const flakyOpenAI: ChatClient = async (req) => {
  if (calls++ === 0) throw new ProviderError(ErrorKind.RateLimit, "openai", "rate limited (simulated)", 429);
  return openai(req);
};
const r2 = await createRouter({ ...base, clients: { anthropic, openai: flakyOpenAI } })(toReq("cls-02"));
printDecision(r2.decision);

console.log("\n3. Provider down: every OpenAI call fails, the chain moves to Anthropic\n");
const deadOpenAI: ChatClient = async () => {
  throw new ProviderError(ErrorKind.Server, "openai", "service unavailable (simulated)", 503);
};
const r3 = await createRouter({ ...base, clients: { anthropic, openai: deadOpenAI }, maxRetries: 1 })(toReq("code-04"));
printDecision(r3.decision);
console.log(`  served by:  ${r3.decision.servedBy}`);

console.log("\n4. Cost ceiling of $0.005 per request excludes the tier 3 model for a reasoning task\n");
const r4 = await createRouter({ ...base, clients: { anthropic, openai }, costCeilingUsd: 0.005 })({ ...toReq("rsn-01"), maxTokens: 400 });
printDecision(r4.decision);
