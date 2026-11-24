// Runs the benchmark over every task and model, prints the tables, and scores routing strategies.
// Replay mode (no keys): reads data/replay/replay.json. Live mode (both keys): calls the APIs
// and overwrites the replay file with real recordings.
import { mkdirSync, writeFileSync } from "node:fs";
import { aggregate, evaluateStrategies, formatRows, formatStrategies, runBenchmark, type TaskResult } from "../src/benchmark.ts";
import { classifyHeuristic } from "../src/classify.ts";
import { MODELS, specFor } from "../src/models.ts";
import { createAnthropicClient } from "../src/providers/anthropic.ts";
import { createOpenAIClient } from "../src/providers/openai.ts";
import { createRecordingClient, createReplayClient, loadReplay, saveReplay, type KeyFor, type ReplayFile } from "../src/providers/replay.ts";
import { loadTasks } from "../src/tasks.ts";
import type { ChatClient } from "../src/types.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const REPLAY_PATH = `${ROOT}data/replay/replay.json`;

const tasks = loadTasks(`${ROOT}data/tasks`);
const models = MODELS.map((m) => m.model);

// Readable replay keys: "<model>|<taskId>", resolved from the prompt text.
const idByPrompt = new Map(tasks.map((t) => [t.prompt, t.id]));
const keyFor: KeyFor = (req) => {
  const id = idByPrompt.get(req.messages[req.messages.length - 1]?.content ?? "");
  if (!id) throw new Error("request does not match any task prompt");
  return `${req.model}|${id}`;
};

const anthropicKey = process.env.ANTHROPIC_API_KEY;
const openaiKey = process.env.OPENAI_API_KEY;
const live = Boolean(anthropicKey && openaiKey);
const timeoutMs = Number(process.env.MODEL_TIMEOUT_MS ?? 60_000);

let replay: ReplayFile;
let clientFor: (model: string) => ChatClient;
if (live) {
  replay = { mode: "recorded", note: "Recorded from live API calls by scripts/measure.ts.", recordedAt: new Date().toISOString(), entries: {} };
  const clients = {
    anthropic: createAnthropicClient({ apiKey: anthropicKey!, timeoutMs }),
    openai: createOpenAIClient({ apiKey: openaiKey!, timeoutMs }),
  };
  clientFor = (model) => createRecordingClient(clients[specFor(model).provider], replay, keyFor);
} else {
  replay = loadReplay(REPLAY_PATH);
  const client = createReplayClient(replay, keyFor);
  clientFor = () => client;
}

console.log(`mode: ${live ? "live (recording to data/replay/replay.json)" : `replay (${replay.mode} fixture, ${replay.recordedAt})`}`);
console.log(`date: ${new Date().toISOString().slice(0, 10)}`);
console.log(`tasks: ${tasks.length} across ${new Set(tasks.map((t) => t.type)).size} types; models: ${models.join(", ")}`);
if (!live) console.log(`note: ${replay.note}`);
console.log("");

const failures: TaskResult[] = [];
const results = await runBenchmark(tasks, models, clientFor, (r) => {
  if (!r.correct) failures.push(r);
  if (r.error) console.log(`  call failed: ${r.model} ${r.taskId}: ${r.error}`);
});

if (live) saveReplay(REPLAY_PATH, replay);
mkdirSync(`${ROOT}runs`, { recursive: true });
writeFileSync(`${ROOT}runs/latest.jsonl`, results.map((r) => JSON.stringify(r)).join("\n") + "\n");

console.log("## Per task type per model\n");
console.log(formatRows(aggregate(results, models)));

console.log("\n## Failures (model, task, grader detail)\n");
for (const f of failures) console.log(`- ${f.model} ${f.taskId}: ${f.detail}`);

console.log("\n## Routing strategies over the same tasks\n");
const strategies = await evaluateStrategies(tasks, results, MODELS, { classify: async (r) => classifyHeuristic(r) });
console.log(formatStrategies(strategies));

const dist: Record<string, number> = {};
for (const t of tasks) {
  const c = classifyHeuristic({ system: t.system, messages: [{ role: "user", content: t.prompt }] });
  const k = `${t.type} -> ${c.complexity}`;
  dist[k] = (dist[k] ?? 0) + 1;
}
console.log("\n## Heuristic classifier: task type -> complexity\n");
for (const [k, n] of Object.entries(dist)) console.log(`- ${k}: ${n}`);

const totalCost = results.reduce((s, r) => s + r.costUsd, 0);
const totalIn = results.reduce((s, r) => s + r.inputTokens, 0);
const totalOut = results.reduce((s, r) => s + r.outputTokens, 0);
console.log(`\nfull benchmark run: ${results.length} calls, ${totalIn} input tokens, ${totalOut} output tokens, $${totalCost.toFixed(4)} at list price`);
console.log(`per-task results written to runs/latest.jsonl`);
