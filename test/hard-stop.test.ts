/**
 * Hard Stop (operator decision 2026-11-10): one button, in any channel, immediately stops what Alil
 * is doing — the running and queued turns, a pending approval, a running tool (a shell command's
 * whole process group is killed) — and ends allow-all. Shared across processes through memory.db.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StopSwitch, memoryStopStore } from "../src/reliability/stop-switch.ts";
import { PolicyBoundary } from "../src/policy/boundary.ts";
import { StaticRuleSource } from "../src/policy/rules.ts";
import { ToolRegistry, Executor, Sandbox, DEFAULT_TOOLS } from "../src/execution/index.ts";
import { withTurn } from "../src/telemetry/context.ts";
import type { ToolImpl } from "../src/execution/tools/types.ts";

test("a stop aborts turns enqueued before it, not turns enqueued after", () => {
  const sw = new StopSwitch({ store: memoryStopStore() });
  const before = sw.signal();
  sw.stop("ui");
  const after = sw.signal();
  assert.equal(before.aborted, true);
  assert.equal(after.aborted, false);
});

test("a stop in one process reaches another on the same store", () => {
  const store = memoryStopStore();
  const tg = new StopSwitch({ store });
  const ui = new StopSwitch({ store });
  const running = ui.signal();
  tg.stop("telegram");
  assert.equal(running.aborted, false, "not until the other process polls");
  assert.equal(ui.poll(), true);
  assert.equal(running.aborted, true);
  assert.equal(ui.poll(), false, "the same stop is acted on once");
});

test("a stale stop from before this process started is ignored", () => {
  const store = memoryStopStore();
  store.save(JSON.stringify({ at: Date.now() - 60_000, by: "ui" }));
  const sw = new StopSwitch({ store });
  const s = sw.signal();
  assert.equal(sw.poll(), false);
  assert.equal(s.aborted, false);
});

async function boundaryWith(tools: ToolImpl[], approvals?: ConstructorParameters<typeof PolicyBoundary>[0]["approvals"]) {
  const dir = await mkdtemp(join(tmpdir(), "alil-stop-"));
  return new PolicyBoundary({
    rules: new StaticRuleSource({ mode: "default", rules: [{ kind: "ask", match: { effect: "write" }, note: "confirm" }, { kind: "ask", match: { effect: "execute" }, note: "confirm" }] }),
    tools: new ToolRegistry(tools), hooks: [], executor: new Executor({ sandbox: new Sandbox(dir) }), workspaceRoot: dir,
    ...(approvals ? { approvals } : {}),
  });
}

test("stopping while an approval is pending: not run, and the channel is told to drop the prompt", async () => {
  const ctl = new AbortController();
  let channelSawAbort = false;
  const b = await boundaryWith(DEFAULT_TOOLS, {
    request: (r) => new Promise(() => { r.signal?.addEventListener("abort", () => { channelSawAbort = true; }); }), // never answers
  });
  const p = withTurn({ turnId: "t1", signal: ctl.signal }, () => b.submit({ action: { id: "w", tool: "fs.write", args: { path: "a.md", content: "x" }, effect: "write", reversible: true, risk: "medium", classified: true, provenance: { origin: "model" } } }));
  setTimeout(() => ctl.abort(), 20);
  const r = await p;
  assert.equal(r.outcome, "denied");
  assert.match(r.summary, /stopped/);
  assert.equal(channelSawAbort, true);
});

test("stopping during a running tool returns at once, without waiting for the tool", async () => {
  const slow: ToolImpl<Record<string, never>> = {
    name: "slow.read", description: "", parameters: { type: "object", properties: {} }, effect: "read", risk: "low", reversible: true,
    validate: () => ({ ok: true, value: {} }),
    run: () => new Promise((r) => setTimeout(() => r({ summary: "done" }), 5_000)),
  };
  const b = await boundaryWith([slow as ToolImpl]);
  const ctl = new AbortController();
  const t0 = Date.now();
  const p = withTurn({ turnId: "t2", signal: ctl.signal }, () => b.submit({ action: { id: "s", tool: "slow.read", args: {}, effect: "read", reversible: true, risk: "low", classified: true, provenance: { origin: "model" } } }));
  setTimeout(() => ctl.abort(), 20);
  const r = await p;
  assert.ok(Date.now() - t0 < 1_000, "returned promptly");
  assert.equal(r.outcome, "error");
  assert.match(r.summary, /stopped/);
});

test("a stopped turn runs nothing more: an action submitted after the stop is not executed", async () => {
  const ran: string[] = [];
  const t: ToolImpl<Record<string, never>> = {
    name: "probe.read", description: "", parameters: { type: "object", properties: {} }, effect: "read", risk: "low", reversible: true,
    validate: () => ({ ok: true, value: {} }), run: async () => { ran.push("x"); return { summary: "ok" }; },
  };
  const b = await boundaryWith([t as ToolImpl]);
  const ctl = new AbortController();
  ctl.abort();
  const r = await withTurn({ turnId: "t3", signal: ctl.signal }, () => b.submit({ action: { id: "p", tool: "probe.read", args: {}, effect: "read", reversible: true, risk: "low", classified: true, provenance: { origin: "model" } } }));
  assert.equal(r.outcome, "denied");
  assert.deepEqual(ran, []);
});

test("shell: a stop kills the command's whole process group", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alil-stop-sh-"));
  const shell = DEFAULT_TOOLS.find((t) => t.name === "shell")!;
  const ctl = new AbortController();
  const marker = join(dir, "child-survived");
  const t0 = Date.now();
  // A child that would write a marker after 1.5 s, if it outlived the stop.
  const p = withTurn({ turnId: "t4", signal: ctl.signal }, () =>
    shell.run({ command: `(sleep 1.5; touch ${marker}) & sleep 30` } as never, { sandbox: new Sandbox(dir) } as never).catch((e: Error) => ({ summary: e.message })));
  setTimeout(() => ctl.abort(), 200);
  const r = await p;
  assert.ok(Date.now() - t0 < 3_000, "shell returned promptly");
  assert.match(String(r.summary), /stopped|killed|signal/i);
  await new Promise((res) => setTimeout(res, 2_000));
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(marker), false, "the background child was killed too");
});
