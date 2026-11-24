// Anthropic Messages API over raw fetch. Docs: POST https://api.anthropic.com/v1/messages
import { ErrorKind, ProviderError } from "../errors.ts";
import type { ChatClient, ChatRequest, ChatResponse, ToolCall } from "../types.ts";
import { postJson, type HttpOptions } from "./http.ts";

export type AnthropicRequestBody = {
  model: string;
  max_tokens: number;
  system?: string;
  messages: { role: "user" | "assistant"; content: string }[];
  temperature?: number;
  tools?: { name: string; description: string; input_schema: Record<string, unknown> }[];
};

export type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

export type AnthropicResponseBody = {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: AnthropicContentBlock[];
  stop_reason: "end_turn" | "max_tokens" | "stop_sequence" | "tool_use" | null;
  usage: { input_tokens: number; output_tokens: number };
};

export function toAnthropicRequest(req: ChatRequest): AnthropicRequestBody {
  const body: AnthropicRequestBody = {
    model: req.model,
    max_tokens: req.maxTokens ?? 1024,
    messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
  };
  if (req.system) body.system = req.system;
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  }
  return body;
}

// Normalize the content block list into text plus tool calls. Throws MalformedResponse on
// shapes the API never produces (missing content array, tool_use without a name or input object).
export function fromAnthropicResponse(json: unknown, latencyMs: number): ChatResponse {
  const r = json as Partial<AnthropicResponseBody>;
  if (!r || !Array.isArray(r.content) || !r.usage) {
    throw new ProviderError(ErrorKind.MalformedResponse, "anthropic", "response is missing content or usage");
  }
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of r.content) {
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (block.type === "tool_use") {
      if (typeof block.name !== "string" || typeof block.input !== "object" || block.input === null) {
        throw new ProviderError(ErrorKind.MalformedResponse, "anthropic", "tool_use block lacks name or input object");
      }
      toolCalls.push({ id: String(block.id ?? ""), name: block.name, args: block.input });
    }
  }
  return {
    text: texts.join(""),
    toolCalls,
    usage: { inputTokens: r.usage.input_tokens ?? 0, outputTokens: r.usage.output_tokens ?? 0 },
    latencyMs,
    model: r.model ?? "",
    stopReason: r.stop_reason ?? "unknown",
  };
}

export function createAnthropicClient(opts: { apiKey: string; baseUrl?: string } & HttpOptions): ChatClient {
  const url = `${opts.baseUrl ?? "https://api.anthropic.com"}/v1/messages`;
  return async (req) => {
    const { json, latencyMs } = await postJson(
      "anthropic",
      url,
      { "x-api-key": opts.apiKey, "anthropic-version": "2023-06-01" },
      toAnthropicRequest(req),
      opts,
    );
    return fromAnthropicResponse(json, latencyMs);
  };
}
