import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const TaskType = {
  Classification: "classification",
  Extraction: "extraction",
  Summarization: "summarization",
  CodeFix: "code_fix",
  Reasoning: "reasoning",
} as const;
export type TaskType = (typeof TaskType)[keyof typeof TaskType];

export type Grader =
  | { kind: "exact"; expected: string }
  | { kind: "json_fields"; expected: Record<string, unknown> }
  | { kind: "keywords"; keywords: string[] }
  | { kind: "numeric"; expected: number; tolerance?: number }
  | { kind: "code"; functionName: string; cases: { args: unknown[]; expected: unknown }[] };

export type Task = {
  id: string;
  type: TaskType;
  system?: string;
  prompt: string;
  maxTokens?: number;
  grader: Grader;
};

// One JSON file per task type under data/tasks/, each an array of Task.
export function loadTasks(dir: string): Task[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const tasks: Task[] = [];
  for (const f of files) {
    const parsed = JSON.parse(readFileSync(join(dir, f), "utf8")) as Task[];
    for (const t of parsed) {
      if (!t.id || !t.type || !t.prompt || !t.grader) throw new Error(`malformed task in ${f}: ${JSON.stringify(t).slice(0, 80)}`);
      tasks.push(t);
    }
  }
  const ids = new Set(tasks.map((t) => t.id));
  if (ids.size !== tasks.length) throw new Error("duplicate task ids");
  return tasks;
}
