/**
 * Which channels are running a turn right now, across processes (shared through memory.db's kv
 * table), so a Stop button anywhere can show whether there is anything to stop — and say what it
 * stopped. One row per process while it runs a turn; a row whose process is gone is ignored (a
 * crash can't leave a channel looking busy forever).
 */
export interface RunningRow {
  channel: string;
  pid: number;
  since: number; // epoch ms
  turnId?: string;
}

export interface RunningStore {
  put(key: string, value: string): void;
  del(key: string): void;
  all(): Array<[string, string]>;
}

export function memoryRunningStore(): RunningStore {
  const m = new Map<string, string>();
  return { put: (k, v) => { m.set(k, v); }, del: (k) => { m.delete(k); }, all: () => [...m.entries()] };
}

export function kvRunningStore(db: { prepare(sql: string): { run(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] } }): RunningStore {
  const put = db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const del = db.prepare("DELETE FROM kv WHERE key = ?");
  const all = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'running:%'");
  return {
    put: (k, v) => { put.run(k, v); },
    del: (k) => { del.run(k); },
    all: () => (all.all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]),
  };
}

export class RunningRegistry {
  readonly #store: RunningStore;
  readonly #channel: string;
  readonly #pid: number;
  readonly #alive: (pid: number) => boolean;

  constructor(opts: { store?: RunningStore; channel: string; pid?: number; alive?: (pid: number) => boolean }) {
    this.#store = opts.store ?? memoryRunningStore();
    this.#channel = opts.channel;
    this.#pid = opts.pid ?? process.pid;
    this.#alive = opts.alive ?? pidAlive;
  }

  get #key(): string {
    return `running:${this.#channel}:${this.#pid}`;
  }

  begin(turnId?: string): void {
    try { this.#store.put(this.#key, JSON.stringify({ channel: this.#channel, pid: this.#pid, since: Date.now(), ...(turnId ? { turnId } : {}) })); } catch { /* display only */ }
  }

  end(): void {
    try { this.#store.del(this.#key); } catch { /* display only */ }
  }

  /** Channels running a turn now, in any live process. */
  list(): RunningRow[] {
    let rows: Array<[string, string]>;
    try { rows = this.#store.all(); } catch { return []; }
    const out: RunningRow[] = [];
    for (const [, v] of rows) {
      try {
        const r = JSON.parse(v) as RunningRow;
        if (typeof r.channel === "string" && Number.isInteger(r.pid) && this.#alive(r.pid)) out.push(r);
      } catch { /* skip */ }
    }
    return out;
  }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The one sentence every channel shows after a Stop. `here` is the channel showing it. */
export function stopNotice(e: { by: string; stopped?: string[]; grantEnded?: boolean }, here: string): string {
  if (e.by !== here) return `⏹ Stopped from ${e.by}. Allow-all is off — Alil asks for approval again.`;
  const what = e.stopped && e.stopped.length > 0 ? `Stopped the running turn (${e.stopped.join(", ")})` : null;
  const grant = e.grantEnded ? "allow-all ended — Alil asks for approval again" : null;
  if (!what && !grant) return "⏹ Nothing was running — nothing to stop.";
  return `⏹ ${[what, grant].filter(Boolean).join("; ")}.`;
}
