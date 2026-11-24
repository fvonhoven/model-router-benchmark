// Provider-agnostic chat shapes. Everything above src/providers/ speaks only these types.

export type ChatMessage = { role: "user" | "assistant"; content: string };

export type ToolSpec = {
  name: string;
  description: string;
  // JSON Schema object describing the tool's arguments.
  parameters: Record<string, unknown>;
};

export type ToolCall = { id: string; name: string; args: Record<string, unknown> };

export type ChatRequest = {
  model: string;
  system?: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  tools?: ToolSpec[];
};

export type ChatResponse = {
  text: string;
  toolCalls: ToolCall[];
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
  model: string;
  stopReason: string;
};

export type ChatClient = (req: ChatRequest) => Promise<ChatResponse>;

export type Provider = "anthropic" | "openai";

// Minimal fetch signature so tests can inject a fake without pulling in DOM lib types.
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
