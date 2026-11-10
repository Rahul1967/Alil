/**
 * Telegram channel — a thin adapter over the shared Alil core (src/app/core.ts). It supplies only
 * telegram-specific bits: the Bot API client, an inline-button approval flow, proactive delivery
 * (fired reminders + ambient wakes reach your phone), file delivery, and getUpdates offset
 * persistence. Brain, policy, memory, world-model, planner, subagents and ambient ingestion come
 * from createAlil, so this channel matches the terminal and browser channels by construction.
 *
 * Run:  TELEGRAM_BOT_TOKEN=… TELEGRAM_ALLOWED_USER_ID=… npm run telegram
 *   or: npm run telegram -- <BOT_TOKEN> <USER_ID>
 */
import { randomUUID } from "node:crypto";
import { createAlil, debugEnabled, handleLensCommand } from "../src/app/index.ts";
import type { ChannelBinding, AutoApproved } from "../src/app/index.ts";
import type { ApprovalPort, ApprovalRequest, ApprovalDecision } from "../src/policy/index.ts";
import { TelegramClient, isForwarded, runTelegramLoop } from "../src/channels/telegram.ts";
import type { TelegramMessage, TelegramCallbackQuery } from "../src/channels/telegram.ts";
import type { Attachment } from "../src/ingestion/index.ts";
import type { PlanNode } from "../src/runtime/index.ts";

const CHANNEL = "telegram";

// Files stay referenceable for a short window after they arrive, so "save the file I just sent"
// works even when the file and the instruction are separate Telegram messages. Bounded by count
// and age so stale files don't linger in context.
const modelId = process.env.BEDROCK_MODEL_ID ?? "global.anthropic.claude-sonnet-5";

const token = process.env.TELEGRAM_BOT_TOKEN ?? process.argv[2];
const allowedUserId = Number(process.env.TELEGRAM_ALLOWED_USER_ID ?? process.argv[3]);
if (!token || !Number.isInteger(allowedUserId)) {
  console.error(
    "Telegram channel needs a bot token and your numeric user id. Provide either:\n" +
      "  env:  TELEGRAM_BOT_TOKEN=… TELEGRAM_ALLOWED_USER_ID=… npm run telegram\n" +
      "  args: npm run telegram -- <BOT_TOKEN> <USER_ID>\n" +
      "Token from @BotFather; user id from @userinfobot. Only that user is answered.",
  );
  process.exit(1);
}

const client = new TelegramClient({ token });

// ── HITL over Telegram: Approve/Reject buttons; the turn awaits the tap ────────────────────────
const pendingApprovals = new Map<string, (d: ApprovalDecision) => void>();
let approvalSeq = 0;
const PROC = randomUUID().slice(0, 6); // per-process prefix so stale buttons can't match a live approval
const APPROVAL_TIMEOUT_MS = 5 * 60_000;

/** Ask the operator an Approve/Reject question with inline buttons; resolves when they tap (or on timeout ⇒ reject).
 * With `allowAll`, a second row offers "Approve + allow all 30 min" (the shared session grant). */
async function askOperator(text: string, opts: { allowAll?: boolean; signal?: AbortSignal } = {}): Promise<ApprovalDecision> {
  const tok = `${PROC}${approvalSeq++}`;
  const rows = [[{ text: "✅ Approve", callback_data: `a:${tok}` }, { text: "❌ Reject", callback_data: `r:${tok}` }]];
  if (opts.allowAll) rows.push([{ text: "🔓 Approve + allow all 30 min", callback_data: `g:${tok}` }]);
  const replyMarkup = { inline_keyboard: rows };
  let prompt: TelegramMessage;
  try {
    prompt = await client.sendMessage(allowedUserId, text, { replyMarkup });
  } catch {
    return { approved: false, outcome: "unreachable", reason: "couldn't reach Telegram to ask for approval" };
  }
  return await new Promise<ApprovalDecision>((resolve) => {
    const timer = setTimeout(() => {
      if (pendingApprovals.delete(tok)) {
        void client.editMessageText(allowedUserId, prompt.message_id, `${text}\n\n⏳ timed out — rejected`);
        resolve({ approved: false, outcome: "timeout", reason: "approval timed out" });
      }
    }, APPROVAL_TIMEOUT_MS);
    // Stop pressed while this waits: the boundary already gave up — mark the prompt, drop the buttons.
    opts.signal?.addEventListener("abort", () => {
      if (pendingApprovals.delete(tok)) {
        clearTimeout(timer);
        void client.editMessageText(allowedUserId, prompt.message_id, `${text}\n\n⏹ stopped — not run`);
        resolve({ approved: false, outcome: "declined", reason: "stopped" });
      }
    }, { once: true });
    pendingApprovals.set(tok, (decision) => {
      clearTimeout(timer);
      void client.editMessageText(allowedUserId, prompt.message_id, `${text}\n\n${decision.approved ? (decision.sessionGrant ? "✅ approved · 🔓 allowing all for 30 min" : "✅ approved") : "❌ rejected"}`);
      resolve(decision);
    });
  });
}

