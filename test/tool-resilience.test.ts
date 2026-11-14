/**
 * Resilient tool calls, per Claude's tool-use docs ("Handle tool calls" → is_error; API errors):
 *  - a failed call goes back to the model as an error result (is_error / Converse status:"error"),
 *    never dropped, with an instructive message: what went wrong AND what to try next;
 *  - a transient failure (network, timeout, 429/5xx) of a safe-to-repeat tool is retried with
 *    backoff before the model ever sees it; nothing that changes the world is auto-retried;
 *  - a tool call cut off by the output limit (max_tokens) is never run — its arguments may be
 *    truncated — and the model is told to call again with smaller input;
 *  - model API errors carry the request id, and `retry-after` is honoured.
 * Adversarial cases first.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Executor, Sandbox } from "../src/execution/index.ts";
import type { AnyTool } from "../src/execution/tools/types.ts";
import type { ActionContract, ToolResult } from "../src/core/types.ts";
import { Brain } from "../src/runtime/loop.ts";
import { DEFAULT_GUARDS } from "../src/runtime/types.ts";
import { ProviderRegistry, ProviderError } from "../src/providers/index.ts";
import type { Provider, ModelInvocation, ModelResponse, ModelSpec } from "../src/providers/types.ts";
import { BedrockProvider } from "../src/providers/bedrock.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { toolResultGuidance } from "../src/runtime/tool-feedback.ts";
import { withTurn } from "../src/telemetry/context.ts";
import { mockSpec } from "./helpers/mock-provider.ts";

// ── helpers ────────────────────────────────────────────────────────────────
function fakeTool(over: Partial<AnyTool> & { run: AnyTool["run"] }): AnyTool {
  return {
    name: "t.fake", description: "", parameters: { type: "object" }, effect: "read", risk: "low", reversible: true,
    validate: (a) => ({ ok: true, value: a }), ...over,
  } as AnyTool;
}
const action = (id = `a${Math.random()}`): ActionContract => ({
  id, tool: "t.fake", args: {}, effect: "read", reversible: true, risk: "low", classified: true, provenance: { origin: "model" },
});
async function executor() {
  return new Executor({ sandbox: new Sandbox(await mkdtemp(join(tmpdir(), "alil-tres-"))) }, { retry: { maxRetries: 2, baseDelayMs: 1 } });
}
const netErr = () => Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) });

// ── adversarial ─────────────────────────────────────────────────────────────
test("a tool that changes the world is never auto-retried, even on a network error", async () => {
  let runs = 0;
  const ex = await executor();
  for (const over of [{ effect: "write" as const }, { effect: "network" as const, reversible: false }, { effect: "execute" as const }]) {
    runs = 0;
    const r = await ex.execute(action(), fakeTool({ ...over, run: async () => { runs++; throw netErr(); } }));
    assert.equal(runs, 1, `${JSON.stringify(over)} must run once`);
    assert.equal(r.outcome, "error");
  }
});

test("a permanent error (not found, bad input) is not retried", async () => {
  let runs = 0;
  const ex = await executor();
  const r = await ex.execute(action(), fakeTool({ run: async () => { runs++; throw new Error("ENOENT: no such file"); } }));
  assert.equal(runs, 1);
  assert.equal(r.errorKind, "failed");
});

test("Stop during a tool's retry backoff ends it at once — no further attempts", async () => {
  let runs = 0;
  const ex = new Executor({ sandbox: new Sandbox(await mkdtemp(join(tmpdir(), "alil-tres-"))) }, { retry: { maxRetries: 3, baseDelayMs: 10_000 } });
  const c = new AbortController();
  setTimeout(() => c.abort(), 30);
  const t0 = Date.now();
  const r = await withTurn({ turnId: "t", channel: "test", signal: c.signal } as never, () =>
    ex.execute(action(), fakeTool({ run: async () => { runs++; throw netErr(); } })));
  assert.equal(runs, 1);
  assert.ok(Date.now() - t0 < 2_000, "did not wait out the backoff");
  assert.equal(r.errorKind, "stopped");
});

test("a tool call cut off at the output limit is never run; the model is told why", async () => {
  const submitted: string[] = [];
  const p = new Scripted(
    { text: "", toolCalls: [{ id: "c1", tool: "fs.write", args: { path: "a.md", content: "trunc" } }], stopReason: "max_tokens", usage: { inputTokens: 1, outputTokens: 1 } },
    { text: "ok, smaller", toolCalls: [], stopReason: "end", usage: { inputTokens: 1, outputTokens: 1 } },
  );
  const turn = await brain(p, async (a) => { submitted.push(a.action.tool); return { actionId: a.action.id, outcome: "ok", summary: "" }; }).run(input);
  assert.deepEqual(submitted, [], "nothing executed");
  const res = p.received[1]!.messages.at(-1)!.toolResults![0]!;
  assert.equal(res.isError, true);
  assert.match(res.content, /cut off|output limit/i);
  assert.match(res.content, /smaller|split/i);
  assert.equal(turn.assistantText, "ok, smaller");
});

test("Bedrock: a reply that hit max_tokens mid-tool-call maps to max_tokens, not tool_use", async () => {
  const p = new BedrockProvider({ send: async () => ({
    output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "x", name: "fs_write", input: { path: "a" } } }] } },
    stopReason: "max_tokens", usage: { inputTokens: 1, outputTokens: 1 },
  }) } as never);
  const MODEL = "global.anthropic.claude-sonnet-5";
  const { spec } = new ProviderRegistry().register(p).resolve(MODEL);
  const r = await p.invoke({ model: MODEL, messages: [{ role: "user", content: "hi" }], tools: [{ name: "fs.write", description: "", parameters: { type: "object" } }] }, spec);
  assert.equal(r.stopReason, "max_tokens");
});

test("a denied call says not to repeat it", () => {
  const g = toolResultGuidance({ actionId: "a", outcome: "denied", summary: "denied by policy" });
  assert.match(g, /don't (retry|repeat)/i);
});

// ── what it does ────────────────────────────────────────────────────────────
test("a transient failure of a safe-to-repeat tool is retried, then succeeds", async () => {
  let runs = 0;
  const ex = await executor();
  for (const over of [{}, { effect: "network" as const, reversible: true, idempotent: true }]) {
    runs = 0;
    const r = await ex.execute(action(), fakeTool({ ...over, run: async () => { if (++runs < 3) throw netErr(); return { summary: "fine" }; } }));
    assert.equal(r.outcome, "ok");
    assert.equal(runs, 3);
  }
});

test("HTTP 429/5xx and timeouts count as transient; exhausting retries says so", async () => {
  const ex = await executor();
  for (const err of [Object.assign(new Error("rate limited"), { status: 429 }), new Error("upstream returned HTTP 503"), Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })]) {
    let runs = 0;
    const r = await ex.execute(action(), fakeTool({ run: async () => { runs++; throw err; } }));
    assert.equal(runs, 3, err.message);
    assert.equal(r.errorKind, "transient");
    assert.equal(r.attempts, 3);
  }
});

test("every failed result reaches the model flagged as an error, with a next step", async () => {
  const cases: Array<[ToolResult, RegExp]> = [
    [{ actionId: "a", outcome: "error", errorKind: "transient", attempts: 3, summary: "tool error: fetch failed" }, /temporar|retried 3/i],
    [{ actionId: "a", outcome: "error", errorKind: "invalid_args", summary: "invalid args: query required" }, /fix the arguments/i],
    [{ actionId: "a", outcome: "error", errorKind: "failed", summary: "tool error: not found" }, /different|change/i],
    [{ actionId: "a", outcome: "error", errorKind: "stopped", summary: "stopped by the operator" }, /stop/i],
    [{ actionId: "a", outcome: "denied", summary: 'unknown tool "nope"' }, /tools? (you have|listed)/i],
  ];
  for (const [r, re] of cases) assert.match(toolResultGuidance(r), re, r.summary);
  assert.equal(toolResultGuidance({ actionId: "a", outcome: "ok", summary: "x" }), "");

  const p = new Scripted(
    { text: "", toolCalls: [{ id: "c1", tool: "web.search", args: { query: "q" } }], stopReason: "tool_use", usage: { inputTokens: 1, outputTokens: 1 } },
    { text: "done", toolCalls: [], stopReason: "end", usage: { inputTokens: 1, outputTokens: 1 } },
  );
  await brain(p, async (a) => ({ actionId: a.action.id, outcome: "error", errorKind: "failed", summary: "tool error: search failed" })).run(input);
  const res = p.received[1]!.messages.at(-1)!.toolResults![0]!;
  assert.equal(res.isError, true);
  assert.match(res.content, /search failed/);
  assert.match(res.content, /next:/i);
});

test("providers send the error flag: Converse status:'error', Anthropic is_error:true", async () => {
  const MODEL = "global.anthropic.claude-sonnet-5";
  let sent: any;
  const bp = new BedrockProvider({ send: async (cmd: any) => { sent = cmd.input; return { output: { message: { role: "assistant", content: [{ text: "k" }] } }, stopReason: "end_turn", usage: {} }; } } as never);
  const { spec } = new ProviderRegistry().register(bp).resolve(MODEL);
  const msgs: ModelInvocation["messages"] = [
    { role: "user", content: "hi" },
    { role: "assistant", toolCalls: [{ id: "c1", tool: "web.search", args: {} }, { id: "c2", tool: "web.search", args: {} }] },
    { role: "tool", toolResults: [{ toolCallId: "c1", content: "boom", isError: true }, { toolCallId: "c2", content: "fine" }] },
  ];
  await bp.invoke({ model: MODEL, messages: msgs, tools: [{ name: "web.search", description: "", parameters: { type: "object" } }] }, spec);
  const blocks = sent.messages.at(-1).content;
  assert.equal(blocks[0].toolResult.status, "error");
  assert.equal(blocks[1].toolResult.status, undefined);

  const real = globalThis.fetch;
  let body: any;
  globalThis.fetch = (async (_u: string, init: any) => { body = JSON.parse(init.body); return new Response(JSON.stringify({ content: [{ type: "text", text: "k" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }); }) as typeof fetch;
  try {
    const ap = new AnthropicProvider("k");
    await ap.invoke({ model: "claude-sonnet-4-5", messages: msgs }, { ...spec, id: "claude-sonnet-4-5" } as ModelSpec);
  } finally { globalThis.fetch = real; }
  const ab = body.messages.at(-1).content;
  assert.equal(ab[0].is_error, true);
  assert.equal(ab[1].is_error, undefined);
});

test("model API errors carry the request id; Bedrock ModelNotReady is retryable", async () => {
  const MODEL = "global.anthropic.claude-sonnet-5";
  const p = new BedrockProvider({ send: async () => { throw Object.assign(new Error("boom"), { name: "InternalServerException", $metadata: { httpStatusCode: 500, requestId: "req-123" } }); } } as never);
  const { spec } = new ProviderRegistry().register(p).resolve(MODEL);
  await assert.rejects(p.invoke({ model: MODEL, messages: [{ role: "user", content: "hi" }] }, spec), (e: any) => /req-123/.test(e.message) && e.requestId === "req-123");
  const q = new BedrockProvider({ send: async () => { throw Object.assign(new Error("warming"), { name: "ModelNotReadyException", $metadata: { httpStatusCode: 429 } }); } } as never);
  await assert.rejects(q.invoke({ model: MODEL, messages: [{ role: "user", content: "hi" }] }, spec), (e: any) => e.retryable === true);
});

test("Anthropic 529 overloaded is retryable and retry-after is honoured", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"type":"error","error":{"type":"overloaded_error"}}', { status: 529, headers: { "retry-after": "7", "request-id": "req_9" } })) as typeof fetch;
  try {
    const ap = new AnthropicProvider("k");
    await assert.rejects(ap.invoke({ model: "m", messages: [{ role: "user", content: "hi" }] }, { ...mockSpec, id: "m" } as ModelSpec), (e: any) =>
      e instanceof ProviderError && e.retryable && e.retryAfterMs === 7000 && /req_9/.test(e.message));
  } finally { globalThis.fetch = real; }
});

test("the loop waits at least retry-after before retrying", async () => {
  const p = new Scripted(new ProviderError("429", true, 429, undefined, { retryAfterMs: 120 }), { text: "ok", toolCalls: [], stopReason: "end", usage: { inputTokens: 1, outputTokens: 1 } });
  const t0 = Date.now();
  const turn = await brain(p, async (a) => ({ actionId: a.action.id, outcome: "ok", summary: "" })).run(input);
  assert.equal(turn.stopReason, "complete");
  assert.ok(Date.now() - t0 >= 110, "honoured retry-after");
});

// ── loop harness ─────────────────────────────────────────────────────────────
type Step = ModelResponse | Error;
class Scripted implements Provider {
  readonly name = "mock";
  readonly received: ModelInvocation[] = [];
  readonly #steps: Step[];
  constructor(...steps: Step[]) { this.#steps = steps; }
  supports(id: string) { return id === "mock-model"; }
  async invoke(inv: ModelInvocation, _s: ModelSpec): Promise<ModelResponse> {
    this.received.push(structuredClone(inv));
    const s = this.#steps.shift() ?? { text: "(done)", toolCalls: [], stopReason: "end", usage: { inputTokens: 1, outputTokens: 1 } };
    if (s instanceof Error) throw s;
    return s;
  }
}
function brain(p: Scripted, submit: (a: { action: ActionContract }) => Promise<ToolResult>) {
  const registry = new ProviderRegistry().register(p).registerModel(mockSpec);
  return new Brain({ modelId: "mock-model", guards: DEFAULT_GUARDS, retry: { maxRetries: 2, baseDelayMs: 1 } }, registry, {
    actions: { submit }, memory: { async recall() { return []; } }, skills: { async eligible() { return []; } },
    tools: { async list() { return []; } }, prompt: { async system() { return "sys"; } },
  });
}
const input = { sessionId: "s", message: { text: "hi", provenance: { origin: "operator" as const } }, history: [] };
