/**
 * Plan/execute/replan contracts (§2). A Plan is a small DAG of nodes the model proposes for a
 * high-level goal; the PlanRunner executes ready nodes, observes outcomes, and replans on
 * failure instead of halting. Execution of each node still goes through the Brain and the policy
 * boundary unchanged — the planner decides WHAT/WHEN, the boundary decides WHETHER/HOW.
 */
import type { ToolResult } from "../core/types.ts";

export type NodeStatus = "pending" | "running" | "done" | "failed";

export interface PlanNode {
  id: string;
  description: string; // an instruction to execute this step
  deps: string[]; // ids of nodes that must complete first
  status: NodeStatus;
  hint?: string; // optional tool/approach hint
  summary?: string; // outcome summary once executed
}

export interface NodeOutcome {
  ok: boolean;
  summary: string;
  /** Untrusted sources that influenced this node's turn (seed + ingested results). Absent ⇒ untainted. */
  taintedBy?: string[];
}

/**
 * A node turn's taint: the sources it was seeded with plus every ingested result it read. A node's
 * summary reaches later nodes through the world model, so its taint must travel with it — otherwise
 * a plan launders a fetched page into a clean instruction for the next step.
 */
export function turnTaint(results: ToolResult[], seed: string[] = []): string[] {
  const out = [...seed];
  for (const r of results) {
    const rp = r.resultProvenance;
    if (rp && (rp.origin === "ingested" || (rp.taintedBy?.length ?? 0) > 0)) {
      const src = rp.ingestedFrom ?? rp.origin;
      if (!out.includes(src)) out.push(src);
    }
  }
  return out;
}

export interface ObservedFailure {
  nodeId: string;
  description: string;
  summary: string;
}

export interface PlanLimits {
  maxReplans: number; // consecutive replans allowed before abandoning (distinct from the turn iteration cap)
  maxNodes: number; // cap on plan size (a decomposition larger than this is truncated + logged)
  maxParallel: number; // max independent ready nodes executed at once (1 = sequential)
}

export const DEFAULT_PLAN_LIMITS: PlanLimits = { maxReplans: 2, maxNodes: 20, maxParallel: 1 };

export interface PlanResult {
  goal: string;
  status: "done" | "abandoned" | "planned"; // "planned" = decomposed only (dry run / plan mode)
  nodes: PlanNode[];
  replans: number;
  reason?: string; // set when abandoned
}

/** Executes one plan node. The real adapter drives the Brain; tests inject a fake. */
export interface NodeExecutor {
  /** `taintedBy`: taint already present in the plan (earlier nodes read untrusted content). */
  execute(node: PlanNode, goal: string, taintedBy?: string[]): Promise<NodeOutcome>;
}