const approvals: ApprovalPort = {
  async request(req: ApprovalRequest): Promise<ApprovalDecision> {
    const a = req.action;
    const sg = req.sessionGrant;
    const still = sg?.offered && !sg.coversThis && sg.because ? `\n\n(Steps like this are still asked under allow-all: ${sg.because}.)` : "";
    return askOperator(`⚠️ Approval needed\n\n${a.tool}  (${a.effect}/${a.risk})\nargs: ${JSON.stringify(a.args).slice(0, 300)}\n\n${req.reason}${req.advice ? `\n\n💡 ${req.advice}` : ""}${still}`, { allowAll: sg?.offered === true, ...(req.signal ? { signal: req.signal } : {}) });
  },
};

/** Plan-level HITL over Telegram: show the DAG (and every replan) and wait for a tap. */
async function approvePlanViaTelegram(goal: string, nodes: PlanNode[]): Promise<boolean> {
  const lines = nodes.map((n) => `• ${n.id}: ${n.description}${n.deps.length ? ` (after ${n.deps.join(", ")})` : ""}`).join("\n");
  return (await askOperator(`🗺 Plan for: ${goal}\n\n${lines}\n\nRun this plan?`)).approved;
}

async function onCallback(cbq: TelegramCallbackQuery): Promise<void> {
  if (cbq.data === "stop") {
    const { grantEnded } = alil.hardStop();
    await client.answerCallbackQuery(cbq.id, grantEnded ? "Stopped ⏹ · allow-all ended" : "Stopped ⏹");
    return;
  }
  const [kind, tok] = (cbq.data ?? "").split(":");
  const resolver = tok ? pendingApprovals.get(tok) : undefined;
  if (resolver && tok) {
    pendingApprovals.delete(tok);
    const yes = kind === "a" || kind === "g";
    resolver(yes
      ? { approved: true, ...(kind === "g" ? { sessionGrant: true } : {}) }
      : { approved: false, outcome: "declined" as const, reason: "rejected via Telegram" });
    if (kind === "g") seenGrant = alil.sessionGrant(); // our own start: no "started elsewhere" notice
    await client.answerCallbackQuery(cbq.id, kind === "g" ? "Approved ✅ · allowing all for 30 min" : yes ? "Approved ✅" : "Rejected ❌");
  } else {
    await client.answerCallbackQuery(cbq.id, "This approval expired — send the request again.");
  }
}

// ── The core, bound to this channel ─────────────────────────────────────────────
const STOP_BUTTON = { inline_keyboard: [[{ text: "⏹ Stop", callback_data: "stop" }]] };

// Allow-all is never silent: one "auto-approved" message per turn, edited as calls run, with a
// Stop button. A new turn starts a new message.
const autoFeed: { turnId?: string; messageId?: number; lines: string[]; sending?: Promise<void> } = { lines: [] };
function showAutoApproved(e: AutoApproved): void {
  if (e.turnId !== autoFeed.turnId) { autoFeed.turnId = e.turnId; autoFeed.messageId = undefined; autoFeed.lines = []; }
  autoFeed.lines.push(`• ${e.tool} ${e.args.length > 90 ? e.args.slice(0, 89) + "…" : e.args}`);
  const text = `🔓 Allow-all — auto-approved (${autoFeed.lines.length}):\n${autoFeed.lines.slice(-12).join("\n")}`;
  const prev = autoFeed.sending ?? Promise.resolve();
  autoFeed.sending = prev.then(async () => {
    try {
      if (autoFeed.messageId === undefined) autoFeed.messageId = (await client.sendMessage(allowedUserId, text, { replyMarkup: STOP_BUTTON })).message_id;
      else await client.editMessageText(allowedUserId, autoFeed.messageId, text, { replyMarkup: STOP_BUTTON });
    } catch { /* display only */ }
  });
}

