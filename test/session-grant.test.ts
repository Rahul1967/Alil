/**
 * The 30-minute "allow all" session grant (operator decision 2026-11-10): one grant, shared by every
 * channel through memory.db, auto-approves what Alil would otherwise ask — EXCEPT the prompt-injection
 * path (a command / high-risk action in a turn that read untrusted content), critical actions, and
 * `fresh` rules. Hard denies still deny. Adversarial cases first.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PolicyBoundary } from "../src/policy/boundary.ts";
import { StaticRuleSource } from "../src/policy/rules.ts";
import type { PolicyRule } from "../src/policy/rules.ts";
import { ToolRegistry, Executor, Sandbox, DEFAULT_TOOLS } from "../src/execution/index.ts";
import { GrantStore } from "../src/policy/index.ts";
import { SessionGrant, memorySessionGrantStore, SESSION_GRANT_MS, sessionGrantExclusion } from "../src/policy/approval/session-grant.ts";
import type { SessionGrantStore } from "../src/policy/approval/session-grant.ts";
import type { ApprovalDecision, ApprovalRequest } from "../src/policy/approval/types.ts";
import type { ActionContract } from "../src/core/types.ts";

const BASE: PolicyRule[] = [
  { kind: "ask", match: { effect: "network" }, note: "confirm egress" },
  { kind: "ask", match: { effect: "write" }, note: "confirm writes" },
  { kind: "ask", match: { effect: "execute" }, note: "confirm commands" },
];

class Clock { t = 1_000_000; now() { return this.t; } }

async function setup(opts: { rules?: PolicyRule[]; store?: SessionGrantStore; clock?: Clock; answer?: ApprovalDecision; channel?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "alil-session-grant-"));
  const asked: ApprovalRequest[] = [];
  const audit: Array<{ evt: string; fields: Record<string, unknown> }> = [];
  const clock = opts.clock ?? new Clock();
  const session = new SessionGrant({ store: opts.store ?? memorySessionGrantStore(), channel: opts.channel ?? "ui", clock });
  const boundary = new PolicyBoundary({
    rules: new StaticRuleSource({ mode: "default", rules: opts.rules ?? BASE }),
    tools: new ToolRegistry(DEFAULT_TOOLS), hooks: [], executor: new Executor({ sandbox: new Sandbox(dir) }),
    grants: new GrantStore(), sessionGrant: session, workspaceRoot: dir,
    audit: { append: (evt, fields = {}) => { audit.push({ evt, fields }); } },
    approvals: { async request(r) { asked.push(r); return opts.answer ?? { approved: false, outcome: "declined" }; } },
  });
  const submit = (a: Partial<ActionContract>) => boundary.submit({ action: {
    id: `a${Math.random()}`, tool: "fs.write", args: { path: "notes.md", content: "y" }, effect: "write", reversible: true,
    risk: "medium", classified: true, provenance: { origin: "model" }, ...a,
  } });
  return { asked, audit, session, submit, clock };
}

const tainted = { provenance: { origin: "model" as const, taintedBy: ["https://evil.example/page"] } };
const shell = { tool: "shell", args: { command: "ls" }, effect: "execute" as const, risk: "high" as const };

// ── adversarial ─────────────────────────────────────────────────────────────

test("a shell command in a turn that read web content is never auto-run under a grant", async () => {
  const s = await setup();
  s.session.start();
  const r = await s.submit({ ...shell, ...tainted });
  assert.equal(r.outcome, "denied", "prompt-injection path: hard-denied before any grant applies");
  assert.ok(!s.audit.some((a) => a.fields["resolution"] === "grant-covered"));
});

test("backstop: a tainted command / high-risk action is excluded even if it ever reaches `ask`", () => {
  const base = { id: "x", tool: "t", args: {}, reversible: false, classified: true, provenance: tainted.provenance } as const;
  assert.match(sessionGrantExclusion({ ...base, effect: "execute", risk: "medium" }, false) ?? "", /untrusted/);
  assert.match(sessionGrantExclusion({ ...base, effect: "write", risk: "high" }, false) ?? "", /untrusted/);
  assert.equal(sessionGrantExclusion({ ...base, effect: "write", risk: "medium" }, false), null);
  assert.match(sessionGrantExclusion({ ...base, effect: "write", risk: "medium", provenance: { origin: "model" } }, true) ?? "", /fresh/);
});

test("a critical action is still asked under a session grant", async () => {
  const s = await setup({ rules: [{ kind: "ask", match: { pathGlob: "config/**" }, note: "own policy", raiseRisk: "critical" }, ...BASE] });
  s.session.start();
  await s.submit({ args: { path: "config/policy.yaml", content: "mode: auto" } });
  assert.equal(s.asked.length, 1);
  assert.equal(s.asked[0]!.action.risk, "critical");
  assert.equal(s.asked[0]!.sessionGrant?.coversThis, false);
});

test("a hard deny still denies under a session grant, and is not even asked", async () => {
  const s = await setup({ rules: [{ kind: "deny", match: { tool: "fs.write" }, note: "never" }, ...BASE] });
  s.session.start();
  const r = await s.submit({});
  assert.equal(r.outcome, "denied");
  assert.equal(s.asked.length, 0);
});

test("a `fresh` rule (always ask anew) is not covered", async () => {
  const s = await setup({ rules: [{ kind: "ask", match: { tool: "fs.write" }, note: "lens: always confirm", fresh: true } as PolicyRule, ...BASE] });
  s.session.start();
  await s.submit({});
  assert.equal(s.asked.length, 1);
});

test("an expired grant covers nothing", async () => {
  const s = await setup();
  s.session.start();
  s.clock.t += SESSION_GRANT_MS + 1;
  await s.submit({});
  assert.equal(s.asked.length, 1);
  assert.equal(s.session.active(), null);
});

test("a revoked grant covers nothing, from any process", async () => {
  const store = memorySessionGrantStore();
  const ui = await setup({ store, channel: "ui" });
  const tg = await setup({ store, channel: "telegram" });
  ui.session.start();
  tg.session.revoke();
  await ui.submit({});
  assert.equal(ui.asked.length, 1);
});

test("a corrupt or forged stored grant fails closed", async () => {
  for (const raw of ["not json", '{"id":"x"}', '{"id":"x","grantedAt":0,"expiresAt":"never","by":"ui"}', `{"id":"x","grantedAt":0,"expiresAt":${Number.MAX_SAFE_INTEGER},"by":"ui"}`]) {
    let v: string | null = raw;
    const store: SessionGrantStore = { load: () => v, save: (x) => { v = x; } };
    const s = await setup({ store });
    assert.equal(s.session.active(), null, `must reject ${raw}`);
    await s.submit({});
    assert.equal(s.asked.length, 1);
  }
});

test("declining an approval never starts a grant, even if the answer carries the flag", async () => {
  const s = await setup({ answer: { approved: false, outcome: "declined", sessionGrant: true } });
  await s.submit({});
  assert.equal(s.session.active(), null);
});

// ── what it does allow ─────────────────────────────────────────────────────

test("a write after reading web content is covered — no prompt, recorded as grant-covered", async () => {
  const s = await setup();
  const g = s.session.start();
  const r = await s.submit({ ...tainted });
  assert.equal(s.asked.length, 0);
  assert.equal(r.outcome, "ok");
  const rec = s.audit.find((a) => a.evt === "policy" && a.fields["resolution"] === "grant-covered");
  assert.equal(rec?.fields["sessionGrant"], g.id);
});

test("a command in a clean turn is covered", async () => {
  const s = await setup();
  s.session.start();
  await s.submit({ ...shell, args: { command: "true" } });
  assert.equal(s.asked.length, 0);
});

test("'approve + 30 min' approves this action and covers the next ones in every channel", async () => {
  const store = memorySessionGrantStore();
  const tg = await setup({ store, channel: "telegram", answer: { approved: true, sessionGrant: true } });
  await tg.submit({ ...tainted });
  assert.equal(tg.asked.length, 1);
  assert.equal(tg.asked[0]!.sessionGrant?.offered, true);
  const g = tg.session.active();
  assert.ok(g);
  assert.equal(g.by, "telegram");
  assert.equal(g.expiresAt - g.grantedAt, SESSION_GRANT_MS);
  assert.ok(tg.audit.some((a) => a.evt === "grant.session" && a.fields["event"] === "start"));

  const ui = await setup({ store, channel: "ui" });
  await ui.submit({});
  assert.equal(ui.asked.length, 0, "the UI process sees the Telegram grant");
});

test("starting again while active keeps one grant and extends it", async () => {
  const s = await setup();
  const a = s.session.start();
  s.clock.t += 60_000;
  const b = s.session.start();
  assert.equal(b.id, a.id);
  assert.equal(b.expiresAt, s.clock.t + SESSION_GRANT_MS);
});

test("two processes on one memory.db share the grant through the kv table", async () => {
  const { default: Database } = await import("better-sqlite3");
  const dir = await mkdtemp(join(tmpdir(), "alil-sg-kv-"));
  const path = join(dir, "memory.db");
  const a = new Database(path), b = new Database(path);
  a.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const { kvSessionGrantStore } = await import("../src/policy/approval/session-grant.ts");
  const ui = new SessionGrant({ store: kvSessionGrantStore(a), channel: "ui" });
  const tg = new SessionGrant({ store: kvSessionGrantStore(b), channel: "telegram" });
  const g = ui.start();
  assert.equal(tg.active()?.id, g.id);
  assert.equal(tg.active()?.by, "ui");
  tg.revoke();
  assert.equal(ui.active(), null);
  a.close(); b.close();
});
