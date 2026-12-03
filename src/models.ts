import type { Provider } from "./types.ts";

// Capability tier is a policy input, not a measurement: 1 = cheap and fast, 3 = strongest.
// The benchmark exists to check whether these tiers are earning their price.
export type ModelSpec = { model: string; provider: Provider; tier: 1 | 2 | 3 };

export const MODELS: ModelSpec[] = [
  { model: "gpt-4o-mini", provider: "openai", tier: 1 },
  { model: "claude-haiku-5-5", provider: "anthropic", tier: 1 },
  { model: "gpt-4o", provider: "openai", tier: 2 },
  { model: "claude-sonnet-5-5", provider: "anthropic", tier: 3 },
];

export function specFor(model: string): ModelSpec {
  const s = MODELS.find((m) => m.model === model);
  if (!s) throw new Error(`unknown model ${model}`);
  return s;
}
