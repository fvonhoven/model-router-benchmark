import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyHeuristic, createClassifier } from "./classify.ts";
import { ErrorKind, ProviderError } from "./errors.ts";
import { specFor, type ModelSpec } from "./models.ts";
import { createRouter, selectModel, type RouteDecision } from "./router.ts";
import type { ChatClient, ChatResponse } from "./types.ts";

const CHAIN: ModelSpec[] = [
  { model: "gpt-4o-mini", provider: "openai", tier: 1 },
  { model: "claude-haiku-5-5", provider: "anthropic", tier: 1 },
  { model: "gpt-4o", provider: "openai", tier: 2 },
  { model: "claude-sonnet-5-5", provider: "anthropic", tier: 3 },
];

const ok = (model: string, text = "ok"): ChatResponse => ({
  text,
  toolCalls: [],
  usage: { inputTokens: 10, outputTokens: 5 },
  latencyMs: 1,
  model,
  stopReason: "end_turn",
});

const echoClient: ChatClient = async (req) => ok(req.model);
const noSleep = async () => {};

const simple = { messages: [{ role: "user" as const, content: "Is this review positive or negative? 'Great shoes.'" }] };
const code = { messages: [{ role: "user" as const, content: "Fix this:\n```js\nfunction f(a) { return a + 1 }\n```" }] };
const reasoning = {
  system: "Solve step by step.",
  messages: [{ role: "user" as const, content: "A car goes 60 km in 1.5 hours and 90 km in 2 hours. What is its average speed? How many km per hour?" }],
};

describe("classifier", () => {
  it("rates a short label request as simple", () => {
    assert.equal(classifyHeuristic(simple).complexity, "simple");
  });
  it("rates a code request as at least moderate", () => {
    const c = classifyHeuristic(code);
    assert.ok(c.tier >= 2);
    assert.ok(c.signals.includes("code present"));
  });
  it("rates a multi-quantity word problem as complex", () => {
    assert.equal(classifyHeuristic(reasoning).complexity, "complex");
  });
  it("asks the model only on borderline scores and adopts its answer", async () => {
    let calls = 0;
    const modelClient: ChatClient = async () => {
      calls++;
      return ok("claude-haiku-5-5", "complex");
    };
    const classify = createClassifier({ client: modelClient, model: "claude-haiku-5-5" });
    const borderline = { messages: [{ role: "user" as const, content: "Extract the fields as JSON: name, city. Text: Ana lives in Lima." }] };
    assert.equal(classifyHeuristic(borderline).borderline, true);
    const c = await classify(borderline);
    assert.equal(c.complexity, "complex");
    assert.equal(calls, 1);
    await classify(simple);
    assert.equal(calls, 1, "non-borderline request must not call the model");
  });
});

describe("selectModel", () => {
  it("picks the cheapest model whose tier covers the task", () => {
    assert.equal(selectModel(CHAIN, classifyHeuristic(simple), simple).chosen, "gpt-4o-mini");
    assert.equal(selectModel(CHAIN, classifyHeuristic(code), code).chosen, "gpt-4o");
    assert.equal(selectModel(CHAIN, classifyHeuristic(reasoning), reasoning).chosen, "claude-sonnet-5-5");
  });
  it("orders fallback candidates forward from the chosen model, then wraps", () => {
    const s = selectModel(CHAIN, classifyHeuristic(code), code);
    assert.deepEqual(s.candidates, ["gpt-4o", "claude-sonnet-5-5", "gpt-4o-mini", "claude-haiku-5-5"]);
  });
});

