/**
 * Browser channel — a thin HTTP transport over the shared Alil core (src/app/core.ts). It supplies
 * only browser-specific bits: the HTTP server, an in-page approval flow (a gated action parks
 * server-side while the client polls /api/approvals and answers via /api/approval), a per-turn
 * trace, and read-only memory-dashboard endpoints. Brain, policy, memory, world-model, planner,
 * subagents and ambient ingestion all come from createAlil, so this channel matches the terminal
 * and telegram channels by construction.
 *
 * Run:  npm run ui   (then open http://localhost:8787)
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import type { BrainObserver } from "../src/runtime/types.ts";
import type { ApprovalPort, ApprovalRequest, ApprovalDecision } from "../src/policy/index.ts";
import { createAlil, debugEnabled, handleLensCommand, stopNotice } from "../src/app/index.ts";
import type { ChannelBinding } from "../src/app/index.ts";
import type { PlanNode } from "../src/runtime/index.ts";
import { buildDossierGraph } from "../src/dossier/index.ts";
import { TOKEN_HEADER, allowedHosts, checkRequest, newToken, withToken } from "./request-guard.ts";

const PORT = Number(process.env.PORT ?? 8787);
// Loopback by default: the page can approve actions and inject events, so it must not be reachable
// from the network unless the operator opts in (e.g. HOST=0.0.0.0 behind their own auth).
const HOST = process.env.HOST ?? "127.0.0.1";
const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "public");
// Per-launch session token (see request-guard.ts). Extra Host names the UI may be reached by — e.g.
// when HOST=0.0.0.0 behind a proxy — go in ALIL_UI_HOSTS (comma-separated, host or host:port).
const guard = { token: newToken(), allowedHosts: allowedHosts(PORT, (process.env.ALIL_UI_HOSTS ?? "").split(",")) };
const MAX_BODY_BYTES = 20 * 1024 * 1024; // a 10 MB upload is ~13.4 MB as base64
const CHANNEL = "browser";
const modelId = process.env.BEDROCK_MODEL_ID ?? "global.anthropic.claude-sonnet-5";

// ── Browser HITL: an approval parks here until the user taps Approve/Reject in the page ─────────
const APPROVAL_TIMEOUT_MS = 5 * 60_000;
interface PendingApproval {
  id: string; tool: string; effect: string; risk: string; argsPreview: string; reason: string; advice?: string;
  sessionGrant?: { offered: boolean; coversThis: boolean; because?: string };
  resolve: (d: ApprovalDecision) => void;
}
const pendingApprovals = new Map<string, PendingApproval>();

/** Park a question for the page (polled via /api/approvals); resolves on an answer or timeout ⇒ reject. */
function askInPage(q: Omit<PendingApproval, "resolve">, signal?: AbortSignal): Promise<ApprovalDecision> {
  return new Promise<ApprovalDecision>((resolve) => {
    let settled = false;
    const done = (d: ApprovalDecision) => {
      if (settled) return;
      settled = true;
      pendingApprovals.delete(q.id);
      clearTimeout(timer);
      resolve(d);
    };
    const timer = setTimeout(() => done({ approved: false, outcome: "timeout", reason: "no response in the browser (timed out)" }), APPROVAL_TIMEOUT_MS);
    pendingApprovals.set(q.id, { ...q, resolve: done });
    // Stop pressed (here or elsewhere): the boundary has already given up on this — drop the card.
    signal?.addEventListener("abort", () => done({ approved: false, outcome: "declined", reason: "stopped" }), { once: true });
  });
}

/** The operator approves exactly what runs, so the card gets the whole payload (the page collapses long ones). */
const APPROVAL_ARGS_MAX = 50_000;
function fullArgs(args: unknown): string {
  const s = JSON.stringify(args);
  return s.length > APPROVAL_ARGS_MAX ? s.slice(0, APPROVAL_ARGS_MAX) + ` …[${s.length - APPROVAL_ARGS_MAX} more chars]` : s;
}

