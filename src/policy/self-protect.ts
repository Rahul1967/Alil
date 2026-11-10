import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { ActionContract } from "../core/types.ts";

/**
 * Alil's own files are not ordinary workspace files: its source, its policy and MCP config, its
 * audit ledger and its memory database decide what Alil may do and record what it did. A write to
 * any of them is raised to `critical` (BoundaryDeps.protectedPath): always asked, never covered by
 * allow-all or a grant, and denied outright in a turn that read untrusted content.
 *
 * Checked on the RESOLVED real path — the same object the tool would touch — so `../`, absolute
 * paths and symlinks inside the jail can't route around it (a glob rule in policy.yaml could be).
 * Reads are not restricted here (the credential hook and deny rules cover secrets).
 */
export interface SelfProtectionOptions {
  /** The file jail (ALIL_SANDBOX_ROOT); relative path args resolve against it. */
  sandboxRoot: string;
  /** Alil's repository (source, config, scripts). */
  repoRoot: string;
  /** Alil's state dir (ledger, memory.db, .alil, persona, lenses). */
  stateDir: string;
}

const PATH_KEYS = ["path", "cwd", "file", "src", "dest", "from", "to"];

const REPO_PROTECTED = ["src", "config", "scripts", "ui", "test", "evals", ".git", "package.json", "package-lock.json", "tsconfig.json", "node_modules"];
const STATE_PROTECTED = ["logs", ".alil", "memory.db", "memory.db-wal", "memory.db-shm", "memory.db-journal", "SOUL.md", "LENSES"];

export function selfProtection(opts: SelfProtectionOptions): (action: ActionContract) => string | null {
  const root = real(resolve(opts.sandboxRoot));
  const repo = real(resolve(opts.repoRoot));
  const state = real(resolve(opts.stateDir));
  const protectedPaths = [
    ...REPO_PROTECTED.map((p) => ({ abs: join(repo, p), what: "Alil's own source/config" })),
    ...STATE_PROTECTED.map((p) => ({ abs: join(state, p), what: p === "logs" ? "Alil's audit ledger and logs" : p.startsWith("memory.db") ? "Alil's memory database" : "Alil's own state" })),
  ];
  return (action: ActionContract): string | null => {
    if (action.effect === "read") return null;
    for (const key of PATH_KEYS) {
      const v = action.args[key];
      if (typeof v !== "string" || v.length === 0) continue;
      const target = realTarget(resolve(root, v));
      for (const p of protectedPaths) {
        if (target === p.abs || target.startsWith(p.abs + sep) || (p.abs.endsWith(".db") && target.startsWith(p.abs + "-"))) {
          return `${p.what} (${v}) — a change here alters what Alil may do or what it recorded`;
        }
      }
    }
    return null;
  };
}

/** realpath of the nearest existing ancestor, plus the not-yet-existing remainder. */
function realTarget(p: string): string {
  let cur = p;
  const rest: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    rest.unshift(basename(cur));
    cur = parent;
  }
  return join(real(cur), ...rest);
}

function real(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}
