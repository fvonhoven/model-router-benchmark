// One error class for both providers. The router only looks at `kind` and `retryable`.

export const ErrorKind = {
  RateLimit: "rate_limit",
  Auth: "auth",
  Timeout: "timeout",
  Server: "server",
  BadRequest: "bad_request",
  // The provider answered 200 but the body was not usable (empty, not JSON, wrong shape).
  MalformedResponse: "malformed_response",
} as const;

export type ErrorKind = (typeof ErrorKind)[keyof typeof ErrorKind];

const RETRYABLE: ReadonlySet<ErrorKind> = new Set<ErrorKind>([
  ErrorKind.RateLimit,
  ErrorKind.Timeout,
  ErrorKind.Server,
  ErrorKind.MalformedResponse,
]);

export class ProviderError extends Error {
  readonly kind: ErrorKind;
  readonly provider: string;
  readonly status: number | undefined;
  readonly retryable: boolean;

  constructor(kind: ErrorKind, provider: string, message: string, status?: number) {
    super(`${provider} ${kind}${status === undefined ? "" : ` (HTTP ${status})`}: ${message}`);
    this.name = "ProviderError";
    this.kind = kind;
    this.provider = provider;
    this.status = status;
    this.retryable = RETRYABLE.has(kind);
  }
}

// Shared HTTP status mapping. Anthropic uses 529 for overload; both use 429 for rate limits.
export function kindFromStatus(status: number): ErrorKind {
  if (status === 429) return ErrorKind.RateLimit;
  if (status === 401 || status === 403) return ErrorKind.Auth;
  if (status === 408) return ErrorKind.Timeout;
  if (status >= 500) return ErrorKind.Server;
  return ErrorKind.BadRequest;
}

export function isProviderError(e: unknown): e is ProviderError {
  return e instanceof ProviderError;
}
