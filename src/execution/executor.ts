import type { ActionContract, ToolResult } from "../core/types.ts";
import type { AnyTool, ToolContext } from "./tools/types.ts";
import { SandboxEscape } from "./sandbox.ts";
import { currentTurn } from "../telemetry/context.ts";
import { isTransientError } from "../reliability/transient.ts";

export interface ToolRetry {
  /** Extra attempts after the first, for a transient failure of an idempotent tool. */
  maxRetries: number;
  baseDelayMs: number;
}
/** 0.5 s, then 1 s (+ jitter): rides out a blip without stalling the turn. */
export const DEFAULT_TOOL_RETRY: ToolRetry = { maxRetries: 2, baseDelayMs: 500 };

/**
 * Runs an allowed action's tool: validates args, enforces idempotency, dispatches to the
 * tool inside the sandbox context. Never decides policy — it only executes actions the
 * boundary has already allowed.
 */
export class Executor {
  readonly #ctx: ToolContext;
  readonly #done = new Map<string, ToolResult>(); // idempotency: actionId → result
  readonly #retry: ToolRetry;

  constructor(ctx: ToolContext, opts: { retry?: ToolRetry } = {}) {
    this.#ctx = ctx;
    this.#retry = opts.retry ?? DEFAULT_TOOL_RETRY;
  }

  /** The tool context (read by the classifier for operator-config-driven `refine`). */
  get context(): ToolContext {
    return this.#ctx;
  }

  async execute(action: ActionContract, tool: AnyTool): Promise<ToolResult> {
    // Idempotency: a repeated action id returns the prior result without re-running.
    const prior = this.#done.get(action.id);
    if (prior) return prior;

    const validated = tool.validate(action.args);
    if (!validated.ok) {
      return this.#record(action.id, {
        actionId: action.id,
        outcome: "error",
        errorKind: "invalid_args",
        summary: `invalid args: ${validated.error}`,
      });
    }

    // Hard Stop: a stopped turn runs nothing, and a running tool is cut off at once (its own work
    // may finish in the background — the shell kills its process group itself; see shell.ts).
    const signal = currentTurn()?.signal;
    if (signal?.aborted) return stopped(action.id, "stopped by the operator — not run");
    // Transient failures (network, timeout, 429/5xx) of a tool that is safe to repeat are retried
    // with backoff before the model sees them (Claude tool-use docs: recover in the harness what
    // the harness can). Anything that writes, sends or executes runs exactly once.
    const retryable = tool.idempotent === true || (tool.effect === "read" && tool.idempotent !== false);
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        const out = await raceStop(tool.run(validated.value, this.#ctx), signal);
        if (out === STOPPED) return stopped(action.id, "stopped by the operator — the tool was cut off before it finished");
        // Harness-injected verification: for a mutating tool that declares `verify`, run an
        // independent read-back and fold it into the observation the model sees. This makes a claim
        // of success structurally downstream of a real check — the model cannot report "done" without
        // the confirming (or failing) observation already in context.
        let summary = out.summary;
        if (tool.verify) {
          try {
            const v = await tool.verify(validated.value, this.#ctx);
            if (v) summary += `\n${v}`;
          } catch (verifyErr) {
            summary += `\nVERIFICATION ERROR: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`;
          }
        }
        return this.#record(action.id, {
          actionId: action.id,
          outcome: "ok",
          summary,
          ...(attempt > 1 ? { attempts: attempt } : {}),
          ...(out.data !== undefined ? { data: out.data } : {}),
          ...(out.provenance !== undefined ? { resultProvenance: out.provenance } : {}),
          ...(out.images !== undefined && out.images.length > 0 ? { resultImages: out.images } : {}),
        });
      } catch (err) {
        if (err instanceof SandboxEscape) return { actionId: action.id, outcome: "error", errorKind: "failed", summary: err.message };
        const transient = isTransientError(err);
        if (transient && retryable && attempt <= this.#retry.maxRetries) {
          const delay = this.#retry.baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * this.#retry.baseDelayMs);
          if (!(await sleepUnlessStopped(delay, signal))) return { ...stopped(action.id, "stopped by the operator while retrying"), attempts: attempt };
          continue;
        }
        // Errors are NOT cached — a transient failure may succeed on a later, deliberate retry.
        return {
          actionId: action.id,
          outcome: "error",
          errorKind: transient ? "transient" : "failed",
          attempts: attempt,
          summary: `tool error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  #record(id: string, result: ToolResult): ToolResult {
    this.#done.set(id, result);
    return result;
  }
}

const STOPPED = Symbol("stopped");

function stopped(actionId: string, summary: string): ToolResult {
  return { actionId, outcome: "error", errorKind: "stopped", summary };
}

function sleepUnlessStopped(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(true); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function raceStop<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T | typeof STOPPED> {
  if (!signal) return p;
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(STOPPED);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then((v) => { signal.removeEventListener("abort", onAbort); resolve(v); }, (e) => { signal.removeEventListener("abort", onAbort); reject(e); });
  });
}
