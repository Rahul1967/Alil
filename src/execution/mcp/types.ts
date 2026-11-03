import type { Effect, Risk } from "../../core/types.ts";

/**
 * MCP integration types (Phase 1). The design goal is ON-DEMAND tool exposure: MCP tools are never
 * injected into the model's context as individual tools (avoiding the "tools tax" — 10k–130k tokens
 * per turn across multiple servers). Instead the model uses three native meta-tools —
 * mcp.search → mcp.inspect → mcp.call — so only the schemas it actually needs enter context, and the
 * advertised tool array stays stable (prompt-cache safe).
 *
 * Everything here is transport-agnostic: the concrete SDK/stdio wiring lives behind McpTransport, so
 * the registry, search, and reliability logic are unit-testable with a mock transport (no subprocess).
 */

/** A tool as advertised by an MCP server (from tools/list), cached host-side, never auto-injected. */
export interface McpToolDef {
  server: string; // which configured server exposes it
  name: string; // the tool name as the server knows it
  description: string;
  inputSchema: Record<string, unknown>; // JSON Schema for arguments
  /**
   * MCP tool annotations (2025-03-26+). `readOnlyHint` lets us classify effect/risk conservatively:
   * a read-only tool is `read`/low; anything else is treated as a `write` and gated accordingly.
   * Hints are advisory from an untrusted server, so we only ever use them to RAISE caution.
   */
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

/** The result of one tools/call: MCP returns content blocks and an isError flag (not a transport error). */
export interface McpCallResult {
  isError: boolean;
  /** Flattened text content of the result (we join text blocks; non-text blocks are summarized). */
  text: string;
}

/**
 * A live connection to one MCP server. Implemented by the SDK adapter (stdio/HTTP) in production and
 * by a mock in tests. Kept deliberately small — connect, list, call, close — so the SDK stays
 * isolated in one file and never leaks into the registry/tool logic.
 */
export interface McpTransport {
  readonly server: string;
  /** Establish the connection + initialize handshake. Idempotent: a no-op if already connected. */
  connect(): Promise<void>;
  /** List the server's tools (schemas). Callers memoize the result. */
  listTools(): Promise<McpToolDef[]>;
  /** Invoke one tool. Must resolve within `timeoutMs`, else reject (caller sends cancellation).
   * `idempotencyKey` (when provided) is passed to the server so a retried WRITE can be deduped. */
  callTool(name: string, args: Record<string, unknown>, timeoutMs: number, idempotencyKey?: string): Promise<McpCallResult>;
  /** Tear down the connection (stdio: kill the subprocess). Idempotent. */
  close(): Promise<void>;
  connected(): boolean;
}

/** Configuration for one MCP server. stdio spawns a local process; http (streamable HTTP) and sse
 * (the legacy HTTP+SSE transport, e.g. Crawl4AI's /mcp/sse) connect to a URL. */
export interface McpServerConfig {
  name: string;
  transport: "stdio" | "http" | "sse";
  /**
   * Whether this server is active. Default true. When false, it is fully invisible to the model:
   * excluded from mcp.search, and mcp.inspect/mcp.call refuse it — so a disabled server can neither
   * be discovered nor reached, even if the model already knows a tool name. It is also never
   * connected. Toggle it back on to restore access (no restart needed if toggled via the registry).
   */
  enabled?: boolean;
  /** stdio: the command + args to spawn. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** http/sse: the server URL. */
  url?: string;
  /**
   * http/sse: request headers (e.g. `Authorization`). `${VAR}` is replaced from the environment at
   * connect time, so a secret stays in .env and never in mcp.json. An unset variable fails the
   * connect rather than sending an empty credential.
   */
  headers?: Record<string, string>;
  /**
   * The server fetches URLs on Alil's behalf (a crawler). Its own egress sits outside Alil's SSRF
   * guard, so before every call each URL-bearing arg (`url`, `urls`, or any string that looks like
   * a URL) must be http(s) and resolve only to public addresses — the same check web.fetch makes.
   * Redirects the server follows itself are NOT covered; run such a server network-isolated.
   */
  guardUrls?: boolean;
  /** Per-call timeout (ms). Defaults: stdio 30m-ish is too long for an assistant; we use 30s. */
  timeoutMs?: number;
  /** Most characters of one result handed to the model (default 20 000; the rest is cut with a note).
   * A crawled page can be 150k chars — the whole of it rides in every later model call of the turn. */
  maxResultChars?: number;
  /** Effect ceiling: even if a tool claims read-only, never classify below this. Optional hardening. */
  minEffect?: Effect;
  /**
   * OPERATOR-pinned classification per tool name. This is the only way an mcp.call can be anything
   * other than execute/high: a server's own annotations (readOnlyHint) are untrusted and never
   * lower it. Pin a quote lookup as `{effect:"read", risk:"low"}` to let it run unprompted, or a
   * trade as `{effect:"spend", risk:"critical"}` so it is always asked fresh.
   */
  tools?: Record<string, McpPinnedClassification>;
}

/** An operator-pinned MCP tool classification (config/mcp.json `tools`). */
export interface McpPinnedClassification {
  effect: Effect;
  risk: Risk;
  reversible?: boolean;
}

const EFFECTS: readonly Effect[] = ["read", "network", "write", "execute", "spend"];
const RISKS: readonly Risk[] = ["low", "medium", "high", "critical"];

/** Validate a pinned classification from config. Invalid ⇒ null (the conservative default stands). */
export function parsePinned(v: unknown): { effect: Effect; risk: Risk; reversible: boolean } | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!EFFECTS.includes(o["effect"] as Effect) || !RISKS.includes(o["risk"] as Risk)) return null;
  return { effect: o["effect"] as Effect, risk: o["risk"] as Risk, reversible: o["reversible"] === true };
}

