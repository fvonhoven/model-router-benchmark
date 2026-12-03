import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aggregate, evaluateStrategies, runBenchmark } from "./benchmark.ts";
import { ErrorKind, ProviderError } from "./errors.ts";
import type { ModelSpec } from "./models.ts";
import { createReplayClient, type ReplayFile } from "./providers/replay.ts";
import type { Task } from "./tasks.ts";
import type { ChatClient, ChatResponse } from "./types.ts";

const TASKS: Task[] = [
  { id: "c1", type: "classification", prompt: "Label: good or bad? 'Loved it'", grader: { kind: "exact", expected: "good" } },
  { id: "r1", type: "reasoning", system: "Solve step by step.", prompt: "How many legs do 3 dogs and 2 hens have? Calculate the total.", grader: { kind: "numeric", expected: 16 } },
];

const CHAIN: ModelSpec[] = [
  { model: "gpt-4o-mini", provider: "openai", tier: 1 },
  { model: "claude-sonnet-5-5", provider: "anthropic", tier: 3 },
];

const reply = (text: string, out = 5): ChatResponse => ({ text, toolCalls: [], usage: { inputTokens: 20, outputTokens: out }, latencyMs: 100, model: "", stopReason: "end_turn" });

// The cheap model gets the label right and the arithmetic wrong; the strong model gets both.
const answers: Record<string, string> = {
  "gpt-4o-mini|c1": "good",
  "gpt-4o-mini|r1": "3 x 4 + 2 x 2 = 12 + 2 = 14. Answer: 14",
  "claude-sonnet-5-5|c1": "good",
  "claude-sonnet-5-5|r1": "3 x 4 = 12, 2 x 2 = 4, total 16. Answer: 16",
};
const clientFor = (): ChatClient => async (req) => reply(answers[`${req.model}|${req.messages[0]!.content === TASKS[0]!.prompt ? "c1" : "r1"}`]!);

describe("benchmark harness", () => {
  it("runs every task against every model and aggregates per type", async () => {
    const results = await runBenchmark(TASKS, ["gpt-4o-mini", "claude-sonnet-5-5"], clientFor);
    assert.equal(results.length, 4);
    const rows = aggregate(results, ["gpt-4o-mini", "claude-sonnet-5-5"]);
    const miniReasoning = rows.find((r) => r.type === "reasoning" && r.model === "gpt-4o-mini")!;
    assert.equal(miniReasoning.accuracy, 0);
    const sonnetAll = rows.find((r) => r.type === "all" && r.model === "claude-sonnet-5-5")!;
    assert.equal(sonnetAll.accuracy, 1);
    assert.ok(sonnetAll.costPerTask > miniReasoning.costPerTask);
    assert.ok(sonnetAll.qualityPerDollar > 0);
  });

  it("scores router, always-best and always-cheapest from the same results", async () => {
    const results = await runBenchmark(TASKS, ["gpt-4o-mini", "claude-sonnet-5-5"], clientFor);
    const [router, best, cheapest] = await evaluateStrategies(TASKS, results, CHAIN);
    assert.equal(router!.accuracy, 1, "router sends the label to mini and the arithmetic to sonnet");
    assert.deepEqual(router!.modelShare, { "gpt-4o-mini": 1, "claude-sonnet-5-5": 1 });
    assert.equal(best!.accuracy, 1);
    assert.equal(cheapest!.accuracy, 0.5);
    assert.ok(router!.totalCostUsd < best!.totalCostUsd);
    assert.ok(router!.totalCostUsd > cheapest!.totalCostUsd);
  });

  it("records a failed call as incorrect at zero cost instead of aborting the run", async () => {
    const failing: ChatClient = async () => {
      throw new ProviderError(ErrorKind.Server, "openai", "down", 500);
    };
    const results = await runBenchmark(TASKS, ["gpt-4o-mini"], () => failing);
    assert.equal(results.length, 2);
    assert.ok(results.every((r) => !r.correct && r.costUsd === 0 && r.error?.includes("down")));
  });

  it("replay client resolves entries by key and reports a miss clearly", async () => {
    const file: ReplayFile = { mode: "authored", note: "", recordedAt: "", entries: { "gpt-4o-mini|c1": reply("good") } };
    const client = createReplayClient(file, (req) => `${req.model}|c1`);
    const res = await client({ model: "gpt-4o-mini", messages: [{ role: "user", content: "x" }] });
    assert.equal(res.text, "good");
    assert.equal(res.model, "gpt-4o-mini");
    await assert.rejects(client({ model: "gpt-4o", messages: [] }), /replay miss for key "gpt-4o\|c1"/);
  });

  it("says when a wrong answer was cut off at the token limit", async () => {
    const cut: ChatClient = async () => ({ ...reply("Step 1: 3 x 4 = 12", 400), stopReason: "length" });
    const [r] = await runBenchmark([TASKS[1]!], ["gpt-4o-mini"], () => cut);
    assert.equal(r!.correct, false);
    assert.match(r!.detail, /stopped at the 400 token limit/);
  });
});
