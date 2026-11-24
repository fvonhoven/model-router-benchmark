// Benchmark harness: run every task against every model, grade, aggregate, and then score
// routing strategies against the same per-task results.
import { classifyHeuristic, type Classifier } from "./classify.ts";
import { grade } from "./graders.ts";
import type { ModelSpec } from "./models.ts";
import { costUsd } from "./pricing.ts";
import { selectModel, type RouteRequest } from "./router.ts";
import type { Task, TaskType } from "./tasks.ts";
import type { ChatClient, ChatRequest } from "./types.ts";

export type TaskResult = {
  taskId: string;
  type: TaskType;
  model: string;
  correct: boolean;
  detail: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  output: string;
  error?: string;
};

export const BENCH_SYSTEM = "You are a precise assistant. Follow the output format in the request exactly and do not add commentary.";

export function requestForTask(task: Task, model: string): ChatRequest {
  return {
    model,
    system: task.system ?? BENCH_SYSTEM,
    messages: [{ role: "user", content: task.prompt }],
    maxTokens: task.maxTokens ?? 400,
    temperature: 0,
  };
}

export async function runTask(task: Task, model: string, client: ChatClient): Promise<TaskResult> {
  const base = { taskId: task.id, type: task.type, model };
  try {
    const res = await client(requestForTask(task, model));
    const g = grade(task.grader, res.text);
    // A wrong answer from an output cut off at the token limit is a budget problem, not
    // a reasoning one. The grade stands; the detail says which it was.
    const cutOff = !g.pass && (res.stopReason === "length" || res.stopReason === "max_tokens");
    return {
      ...base,
      correct: g.pass,
      detail: cutOff ? `${g.detail}; output stopped at the ${task.maxTokens ?? 400} token limit` : g.detail,
      latencyMs: res.latencyMs,
      inputTokens: res.usage.inputTokens,
      outputTokens: res.usage.outputTokens,
      costUsd: costUsd(model, res.usage.inputTokens, res.usage.outputTokens),
      output: res.text,
    };
  } catch (e) {
    // A provider failure counts as a wrong answer at zero cost; the error is kept for the log.
    return { ...base, correct: false, detail: "call failed", latencyMs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, output: "", error: (e as Error).message };
  }
}

export async function runBenchmark(
  tasks: Task[],
  models: string[],
  clientFor: (model: string) => ChatClient,
  onResult?: (r: TaskResult) => void,
): Promise<TaskResult[]> {
  const results: TaskResult[] = [];
  for (const model of models) {
    const client = clientFor(model);
    for (const task of tasks) {
      const r = await runTask(task, model, client);
      results.push(r);
      onResult?.(r);
    }
  }
  return results;
}

export type Row = {
  type: TaskType | "all";
  model: string;
  n: number;
  accuracy: number;
  meanLatencyMs: number;
  costPerTask: number;
  qualityPerDollar: number; // accuracy / costPerTask: correct answers you would get per dollar
};

function summarize(type: Row["type"], model: string, rs: TaskResult[]): Row {
  const n = rs.length;
  const accuracy = rs.filter((r) => r.correct).length / n;
  const meanLatencyMs = rs.reduce((s, r) => s + r.latencyMs, 0) / n;
  const costPerTask = rs.reduce((s, r) => s + r.costUsd, 0) / n;
  return { type, model, n, accuracy, meanLatencyMs, costPerTask, qualityPerDollar: costPerTask > 0 ? accuracy / costPerTask : 0 };
}

export function aggregate(results: TaskResult[], models: string[]): Row[] {
  const types = [...new Set(results.map((r) => r.type))];
  const rows: Row[] = [];
  for (const type of types) {
    for (const model of models) {
      const rs = results.filter((r) => r.type === type && r.model === model);
      if (rs.length) rows.push(summarize(type, model, rs));
    }
  }
  for (const model of models) rows.push(summarize("all", model, results.filter((r) => r.model === model)));
  return rows;
}

