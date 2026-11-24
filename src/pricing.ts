// List prices in USD per million tokens, as of 2026-09. Prices change; update here only.

export const PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-4-1": { input: 15.0, output: 75.0 },
  "claude-sonnet-4-5": { input: 3.0, output: 15.0 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
};

export function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  const p = PRICES[model];
  if (!p) throw new Error(`no price for model ${model}`);
  return (inputTokens * p.input + outputTokens * p.output) / 1_000_000;
}

// Rough token estimate for cost ceilings before a call is made. Four characters per token
// is close enough for English prose; code and JSON tokenize slightly denser.
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
