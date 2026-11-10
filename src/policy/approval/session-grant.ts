import { randomUUID } from "node:crypto";
import type { ActionContract } from "../../core/types.ts";
import type { Clock } from "../../runtime/types.ts";
import { systemClock } from "../../runtime/types.ts";

/**
 * The operator's 30-minute "allow all" (operator decisions 2026-11-10). One grant, shared by every
 * channel — UI, Telegram, terminal — through a common store (memory.db's kv table), so approving
 * in Telegram stops the prompts in the browser too. Every call it approves is shown in the channel
 * (BoundaryDeps.onAutoApproved), and the operator's Stop button ends it (reliability/stop-switch).
 *
 * It answers only questions Alil would otherwise ask: a `deny` (rule, provenance, credential hook)
 * runs before it and still denies. Even while active it does NOT cover (sessionGrantExclusion):
 *  - high-risk actions and commands (`execute`);
 *  - critical actions — Alil's own source, config, ledger and memory (policy/self-protect.ts);
 *  - anything that can't be undone: editing, overwriting or deleting an existing file, forgetting,
 *    sending (tool `reversible: false`; writing a NEW file is reversible — fs.write refines);
 *  - `fresh` rules — anything that costs money is marked so in policy.yaml, as are lenses and the
 *    uploaded-file exception.
 *
 * Fails closed: a missing, unparsable or implausible stored grant is no grant. Not persisted past
 * its expiry; a restart keeps it only while it is still within its 30 minutes.
 */
export const SESSION_GRANT_MS = 30 * 60_000;

export interface SessionGrantState {
  id: string;
  grantedAt: number; // epoch ms
  expiresAt: number; // epoch ms
  /** Channel that started it ("ui", "telegram", "repl"…). */
  by: string;
}

/** Raw string storage, shared across processes. */
export interface SessionGrantStore {
  load(): string | null;
  save(value: string | null): void;
}

export function memorySessionGrantStore(): SessionGrantStore {
  let v: string | null = null;
  return { load: () => v, save: (x) => { v = x; } };
}

const KV_KEY = "grant:session";

/** The memory.db kv table as a store (same table as heartbeats and lens state). */
export function kvSessionGrantStore(db: { prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown } }): SessionGrantStore {
  const get = db.prepare("SELECT value FROM kv WHERE key = ?");
  const put = db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const del = db.prepare("DELETE FROM kv WHERE key = ?");
  return {
    load: () => (get.get(KV_KEY) as { value: string } | undefined)?.value ?? null,
    save: (v) => { if (v === null) del.run(KV_KEY); else put.run(KV_KEY, v); },
  };
}

export interface SessionGrantOptions {
  store?: SessionGrantStore;
  /** This process's channel, recorded as `by` on a grant it starts. */
  channel: string;
  clock?: Clock;
  ttlMs?: number;
}

export class SessionGrant {
  readonly #store: SessionGrantStore;
  readonly #channel: string;
  readonly #clock: Clock;
  readonly #ttlMs: number;

  constructor(opts: SessionGrantOptions) {
    this.#store = opts.store ?? memorySessionGrantStore();
    this.#channel = opts.channel;
    this.#clock = opts.clock ?? systemClock;
    this.#ttlMs = opts.ttlMs ?? SESSION_GRANT_MS;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  /** The active grant, read fresh from the shared store on every call (another process may have
   * started or revoked it). Null when none, expired, or unreadable. */
  active(): SessionGrantState | null {
    let raw: string | null;
    try { raw = this.#store.load(); } catch { return null; }
    const g = parse(raw);
    if (!g) return null;
    const now = this.#clock.now();
    // Implausible: longer than one grant can last (a forged/edited row), or from the future.
    if (g.expiresAt <= now || g.expiresAt - g.grantedAt > this.#ttlMs || g.grantedAt > now + 60_000) return null;
    return g;
  }

  /** Start (or, while one is active, extend) the grant: 30 minutes from now. */
  start(by: string = this.#channel): SessionGrantState {
    const now = this.#clock.now();
    const cur = this.active();
    const g: SessionGrantState = { id: cur?.id ?? `sg_${randomUUID().slice(0, 8)}`, grantedAt: now, expiresAt: now + this.#ttlMs, by };
    this.#store.save(JSON.stringify(g));
    return g;
  }

  /** End it now, from any channel. Returns the grant that was active, if any. */
  revoke(): SessionGrantState | null {
    const cur = this.active();
    this.#store.save(null);
    return cur;
  }
}

/** Why the session grant can't cover this action (null = it can). */
export function sessionGrantExclusion(action: ActionContract, fresh: boolean): string | null {
  if (action.risk === "critical") return "it changes Alil's own files (source, config, ledger, memory) — always asked";
  if (action.risk === "high" || action.effect === "execute") return "high-risk steps and commands are always asked";
  if (!action.reversible) return "it can't be undone (editing or deleting an existing file, forgetting, sending) — always asked";
  if (fresh) return "this kind of step is always asked fresh (e.g. anything that costs money)";
  return null;
}

function parse(raw: string | null): SessionGrantState | null {
  if (!raw) return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o["id"] !== "string" || typeof o["by"] !== "string") return null;
  if (typeof o["grantedAt"] !== "number" || typeof o["expiresAt"] !== "number") return null;
  if (!Number.isFinite(o["grantedAt"]) || !Number.isFinite(o["expiresAt"])) return null;
  return { id: o["id"], by: o["by"], grantedAt: o["grantedAt"], expiresAt: o["expiresAt"] };
}
