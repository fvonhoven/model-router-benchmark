import { ErrorKind, ProviderError, kindFromStatus } from "../errors.ts";
import type { FetchLike } from "../types.ts";

export type HttpOptions = {
  fetch?: FetchLike;
  timeoutMs?: number;
};

// POST a JSON body, map HTTP failures to ProviderError, and return the parsed JSON body.
// A 200 with an empty or non-JSON body is a MalformedResponse, which the router treats as retryable.
export async function postJson(
  provider: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  opts: HttpOptions,
): Promise<{ json: unknown; latencyMs: number }> {
  const doFetch = opts.fetch ?? (globalThis.fetch as FetchLike);
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    const isAbort = e instanceof Error && e.name === "AbortError";
    if (isAbort) throw new ProviderError(ErrorKind.Timeout, provider, `no response within ${timeoutMs}ms`);
    throw new ProviderError(ErrorKind.Server, provider, `network error: ${(e as Error).message}`);
  }
  clearTimeout(timer);
  const latencyMs = Math.round(performance.now() - started);
  const raw = await res.text();
  if (!res.ok) {
    throw new ProviderError(kindFromStatus(res.status), provider, errorMessage(raw), res.status);
  }
  if (raw.trim() === "") {
    throw new ProviderError(ErrorKind.MalformedResponse, provider, "empty body with HTTP 200", res.status);
  }
  try {
    return { json: JSON.parse(raw), latencyMs };
  } catch {
    throw new ProviderError(ErrorKind.MalformedResponse, provider, `body is not JSON: ${raw.slice(0, 80)}`, res.status);
  }
}

// Both providers wrap errors as { error: { message } }; fall back to the raw text.
function errorMessage(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string; type?: string } };
    const m = parsed.error?.message;
    if (typeof m === "string") return parsed.error?.type ? `${parsed.error.type}: ${m}` : m;
  } catch {
    // not JSON
  }
  return raw.slice(0, 200) || "no body";
}
