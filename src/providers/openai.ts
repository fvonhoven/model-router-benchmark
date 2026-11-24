// OpenAI chat completions over raw fetch. Docs: POST https://api.openai.com/v1/chat/completions
import { ErrorKind, ProviderError } from "../errors.ts";
import type { ChatClient, ChatRequest, ChatResponse, ToolCall } from "../types.ts";
import { postJson, type HttpOptions } from "./http.ts";

export type OpenAIRequestBody = {
  model: string;
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  max_tokens?: number;
  temperature?: number;
  tools?: { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[];
};

export type OpenAIToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type OpenAIResponseBody = {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: {
    index: number;
    message: { role: "assistant"; content: string | null; tool_calls?: OpenAIToolCall[] };
    finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | null;
  }[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

export function toOpenAIRequest(req: ChatRequest): OpenAIRequestBody {
  const messages: OpenAIRequestBody["messages"] = [];
  if (req.system) messages.push({ role: "system", content: req.system });
  for (const m of req.messages) messages.push({ role: m.role, content: m.content });
  const body: OpenAIRequestBody = { model: req.model, messages };
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }
  return body;
}

// OpenAI sends tool arguments as a JSON string inside the message. Anthropic sends an object.
// Both end up as ToolCall.args, so callers never see the difference.
export function fromOpenAIResponse(json: unknown, latencyMs: number): ChatResponse {
  const r = json as Partial<OpenAIResponseBody>;
  const choice = Array.isArray(r?.choices) ? r.choices[0] : undefined;
  if (!choice || !choice.message || !r?.usage) {
    throw new ProviderError(ErrorKind.MalformedResponse, "openai", "response is missing choices[0].message or usage");
  }
  const toolCalls: ToolCall[] = [];
  for (const tc of choice.message.tool_calls ?? []) {
    if (tc.type !== "function" || typeof tc.function?.name !== "string") {
      throw new ProviderError(ErrorKind.MalformedResponse, "openai", "tool_call is not a function call with a name");
    }
    let args: unknown;
    try {
      args = JSON.parse(tc.function.arguments ?? "{}");
    } catch {
      throw new ProviderError(ErrorKind.MalformedResponse, "openai", `tool_call arguments are not JSON: ${tc.function.arguments}`);
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new ProviderError(ErrorKind.MalformedResponse, "openai", "tool_call arguments did not decode to an object");
    }
    toolCalls.push({ id: tc.id, name: tc.function.name, args: args as Record<string, unknown> });
  }
  return {
    text: choice.message.content ?? "",
    toolCalls,
    usage: { inputTokens: r.usage.prompt_tokens ?? 0, outputTokens: r.usage.completion_tokens ?? 0 },
    latencyMs,
    model: r.model ?? "",
    stopReason: choice.finish_reason ?? "unknown",
  };
}

export function createOpenAIClient(opts: { apiKey: string; baseUrl?: string } & HttpOptions): ChatClient {
  const url = `${opts.baseUrl ?? "https://api.openai.com"}/v1/chat/completions`;
  return async (req) => {
    const { json, latencyMs } = await postJson(
      "openai",
      url,
      { authorization: `Bearer ${opts.apiKey}` },
      toOpenAIRequest(req),
      opts,
    );
    return fromOpenAIResponse(json, latencyMs);
  };
}