const approvals: ApprovalPort = {
  request(req: ApprovalRequest): Promise<ApprovalDecision> {
    const a = req.action;
    return askInPage({ id: req.id, tool: a.tool, effect: a.effect, risk: a.risk, argsPreview: fullArgs(a.args), reason: req.reason, ...(req.advice ? { advice: req.advice } : {}), ...(req.sessionGrant ? { sessionGrant: req.sessionGrant } : {}) }, req.signal);
  },
};

/** Plan-level HITL in the page: the DAG (and every replan) is shown as an approval card. */
let planApprovalSeq = 0;
const PROC_NONCE = Math.random().toString(36).slice(2, 10); // unique across restarts (see boundary)
async function approvePlanInPage(goal: string, nodes: PlanNode[]): Promise<boolean> {
  const steps = nodes.map((n) => `${n.id}. ${n.description}${n.deps.length ? ` (after ${n.deps.join(", ")})` : ""}`).join("\n");
  const d = await askInPage({ id: `plan_${PROC_NONCE}_${++planApprovalSeq}`, tool: "plan", effect: "plan", risk: "medium", argsPreview: steps, reason: `Run this plan for: ${goal}` });
  return d.approved;
}

// Per-turn trace: the TurnQueue serializes turns, so a module-level buffer is safe to reuse.
let activeTrace: string[] = [];
const observer: BrainObserver = {
  onToolCall(e) { activeTrace.push(`→ ${e.tool}`); },
  onToolResult(e) { activeTrace.push(`  ${e.outcome === "ok" ? "✓" : e.outcome === "denied" ? "⛔" : "✗"} ${e.summary}`); },
};

// Live activity the page polls (GET /api/activity): every call allow-all approved without asking,
// and Stop events. Allow-all is never silent.
interface Activity { id: number; kind: "auto" | "stop"; text: string; at: string }
const activity: Activity[] = [];
let activitySeq = 0;
function pushActivity(kind: Activity["kind"], text: string): void {
  activity.push({ id: ++activitySeq, kind, text, at: new Date().toISOString() });
  if (activity.length > 200) activity.shift();
}

// Proactive (scheduled reminders + ambient wakes) surfaced to the page via GET /api/proactive.
interface Proactive { id: number; text: string; source: string; label: string; at: string }
const proactive: Proactive[] = [];
let proactiveSeq = 0;
const binding: ChannelBinding = {
  channel: CHANNEL,
  approvals,
  observer,
  onAutoApproved: (e) => pushActivity("auto", `${e.tool} ${e.args}`),
  onStopped: (e) => {
    for (const p of [...pendingApprovals.values()]) p.resolve({ approved: false, outcome: "declined", reason: "stopped" });
    pushActivity("stop", stopNotice(e, CHANNEL).replace(/^⏹ /, ""));
  },
  notify: async (text, meta) => {
    proactive.push({ id: ++proactiveSeq, text, source: meta.source, label: meta.label ?? "", at: new Date().toISOString() });
    if (proactive.length > 50) proactive.shift();
  },
};
const debug = debugEnabled();
const alil = createAlil({ modelId, debug, episodeSummarizer: "llm" }, binding);
alil.start();

interface ChatReply { reply: string; trace: string[]; iterations: number; stopReason: string }
async function runTurn(text: string, attachments?: import("../src/ingestion/index.ts").Attachment[]): Promise<ChatReply> {
  activeTrace = [];
  const turn = await alil.runTurn(text, { origin: "operator", channel: CHANNEL }, attachments && attachments.length > 0 ? { attachments } : {});
  return { reply: turn.assistantText ?? `(I finished ${turn.iterations} steps without writing a reply. Ask me "what did you find?")`, trace: [...activeTrace], iterations: turn.iterations, stopReason: turn.stopReason };
}

// ── HTTP ──────────────────────────────────────────────────────────────────────
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};
const iso = (ms: number | null): string | null => (ms ? new Date(ms).toISOString() : null);

