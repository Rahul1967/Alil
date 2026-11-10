import { randomUUID } from "node:crypto";
import type { ActionSink, ProposedAction } from "../runtime/types.ts";
import type { ActionContract, ToolResult } from "../core/types.ts";
import type { RuleSource } from "./rules.ts";
import type { GuardHook } from "./hooks/types.ts";
import { classify } from "./classifier.ts";
import { evaluate } from "./engine.ts";
import { escalateForProvenance, isTainted } from "./provenance-check.ts";
import { ask } from "./verdict.ts";
import { applyRiskRaises } from "./rules.ts";
import type { ToolRegistry } from "../execution/tools/registry.ts";
import type { Executor } from "../execution/executor.ts";
import type { ApprovalPort } from "./approval/types.ts";
import type { GrantStore } from "./approval/grants.ts";
import type { SessionGrant } from "./approval/session-grant.ts";
import { sessionGrantExclusion } from "./approval/session-grant.ts";
import { captureBinding, verifyBinding } from "./approval/binding.ts";
import { currentTurn } from "../telemetry/context.ts";

/**
 * Where the boundary records its decisions. Structurally satisfied by the gateway's AuditLedger
 * (`append`), so the ledger can be passed straight in. Absent ⇒ decisions are not logged.
 */
export interface AuditSink {
  append(evt: string, fields?: Record<string, unknown>): unknown;
}

export interface BoundaryDeps {
  rules: RuleSource;
  tools: ToolRegistry;
  hooks: GuardHook[];
  executor: Executor;
  /** Optional. Absent ⇒ `ask` fails closed (deny). Present ⇒ HITL flow runs. */
  approvals?: ApprovalPort;
  /** Optional. Present with `approvals` ⇒ grants can cover an `ask` without re-prompting. */
  grants?: GrantStore;
  /** Optional. The operator's shared 30-minute "allow all" (session-grant.ts). Covers an `ask`
   * unless sessionGrantExclusion says otherwise; never turns a deny into anything else. */
  sessionGrant?: SessionGrant;
  /** Optional. Records every policy decision (allow/ask/deny), its source, and how it resolved. */
  audit?: AuditSink;
  /**
   * Optional workspace root. When set, approval bindings hash the target file's content so a
   * file changed between approval and execution is caught as drift (TOCTOU). Absent ⇒ file-
   * content binding is skipped; args + cwd binding still apply.
   */
  workspaceRoot?: string;
  /** Optional: the active lens id, recorded on every decision (attribution — never a policy input). */
  lensId?: () => string | null;
  /** Optional: the current turn's id, recorded on every decision so the ledger joins to the
   * timeline and telemetry. Attribution only — never part of a binding or a policy input. */
  turnId?: () => string | undefined;
  /** Optional: verifies that a taint source is a file the operator uploaded (see provenance-check). */
  operatorUpload?: (source: string) => boolean;
  /** Optional: called for every action the session grant approved without asking, so the channel
   * can show it — allow-all is never silent. Must not throw (errors are swallowed). */
  onAutoApproved?: (e: { action: ActionContract; grantId: string; by: string }) => void;
  /** Optional: why this action touches Alil's own protected files (policy/self-protect.ts), else
   * null. A match raises the action to `critical`: always asked, never grant-covered, and denied
   * outright when the turn read untrusted content. */
  protectedPath?: (action: ActionContract) => string | null;
}

/**
 * The policy boundary — the single enforcement point. Implements ActionSink so the brain
 * plugs in unchanged. Flow: classify → provenance-escalate → six-stage pipeline → act.
 * On `ask`: check grants → request approval → bind (TOCTOU) → execute.
 */
export class PolicyBoundary implements ActionSink {
  readonly #deps: BoundaryDeps;
  #seq = 0;
  // Approval ids must be unique across restarts: a client that outlives the server (an open browser
  // tab) remembers ids it has shown, and a recycled `apr_1` would be silently skipped.
  readonly #nonce = randomUUID().slice(0, 8);

  constructor(deps: BoundaryDeps) {
    this.#deps = deps;
  }

