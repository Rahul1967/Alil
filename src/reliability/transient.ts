/**
 * Is a failure transient — worth retrying unchanged after a short wait? Following Claude's API
 * error guidance: connection errors, timeouts, 408/409/429 and 5xx/529 are retryable; other 4xx
 * (bad request, auth, not found) are not, and retrying them only repeats the failure.
 * Used by the providers (model calls) and the executor (tool calls).
 */
const NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
  "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EHOSTDOWN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);
const NETWORK_TEXT = /\b(EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH)\b|socket hang up|pending stream has been canceled|network ?error|fetch failed/i;
const TRANSIENT_TEXT = /timed? ?out|timeout|rate.?limit|too many requests|temporarily|overloaded|service unavailable|\bHTTP (408|429|5\d\d)\b|\b(429|502|503|504|529)\b/i;

/** The socket/DNS failure behind `err` (its code, or the matching text), searching the cause chain. */
export function networkDetail(err: unknown): string | null {
  let cur: unknown = err;
  for (let depth = 0; cur && typeof cur === "object" && depth < 5; depth++) {
    const c = cur as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof c.code === "string" && NETWORK_CODES.has(c.code)) return c.code;
    if (typeof c.message === "string") {
      const m = NETWORK_TEXT.exec(c.message);
      if (m) return m[1] ?? m[0];
    }
    cur = c.cause;
  }
  return null;
}

/** An HTTP status that is worth retrying. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** A tool/library error that is likely to succeed if tried again shortly. */
export function isTransientError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  if (e.name === "AbortError") return false; // a cancel is never retried
  const status = typeof e.status === "number" ? e.status : typeof e.statusCode === "number" ? e.statusCode : undefined;
  if (status !== undefined) return isRetryableStatus(status);
  if (e.name === "TimeoutError") return true;
  if (networkDetail(err)) return true;
  return typeof e.message === "string" && TRANSIENT_TEXT.test(e.message);
}

/** `retry-after` header → ms (seconds, or an HTTP date). Undefined when absent/unparsable. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const s = Number(value);
  if (Number.isFinite(s) && s >= 0) return Math.round(s * 1000);
  const t = Date.parse(value);
  return Number.isFinite(t) ? Math.max(0, t - now) : undefined;
}
