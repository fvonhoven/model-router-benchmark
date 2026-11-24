import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ErrorKind, ProviderError } from "../errors.ts";
import type { FetchLike } from "../types.ts";
import { createAnthropicClient, fromAnthropicResponse, toAnthropicRequest } from "./anthropic.ts";

// Shaped after a real Messages API response body.
const TEXT_RESPONSE = {
  id: "msg_01XFDUDYJgAACzvnptvVoYEL",
  type: "message",
  role: "assistant",
  model: "claude-haiku-4-5-20251001",
  content: [{ type: "text", text: "positive" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 41, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
};

const TOOL_RESPONSE = {
  id: "msg_01Aq9w938a90dw8q",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5-20250929",
  content: [
    { type: "text", text: "I will look that up." },
    { type: "tool_use", id: "toolu_01A09q90qw90lq917835lq9", name: "get_weather", input: { location: "San Francisco, CA", unit: "celsius" } },
  ],
  stop_reason: "tool_use",
  stop_sequence: null,
  usage: { input_tokens: 412, output_tokens: 65 },
};

const fakeFetch = (status: number, body: string): FetchLike => async () => new Response(body, { status, headers: { "content-type": "application/json" } });

describe("anthropic request mapping", () => {
  it("maps system, max_tokens and tools to the Messages API shape", () => {
    const body = toAnthropicRequest({
      model: "claude-haiku-4-5",
      system: "be brief",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 50,
      temperature: 0,
      tools: [{ name: "get_weather", description: "weather lookup", parameters: { type: "object", properties: { location: { type: "string" } } } }],
    });
    assert.equal(body.system, "be brief");
    assert.equal(body.max_tokens, 50);
    assert.equal(body.temperature, 0);
    assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
    assert.equal(body.tools?.[0]?.input_schema.type, "object");
  });
});

describe("anthropic response normalization", () => {
  it("normalizes a text response", () => {
    const res = fromAnthropicResponse(TEXT_RESPONSE, 512);
    assert.equal(res.text, "positive");
    assert.deepEqual(res.toolCalls, []);
    assert.deepEqual(res.usage, { inputTokens: 41, outputTokens: 3 });
    assert.equal(res.stopReason, "end_turn");
    assert.equal(res.latencyMs, 512);
  });

  it("normalizes tool_use blocks into ToolCall with object args", () => {
    const res = fromAnthropicResponse(TOOL_RESPONSE, 900);
    assert.equal(res.text, "I will look that up.");
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0]!.name, "get_weather");
    assert.deepEqual(res.toolCalls[0]!.args, { location: "San Francisco, CA", unit: "celsius" });
    assert.equal(res.stopReason, "tool_use");
  });

  it("rejects a tool_use block in the wrong format", () => {
    const bad = { ...TOOL_RESPONSE, content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: "location=SF" }] };
    assert.throws(() => fromAnthropicResponse(bad, 1), (e: unknown) => e instanceof ProviderError && e.kind === ErrorKind.MalformedResponse);
  });
});

describe("anthropic client over fetch", () => {
  const req = { model: "claude-haiku-4-5", messages: [{ role: "user" as const, content: "hi" }] };

  it("sends the api key header and parses the body", async () => {
    let seen: RequestInit | undefined;
    const client = createAnthropicClient({
      apiKey: "sk-test",
      fetch: async (_url, init) => {
        seen = init;
        return new Response(JSON.stringify(TEXT_RESPONSE), { status: 200 });
      },
    });
    const res = await client(req);
    assert.equal(res.text, "positive");
    assert.equal((seen!.headers as Record<string, string>)["x-api-key"], "sk-test");
    assert.equal((seen!.headers as Record<string, string>)["anthropic-version"], "2023-06-01");
  });

  it("maps a 200 with an empty body to a retryable MalformedResponse", async () => {
    const client = createAnthropicClient({ apiKey: "k", fetch: fakeFetch(200, "") });
    await assert.rejects(client(req), (e: unknown) => e instanceof ProviderError && e.kind === ErrorKind.MalformedResponse && e.retryable);
  });

  it("maps 429, 401, 400 and 529 to the right error kinds", async () => {
    const cases: [number, string, boolean][] = [
      [429, ErrorKind.RateLimit, true],
      [401, ErrorKind.Auth, false],
      [400, ErrorKind.BadRequest, false],
      [529, ErrorKind.Server, true],
    ];
    for (const [status, kind, retryable] of cases) {
      const body = JSON.stringify({ type: "error", error: { type: "some_error", message: `status ${status}` } });
      const client = createAnthropicClient({ apiKey: "k", fetch: fakeFetch(status, body) });
      await assert.rejects(client(req), (e: unknown) => e instanceof ProviderError && e.kind === kind && e.retryable === retryable && e.status === status);
    }
  });

  it("maps an aborted fetch to a Timeout error", async () => {
    const client = createAnthropicClient({
      apiKey: "k",
      timeoutMs: 5,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        }),
    });
    await assert.rejects(client(req), (e: unknown) => e instanceof ProviderError && e.kind === ErrorKind.Timeout);
  });
});