/** Combine per-step classifications into the strictest one (for mcp.batch). */
export function strictestClassification(list: { effect: Effect; risk: Risk; reversible: boolean }[]): { effect: Effect; risk: Risk; reversible: boolean } {
  let effect: Effect = "read";
  let risk: Risk = "low";
  let reversible = true;
  for (const c of list) {
    if (EFFECTS.indexOf(c.effect) > EFFECTS.indexOf(effect)) effect = c.effect;
    if (RISKS.indexOf(c.risk) > RISKS.indexOf(risk)) risk = c.risk;
    reversible &&= c.reversible;
  }
  return { effect, risk, reversible };
}

/** Reliability knobs for mcp.call (effect-aware retry, backoff, circuit breaker). */
export interface McpReliability {
  /** Max retries for RETRYABLE (read-only) calls. Writes are never auto-retried. Default 2. */
  maxRetries: number;
  /** Base backoff (ms) for exponential backoff + jitter. Default 250. */
  backoffBaseMs: number;
  /** Consecutive failures before a server's circuit opens (fail fast). Default 4. */
  circuitThreshold: number;
  /** How long a tripped circuit stays open before a half-open trial (ms). Default 30000. */
  circuitResetMs: number;
  /** Default per-call timeout when a server config doesn't set one (ms). Default 30000. */
  defaultTimeoutMs: number;
}

export const DEFAULT_MCP_RELIABILITY: McpReliability = {
  maxRetries: 2,
  backoffBaseMs: 250,
  circuitThreshold: 4,
  circuitResetMs: 30_000,
  defaultTimeoutMs: 30_000,
};

/** A search hit returned by mcp.search — name + one-liner only (no schema), to stay cheap. */
export interface McpSearchHit {
  server: string;
  name: string;
  description: string;
  score: number;
}

/** One step of an mcp.batch pipeline: a call whose string args may reference prior steps via {{id}}. */
export interface McpBatchStep {
  id: string;
  server: string;
  name: string;
  args?: Record<string, unknown>;
}

/** Compact per-step outcome returned from a batch (the full text stays host-side). */
export interface McpBatchStepResult {
  id: string;
  ok: boolean;
  summary: string; // truncated result text, or the error message
}

export interface McpBatchResult {
  completed: McpBatchStepResult[];
  ok: boolean;
  stoppedAt?: string; // the step id where the batch stopped, if it failed
}

/**
 * Classify an MCP tool's effect/risk from its (untrusted, advisory) annotations. Conservative:
 * only a tool explicitly marked read-only is treated as a low-risk read; everything else is a
 * write. A destructive hint raises risk to high. Server config `minEffect` can only raise, never
 * lower. This feeds the ActionContract so the PolicyBoundary gates MCP calls like any native tool.
 */
export function classifyMcpTool(def: McpToolDef, minEffect?: Effect): { effect: Effect; risk: Risk; reversible: boolean } {
  const readOnly = def.readOnlyHint === true && minEffect !== "write" && minEffect !== "execute" && minEffect !== "spend";
  if (readOnly) return { effect: "read", risk: "low", reversible: true };
  const destructive = def.destructiveHint === true;
  return { effect: "write", risk: destructive ? "high" : "medium", reversible: false };
}

/** Telemetry hooks for the registry — all optional; absent ⇒ silent. */
export interface McpObserver {
  /** One per logical mcp call (all its retry attempts together). */
  onCall?(e: McpCallEvent): void;
  /** A (re)connect to a server — handshake + initialize. */
  onConnect?(e: { server: string; durationMs: number; ok: boolean; error?: string }): void;
  onCircuit?(e: { server: string; from: string; to: string; failures: number }): void;
  /** A fresh tools/list from a server (first connect, or after list_changed / refresh). */
  onToolsListed?(server: string, tools: McpToolDef[]): void;
}

export interface McpCallEvent {
  server: string;
  tool: string;
  /** Transport attempts made (0 when refused by an open circuit). */
  attempts: number;
  durationMs: number;
  /** `tool_error` = the server answered isError:true (a valid response, not a transport failure). */
  outcome: "ok" | "tool_error" | "error" | "refused";
  resultChars?: number;
  error?: string;
}