describe("router happy path", () => {
  it("routes and logs the decision with a reason", async () => {
    const logged: RouteDecision[] = [];
    const route = createRouter({ chain: CHAIN, clients: { openai: echoClient, anthropic: echoClient }, sleep: noSleep, log: (d) => logged.push(d) });
    const { response, decision } = await route(reasoning);
    assert.equal(response.model, "claude-sonnet-5-5");
    assert.equal(decision.servedBy, "claude-sonnet-5-5");
    assert.match(decision.reason, /complex task needs tier 3/);
    assert.equal(logged.length, 1);
    assert.deepEqual(decision.attempts, [{ model: "claude-sonnet-5-5", attempt: 0, outcome: "ok" }]);
  });
});

describe("router failure recovery", () => {
  it("retries with backoff after a rate limit, then succeeds on the same model", async () => {
    let calls = 0;
    const flaky: ChatClient = async (req) => {
      if (calls++ === 0) throw new ProviderError(ErrorKind.RateLimit, "openai", "slow down", 429);
      return ok(req.model);
    };
    const waits: number[] = [];
    const route = createRouter({ chain: CHAIN, clients: { openai: flaky, anthropic: echoClient }, sleep: async (ms) => void waits.push(ms) });
    const { decision } = await route(simple);
    assert.equal(decision.servedBy, "gpt-4o-mini");
    assert.deepEqual(waits, [200]);
    assert.equal(decision.attempts[0]!.outcome, "retry");
    assert.equal(decision.attempts[1]!.outcome, "ok");
  });

  it("falls back to the next model in the chain when a provider stays down", async () => {
    const down: ChatClient = async () => {
      throw new ProviderError(ErrorKind.Server, "openai", "unavailable", 503);
    };
    const route = createRouter({ chain: CHAIN, clients: { openai: down, anthropic: echoClient }, sleep: noSleep, maxRetries: 1 });
    const { decision } = await route(code);
    assert.equal(decision.chosen, "gpt-4o");
    assert.equal(decision.servedBy, "claude-sonnet-5-5");
    const outcomes = decision.attempts.map((a) => `${a.model}:${a.outcome}`);
    assert.deepEqual(outcomes, ["gpt-4o:retry", "gpt-4o:fallback", "claude-sonnet-5-5:ok"]);
  });

  it("does not retry or fall back on a non-retryable error", async () => {
    const unauthorized: ChatClient = async () => {
      throw new ProviderError(ErrorKind.Auth, "openai", "bad key", 401);
    };
    const route = createRouter({ chain: CHAIN, clients: { openai: unauthorized, anthropic: echoClient }, sleep: noSleep });
    await assert.rejects(route(simple), (e: unknown) => e instanceof ProviderError && e.kind === ErrorKind.Auth);
  });

  it("applies a cost ceiling that excludes the preferred model", async () => {
    const decisions: RouteDecision[] = [];
    // A long prompt with a generous maxTokens makes the worst-case estimate for sonnet and gpt-4o exceed
    // the ceiling (they are priced within cents of each other), leaving the tier 1 models.
    const req = { ...reasoning, messages: [{ role: "user" as const, content: reasoning.messages[0]!.content.repeat(20) }], maxTokens: 800 };
    const route = createRouter({ chain: CHAIN, clients: { openai: echoClient, anthropic: echoClient }, sleep: noSleep, costCeilingUsd: 0.008, log: (d) => decisions.push(d) });
    const { decision } = await route(req);
    assert.ok(decision.excluded.some((x) => x.model === "claude-sonnet-5-5"), "sonnet should be excluded by the ceiling");
    assert.ok(decision.excluded.some((x) => x.model === "gpt-4o"), "gpt-4o should be excluded by the ceiling");
    assert.equal(specFor(decision.chosen).tier, 1);
    assert.match(decision.reason, /strongest affordable/);
  });

  it("throws a summary error when every model in the chain fails", async () => {
    const down: ChatClient = async () => {
      throw new ProviderError(ErrorKind.Timeout, "any", "timed out");
    };
    const route = createRouter({ chain: CHAIN, clients: { openai: down, anthropic: down }, sleep: noSleep, maxRetries: 0 });
    await assert.rejects(route(simple), /all models in the chain failed/);
  });
});