const binding: ChannelBinding = {
  channel: CHANNEL,
  approvals,
  onAutoApproved: showAutoApproved,
  onStopped: (by) => {
    seenGrant = null; // the grant ended with the stop; don't also announce "revoked"
    void client.sendMessage(allowedUserId, by === CHANNEL ? "⏹ Stopped. Allow-all is off — Alil asks for approval again." : `⏹ Stopped from ${by}. Allow-all is off — Alil asks for approval again.`).catch(() => {});
  },
  notify: async (text, meta) => {
    if (meta.source === "alert") return void (await client.sendMessage(allowedUserId, `[Alil health] ${text}`));
    const tag = meta.source === "scheduled" ? `⏰ ${meta.label ?? ""}` : `🔔 (${meta.label ?? ""})`;
    await client.sendMessage(allowedUserId, `${tag}\n\n${text}`);
  },
  sendFile: async (path, caption) => {
    try {
      await client.sendDocument(allowedUserId, path, caption);
      return { ok: true };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  },
};
const alil = createAlil({ modelId, debug: debugEnabled(), episodeSummarizer: "llm" }, binding);

// ── Allow-all notices: a grant started or ended from another channel is announced here ─────────
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
let seenGrant = alil.sessionGrant();
function checkGrantChange(): void {
  const now = alil.sessionGrant();
  if (now && now.id !== seenGrant?.id) {
    void client.sendMessage(allowedUserId, `🔓 Allow-all started from ${now.by} — Alil won't ask for approval until ${hhmm(now.expiresAt)}. /revoke to end it.`).catch(() => {});
  } else if (!now && seenGrant) {
    const expired = seenGrant.expiresAt <= Date.now();
    void client.sendMessage(allowedUserId, expired ? "🔒 Allow-all expired — Alil asks for approval again." : "🔒 Allow-all was revoked — Alil asks for approval again.").catch(() => {});
  }
  seenGrant = now;
}

// getUpdates offset persisted in the memory DB so a restart never drops/replays messages.
function loadOffset(): number {
  const db = alil.memory?.db;
  if (!db) return 0;
  const row = db.prepare("SELECT value FROM kv WHERE key = 'tg_offset'").get() as { value: string } | undefined;
  return row ? Number(row.value) : 0;
}
function saveOffset(offset: number): void {
  alil.memory?.db.prepare("INSERT INTO kv(key, value) VALUES ('tg_offset', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(offset));
}

async function onMessage(msg: TelegramMessage): Promise<void> {
  // A forwarded message is someone else's words relayed by the operator: tainted, and never a command.
  const forwarded = isForwarded(msg);
  const provenance = {
    origin: "user_channel" as const, channel: CHANNEL, sender: String(msg.from?.id ?? ""),
    ...(forwarded ? { taintedBy: ["telegram:forwarded"] } : {}),
  };
  const text = forwarded ? "" : (msg.text ?? "").trim();

  const planMatch = text.match(/^\/plan(-dry)?\s+([\s\S]+)$/);
  if (planMatch) {
    const dryRun = planMatch[1] === "-dry";
    try {
      const goal = planMatch[2]!.trim();
      const result = await alil.runPlan(goal, { dryRun, ...(dryRun ? {} : { approvePlan: (nodes: PlanNode[]) => approvePlanViaTelegram(goal, nodes) }) });
      const lines = result.nodes.map((n) => `• ${n.id}: ${n.description}${n.summary ? ` — ${n.summary}` : ""}`).join("\n");
      const head = dryRun ? `plan (${result.nodes.length} steps, not executed):` : `plan ${result.status} (${result.replans} replan${result.replans === 1 ? "" : "s"}):`;
      await client.sendMessage(msg.chat.id, `${head}\n${lines}`);
    } catch (e) {
      await client.sendMessage(msg.chat.id, `plan error: ${(e as Error).message}`);
    }
    return;
  }
  // Shared 30-minute "allow all" — the same grant the browser and the terminal see.
  if (/^\/grant(@\w+)?$/.test(text)) {
    const g = alil.startSessionGrant();
    seenGrant = g;
    await client.sendMessage(msg.chat.id, `🔓 Allowing all until ${hhmm(g.expiresAt)} (30 min), in every channel. Each auto-approved call is shown.\nStill asked: high-risk steps and commands, anything that can't be undone (editing or deleting a file, forgetting, sending), anything that costs money, and Alil's own files.\n/stop halts everything now · /revoke just ends allow-all.`, { replyMarkup: STOP_BUTTON });
    return;
  }
  if (/^\/stop(@\w+)?$/.test(text)) {
    alil.hardStop(); // onStopped sends the confirmation
    return;
  }
  if (/^\/revoke(@\w+)?$/.test(text)) {
    const g = alil.revokeSessionGrant();
    seenGrant = null;
    await client.sendMessage(msg.chat.id, g ? "🔒 Allow-all ended — Alil asks for approval again in every channel." : "No allow-all was active.");
    return;
  }
  const lensReply = await handleLensCommand(alil, text);
  if (lensReply !== null) {
    await client.sendMessage(msg.chat.id, lensReply);
    return;
  }
  if (text.startsWith("/event ")) {
    try {
      await alil.ingestEvent(JSON.parse(text.slice(7)) as Record<string, unknown>);
      await client.sendMessage(msg.chat.id, "· event ingested");
    } catch (e) {
      await client.sendMessage(msg.chat.id, `event error: ${(e as Error).message}`);
    }
    return;
  }

  // Inbound file: download authenticated bytes and cross the ingestion boundary (tainted
  // `ingested`). Core keeps it listed for the rest of the episode, on every channel.
  const file = msg.document ?? (msg.photo && msg.photo.length > 0 ? msg.photo[msg.photo.length - 1] : undefined);
  let justArrived: Attachment | undefined;
  if (file) {
    try {
      const bytes = await client.downloadFile(file.file_id);
      const filename = msg.document?.file_name ?? `photo-${file.file_id.slice(-8)}.jpg`;
      justArrived = await alil.ingestion.receive({
        bytes, filename, source: CHANNEL,
        ...(msg.document?.mime_type ? { mime: msg.document.mime_type } : {}),
        ...(msg.caption ? { caption: msg.caption } : {}),
      });
    } catch (e) {
      await client.sendMessage(msg.chat.id, `· couldn't ingest that file: ${(e as Error).message}`);
    }
  }

  const attachments = justArrived ? [justArrived] : [];

  await client.sendChatAction(msg.chat.id);
  const turnText =
    msg.text ??
    msg.caption ??
    (justArrived ? `(the operator sent a file: ${justArrived.filename})` : "");
  const turn = await alil.runTurn(turnText, provenance, {
    label: "inbound",
    ...(attachments.length > 0 ? { attachments } : {}),
  });
  await client.sendMessage(msg.chat.id, turn.assistantText ?? `(I finished ${turn.iterations} steps without writing a reply. Ask me "what did you find?")`);
}

const controller = new AbortController();
process.on("SIGINT", () => { console.log("\nstopping…"); controller.abort(); });

async function verifyToken(): Promise<void> {
  for (let attempt = 1; attempt <= 5 && !controller.signal.aborted; attempt++) {
    try {
      const me = await client.getMe();
      console.log(`Alil on Telegram as @${me.username} — answering user ${allowedUserId} only. Ctrl-C to stop.`);
      return;
    } catch (e) {
      console.error(`[tg] getMe attempt ${attempt}/5 failed: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, Math.min(2000 * 2 ** (attempt - 1), 15_000)));
    }
  }
  console.error("[tg] couldn't confirm the token yet — starting the poll loop anyway; it keeps retrying.");
}

await verifyToken();
alil.start();
await runTelegramLoop({ client, authorizedUserId: allowedUserId, onMessage, onCallback, loadOffset, saveOffset, signal: controller.signal, onPoll: () => { alil.heartbeat("telegram.poll"); checkGrantChange(); } });
alil.stop();
console.log("stopped.");