  async submit(proposed: ProposedAction): Promise<ToolResult> {
    const { tools, hooks } = this.#deps;
    const config = await this.#deps.rules.load();

    // 1. Classify (unknown tool ⇒ forced ask), then apply rule-driven risk raises (raise-only).
    // 0. A stopped turn starts nothing new.
    const stopped = turnSignal();
    if (stopped?.aborted) {
      this.#record(proposed.action, "deny", "operator", "stopped", "denied:stopped", { by: "operator" });
      return denied(proposed.action.id, "stopped by the operator — not run");
    }

    const classified = classify(proposed.action, tools, this.#deps.executor.context);
    const unknown = classified.unknown;
    let action = applyRiskRaises(classified.action, config.rules);
    // Alil's own source/config/ledger/memory: critical, whatever rules say (raise-only).
    let protectedWhy: string | null = null;
    try { protectedWhy = this.#deps.protectedPath?.(action) ?? null; } catch { protectedWhy = "could not check whether the path is protected"; }
    if (protectedWhy) action = { ...action, risk: "critical" };

    // 2. Pipeline verdict, then 3. provenance escalation.
    let base = unknown ? ask("classifier", `unknown tool "${action.tool}"`) : evaluate(action, config, hooks);
    // A protected path is never allowed outright (e.g. a write the mode would permit).
    if (protectedWhy && base.decision === "allow" && action.effect !== "read") base = ask("self-protection", protectedWhy);
    const verdict = escalateForProvenance(base, action, this.#deps.operatorUpload ? { operatorUpload: this.#deps.operatorUpload } : {});

    // 4. Act.
    if (verdict.decision === "allow") {
      this.#record(action, "allow", verdict.decidedBy, verdict.reason, "executed");
      return this.#execute(action);
    }

    if (verdict.decision === "deny") {
      this.#record(action, "deny", verdict.decidedBy, verdict.reason, "denied");
      return denied(action.id, `denied [${verdict.decidedBy}]: ${verdict.reason}`);
    }

    // ask / defer → HITL.
    return this.#requestAndAct(action, verdict.decision, verdict.decidedBy, verdict.reason, verdict.fresh === true);
  }

  async #requestAndAct(action: ActionContract, decision: string, decidedBy: string, reason: string, fresh = false): Promise<ToolResult> {
    const { approvals, grants, sessionGrant } = this.#deps;

    // Don't spend an approval on an action that can't run: arguments the tool would reject are an
    // error now, before the operator is asked (the executor still re-validates after approval).
    const tool = this.#deps.tools.get(action.tool);
    let advice: string | null = null;
    if (tool) {
      const v = tool.validate(action.args);
      if (v.ok && tool.advise) {
        try { advice = tool.advise(v.value, this.#deps.executor.context); } catch { advice = null; } // advisory only
      }
      if (!v.ok) {
        this.#record(action, decision, decidedBy, reason, "rejected:invalid-args", { error: v.error });
        return { actionId: action.id, outcome: "error", summary: `invalid args: ${v.error}` };
      }
    }

    // Fail-closed: no approval channel ⇒ deny.
    if (!approvals) {
      this.#record(action, decision, decidedBy, reason, "denied:no-approval-channel");
      return denied(action.id, `approval required [${decidedBy}]: ${reason} (HITL not wired yet)`);
    }

    // A standing grant can cover this without prompting — but NOT for execute-effect or
    // high/critical-risk actions. Those (e.g. shell/rm) must be approved fresh every time; a
    // broad grant must never silently auto-approve a destructive command.
    // A `fresh` rule (e.g. a lens overlay) also opts out of grants: always ask anew. So does a
    // tainted action — provenance escalated it so a human sees it, and a grant must not hide it.
    const grantable = !fresh && !isTainted(action) && action.effect !== "execute" && action.risk !== "high" && action.risk !== "critical";
    if (grants && grantable) {
      const g = grants.match(action);
      if (g) {
        grants.consume(g.id);
        this.#record(action, decision, decidedBy, reason, "grant-covered", { grantId: g.id });
        return this.#execute(action);
      }
    }
    const sessionWhyNot = sessionGrantExclusion(action, fresh);
    if (sessionGrant && sessionWhyNot === null) {
      const sg = sessionGrant.active();
      if (sg) {
        this.#record(action, decision, decidedBy, reason, "grant-covered", { sessionGrant: sg.id, grantBy: sg.by });
        try { this.#deps.onAutoApproved?.({ action, grantId: sg.id, by: sg.by }); } catch { /* display only */ }
        return this.#execute(action);
      }
    }

    // Prompt the operator. The binding freezes the action for a post-approval drift check.
    const binding = captureBinding(action, this.#deps.workspaceRoot);
    let approvalDecision;
    const waitStart = Date.now();
    const signal = turnSignal();
    try {
      const whyNot = notGrantableReason(action, fresh);
      approvalDecision = await untilStopped(signal, approvals.request({
        id: `apr_${this.#nonce}_${++this.#seq}`,
        action,
        binding,
        presentedRisk: action.risk,
        reason,
        ...(advice ? { advice } : {}),
        grantable: grants !== undefined && whyNot === null,
        ...(whyNot ? { notGrantableBecause: whyNot } : {}),
        ...(sessionGrant ? { sessionGrant: { offered: true, coversThis: sessionWhyNot === null, ...(sessionWhyNot ? { because: sessionWhyNot } : {}) } } : {}),
        ...(signal ? { signal } : {}),
      }));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const approvalWaitMs = Date.now() - waitStart;
      this.#record(action, decision, decidedBy, reason, "denied:approval-error", { by: "harness", error: detail, approvalWaitMs });
      return { ...denied(action.id, `approval error (fail-closed): ${detail}`), approvalWaitMs };
    }
    const approvalWaitMs = Date.now() - waitStart;
    if (approvalDecision === STOPPED) {
      this.#record(action, decision, decidedBy, reason, "denied:stopped", { by: "operator", approvalWaitMs });
      return { ...denied(action.id, "stopped by the operator — not run"), approvalWaitMs };
    }

    if (!approvalDecision.approved) {
      const { resolution, by, summary } = notApproved(approvalDecision);
      this.#record(action, decision, decidedBy, reason, resolution, {
        by,
        approvalWaitMs,
        ...(approvalDecision.reason ? { detail: approvalDecision.reason.slice(0, 200) } : {}),
      });
      return { ...denied(action.id, summary), approvalWaitMs };
    }

    // Don't mint a standing grant for non-grantable actions (execute / high-risk) — it would
    // never be honored anyway, and shouldn't look like it grants future destructive commands.
    if (approvalDecision.scope && grants && grantable) grants.mint(approvalDecision.scope);
    // "Approve + allow all 30 min": start the shared grant. Logged as its own ledger event.
    let sessionStarted: string | undefined;
    if (approvalDecision.sessionGrant === true && sessionGrant) {
      const sg = sessionGrant.start();
      sessionStarted = sg.id;
      this.#deps.audit?.append("grant.session", { event: "start", id: sg.id, by: sg.by, expiresAt: new Date(sg.expiresAt).toISOString(), via: "approval", ...(this.#deps.turnId?.() ? { turnId: this.#deps.turnId() } : {}) });
    }

    // TOCTOU: the action must not have drifted since approval.
    if (!verifyBinding(binding, action, this.#deps.workspaceRoot)) {
      this.#record(action, decision, decidedBy, reason, "denied:binding-mismatch", { by: "operator", approvalWaitMs });
      return { ...denied(action.id, "action changed after approval (binding mismatch)"), approvalWaitMs };
    }

    this.#record(action, decision, decidedBy, reason, "approved", {
      by: "operator",
      approvalWaitMs,
      ...(approvalDecision.scope && grants && grantable ? { grantMinted: true } : {}),
      ...(sessionStarted ? { sessionGrantStarted: sessionStarted } : {}),
    });
    return { ...(await this.#execute(action)), approvalWaitMs };
  }

  /** Emit one audit record for a policy decision and how it resolved. Never logs raw secrets:
   * args are truncated to a bounded preview (credential-shaped args are denied before here). */
  #record(action: ActionContract, decision: string, decidedBy: string, reason: string, resolution: string, extra: Record<string, unknown> = {}): void {
    const audit = this.#deps.audit;
    if (!audit) return;
    audit.append("policy", {
      tool: action.tool,
      effect: action.effect,
      risk: action.risk,
      decision,
      decidedBy,
      reason,
      resolution,
      tainted: isTainted(action),
      ...(action.provenance.taintedBy?.length ? { taintedBy: action.provenance.taintedBy } : {}),
      argsPreview: JSON.stringify(action.args).slice(0, 200),
      actionId: action.id,
      ...(this.#deps.lensId?.() ? { lens: this.#deps.lensId() } : {}),
      ...(this.#deps.turnId?.() ? { turnId: this.#deps.turnId() } : {}),
      ...extra,
    });
  }

  async #execute(action: ActionContract): Promise<ToolResult> {
    const tool = this.#deps.tools.get(action.tool);
    if (!tool) return denied(action.id, `unknown tool "${action.tool}"`);
    return this.#deps.executor.execute(action, tool);
  }
}

/** Why a standing grant can't cover this action (null = it can). Mirrors `grantable` above. */
function notGrantableReason(action: ActionContract, fresh: boolean): string | null {
  if (isTainted(action)) return "this turn has read untrusted content (web, files, MCP), so each step is confirmed on its own";
  if (action.effect === "execute" || action.risk === "high" || action.risk === "critical") return "high-risk and command actions are approved every time";
  if (fresh) return "this rule always asks fresh";
  return null;
}

function turnSignal(): AbortSignal | undefined {
  return currentTurn()?.signal;
}

const STOPPED = Symbol("stopped");

/** The promise's value, or STOPPED as soon as the signal aborts (the promise is abandoned). */
function untilStopped<T>(signal: AbortSignal | undefined, p: Promise<T>): Promise<T | typeof STOPPED> {
  if (!signal) return p;
  if (signal.aborted) return Promise.resolve(STOPPED);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(STOPPED);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then((v) => { signal.removeEventListener("abort", onAbort); resolve(v); }, (e) => { signal.removeEventListener("abort", onAbort); reject(e); });
  });
}

function denied(actionId: string, summary: string): ToolResult {
  return { actionId, outcome: "denied", summary };
}

/**
 * Map a non-approval to its ledger resolution and actor. Only an explicit `declined` names the
 * operator; a timeout or unreachable channel is the harness failing closed, and a port that says
 * nothing is `unknown` — the record must never claim a human acted when none did.
 */
function notApproved(d: { outcome?: string; reason?: string }): { resolution: string; by: string; summary: string } {
  const why = d.reason ? `: ${d.reason}` : "";
  switch (d.outcome) {
    case "timeout": return { resolution: "timeout", by: "harness", summary: `approval timed out — not run${why}` };
    case "unreachable": return { resolution: "no-channel", by: "harness", summary: `approval channel unreachable — not run${why}` };
    case "declined": return { resolution: "declined", by: "operator", summary: `declined by operator${why}` };
    default: return { resolution: "declined", by: "unknown", summary: `not approved${why}` };
  }
}
