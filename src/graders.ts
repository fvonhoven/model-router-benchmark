// Programmatic graders. Each returns pass/fail plus a one-line detail for the run log.
import { deepStrictEqual } from "node:assert";
import vm from "node:vm";
import type { Grader } from "./tasks.ts";

export type GradeResult = { pass: boolean; detail: string };

export const CODE_TIMEOUT_MS = 500;

export function grade(grader: Grader, output: string): GradeResult {
  switch (grader.kind) {
    case "exact":
      return gradeExact(grader.expected, output);
    case "json_fields":
      return gradeJsonFields(grader.expected, output);
    case "keywords":
      return gradeKeywords(grader.keywords, output);
    case "numeric":
      return gradeNumeric(grader.expected, grader.tolerance ?? 1e-6, output);
    case "code":
      return gradeCode(grader.functionName, grader.cases, output);
  }
}

function norm(s: string): string {
  return s.trim().toLowerCase().replace(/[.!"'`]+$/g, "").replace(/\s+/g, " ");
}

export function gradeExact(expected: string, output: string): GradeResult {
  const got = norm(output);
  const pass = got === norm(expected);
  return { pass, detail: pass ? "exact match" : `expected "${expected}", got "${output.trim().slice(0, 60)}"` };
}

// Accepts a bare JSON object or one wrapped in a ```json fence or surrounded by prose.
export function extractJson(output: string): unknown {
  const fenced = output.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : output;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object found");
  return JSON.parse(candidate.slice(start, end + 1));
}

export function gradeJsonFields(expected: Record<string, unknown>, output: string): GradeResult {
  let obj: unknown;
  try {
    obj = extractJson(output);
  } catch (e) {
    return { pass: false, detail: `unparseable JSON: ${(e as Error).message}` };
  }
  if (typeof obj !== "object" || obj === null) return { pass: false, detail: "JSON is not an object" };
  const rec = obj as Record<string, unknown>;
  for (const [k, v] of Object.entries(expected)) {
    if (!(k in rec)) return { pass: false, detail: `missing field "${k}"` };
    if (!sameValue(rec[k], v)) return { pass: false, detail: `field "${k}": expected ${JSON.stringify(v)}, got ${JSON.stringify(rec[k])}` };
  }
  return { pass: true, detail: `${Object.keys(expected).length} fields match` };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return norm(a) === norm(b);
  try {
    deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
}

export function gradeKeywords(keywords: string[], output: string): GradeResult {
  const text = output.toLowerCase();
  const missing = keywords.filter((k) => !text.includes(k.toLowerCase()));
  return missing.length === 0
    ? { pass: true, detail: `all ${keywords.length} keywords present` }
    : { pass: false, detail: `missing keywords: ${missing.join(", ")}` };
}

// Takes the last number in the output, so "so the answer is 42." grades on 42.
export function gradeNumeric(expected: number, tolerance: number, output: string): GradeResult {
  const cleaned = output.replace(/,(?=\d{3}\b)/g, "");
  const nums = cleaned.match(/-?\d+(?:\.\d+)?/g);
  if (!nums) return { pass: false, detail: "no number in output" };
  const got = Number(nums[nums.length - 1]);
  const pass = Math.abs(got - expected) <= tolerance;
  return { pass, detail: pass ? `answer ${got}` : `expected ${expected}, got ${got}` };
}

export function extractCode(output: string): string {
  const fenced = output.match(/```(?:js|javascript|ts|typescript)?\s*([\s\S]*?)```/);
  return (fenced ? fenced[1] : output).trim();
}

// Runs the produced function inside a fresh vm context with a wall-clock timeout, so an
// infinite loop or a throw becomes a failed grade instead of a hung or crashed harness.
// The context has no require, no process, no fetch: only the function and the fixed inputs.
export function gradeCode(functionName: string, cases: { args: unknown[]; expected: unknown }[], output: string): GradeResult {
  const code = extractCode(output);
  if (!code.includes(functionName)) return { pass: false, detail: `output does not define ${functionName}` };
  const sandbox = { __cases: JSON.parse(JSON.stringify(cases)) as typeof cases };
  const source = `${code}\n;JSON.stringify(__cases.map((c) => ${functionName}(...c.args)))`;
  let results: unknown[];
  try {
    const raw = new vm.Script(source).runInNewContext(sandbox, { timeout: CODE_TIMEOUT_MS }) as string;
    results = JSON.parse(raw) as unknown[];
  } catch (e) {
    const err = e as Error & { code?: string };
    const why = err.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ? `timed out after ${CODE_TIMEOUT_MS}ms` : `threw ${err.name}: ${err.message}`;
    return { pass: false, detail: why };
  }
  for (let i = 0; i < cases.length; i++) {
    if (!sameValue(results[i] ?? null, cases[i]!.expected)) {
      return { pass: false, detail: `case ${i} args ${JSON.stringify(cases[i]!.args)}: expected ${JSON.stringify(cases[i]!.expected)}, got ${JSON.stringify(results[i])}` };
    }
  }
  return { pass: true, detail: `${cases.length} cases pass` };
}
