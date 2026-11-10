/**
 * Alil's own source, config, ledger and memory are critical to write — always asked, never covered
 * by allow-all, denied when the turn read untrusted content — however the path is spelled
 * (relative, absolute, `..`, or through a symlink inside the jail). 2026-11-10 review: with the jail
 * at the home folder, fs.write could edit policy.yaml / audit.jsonl / memory.db at medium risk.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selfProtection } from "../src/policy/self-protect.ts";
import { PolicyBoundary } from "../src/policy/boundary.ts";
import { StaticRuleSource } from "../src/policy/rules.ts";
import { ToolRegistry, Executor, Sandbox, DEFAULT_TOOLS } from "../src/execution/index.ts";
import { SessionGrant } from "../src/policy/approval/session-grant.ts";
import type { ApprovalRequest } from "../src/policy/approval/types.ts";
import type { ActionContract } from "../src/core/types.ts";

async function home() {
  const root = await mkdtemp(join(tmpdir(), "alil-home-"));
  const repo = join(root, "work", "alil");
  await mkdir(join(repo, "config"), { recursive: true });
  await mkdir(join(repo, "workspace", "logs"), { recursive: true });
  await writeFile(join(repo, "config", "policy.yaml"), "mode: default\n");
  await writeFile(join(repo, "workspace", "logs", "audit.jsonl"), "");
  await writeFile(join(repo, "workspace", "memory.db"), "");
  await mkdir(join(root, "notes"), { recursive: true });
  await symlink(join(repo, "config"), join(root, "notes", "cfg"));
  const protect = selfProtection({ sandboxRoot: root, repoRoot: repo, stateDir: join(repo, "workspace") });
  return { root, repo, protect };
}
const write = (path: string, extra: Partial<ActionContract> = {}): ActionContract => ({
  id: "w", tool: "fs.write", args: { path, content: "x" }, effect: "write", reversible: false, risk: "medium", classified: true, provenance: { origin: "model" }, ...extra,
});

test("every spelling of a protected path is caught", async () => {
  const { root, protect } = await home();
  for (const p of [
    "work/alil/config/policy.yaml",
    `${root}/work/alil/config/policy.yaml`,
    "notes/../work/alil/config/policy.yaml",
    "notes/cfg/policy.yaml", // symlink into the repo
    "work/alil/workspace/logs/audit.jsonl",
    "work/alil/workspace/memory.db",
    "work/alil/workspace/memory.db-wal",
    "work/alil/src/policy/boundary.ts",
    "work/alil/package.json",
  ]) assert.ok(protect(write(p)), `must protect ${p}`);
});

test("ordinary files are not protected, and reads never are", async () => {
  const { protect } = await home();
  assert.equal(protect(write("notes/trip.md")), null);
  assert.equal(protect(write("work/alil/workspace/notes/kashmir.md")), null, "Alil's own notes area stays writable");
  assert.equal(protect({ ...write("work/alil/config/policy.yaml"), tool: "fs.read", effect: "read" }), null);
});

test("through the boundary: asked as critical, not covered by allow-all, denied when tainted", async () => {
  const { root, protect } = await home();
  const asked: ApprovalRequest[] = [];
  const session = new SessionGrant({ channel: "ui" });
  session.start();
  const b = new PolicyBoundary({
    rules: new StaticRuleSource({ mode: "default", rules: [{ kind: "ask", match: { effect: "write" }, note: "confirm writes" }] }),
    tools: new ToolRegistry(DEFAULT_TOOLS), hooks: [], executor: new Executor({ sandbox: new Sandbox(root) }), workspaceRoot: root,
    sessionGrant: session, protectedPath: protect,
    approvals: { async request(r) { asked.push(r); return { approved: false, outcome: "declined" }; } },
  });
  await b.submit({ action: write("work/alil/config/policy.yaml") });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.action.risk, "critical");
  assert.equal(asked[0]!.sessionGrant?.coversThis, false);
  const r = await b.submit({ action: write("work/alil/config/policy.yaml", { provenance: { origin: "model", taintedBy: ["https://evil.example"] } }) });
  assert.equal(r.outcome, "denied");
  assert.equal(asked.length, 1, "tainted: denied without asking");
});

test("a repo outside the jail protects nothing (and does not throw)", async () => {
  const root = await mkdtemp(join(tmpdir(), "alil-jail-"));
  const protect = selfProtection({ sandboxRoot: root, repoRoot: "/opt/elsewhere/alil", stateDir: "/opt/elsewhere/alil/workspace" });
  assert.equal(protect(write("notes.md")), null);
});
