// Policy router: classify the request, pick the cheapest model whose tier covers it and whose
// worst-case cost fits the ceiling, then walk the fallback chain on retryable errors.
import { classifyHeuristic, type Classification, type Classifier } from "./classify.ts";
import { isProviderError } from "./errors.ts";
import type { ModelSpec } from "./models.ts";
import { costUsd, estimateTokens } from "./pricing.ts";
import type { ChatClient, ChatRequest, ChatResponse, Provider } from "./types.ts";

export type RouteRequest = Omit<ChatRequest, "model">;

export type Attempt = {
  model: string;
  attempt: number;
  outcome: "ok" | "retry" | "fallback" | "fatal";
  error?: string;
  waitedMs?: number;
};

export type RouteDecision = {
  classification: Classification;
  excluded: { model: string; reason: string }[];
  candidates: string[];
  chosen: string;
  reason: string;
  attempts: Attempt[];
  servedBy?: string;
};

export type RouterConfig = {
  // Ordered cheapest to strongest. Fallback walks forward from the chosen model, then wraps.
  chain: ModelSpec[];
  clients: Partial<Record<Provider, ChatClient>>;
  costCeilingUsd?: number;
  classify?: Classifier;
  maxRetries?: number; // retries per model before moving to the next one; default 2
  backoffMs?: (attempt: number) => number; // default 200 * 2^attempt
  sleep?: (ms: number) => Promise<void>;
  log?: (decision: RouteDecision) => void;
};

export type Router = (req: RouteRequest) => Promise<{ response: ChatResponse; decision: RouteDecision }>;

// Worst case: every requested output token is produced. Input is estimated at 4 chars per token.
export function estimateCostUsd(spec: ModelSpec, req: RouteRequest): number {
  const inputTokens = estimateTokens([req.system ?? "", ...req.messages.map((m) => m.content)].join("\n"));
  return costUsd(spec.model, inputTokens, req.maxTokens ?? 1024);
}

export function selectModel(
  chain: ModelSpec[],
  classification: Classification,
  req: RouteRequest,
  costCeilingUsd?: number,
): Pick<RouteDecision, "excluded" | "candidates" | "chosen" | "reason"> {
  const excluded: RouteDecision["excluded"] = [];
  const affordable: ModelSpec[] = [];
  for (const spec of chain) {
    if (costCeilingUsd !== undefined) {
      const est = estimateCostUsd(spec, req);
      if (est > costCeilingUsd) {
        excluded.push({ model: spec.model, reason: `estimated $${est.toFixed(5)} exceeds ceiling $${costCeilingUsd.toFixed(5)}` });
        continue;
      }
    }
    affordable.push(spec);
  }
  if (affordable.length === 0) throw new Error(`no model fits the cost ceiling of $${costCeilingUsd}`);

  const fit = affordable.find((s) => s.tier >= classification.tier);
  if (fit) {
    const idx = affordable.indexOf(fit);
    const ordered = [...affordable.slice(idx), ...affordable.slice(0, idx)];
    return {
      excluded,
      candidates: ordered.map((s) => s.model),
      chosen: fit.model,
      reason: `${classification.complexity} task needs tier ${classification.tier}; ${fit.model} is the cheapest affordable model at tier ${fit.tier}`,
    };
  }
  const best = affordable.reduce((a, b) => (b.tier > a.tier ? b : a));
  const idx = affordable.indexOf(best);
  const ordered = [...affordable.slice(idx), ...affordable.slice(0, idx)];
  return {
    excluded,
    candidates: ordered.map((s) => s.model),
    chosen: best.model,
    reason: `${classification.complexity} task needs tier ${classification.tier}; nothing affordable reaches it, using the strongest affordable model ${best.model} (tier ${best.tier})`,
  };
}

export function createRouter(cfg: RouterConfig): Router {
  const classify: Classifier = cfg.classify ?? (async (r) => classifyHeuristic(r));
  const maxRetries = cfg.maxRetries ?? 2;
  const backoffMs = cfg.backoffMs ?? ((attempt) => 200 * 2 ** attempt);
  const sleep = cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  return async (req) => {
    const classification = await classify(req);
    const selection = selectModel(cfg.chain, classification, req, cfg.costCeilingUsd);
    const decision: RouteDecision = { classification, ...selection, attempts: [] };

    for (const model of selection.candidates) {
      const spec = cfg.chain.find((s) => s.model === model)!;
      const client = cfg.clients[spec.provider];
      if (!client) {
        decision.attempts.push({ model, attempt: 0, outcome: "fallback", error: `no client for provider ${spec.provider}` });
        continue;
      }
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const response = await client({ ...req, model });
          decision.attempts.push({ model, attempt, outcome: "ok" });
          decision.servedBy = model;
          cfg.log?.(decision);
          return { response, decision };
        } catch (e) {
          const err = e as Error;
          if (!isProviderError(err) || !err.retryable) {
            decision.attempts.push({ model, attempt, outcome: "fatal", error: err.message });
            cfg.log?.(decision);
            throw err;
          }
          if (attempt < maxRetries) {
            const wait = backoffMs(attempt);
            decision.attempts.push({ model, attempt, outcome: "retry", error: err.message, waitedMs: wait });
            await sleep(wait);
          } else {
            decision.attempts.push({ model, attempt, outcome: "fallback", error: err.message });
          }
        }
      }
    }
    cfg.log?.(decision);
    throw new Error(`all models in the chain failed: ${decision.attempts.map((a) => `${a.model}: ${a.error}`).join("; ")}`);
  };
}
