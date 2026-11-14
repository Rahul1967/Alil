/**
 * A network blip (DNS EAI_AGAIN, connection reset, a canceled stream) must not end the turn: the
 * Bedrock SDK runs with maxAttempts 1, so the loop's retry is the only retry there is. Seen in
 * production 2026-11-14: "The pending stream has been canceled (caused by: getaddrinfo EAI_AGAIN
 * bedrock-runtime…)" was classified non-retryable and halted the turn at once.
 * Adversarial cases first: aborts and bad requests are still never retried.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BedrockProvider } from "../src/providers/bedrock.ts";
import { ProviderRegistry, ProviderError } from "../src/providers/index.ts";
import { DEFAULT_PROVIDER_RETRY } from "../src/runtime/types.ts";

const MODEL = "global.anthropic.claude-sonnet-5";

async function errorFrom(thrown: unknown): Promise<ProviderError> {
  const p = new BedrockProvider({ send: async () => { throw thrown; } } as never);
  const { spec } = new ProviderRegistry().register(p).resolve(MODEL);
  try { await p.invoke({ model: MODEL, messages: [{ role: "user", content: "hi" }] }, spec); }
  catch (e) { assert.ok(e instanceof ProviderError); return e; }
  throw new Error("expected a rejection");
}

test("a caller abort is still never retried", async () => {
  const e = await errorFrom(Object.assign(new Error("aborted"), { name: "AbortError" }));
  assert.equal(e.retryable, false);
});

test("a validation error (bad request) is still never retried, even if it mentions a network word", async () => {
  const e = await errorFrom(Object.assign(new Error("field ECONNRESET is invalid"), { name: "ValidationException", $metadata: { httpStatusCode: 400 } }));
  assert.equal(e.retryable, false);
});

test("the production failure — canceled stream caused by DNS EAI_AGAIN — is retryable", async () => {
  const e = await errorFrom(new Error("The pending stream has been canceled (caused by: getaddrinfo EAI_AGAIN bedrock-runtime.us-east-1.amazonaws.com)"));
  assert.equal(e.retryable, true);
  assert.equal(e.errorName, "NetworkError");
  assert.match(e.message, /can't reach Bedrock/);
});

test("socket-level error codes (on the error or its cause) are retryable", async () => {
  for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_SOCKET"]) {
    const direct = await errorFrom(Object.assign(new Error("boom"), { code }));
    assert.equal(direct.retryable, true, `${code} on the error`);
    const viaCause = await errorFrom(new Error("fetch failed", { cause: Object.assign(new Error("x"), { code }) }));
    assert.equal(viaCause.retryable, true, `${code} on the cause`);
  }
  const hangup = await errorFrom(new Error("socket hang up"));
  assert.equal(hangup.retryable, true);
});

test("the default retry rides out a short outage (≥ 10 s of backoff), with each wait capped", () => {
  const r = DEFAULT_PROVIDER_RETRY;
  let total = 0;
  for (let i = 0; i < r.maxRetries; i++) total += Math.min(r.baseDelayMs * 2 ** i, r.maxDelayMs ?? Infinity);
  assert.ok(total >= 10_000, `total backoff ${total}ms`);
  assert.ok((r.maxDelayMs ?? Infinity) <= 10_000);
});