export type StrategyResult = {
  strategy: string;
  accuracy: number;
  totalCostUsd: number;
  costPerTask: number;
  meanLatencyMs: number;
  modelShare: Record<string, number>;
};

function scoreStrategy(name: string, picks: TaskResult[]): StrategyResult {
  const share: Record<string, number> = {};
  for (const p of picks) share[p.model] = (share[p.model] ?? 0) + 1;
  const total = picks.reduce((s, r) => s + r.costUsd, 0);
  return {
    strategy: name,
    accuracy: picks.filter((r) => r.correct).length / picks.length,
    totalCostUsd: total,
    costPerTask: total / picks.length,
    meanLatencyMs: picks.reduce((s, r) => s + r.latencyMs, 0) / picks.length,
    modelShare: share,
  };
}

// Score the router's policy by looking up, for each task, the recorded result of the model the
// policy would have chosen. No new calls: this is a table lookup over the benchmark run.
export async function evaluateStrategies(
  tasks: Task[],
  results: TaskResult[],
  chain: ModelSpec[],
  opts: { classify?: Classifier; costCeilingUsd?: number } = {},
): Promise<StrategyResult[]> {
  const classify: Classifier = opts.classify ?? (async (r) => classifyHeuristic(r));
  const lookup = (taskId: string, model: string): TaskResult => {
    const r = results.find((x) => x.taskId === taskId && x.model === model);
    if (!r) throw new Error(`no result for ${model} on ${taskId}`);
    return r;
  };
  const models = chain.map((s) => s.model);
  const byModel = models.map((m) => scoreStrategy(`always ${m}`, tasks.map((t) => lookup(t.id, m))));
  const best = byModel.reduce((a, b) => (b.accuracy > a.accuracy ? b : a));
  const cheapest = byModel.reduce((a, b) => (b.costPerTask < a.costPerTask ? b : a));

  const routed: TaskResult[] = [];
  for (const t of tasks) {
    const req: RouteRequest = { system: t.system ?? BENCH_SYSTEM, messages: [{ role: "user", content: t.prompt }], maxTokens: t.maxTokens ?? 400 };
    const c = await classify(req);
    routed.push(lookup(t.id, selectModel(chain, c, req, opts.costCeilingUsd).chosen));
  }
  return [
    scoreStrategy("router (heuristic policy)", routed),
    { ...best, strategy: `always best (${best.strategy.replace("always ", "")})` },
    { ...cheapest, strategy: `always cheapest (${cheapest.strategy.replace("always ", "")})` },
  ];
}

export function formatRows(rows: Row[]): string {
  const header = ["task type", "model", "n", "accuracy", "mean latency ms", "cost per task", "quality per dollar"];
  const lines = rows.map((r) => [
    r.type,
    r.model,
    String(r.n),
    (r.accuracy * 100).toFixed(1) + "%",
    r.meanLatencyMs.toFixed(0),
    "$" + r.costPerTask.toFixed(5),
    r.qualityPerDollar.toFixed(0),
  ]);
  return markdownTable(header, lines);
}

export function formatStrategies(rows: StrategyResult[]): string {
  const header = ["strategy", "accuracy", "total cost", "cost per task", "mean latency ms", "model share"];
  const lines = rows.map((r) => [
    r.strategy,
    (r.accuracy * 100).toFixed(1) + "%",
    "$" + r.totalCostUsd.toFixed(4),
    "$" + r.costPerTask.toFixed(5),
    r.meanLatencyMs.toFixed(0),
    Object.entries(r.modelShare).map(([m, n]) => `${m} ${n}`).join(", "),
  ]);
  return markdownTable(header, lines);
}

export function markdownTable(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => "| " + cells.map((c, i) => c.padEnd(widths[i]!)).join(" | ") + " |";
  return [line(header), "|" + widths.map((w) => "-".repeat(w + 2)).join("|") + "|", ...rows.map(line)].join("\n");
}
