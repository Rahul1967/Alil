/**
 * The approval request says whether a standing grant can cover the action, and if not, why — so a
 * channel never offers a "grant" that the boundary will silently drop (2026-11-03: six presses of
 * [g] on tainted web searches, none minted).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PolicyBoundary } from "../src/policy/boundary.ts";
import { StaticRuleSource } from "../src/policy/rules.ts";
import { ToolRegistry, Executor, Sandbox, DEFAULT_TOOLS } from "../src/execution/index.ts";
import { GrantStore } from "../src/policy/index.ts";
import type { ApprovalRequest } from "../src/policy/approval/types.ts";
import type { ActionContract } from "../src/core/types.ts";

async function ask(action: Partial<ActionContract>, tools = new ToolRegistry()) {
  const dir = await mkdtemp(join(tmpdir(), "alil-grant-"));
  const seen: ApprovalRequest[] = [];
  const boundary = new PolicyBoundary({
    rules: new StaticRuleSource({ mode: "default", rules: [{ kind: "ask", match: { effect: "network" }, note: "confirm egress" }, { kind: "ask", match: { effect: "write" }, note: "confirm writes" }, { kind: "ask", match: { effect: "execute" }, note: "confirm commands" }] }),
    tools, hooks: [], executor: new Executor({ sandbox: new Sandbox(dir) }), grants: new GrantStore(), workspaceRoot: dir,
    approvals: { async request(r) { seen.push(r); return { approved: false, outcome: "declined" }; } },
  });
  await boundary.submit({ action: { id: "a", tool: "fs.write", args: { path: "x.md", content: "y" }, effect: "write", reversible: true, risk: "medium", classified: true, provenance: { origin: "model" }, ...action } });
  return seen[0]!;
}

test("a clean, low-risk action can be granted", async () => {
  const r = await ask({});
  assert.equal(r.grantable, true);
  assert.equal(r.notGrantableBecause, undefined);
});

test("a tainted action cannot, and the request says why", async () => {
  const r = await ask({ provenance: { origin: "model", taintedBy: ["search:meghalaya"] } });
  assert.equal(r.grantable, false);
  assert.match(r.notGrantableBecause ?? "", /untrusted|web/);
});

test("a high-risk action cannot, and says why", async () => {
  const r = await ask({ tool: "shell", args: { command: "ls" } }, new ToolRegistry(DEFAULT_TOOLS));
  assert.equal(r.action.risk, "high");
  assert.equal(r.grantable, false);
  assert.match(r.notGrantableBecause ?? "", /high-risk|every time/);
});
