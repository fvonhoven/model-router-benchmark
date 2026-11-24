import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ErrorKind, ProviderError } from "../errors.ts";
import type { FetchLike } from "../types.ts";
import { createOpenAIClient, fromOpenAIResponse, toOpenAIRequest } from "./openai.ts";

// Shaped after a real chat completions response body.
const TEXT_RESPONSE = {
  id: "chatcmpl-9x2Q4rZ1J8sK0n3XkLm2pQ7vB1cD",
  object: "chat.completion",
  created: 1720000000,
  model: "gpt-4o-mini-2024-07-18",
  choices: [{ index: 0, message: { role: "assistant", content: "positive", refusal: null }, logprobs: null, finish_reason: "stop" }],
  usage: { prompt_tokens: 38, completion_tokens: 2, total_tokens: 40 },
  system_fingerprint: "fp_abc123",
};

const TOOL_RESPONSE = {
  id: "chatcmpl-9x2Q4rZ1J8sK0n3XkLm2pQ7vB1cE",
  object: "chat.completion",
  created: 1720000001,
  model: "gpt-4o-2024-08-06",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_abc123", type: "function", function: { name: "get_weather", arguments: '{"location":"Boston, MA","unit":"celsius"}' } }],
      },
      logprobs: null,
      finish_reason: "tool_calls",
    },
  ],
  usage: { prompt_tokens: 82, completion_tokens: 17, total_tokens: 99 },
};

const fakeFetch = (status: number, body: string): FetchLike => async () => new Response(body, { status });

describe("openai request mapping", () => {
  it("puts the system prompt first and wraps tools as functions", () => {
    const body = toOpenAIRequest({
      model: "gpt-4o-mini",
      system: "be brief",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 50,
      tools: [{ name: "get_weather", description: "weather lookup", parameters: { type: "object" } }],
    });
    assert.deepEqual(body.messages[0], { role: "system", content: "be brief" });
    assert.equal(body.max_tokens, 50);
    assert.equal(body.tools?.[0]?.type, "function");
    assert.equal(body.tools?.[0]?.function.name, "get_weather");
  });
});

describe("openai response normalization", () => {
  it("normalizes a text response", () => {
    const res = fromOpenAIResponse(TEXT_RESPONSE, 300);
    assert.equal(res.text, "positive");
    assert.deepEqual(res.usage, { inputTokens: 38, outputTokens: 2 });
    assert.equal(res.stopReason, "stop");
  });

  it("parses stringified tool arguments into object args, null content into empty text", () => {
    const res = fromOpenAIResponse(TOOL_RESPONSE, 700);
    assert.equal(res.text, "");
    assert.deepEqual(res.toolCalls, [{ id: "call_abc123", name: "get_weather", args: { location: "Boston, MA", unit: "celsius" } }]);
    assert.equal(res.stopReason, "tool_calls");
  });

  it("rejects tool arguments that are not valid JSON", () => {
    const bad = JSON.parse(JSON.stringify(TOOL_RESPONSE)) as typeof TOOL_RESPONSE;
    bad.choices[0]!.message.tool_calls[0]!.function.arguments = "location=Boston";
    assert.throws(() => fromOpenAIResponse(bad, 1), (e: unknown) => e instanceof ProviderError && e.kind === ErrorKind.MalformedResponse);
  });

  it("rejects a response with no choices", () => {
    assert.throws(() => fromOpenAIResponse({ id: "x", choices: [], usage: TEXT_RESPONSE.usage }, 1), (e: unknown) => e instanceof ProviderError && e.kind === ErrorKind.MalformedResponse);
  });
});

describe("openai client over fetch", () => {
  const req = { model: "gpt-4o-mini", messages: [{ role: "user" as const, content: "hi" }] };

  it("sends a bearer token and parses the body", async () => {
    let seen: RequestInit | undefined;
    const client = createOpenAIClient({
      apiKey: "sk-test",
      fetch: async (_url, init) => {
        seen = init;
        return new Response(JSON.stringify(TEXT_RESPONSE), { status: 200 });
      },
    });
    const res = await client(req);
    assert.equal(res.text, "positive");
    assert.equal((seen!.headers as Record<string, string>).authorization, "Bearer sk-test");
  });

  it("maps a 200 with a non-JSON body to MalformedResponse", async () => {
    const client = createOpenAIClient({ apiKey: "k", fetch: fakeFetch(200, "<html>gateway</html>") });
    await assert.rejects(client(req), (e: unknown) => e instanceof ProviderError && e.kind === ErrorKind.MalformedResponse);
  });

  it("maps 429 with the OpenAI error envelope to RateLimit and keeps the message", async () => {
    const body = JSON.stringify({ error: { message: "Rate limit reached for gpt-4o-mini", type: "requests", param: null, code: "rate_limit_exceeded" } });
    const client = createOpenAIClient({ apiKey: "k", fetch: fakeFetch(429, body) });
    await assert.rejects(client(req), (e: unknown) => e instanceof ProviderError && e.kind === ErrorKind.RateLimit && e.message.includes("Rate limit reached"));
  });

  it("maps 500 to a retryable Server error", async () => {
    const client = createOpenAIClient({ apiKey: "k", fetch: fakeFetch(500, "upstream exploded") });
    await assert.rejects(client(req), (e: unknown) => e instanceof ProviderError && e.kind === ErrorKind.Server && e.retryable);
  });
});
