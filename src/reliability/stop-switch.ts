/**
 * Hard Stop (operator decision 2026-11-10): one switch that immediately stops what Alil is doing,
 * pressed from any channel. Each turn captures `signal()` when it is enqueued; `stop()` aborts every
 * signal handed out so far (the running turn and any queued behind it) and starts a fresh epoch,
 * so a turn sent AFTER the stop runs normally.
 *
 * Cross-process: the stop is also written to a shared store (memory.db's kv table). Every process
 * `poll()`s it (about once a second) and acts on a stop newer than the last one it saw. A stop
 * recorded before this process started is ignored — a restart never inherits an old stop.
 *
 * What a stop reaches is up to the code that holds the signal: the agent loop (model calls and
 * backoff), the policy boundary (pending approvals, nothing new executes), the executor (a running
 * tool is cut off), and the shell (its whole process group is killed).
 */
export interface StopStore {
  load(): string | null;
  save(value: string): void;
}

export interface StopRecord {
  at: number;
  by: string;
}

export function memoryStopStore(): StopStore {
  let v: string | null = null;
  return { load: () => v, save: (x) => { v = x; } };
}

const KV_KEY = "stop:requested";

export function kvStopStore(db: { prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown } }): StopStore {
  const get = db.prepare("SELECT value FROM kv WHERE key = ?");
  const put = db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  return {
    load: () => (get.get(KV_KEY) as { value: string } | undefined)?.value ?? null,
    save: (v) => { put.run(KV_KEY, v); },
  };
}

export class StopSwitch {
  readonly #store: StopStore;
  #epoch = new AbortController();
  /** The newest stop already acted on (or the process start time). */
  #seenAt: number;

  constructor(opts: { store?: StopStore; now?: () => number } = {}) {
    this.#store = opts.store ?? memoryStopStore();
    this.#seenAt = (opts.now ?? Date.now)();
  }

  /** The signal for a turn being enqueued now. Aborted by the next stop, from any process. */
  signal(): AbortSignal {
    return this.#epoch.signal;
  }

  /** Stop now: abort every turn of this process and tell the other processes. */
  stop(by: string): StopRecord {
    const rec: StopRecord = { at: Math.max(Date.now(), this.#seenAt + 1), by };
    try { this.#store.save(JSON.stringify(rec)); } catch { /* the local stop below still happens */ }
    this.#seenAt = rec.at;
    this.#abortEpoch(by);
    return rec;
  }

  /** Act on a stop pressed in another process. True when a new stop was found (and applied). */
  poll(): boolean {
    let rec: StopRecord | null = null;
    try { rec = parse(this.#store.load()); } catch { return false; }
    if (!rec || rec.at <= this.#seenAt) return false;
    this.#seenAt = rec.at;
    this.#abortEpoch(rec.by);
    return true;
  }

  #abortEpoch(by: string): void {
    const old = this.#epoch;
    this.#epoch = new AbortController();
    old.abort(new StoppedError(by));
  }
}

/** The abort reason a stop carries. */
export class StoppedError extends Error {
  readonly by: string;
  constructor(by: string) {
    super(`stopped by the operator (${by})`);
    this.name = "StoppedError";
    this.by = by;
  }
}

function parse(raw: string | null): StopRecord | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return typeof o["at"] === "number" && Number.isFinite(o["at"]) && typeof o["by"] === "string" ? { at: o["at"], by: o["by"] } : null;
  } catch {
    return null;
  }
}
