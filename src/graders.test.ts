import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { grade, gradeCode, gradeJsonFields, gradeNumeric } from "./graders.ts";

describe("graders happy path", () => {
  it("exact match ignores case, surrounding whitespace and trailing punctuation", () => {
    assert.equal(grade({ kind: "exact", expected: "positive" }, "  Positive.\n").pass, true);
    assert.equal(grade({ kind: "exact", expected: "positive" }, "very positive").pass, false);
  });

  it("json_fields accepts a fenced block and checks only the expected fields", () => {
    const out = 'Here you go:\n```json\n{"name": "Ana", "age": 31, "extra": true}\n```';
    assert.equal(gradeJsonFields({ name: "Ana", age: 31 }, out).pass, true);
    assert.equal(gradeJsonFields({ name: "Ana", age: "31" }, out).pass, false, "type mismatch must fail");
    assert.match(gradeJsonFields({ city: "Lima" }, out).detail, /missing field "city"/);
  });

  it("keywords requires every keyword, case-insensitive", () => {
    assert.equal(grade({ kind: "keywords", keywords: ["Recall", "formula"] }, "The recall covers infant formula.").pass, true);
    assert.equal(grade({ kind: "keywords", keywords: ["recall", "bacteri"] }, "The recall covers infant formula.").pass, false);
  });

  it("numeric takes the last number and honors tolerance", () => {
    assert.equal(gradeNumeric(1158, 1, "1000 x 1.05^3 = 1157.63\nAnswer: 1158").pass, true);
    assert.equal(gradeNumeric(75, 0.01, "Answer: 75 km/h").pass, true);
    assert.equal(gradeNumeric(1250, 0, "The total is 1,250 dollars").pass, true, "thousands separators are stripped");
    assert.equal(gradeNumeric(14, 0, "m = 14, so she was 10.\nAnswer: 10").pass, false);
  });

  it("code runs the produced function against fixed cases", () => {
    const cases = [{ args: [3], expected: 6 }, { args: [0], expected: 0 }];
    const good = "```js\nfunction sumTo(n) { let t = 0; for (let i = 1; i <= n; i++) t += i; return t; }\n```";
    assert.equal(gradeCode("sumTo", cases, good).pass, true);
    const wrong = "function sumTo(n) { let t = 0; for (let i = 1; i < n; i++) t += i; return t; }";
    assert.match(gradeCode("sumTo", cases, wrong).detail, /case 0/);
  });
});

describe("graders adversarial", () => {
  it("json_fields fails cleanly on prose with no JSON", () => {
    const r = gradeJsonFields({ a: 1 }, "I cannot extract that.");
    assert.equal(r.pass, false);
    assert.match(r.detail, /unparseable JSON/);
  });

  it("numeric fails when there is no number", () => {
    assert.equal(gradeNumeric(2, 0, "It takes a couple of hours.").pass, false);
  });

  it("code: a function that throws is a failed grade, not a crash", () => {
    const r = gradeCode("f", [{ args: [1], expected: 1 }], "function f(x) { throw new TypeError('nope'); }");
    assert.equal(r.pass, false);
    assert.match(r.detail, /threw TypeError: nope/);
  });

  it("code: an infinite loop hits the timeout guard", () => {
    const r = gradeCode("f", [{ args: [1], expected: 1 }], "function f(x) { while (true) {} }");
    assert.equal(r.pass, false);
    assert.match(r.detail, /timed out/);
  });

  it("code: the sandbox has no access to the host process", () => {
    const r = gradeCode("f", [{ args: [], expected: "x" }], "function f() { return typeof process + typeof require; }");
    assert.equal(r.pass, false);
    assert.match(r.detail, /got "undefinedundefined"/);
  });

  it("code: output that never defines the function fails without running", () => {
    assert.match(gradeCode("f", [{ args: [], expected: 1 }], "Sorry, no.").detail, /does not define f/);
  });
});