/** Render an intention's trigger as human-readable text for the Later view. */
function humanTrigger(i: import("../src/memory/types.ts").Intention): string {
  if (i.trigger === "once") return `⏰ ${iso(i.fireAt) ?? "?"}`;
  if (i.trigger === "cron") return `🔁 ${i.cronExpr ?? "?"}${i.fireAt ? ` · next ${iso(i.fireAt)}` : ""}`;
  if (i.trigger === "event") {
    const m = i.eventMatch ?? {};
    const parts: string[] = [];
    if (m.from) parts.push(`from ${m.from}`);
    if (m.subject) parts.push(`subject~${m.subject}`);
    if (m.contains) parts.push(`~"${m.contains}"`);
    if (m.channel) parts.push(`on ${m.channel}`);
    if (m.type) parts.push(`type ${m.type}`);
    let s = `⚡ when ${parts.length ? parts.join(", ") : "an event arrives"}`;
    if (m.after !== undefined || m.before !== undefined) {
      s += ` · window ${m.after !== undefined ? iso(m.after) : ""}–${m.before !== undefined ? iso(m.before) : ""}`;
    }
    return s;
  }
  if (i.trigger === "context") return `◎ when "${i.contextCue ?? "…"}" comes up`;
  if (i.trigger === "manual") return "✦ someday · no automatic trigger";
  return i.trigger;
}

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const json = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  // Never framed (the approval buttons can't be clickjacked) and never MIME-sniffed.
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("content-security-policy", "frame-ancestors 'none'");
  res.setHeader("x-content-type-options", "nosniff");
  const refused = checkRequest({
    method: req.method ?? "GET",
    path: url.pathname,
    host: req.headers.host,
    token: req.headers[TOKEN_HEADER] as string | undefined,
    contentType: req.headers["content-type"],
  }, guard);
  if (refused) return json(refused.code, { error: refused.error });

  // Readiness, not just "the listener is up": memory, ledger chain, background-loop heartbeats
  // (including the Telegram process's), queue, MCP. 503 when anything is broken, so a probe can tell.
  if (req.method === "GET" && url.pathname === "/api/health") {
    const health = await alil.health();
    return json(health.ok ? 200 : 503, {
      ok: health.ok, model: modelId, memory: alil.memoryOn ? "on" : "off", lens: alil.lenses.activeId(),
      failing: health.failing, pendingApprovals: pendingApprovals.size, checks: health.checks,
    });
  }

  // ── Lenses: list + switch. Switching is an operator action (this page), never a tool. ──
  if (req.method === "GET" && url.pathname === "/api/lens") {
    const { lenses, errors } = alil.lenses.list();
    return json(200, {
      active: alil.lenses.activeId(),
      root: alil.lenses.store.root,
      lenses: lenses.map((l) => ({ id: l.id, title: l.title, description: l.description, tags: l.tags, policyRules: l.policy.length })),
      errors,
    });
  }
  if (req.method === "POST" && url.pathname === "/api/lens") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}") as { id?: string | null };
      const lens = alil.setLens(typeof body.id === "string" && body.id ? body.id : null);
      return json(200, { active: lens?.id ?? null });
    } catch (e) {
      return json(400, { error: (e as Error).message });
    }
  }

  // Proactive messages (scheduled reminders + ambient wakes) newer than ?since=<id>.
  if (req.method === "GET" && url.pathname === "/api/proactive") {
    const since = Number(url.searchParams.get("since") ?? 0) || 0;
    return json(200, { items: proactive.filter((p) => p.id > since) });
  }

  // ── Prospective memory (the "Later" view) — read-only list ──────────────────
  if (req.method === "GET" && url.pathname === "/api/prospective") {
    const store = alil.prospective;
    if (!store) return json(503, { error: "memory off" });
    const items = store.list(200).map((i) => {
      const tainted = i.provenance.origin === "ingested" || (i.provenance.taintedBy?.length ?? 0) > 0;
      return {
        id: i.id, kind: i.kind, title: i.title, action: i.action,
        trigger: i.trigger, when: humanTrigger(i), status: i.status,
        provenance: i.provenance, tainted,
        createdAt: iso(i.createdAt), nextFireAt: iso(i.fireAt), expiresAt: iso(i.expiresAt),
      };
    });
    return json(200, { items });
  }

  // ── Later actions: snooze / done / cancel — routed through the policy boundary ───
  const pm = url.pathname.match(/^\/api\/prospective\/([^/]+)\/(snooze|done|cancel)$/);
  if (req.method === "POST" && pm) {
    const id = decodeURIComponent(pm[1]!);
    const op = pm[2]!;
    try {
      const body = op === "snooze" ? (JSON.parse((await readBody(req)) || "{}") as { until?: string }) : {};
      const tool = op === "snooze" ? "remind.snooze" : op === "done" ? "remind.done" : "remind.cancel";
      const args = op === "snooze" ? { id, until: (body as { until?: string }).until } : { id };
      const result = await alil.submitAction(tool, args); // gated: parks for in-page approval
      return json(200, { outcome: result.outcome, summary: result.summary });
    } catch (e) {
      return json(500, { error: (e as Error).message });
    }
  }

  // ── MCP (read-only view): server status, tool search, tool detail ──
  if (req.method === "GET" && url.pathname === "/api/mcp/status") {
    const reg = alil.mcp;
    if (!reg) return json(200, { enabled: false, servers: [] });
    return json(200, { enabled: true, servers: reg.status() });
  }
  // Enable/disable a configured server at runtime. Disabling makes it fully invisible to the model
  // (dropped from search, refused by inspect/call) and closes its connection. This is a runtime
  // toggle only — it does not rewrite config/mcp.json, so a restart reverts to the file's setting.
  if (req.method === "POST" && url.pathname === "/api/mcp/toggle") {
    const reg = alil.mcp;
    if (!reg) return json(404, { error: "mcp off" });
    const body = JSON.parse((await readBody(req)) || "{}") as { server?: string; enabled?: boolean };
    const server = typeof body.server === "string" ? body.server : "";
    const enabled = body.enabled === true;
    if (!server) return json(400, { error: "server required" });
    const ok = reg.setEnabled(server, enabled);
    return ok ? json(200, { server, enabled }) : json(404, { error: `unknown server "${server}"` });
  }
  if (req.method === "GET" && url.pathname === "/api/mcp/search") {
    const reg = alil.mcp;
    if (!reg) return json(200, { enabled: false, hits: [] });
    const q = url.searchParams.get("q") ?? "";
    if (!q.trim()) return json(200, { enabled: true, hits: [] });
    try {
      const hits = await reg.search(q, 20);
      return json(200, { enabled: true, hits });
    } catch (e) {
      return json(200, { enabled: true, hits: [], error: (e as Error).message });
    }
  }
  if (req.method === "GET" && url.pathname === "/api/mcp/tool") {
    const reg = alil.mcp;
    if (!reg) return json(404, { error: "mcp off" });
    const server = url.searchParams.get("server");
    const name = url.searchParams.get("name");
    if (!server || !name) return json(400, { error: "server and name required" });
    try {
      const def = await reg.inspect(server, name);
      const cls = await reg.classify(server, name);
      return json(200, { ...def, ...cls });
    } catch (e) {
      return json(404, { error: (e as Error).message });
    }
  }

  // ── Operator dossier (read-only view): list files, optionally filtered by type/tag/text ──
  if (req.method === "GET" && url.pathname === "/api/dossier") {
    const type = url.searchParams.get("type");
    const tag = url.searchParams.get("tag");
    const text = url.searchParams.get("text");
    const items = alil.dossier.query({
      ...(type ? { type: type as never } : {}),
      ...(tag ? { tagsAny: [tag] } : {}),
      ...(text ? { text } : {}),
    }).map((f) => ({
      slug: f.frontmatter.slug, type: f.frontmatter.type, title: f.frontmatter.title,
      tags: f.frontmatter.tags, status: f.frontmatter.status,
      description: f.frontmatter.description ?? "", updated: f.frontmatter.updated,
      snippet: f.body.replace(/\s+/g, " ").slice(0, 200),
    }));
    return json(200, { items });
  }

  // ── Dossier timeline (read-only): the trajectory as newest-first transitions, filterable ──
  // Registered BEFORE the /:slug route below so "timeline"/"graph" aren't captured as slugs.
  if (req.method === "GET" && url.pathname === "/api/dossier/timeline") {
    const domain = url.searchParams.get("domain");
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw ? Math.max(1, Number(limitRaw) || 0) : undefined;
    let events = alil.dossier.timeline();
    if (domain) events = events.filter((e) => String(e.frontmatter["domain"] ?? "") === domain);
    if (limit) events = events.slice(0, limit);
    const rows = events.map((e) => ({
      when: String(e.frontmatter["when"] ?? e.frontmatter.updated).slice(0, 10),
      title: e.frontmatter.title,
      domain: String(e.frontmatter["domain"] ?? ""),
      subject: String(e.frontmatter["subject"] ?? ""),
      slug: e.frontmatter.slug,
    }));
    const domains = [...new Set(alil.dossier.timeline().map((e) => String(e.frontmatter["domain"] ?? "")).filter(Boolean))].sort();
    return json(200, { rows, domains });
  }

  // ── Dossier graph (read-only): operator-centred node-link graph derived from the files ──
  if (req.method === "GET" && url.pathname === "/api/dossier/graph") {
    return json(200, buildDossierGraph(alil.dossier.list()));
  }

  const dm = url.pathname.match(/^\/api\/dossier\/([^/]+)$/);
  if (req.method === "GET" && dm) {
    const f = alil.dossier.get(decodeURIComponent(dm[1]!));
    if (!f) return json(404, { error: "not found" });
    return json(200, { frontmatter: f.frontmatter, body: f.body, relPath: f.relPath });
  }

  // ── Memory dashboard (read-only inspection) ─────────────────────────────────
  if (req.method === "GET" && url.pathname.startsWith("/api/memory/")) {
    const memory = alil.memory;
    if (!memory) return json(503, { error: "memory off" });
    const which = url.pathname.slice("/api/memory/".length);
    const parseProv = (s: string) => { try { return JSON.parse(s); } catch { return { origin: "?" }; } };
    try {
      const paging = (defLimit: number, maxLimit: number) => {
        const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? defLimit), maxLimit));
        const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
        return { limit, offset };
      };
      const count = (t: string) => (memory.db.prepare(`SELECT count(*) c FROM ${t}`).get() as { c: number }).c;
      let payload: unknown;
      if (which === "timeline") {
        const { limit, offset } = paging(50, 1000);
        const rows = memory.db.prepare("SELECT seq, at, channel, role, provenance, text FROM timeline ORDER BY seq DESC LIMIT ? OFFSET ?").all(limit, offset) as { seq: number; at: string; channel: string; role: string; provenance: string; text: string | null }[];
        payload = { items: rows.map((r) => ({ seq: r.seq, at: r.at, channel: r.channel, role: r.role, provenance: parseProv(r.provenance), text: r.text })), total: count("timeline"), limit, offset };
      } else if (which === "episodes") {
        const { limit, offset } = paging(20, 500);
        const rows = memory.db.prepare("SELECT id, start_seq, end_seq, started_at, ended_at, summary, salient_facts, tags, lenses FROM episodes ORDER BY start_seq DESC LIMIT ? OFFSET ?").all(limit, offset) as { id: string; start_seq: number; end_seq: number | null; started_at: string; ended_at: string | null; summary: string | null; salient_facts: string | null; tags: string | null; lenses: string | null }[];
        payload = { items: rows.map((r) => ({ id: r.id, startSeq: r.start_seq, endSeq: r.end_seq, startedAt: r.started_at, endedAt: r.ended_at, open: r.end_seq === null, summary: r.summary, salientFacts: r.salient_facts ? (JSON.parse(r.salient_facts) as string[]) : [], tags: r.tags ? (JSON.parse(r.tags) as string[]) : [], lenses: r.lenses ? (JSON.parse(r.lenses) as string[]) : [] })), total: count("episodes"), limit, offset };
      } else if (which === "canonical") {
        const rows = memory.db.prepare("SELECT key, kind, text, provenance, source, created_at FROM canonical ORDER BY kind ASC, created_at DESC").all() as { key: string | null; kind: string; text: string; provenance: string; source: string | null; created_at: string }[];
        payload = rows.map((r) => ({ key: r.key, kind: r.kind, text: r.text, provenance: parseProv(r.provenance), source: r.source, createdAt: r.created_at }));
      } else if (which === "procedures") {
        const rows = memory.db.prepare("SELECT name, trigger, abstract_method, verbatim_steps, evidence, uses, score, last_used_at, version, provenance, updated_at, tags, lens, status, successes, failures FROM procedure ORDER BY updated_at DESC").all() as { name: string; trigger: string; abstract_method: string; verbatim_steps: string; evidence: string; uses: number; score: number; last_used_at: string | null; version: number; provenance: string; updated_at: string; tags: string | null; lens: string | null; status: string | null; successes: number; failures: number }[];
        payload = rows.map((r) => ({ name: r.name, trigger: r.trigger, method: r.abstract_method, steps: r.verbatim_steps, evidence: r.evidence, uses: r.uses, score: r.score, lastUsedAt: r.last_used_at, version: r.version, provenance: parseProv(r.provenance), updatedAt: r.updated_at, tags: r.tags ? (JSON.parse(r.tags) as string[]) : [], lens: r.lens, status: r.status ?? "active", successes: r.successes, failures: r.failures }));
      } else if (which === "stats") {
        payload = { timeline: count("timeline"), episodes: count("episodes"), canonical: count("canonical"), procedures: count("procedure"), chunks: count("recall_chunk") };
      } else {
        return json(404, { error: "unknown memory view" });
      }
      return json(200, payload);
    } catch (e) {
      return json(500, { error: (e as Error).message });
    }
  }

  // ── HITL ────────────────────────────────────────────────────────────────────
  if (req.method === "GET" && url.pathname === "/api/approvals") {
    return json(200, { items: [...pendingApprovals.values()].map((p) => ({ id: p.id, tool: p.tool, effect: p.effect, risk: p.risk, args: p.argsPreview, reason: p.reason, ...(p.advice ? { advice: p.advice } : {}), ...(p.sessionGrant ? { sessionGrant: p.sessionGrant } : {}) })) });
  }
  if (req.method === "POST" && url.pathname === "/api/approval") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}") as { id?: string; approved?: boolean; allowAll?: boolean };
      const pending = body.id ? pendingApprovals.get(body.id) : undefined;
      if (!pending) return json(404, { error: "no such pending approval (it may have expired)" });
      pending.resolve(body.approved
        ? { approved: true, ...(body.allowAll === true ? { sessionGrant: true } : {}) }
        : { approved: false, outcome: "declined", reason: "declined in the browser" });
      return json(200, { ok: true });
    } catch (e) {
      return json(500, { error: (e as Error).message });
    }
  }

  // ── Hard Stop: stops the running turn in EVERY channel, cancels prompts, ends allow-all ──────
  if (req.method === "POST" && url.pathname === "/api/stop") {
    return json(200, { ok: true, ...alil.hardStop() });
  }
  if (req.method === "GET" && url.pathname === "/api/activity") {
    const after = Number(url.searchParams.get("after") ?? 0) || 0;
    // `running`: channels with a turn in flight (any process) — the page enables ⏹ only when there
    // is something to stop (a running turn, a pending approval, or allow-all).
    return json(200, { items: activity.filter((a) => a.id > after), last: activitySeq, running: alil.running().map((r) => r.channel), pendingApprovals: pendingApprovals.size });
  }

  // ── Shared 30-minute "allow all" (same grant as Telegram and the terminal) ──────────────────
  if (url.pathname === "/api/grant") {
    const view = (g: ReturnType<typeof alil.sessionGrant>) => (g ? { active: true, id: g.id, by: g.by, expiresAt: new Date(g.expiresAt).toISOString(), remainingS: Math.max(0, Math.round((g.expiresAt - Date.now()) / 1000)) } : { active: false });
    if (req.method === "GET") return json(200, view(alil.sessionGrant()));
    if (req.method === "POST") return json(200, view(alil.startSessionGrant()));
    if (req.method === "DELETE") { alil.revokeSessionGrant(); return json(200, view(null)); }
  }

  // ── Ambient inject: recorded (tainted) in the world-model, may wake an unprompted gated turn ──
  if (req.method === "POST" && url.pathname === "/api/event") {
    try {
      await alil.ingestEvent(JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>);
      return json(200, { ok: true });
    } catch (e) {
      return json(400, { error: (e as Error).message });
    }
  }

  // ── Plan: {goal, execute?}. No execute ⇒ dry run; execute:true ⇒ run (parallel subagents). ──
  if (req.method === "POST" && url.pathname === "/api/plan") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}") as { goal?: string; execute?: boolean };
      const goal = (body.goal ?? "").trim();
      if (!goal) return json(400, { error: "empty goal" });
      // Execute ⇒ the plan (and every replan) is approved in the page first; preview ⇒ no gate needed.
      const result = await alil.runPlan(goal, body.execute ? { approvePlan: (nodes) => approvePlanInPage(goal, nodes) } : { dryRun: true });
      return json(200, { status: result.status, replans: result.replans, nodes: result.nodes.map((n) => ({ id: n.id, description: n.description, deps: n.deps, status: n.status, summary: n.summary })) });
    } catch (e) {
      return json(500, { error: (e as Error).message });
    }
  }

  // Upload an attachment: base64 bytes → ingestion boundary → returns the placed Attachment. The
  // page holds the returned attachment(s) and echoes them back on the next /api/chat post.
  if (req.method === "POST" && url.pathname === "/api/upload") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}") as { filename?: string; contentBase64?: string; caption?: string };
      if (!body.filename || !body.contentBase64) return json(400, { error: "filename and contentBase64 required" });
      const bytes = new Uint8Array(Buffer.from(body.contentBase64, "base64"));
      const att = await alil.ingestion.receive({ bytes, filename: body.filename, source: CHANNEL, ...(body.caption ? { caption: body.caption } : {}) });
      return json(200, { attachment: att });
    } catch (e) {
      return json(400, { error: (e as Error).message });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/chat") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}") as { message?: string; attachments?: import("../src/ingestion/index.ts").Attachment[] };
      const text = (body.message ?? "").trim();
      const attachments = body.attachments ?? [];
      if (!text && attachments.length === 0) return json(400, { error: "empty message" });
      // Operator commands are handled here, never sent to the model (channel parity with the
      // terminal and Telegram — the model can't switch lenses, and must not pretend to).
      const lensReply = await handleLensCommand(alil, text);
      if (lensReply !== null) return json(200, { reply: lensReply, trace: [], iterations: 0, stopReason: "command", lens: alil.lenses.activeId() });
      return json(200, await runTurn(text || "(the operator sent a file)", attachments));
    } catch (e) {
      return json(500, { error: (e as Error).message });
    }
  }

  // Static files from ui/public (path-traversal safe).
  const rel = url.pathname === "/" ? "index.html" : normalize(url.pathname).replace(/^(\.\.[/\\])+/, "").replace(/^\/+/, "");
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end("forbidden"); return; }
  try {
    const content = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(rel === "index.html" ? withToken(content.toString("utf8"), guard.token) : content);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
}

// A handler that throws (bad JSON, an oversized body) answers 400 instead of crashing the process.
const server = createServer((req, res) => {
  handle(req, res).catch((e: unknown) => {
    if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Alil browser channel → http://${HOST === "127.0.0.1" ? "localhost" : HOST}:${PORT}`);
  console.log(`  model: ${modelId} · memory: ${alil.memoryOn ? "on" : "off"}${debug ? " · debug: on" : ""}`);
  console.log(`  reads run automatically; writes/high-risk tools prompt for Approve/Reject in the page`);
});
