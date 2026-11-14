import type { ToolResult } from "../core/types.ts";

/**
 * The "what to try next" line appended to a failed tool result. Claude's tool-use docs: return a
 * failed call with is_error and an instructive message — what went wrong AND what to try next —
 * instead of a bare "failed", so the model can recover or adapt without guessing (and without
 * looping on a call that cannot succeed). Empty for a successful result.
 */
export function toolResultGuidance(r: ToolResult): string {
  if (r.outcome === "ok") return "";
  if (r.outcome === "denied") {
    if (/stopped/i.test(r.summary)) return "Next: the operator pressed Stop. Do not continue the task; reply briefly with what was done so far.";
    if (/unknown tool/i.test(r.summary)) return "Next: that tool does not exist. Call only the tools you have, by their exact names.";
    return "Next: don't retry or repeat this call — it was refused, not broken. Take a different, allowed approach, or tell the operator what you wanted to do and why.";
  }
  switch (r.errorKind) {
    case "stopped":
      return "Next: the operator pressed Stop. Do not continue the task; reply briefly with what was done so far.";
    case "invalid_args":
      return "Next: fix the arguments to match the tool's schema (required fields, types) and call it again.";
    case "transient": {
      const tried = r.attempts && r.attempts > 1 ? ` It was already retried ${r.attempts - 1} time(s).` : "";
      return `Next: this looks temporary (network, timeout or rate limit).${tried} Try another source or tool, or try once more later — don't loop on the same call. If it stays down, tell the operator it is unavailable.`;
    }
    default:
      return "Next: calling it again unchanged will fail the same way. Change the input or use a different tool or approach; if nothing works, tell the operator exactly what failed.";
  }
}

/** The result an unexecuted call gets when the model's reply was cut off by the output limit. */
export const TRUNCATED_CALL_RESULT =
  "[not run] Your reply was cut off at the output limit (max_tokens) while writing this tool call, so its " +
  "arguments may be incomplete; it was NOT executed.\nNext: call it again with smaller input — split large " +
  "content into several calls (e.g. write a file in parts) or shorten it.";
