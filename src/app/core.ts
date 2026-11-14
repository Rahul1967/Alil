import { Brain } from "../runtime/loop.ts";
import type { BrainPorts } from "../runtime/loop.ts";
import { guardsFromEnv } from "../runtime/types.ts";
import type { AttachmentRef, BrainInput, BrainTurn, BrainObserver, GuardLimits, MemoryPort, ActionSink, ProviderRetry } from "../runtime/types.ts";
import type { Provenance, TranscriptLine, ActionContract, ToolResult, Fragment } from "../core/types.ts";
import { ProviderRegistry, BedrockProvider } from "../providers/index.ts";
import { PromptAssembler, FilePersonaSource } from "../prompts/index.ts";
import type { KnowledgeSource } from "../prompts/types.ts";
import { PolicyBoundary, YamlRuleSource, LayeredRuleSource, credentialBlock, GrantStore, SessionGrant, kvSessionGrantStore } from "../policy/index.ts";
import type { SessionGrantState } from "../policy/index.ts";
import { selfProtection } from "../policy/self-protect.ts";
import { StopSwitch, kvStopStore } from "../reliability/stop-switch.ts";
import { RunningRegistry, kvRunningStore } from "./running.ts";
import type { RunningRow } from "./running.ts";
import { fileURLToPath } from "node:url";
import type { ApprovalPort } from "../policy/index.ts";
import { ToolRegistry, Executor, Sandbox, ReadTracker, RegistryToolCatalog, DEFAULT_TOOLS } from "../execution/index.ts";
import { dossierMigratePreferences } from "../execution/tools/dossier-migrate-prefs.ts";
import {
  openMemory, EpisodeManager, ExtractiveSummarizer, LlmSummarizer, CanonicalKnowledge, seedMemoryInstructions, MemoryRecall,
} from "../memory/index.ts";
import type { MemorySystem, MemoryStore } from "../memory/index.ts";
import type { ProspectiveStore } from "../memory/index.ts";
import type { Intention, IncomingEvent, EpisodeSummarizer } from "../memory/types.ts";
import { WorldStore } from "../world/index.ts";
import { DossierStore, planPreferencesMigration } from "../dossier/index.ts";
import { existsSync, readFileSync } from "node:fs";
import { McpRegistry } from "../execution/mcp/registry.ts";
import { sdkTransportFactory } from "../execution/mcp/sdk-transport.ts";
import type { McpServerConfig, McpObserver } from "../execution/mcp/types.ts";
import { IngestionStore } from "../ingestion/index.ts";
import type { Attachment } from "../ingestion/index.ts";
import { AuditLedger, Scheduler } from "../gateway/index.ts";
import type { EventBus } from "../gateway/index.ts";
import { TurnQueue } from "../gateway/index.ts";
import { PlanService, type PlanRunOptions } from "./plan-service.ts";
import { createAmbientBus, toIncomingEvent } from "./ambient.ts";
import { DebugLogger, composeObservers, tapRecall, tapWorld, tapAudit } from "./debug.ts";
import { fitToTokenBudget, estimateTokens } from "../memory/working-set.ts";
import { operatorUploadCheck, PLACED_ATTACHMENT } from "./uploads.ts";
import { Telemetry, telemetryObserver, withTurn, currentTurn, newTurnId, InvariantMonitor, reportError } from "../telemetry/index.ts";
import type { Heartbeats, TurnContext, HeartbeatInfo } from "../telemetry/index.ts";
import {
  buildTelemetry, install as installGlobalTelemetry, tapRecallTelemetry, tapAuditTelemetry, mcpTelemetry,
  kvHeartbeatStore, newHeartbeats, coreInvariants, buildMonitor, alertText,
} from "./observability.ts";
import type { PlanResult } from "../runtime/plan-types.ts";
import type { TriggerRule } from "../gateway/ingest/types.ts";
import type { RateLimiter } from "../gateway/ingest/rate-limiter.ts";
import { keywordTrigger, defaultInstruction } from "../gateway/ingest/triggers.ts";
import { LensService, LensStore, lensPromptLayer } from "../lens/index.ts";
import type { Lens } from "../lens/index.ts";

/**
 * A channel binding supplies ONLY what is channel-specific: how the operator approves, how a
 * proactive (scheduled/ambient) message is delivered, an optional file-send capability, and an
 * optional trace observer. Everything else — brain, policy boundary, memory, world-model,
 * planner, subagents, ingestion — comes from the shared core, so every channel has identical
 * capabilities by construction. Adding a new channel = implement this interface; nothing in the
 * core changes.
 */
export interface ChannelBinding {
  /** Stable channel name recorded in the timeline/audit ("terminal" | "browser" | "telegram" | …). */
  channel: string;
  /** How this channel asks the operator to approve a gated action. */
  approvals: ApprovalPort;
  /** Push a proactive message (a fired reminder or an ambient wake's reply) to the user. */
  notify?: (text: string, meta: { source: "scheduled" | "ambient" | "alert"; label?: string }) => Promise<void>;
  /** Deliver a workspace file to the user, if the channel supports it (enables send_file). */
  sendFile?: (path: string, caption?: string) => Promise<{ ok: boolean; detail?: string }>;
  /** Per-turn trace, if the channel shows one. */
  observer?: BrainObserver;
  /** Allow-all is never silent: called for every call the session grant approved without asking,
   * in the process that runs the turn. The channel shows it (with its Stop button). */
  onAutoApproved?: (e: AutoApproved) => void;
  /** The operator pressed Stop (here or in another channel): the channel can drop pending prompts
   * and tell the user. `by` is the channel the stop came from; `stopped` (known only in the process
   * where Stop was pressed) lists the channels that were running a turn; `grantEnded` says whether
   * allow-all was on. */
  onStopped?: (e: { by: string; stopped?: string[]; grantEnded?: boolean }) => void;
}

/** One call the 30-minute allow-all approved without asking. */
export interface AutoApproved {
  tool: string;
  /** A short, single-line preview of the arguments. */
  args: string;
  grantId: string;
  turnId?: string;
}

export interface AlilConfig {
  modelId: string;
  dbPath?: string;
  sandboxRoot?: string;
  policyPath?: string;
  worldPath?: string;
  worldMarkdownPath?: string;
  /** Directory the operator-dossier markdown files live under. Default workspace/DOSSIER. */
  dossierRoot?: string;
  /**
   * Where Alil keeps its runtime state (ledger, world-model, memory DB, persona, lenses). Default
   * ALIL_STATE_DIR, else "workspace". Independent of `sandboxRoot` (the tools' filesystem jail).
   */
  stateDir?: string;
  /** Directory the lens files live under (`<root>/<id>/LENS.md`). Default <stateDir>/LENSES. */
  lensRoot?: string;
  /** Retries for transient model errors. Default { maxRetries: 2, baseDelayMs: 500 }. */
  providerRetry?: ProviderRetry;
  /** Persona file. Default <stateDir>/SOUL.md. */
  personaPath?: string;
  /**
   * Path to an MCP server-config JSON file ({ servers: McpServerConfig[] }). When present and
   * non-empty, the mcp.* meta-tools connect lazily to those servers (on-demand — no per-turn tool
   * tax). Default `config/mcp.json`; absent/empty ⇒ MCP is off and the meta-tools report so.
   */
  mcpConfigPath?: string;
  auditPath?: string;
  guards?: GuardLimits;
  maxParallel?: number;
  /** Ambient watch rules (default: an urgent/asap/important/emergency keyword watch). */
  triggers?: TriggerRule[];
  ambientLimiter?: RateLimiter;
  /** Injectable for tests; defaults to a Bedrock-backed registry. */
  registry?: ProviderRegistry;
  /** Debug trace: log recall, world-state, every tool call/response, policy verdicts, and ambient
   * events to stderr. Channel-agnostic — enabled the same way on every channel. */
  debug?: boolean;
  /**
   * How a closed episode is distilled. "llm" asks the model (falling back to extractive on any
   * failure); "extractive" is offline and deterministic. Default "extractive"; the channels opt in
   * to "llm". ALIL_SUMMARIZER=extractive forces extractive regardless.
   */
  episodeSummarizer?: "llm" | "extractive";
  /** Model for "llm" distillation. Default ALIL_SUMMARY_MODEL, else `modelId`. */
  summaryModelId?: string;
  /** Cadence of the background idle-episode sweep (default 60s). */
  episodeSweepMs?: number;
  /** Token budget for prior conversation in each turn's context (default 16k, ≤ 80 lines). */
  historyTokens?: number;
  /** Telemetry emitter (tests inject one); `false` disables. Default: per-process JSONL under
   * `<stateDir>/logs/` (see app/observability.ts; ALIL_TELEMETRY=0 also disables). */
  telemetry?: Telemetry | false;
}

export interface RunTurnOptions {
  label?: string;
  signal?: AbortSignal;
  preempt?: boolean;
  /** Files the operator attached this turn (already placed via alil.ingestion.receive). */
  attachments?: Attachment[];
  /** Run this one turn under a specific lens (null = no lens) instead of the channel's active one
   * — e.g. a reminder fires in the lens it was created under. */
  lens?: string | null;
}

/**
 * Alil — the assembled, channel-agnostic assistant. One instance owns the boundary, brain,
 * memory, world-model, scheduler, ambient bus, and plan service; a channel drives it through
 * runTurn / runPlan / ingestEvent and is notified of proactive output. Built by createAlil().
 */
export class Alil {
  readonly channel: string;
  readonly #binding: ChannelBinding;
  readonly #brain: Brain;
  readonly #queue = new TurnQueue();
  readonly #planService: PlanService;
  readonly #eventBus: EventBus;
  readonly #audit: AuditSinkLike; // tapped when debug is on
  readonly #ledger: AuditLedger; // the real ledger (verify/tail)
  readonly #logger: DebugLogger | null;
  readonly #memory: MemorySystem | null;
  readonly #episodes: EpisodeManager | null;
  readonly #world: WorldStore;
  readonly #dossier: DossierStore;
  readonly #ingestion: IngestionStore;
  readonly #scheduler: Scheduler | null;
  readonly #mcp: McpRegistry | null;
  readonly #lenses: LensService;
  readonly #registry: ProviderRegistry;
  readonly #defaultModel: string;
  readonly #actions: ActionSink;
  readonly #episodeSweepMs: number;
  readonly #historyTokens: number;
  readonly #telemetry: Telemetry;
  readonly #heartbeats: Heartbeats;
  readonly #sessionGrant: SessionGrant;
  readonly #stop: StopSwitch;
  readonly #running: RunningRegistry;
  #stopPoll: ReturnType<typeof setInterval> | null = null;
  #monitor: InvariantMonitor | null = null;
  #sweepTimer: ReturnType<typeof setInterval> | null = null;
  #sweeping = false;
  #prefsMigrationTried = false; // one-time-per-process guard for the canonical→dossier prefs move

  constructor(_config: AlilConfig, binding: ChannelBinding, built: BuiltCore) {
    this.channel = binding.channel;
    this.#binding = binding;
    this.#brain = built.brain;
    this.#actions = built.actions;
    this.#planService = built.planService;
    this.#audit = built.auditSink;
    this.#ledger = built.ledger;
    this.#logger = built.logger;
    this.#memory = built.memory;
    this.#episodes = built.episodes;
    this.#world = built.world;
    this.#dossier = built.dossier;
    this.#ingestion = built.ingestion;
    this.#scheduler = built.scheduler;
    this.#eventBus = built.eventBus;
    this.#mcp = built.mcp;
    this.#lenses = built.lenses;
    this.#registry = built.registry;
    this.#defaultModel = _config.modelId;
    this.#episodeSweepMs = _config.episodeSweepMs ?? 60_000;
    this.#historyTokens = _config.historyTokens ?? DEFAULT_HISTORY_TOKENS;
    this.#telemetry = built.telemetry;
    this.#heartbeats = built.heartbeats;
    this.#sessionGrant = built.sessionGrant;
    this.#stop = built.stop;
    this.#running = built.running;
    this.#recoverInterruptedTurn();
  }

  /** Lenses: the store (list/get/write) and the channel's active lens. Read-only for the model. */
  get lenses(): LensService {
    return this.#lenses;
  }

  /**
   * Switch this channel's lens (null = no lens). OPERATOR-ONLY by construction: only channel
   * commands and the UI call this — no tool can, so neither the model nor tainted content can
   * switch a lens. Recorded in the audit ledger.
   */
  setLens(id: string | null): Lens | null {
    const from = this.#lenses.activeId();
    const lens = this.#lenses.set(id);
    this.#audit.append("lens.switch", { channel: this.channel, from, to: lens?.id ?? null });
    return lens;
  }

  /** Recompute every episode's keyword-derived tags against the current lens definitions. */
  async retagEpisodes(): Promise<number> {
    if (!this.#memory) return 0;
    const registry = this.#lenses.registry();
    const n = await this.#memory.store.retagEpisodes((t) => registry.derive(t));
    this.#audit.append("lens.retag", { channel: this.channel, changed: n });
    return n;
  }

  /** The model for a turn: the lens's model when it names one the registry can serve. */
  #modelFor(lens: Lens | null): string {
    if (!lens?.model || lens.model === this.#defaultModel) return this.#defaultModel;
    try {
      this.#registry.resolve(lens.model);
      return lens.model;
    } catch {
      this.#audit.append("lens.model-unavailable", { lens: lens.id, model: lens.model });
      return this.#defaultModel;
    }
  }

  /** The world-model, for channels that want to surface present-tense state. */
  get world(): WorldStore {
    return this.#world;
  }
  /** The operator dossier, for channels that surface a "who you are" view. */
  get dossier(): DossierStore {
    return this.#dossier;
  }
  /** The on-demand MCP registry (or null when no servers are configured), for a read-only MCP view. */
  get mcp(): McpRegistry | null {
    return this.#mcp;
  }
  /** The ingestion boundary: a channel adapter calls `alil.ingestion.receive(file)` to place an
   *  inbound attachment in the sandbox (tainted `ingested`) before running a turn with it. */
  get ingestion(): IngestionStore {
    return this.#ingestion;
  }
  get audit(): AuditLedger {
    return this.#ledger;
  }
  get memoryOn(): boolean {
    return this.#memory !== null;
  }
  /** The memory system (or null), for channels that surface memory dashboards. */
  get memory(): MemorySystem | null {
    return this.#memory;
  }
  /** Prospective memory store (or null), for the browser "Later" view. */
  get prospective(): ProspectiveStore | null {
    return this.#memory?.prospective ?? null;
  }

  /**
   * One-time, boundary-gated migration of the operator's standing preferences/rules out of
   * canonical memory into the dossier `preferences.md`. A SINGLE approval authorizes the whole
   * move (create + forget happen atomically in the migration tool). Idempotent: a no-op once
   * preferences.md exists, and only attempted once per process. Returns the tool result, or a
   * skip note when there's nothing to do.
   */
  async migratePreferences(): Promise<ToolResult> {
    if (!this.#memory || this.#dossier.get("preferences")) {
      return { actionId: "prefs-migration", outcome: "ok", summary: "no migration needed" };
    }
    // Only surface an approval when there is actually something to move. On a fresh install with no
    // canonical preferences/rules, proposing the write would interrupt the operator's first turn to
    // migrate nothing — so skip silently until real preferences exist.
    const plan = await planPreferencesMigration(this.#memory.store);
    if (plan.facts.length === 0) {
      return { actionId: "prefs-migration", outcome: "ok", summary: "no migration needed (no canonical preferences)" };
    }
    return this.#actions.submit({
      action: {
        id: `prefs_migration_${Date.now()}`,
        tool: "dossier.migratePreferences", args: {},
        effect: "write", reversible: false, risk: "medium", classified: false,
        provenance: { origin: "operator", channel: this.channel },
      },
    });
  }

  /** Run one turn on the shared queue: assemble context, think, record to timeline + audit. */
  async runTurn(text: string, provenance: Provenance, opts: RunTurnOptions = {}): Promise<BrainTurn> {
    // One id for the whole turn: every telemetry event, ledger record and timeline line it writes
    // carries it, so a turn can be followed across all three. Never part of an approval binding.
    // Captured at enqueue: a Stop pressed while this turn waits in the queue stops it too.
    const stopSignal = this.#stop.signal();
    const ctx: TurnContext = { turnId: newTurnId(), channel: this.channel, ...(opts.label ? { label: opts.label } : {}) };
    const enqueuedAt = Date.now();
    return withTurn(ctx, () => this.#runTurn(ctx, enqueuedAt, text, provenance, { ...opts, signal: anySignal(stopSignal, opts.signal)! }));
  }

  async #runTurn(ctx: TurnContext, enqueuedAt: number, text: string, provenance: Provenance, opts: RunTurnOptions): Promise<BrainTurn> {
    // First operator turn on this process: propose the one-time preferences migration through the
    // boundary (parks for approval like any write). Guarded so a decline doesn't re-propose forever.
    if (!this.#prefsMigrationTried && this.#memory && (provenance.origin === "operator" || provenance.origin === "user_channel")) {
      this.#prefsMigrationTried = true;
      await this.migratePreferences().catch((err) => this.#telemetry.error("prefs.migrate", err));
    }
    // An inbound operator message is itself an event: fire any matching event-intentions so a
    // reminder gated to "when we chat on Oct 5" can trigger. Fire-and-forget — the delivered
    // reminder turn (system provenance, so it won't re-fire) queues behind this one.
    if (this.#scheduler && (provenance.origin === "operator" || provenance.origin === "user_channel")) {
      void this.#scheduler
        .fireEvent({ channel: this.channel, text, ...(provenance.sender ? { from: provenance.sender } : {}), provenance })
        .catch((err) => this.#telemetry.error("scheduler.fireEvent", err));
    }
    // The queue may start this callback from another turn's async chain; re-enter our context.
    return this.#queue.submit((queueSignal): Promise<BrainTurn> => withTurn(ctx, () => this.#markRunning(ctx.turnId, () => this.#lenses.withTurnLens(opts.lens, async (): Promise<BrainTurn> => {
      const startedAt = Date.now();
      const at = new Date(startedAt).toISOString();
      const lens = this.#lenses.active();
      const episodeId = this.#episodes ? await this.#episodes.beginTurn(at) : "ep";
      ctx.episodeId = episodeId;
      if (lens) ctx.lens = lens.id;
      const sent = (opts.attachments ?? []).filter((a) => PLACED_ATTACHMENT.test(a.path))
        .map((a): AttachmentRef => ({ path: a.path, filename: a.filename, kind: a.kind, bytes: a.bytes, ...(a.sha256 ? { sha256: a.sha256 } : {}), ...(a.caption ? { caption: a.caption } : {}) }));
      const attachments = episodeAttachments(sent, this.#memory?.timeline.attachmentsIn(episodeId) ?? []);
      const input: BrainInput = {
        sessionId: this.channel,
        message: { text, provenance },
        history: this.loadHistory(),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      this.#logger?.turnStart(this.channel, opts.label ?? "turn", text, provenance);
      const lensField = lens ? { lens: lens.id } : {};
      this.#telemetry.emit("turn.start", {
        label: opts.label ?? "turn", origin: provenance.origin, queueWaitMs: startedAt - enqueuedAt,
        historyLines: input.history.length, attachments: sent.length, ...lensField,
      }, { text });
      // The operator's message is durable BEFORE the model runs (history was read above, so it isn't
      // duplicated into this turn's context). A crash, error, or cancel can lose the reply — never
      // the message. Every user line gets exactly one answering line (reply or harness note), which
      // is what lets a restart detect a turn that was cut off (#recoverInterruptedTurn).
      this.#memory?.timeline.append({ at, channel: this.channel, provenance, episodeId, role: "user", text, turnId: ctx.turnId, ...lensField, ...(sent.length > 0 ? { attachments: sent } : {}) });
      const signal = anySignal(queueSignal, opts.signal);
      if (signal) ctx.signal = signal; // the boundary, executor and tools read it (Hard Stop)
      const modelId = this.#modelFor(lens);
      let turn: BrainTurn;
      try {
        turn = await this.#brain.run(input, { ...(signal ? { signal } : {}), ...(modelId !== this.#defaultModel ? { modelId } : {}) });
      } catch (err) {
        this.#recordReply(episodeId, lensField, undefined, `crashed: ${err instanceof Error ? err.message : String(err)}`);
        const durationMs = Date.now() - startedAt;
        this.#telemetry.emit("turn.end", { stopReason: "crash", durationMs, model: modelId }, { error: err instanceof Error ? err.message : String(err) });
        this.#audit.append("turn", { channel: this.channel, episodeId, turnId: ctx.turnId, stopReason: "crash", durationMs, ...(opts.label ? { label: opts.label } : {}), ...lensField });
        throw err;
      }
      this.#logger?.turnEnd(turn);
      const interruption =
        turn.stopReason === "complete" ? null
        : turn.stopReason === "aborted" ? "cancelled"
        : turn.stopReason === "guard_halt" ? `halted: ${turn.haltReason ?? "guard"}`
        : turn.haltReason ?? turn.stopReason;
      this.#recordReply(episodeId, lensField, turn.assistantText, interruption, actionTrail(turn));
      const durationMs = Date.now() - startedAt;
      const u = turn.usage;
      this.#telemetry.emit("turn.end", {
        stopReason: turn.stopReason, durationMs, iterations: turn.iterations, toolCalls: turn.results.length,
        model: modelId, replied: !!turn.assistantText?.trim(), ...(u ? { usage: u } : {}),
        ...(turn.haltReason ? { haltKind: haltKind(turn) } : {}),
      }, { reply: turn.assistantText ?? "", ...(turn.haltReason ? { haltReason: turn.haltReason } : {}) });
      this.#audit.append("turn", {
        channel: this.channel, episodeId, turnId: ctx.turnId, iterations: turn.iterations, stopReason: turn.stopReason, durationMs,
        ...(u ? { tokens: u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens, costUsd: Math.round(u.costUsd * 1e6) / 1e6 } : {}),
        toolCalls: turn.results.length,
        ...(opts.label ? { label: opts.label } : {}), ...lensField, ...(modelId !== this.#defaultModel ? { model: modelId } : {}),
      });
      return turn;
    }))), opts.preempt ? { preempt: true } : {});
  }

  /**
   * Record the answer to the user line just written: the reply, and — when the turn did not
   * complete — a harness-authored note saying so, so the next turn knows no (full) reply was sent
   * instead of contradicting the operator about a conversation it has no record of.
   */
  #recordReply(episodeId: string, lensField: { lens?: string }, reply: string | undefined, interruption: string | null, trail: string | null = null): void {
    if (this.#memory) {
      const note = interruption !== null
        ? interruptedNote(interruption) + (trail ? `\n\nWhat I had done before the interruption:\n${trail}` : "")
        : reply === undefined ? "[harness note] I finished without a text reply." : null;
      const text = [reply, note].filter((t): t is string => !!t).join("\n\n");
      // A finished turn's trail is kept beside the reply (not in it), for loadHistory to show the
      // next few turns what was actually done; an interrupted turn already carries it in its note.
      const kept = interruption === null && trail ? { toolCalls: { trail } } : {};
      const turnId = currentTurn()?.turnId;
      this.#memory.timeline.append({
        at: new Date().toISOString(), channel: this.channel,
        provenance: note ? { origin: "system" } : { origin: "model" },
        episodeId, role: "assistant", text, ...lensField, ...kept, ...(turnId ? { turnId } : {}),
      });
    }
    this.#episodes?.endTurn(new Date().toISOString());
  }

  /**
   * On startup: if this channel's last timeline line is an unanswered user message, the previous
   * process died mid-turn. Record that, so the next turn sees the message AND that it went
   * unanswered (the message itself was saved before the model ran).
   */
  #recoverInterruptedTurn(): void {
    if (!this.#memory) return;
    const last = this.#memory.timeline.workingSet(40).filter((l) => l.channel === this.channel).at(-1);
    if (!last || last.role !== "user") return;
    this.#memory.timeline.append({
      at: new Date().toISOString(), channel: this.channel, provenance: { origin: "system" },
      episodeId: last.episodeId, role: "assistant", text: interruptedNote("the process stopped before I replied"),
      ...(last.lens ? { lens: last.lens } : {}),
    });
    this.#audit.append("turn.recovered", { channel: this.channel, episodeId: last.episodeId, userSeq: last.seq });
  }

  /** Decompose + execute (subagent-backed, parallel) a goal. Serialized on the shared queue. */
  async runPlan(goal: string, opts: PlanRunOptions = {}): Promise<PlanResult> {
    const result = await this.#queue.submit(() => this.#planService.run(goal, opts));
    this.#audit.append("plan", { channel: this.channel, goal, status: result.status, nodes: result.nodes.length, replans: result.replans });
    return result;
  }

  /**
   * Submit an operator-initiated action (e.g. a Later-view button) through the SAME policy
   * boundary the model's tool calls cross — so a UI-driven write is gated/approved/audited
   * identically. Not the model: provenance is operator, so it's never a way to bypass approval.
   */
  async submitAction(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    const action: ActionContract = {
      id: `ui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      tool, args,
      effect: "write", reversible: false, risk: "medium", classified: false,
      provenance: { origin: "operator", channel: this.channel },
    };
    return this.#actions.submit({ action });
  }

  /** Inject an ambient event: recorded (tainted) in the world-model, may wake an unprompted turn. */
  async ingestEvent(raw: Partial<IncomingEvent>): Promise<void> {
    await this.#eventBus.ingest(toIncomingEvent(raw));
  }

  /** Prior turns as brain history (shared shape across channels). */
  loadHistory(): TranscriptLine[] {
    if (!this.#memory) return [];
    // Bounded by tokens, not rows: 40 pasted documents and 40 one-word replies are very different
    // contexts. A row ceiling stays as a backstop.
    const lines = fitToTokenBudget(this.#memory.timeline.workingSet(HISTORY_MAX_LINES), {
      maxTokens: this.#historyTokens,
      estimate: (l) => estimateTokens(l.text ?? "") + (trailOf(l)?.length ?? 0) / 4,
    }).lines;
    // Only the most recent trails ride along: enough to remember what was just done, without
    // every past turn's tool list crowding the context.
    const withTrail = new Set(lines.filter((l) => l.role === "assistant" && trailOf(l) !== null).slice(-RECENT_TRAILS).map((l) => l.seq));
    return lines.flatMap((l): TranscriptLine[] => {
      // Say where each prior message came from: one conversation spans Telegram, browser and CLI.
      if (l.role === "user" && l.text !== undefined) return [{ t: "user", at: l.at, channel: l.channel, provenanceId: l.provenance.origin, text: `[via ${l.channel}] ${l.text}` }];
      if (l.role === "assistant" && l.text !== undefined) {
        const trail = withTrail.has(l.seq) ? trailOf(l) : null;
        return [{ t: "model", at: l.at, text: trail ? `${l.text}\n\n[harness record — actions taken in that turn]\n${trail}` : l.text }];
      }
      return [];
    });
  }

  start(): void {
    this.#scheduler?.start();
    this.#startEpisodeSweep();
    this.#startMonitor();
    // A Stop pressed in another process reaches this one within about a second.
    this.#stopPoll ??= setInterval(() => {
      if (this.#stop.poll()) this.#onStopped("another channel");
    }, 1_000);
    this.#stopPoll.unref?.();
  }
  stop(): void {
    if (this.#stopPoll) clearInterval(this.#stopPoll);
    this.#stopPoll = null;
    this.#scheduler?.stop();
    this.#eventBus.stop();
    if (this.#sweepTimer) clearInterval(this.#sweepTimer);
    this.#sweepTimer = null;
    this.#monitor?.stop();
    this.#monitor = null;
  }

  /** The telemetry emitter (for channel adapters to record their own events). */
  get telemetry(): Telemetry {
    return this.#telemetry;
  }

  /**
   * The operator's shared 30-minute "allow all" (src/policy/approval/session-grant.ts). One grant
   * for every channel: started here or by "approve + 30 min" on a prompt, visible and revocable from
   * the UI, Telegram and the terminal. Null when none is active.
   */
  sessionGrant(): SessionGrantState | null {
    return this.#sessionGrant.active();
  }

  /** Start (or extend to a full 30 minutes) the shared grant. Recorded in the audit ledger. */
  startSessionGrant(): SessionGrantState {
    const g = this.#sessionGrant.start(this.channel);
    this.#audit.append("grant.session", { event: "start", id: g.id, by: g.by, expiresAt: new Date(g.expiresAt).toISOString(), via: "command" });
    return g;
  }

  /** End the shared grant now. Returns the grant that was active, if any. Recorded in the ledger. */
  revokeSessionGrant(): SessionGrantState | null {
    const g = this.#sessionGrant.revoke();
    if (g) {
      this.#audit.append("grant.session", { event: "revoke", id: g.id, by: this.channel, startedBy: g.by });
    }
    return g;
  }

  /**
   * Hard Stop: immediately stop what Alil is doing, in every channel — the running turn and any
   * queued behind it, a pending approval, a running tool (shell: its whole process group) — and end
   * allow-all. A message sent after the stop runs normally. Recorded in the audit ledger.
   */
  hardStop(): { grantEnded: boolean; stopped: string[] } {
    // What was running, in any channel — so the reply can say what was stopped (or that nothing was).
    const stopped = [...new Set(this.#running.list().map((r) => r.channel))];
    const rec = this.#stop.stop(this.channel);
    const g = this.revokeSessionGrant();
    this.#audit.append("hardstop", { by: this.channel, stoppedAt: new Date(rec.at).toISOString(), stopped, queued: this.#queue.depth, grantEnded: g !== null });
    this.#onStopped(this.channel, stopped, g !== null);
    return { grantEnded: g !== null, stopped };
  }

  /** Channels running a turn right now, in any process (for a Stop button: is there anything to stop?). */
  running(): RunningRow[] {
    return this.#running.list();
  }

  async #markRunning<T>(turnId: string, fn: () => Promise<T>): Promise<T> {
    this.#running.begin(turnId);
    try { return await fn(); } finally { this.#running.end(); }
  }

  #onStopped(by: string, stopped?: string[], grantEnded?: boolean): void {
    try { this.#binding.onStopped?.({ by, ...(stopped ? { stopped } : {}), ...(grantEnded !== undefined ? { grantEnded } : {}) }); } catch { /* display only */ }
  }

  /** Record that a long-running loop owned by the channel (e.g. the Telegram poller) is alive. */
  heartbeat(name: string): void {
    this.#heartbeats.beat(name);
  }

  /**
   * Readiness, not liveness: whether each part Alil depends on is actually working. `ok` is false
   * when any check fails; each check says why. Heartbeats include other processes' (shared through
   * memory.db), so the browser can see whether the Telegram poller is alive.
   */
  async health(): Promise<HealthReport> {
    const monitor = this.#ensureMonitor();
    const failing = new Set(await monitor.checkNow());
    const beats = this.#heartbeats.snapshot().map((b) => ({ ...b, stale: b.ageMs > HEARTBEAT_STALE_MS }));
    const checks: HealthReport["checks"] = {
      memory: { ok: !failing.has("memory.on"), ...(this.#memory ? {} : { detail: "memory.db unavailable" }) },
      ledger: { ok: !failing.has("ledger.verify"), ...(failing.has("ledger.verify") ? { detail: "hash chain does not verify — run `npm run audit`" } : {}) },
      heartbeats: { ok: !beats.some((b) => b.stale && b.process === this.channel), beats },
      queue: { ok: true, busy: this.#queue.busy, depth: this.#queue.depth },
      mcp: { ok: true, servers: this.#mcp?.status() ?? [] },
      telemetry: { ok: this.#telemetry.dropped === 0, dropped: this.#telemetry.dropped },
    };
    return {
      ok: Object.values(checks).every((c) => c.ok),
      process: this.channel, pid: process.pid, uptimeS: Math.round(process.uptime()),
      failing: [...failing],
      checks,
    };
  }

  #ensureMonitor(): InvariantMonitor {
    if (this.#monitor) return this.#monitor;
    const invariants = coreInvariants({
      ledger: this.#ledger,
      memoryOn: this.#memory !== null,
      heartbeats: this.#heartbeats,
      staleMs: HEARTBEAT_STALE_MS,
    });
    this.#monitor = buildMonitor(this.#telemetry, invariants, async (a) => {
      await this.#binding.notify?.(alertText(a), { source: "alert", label: a.id });
    });
    return this.#monitor;
  }

  #startMonitor(): void {
    this.#ensureMonitor().start(60_000);
  }

  /**
   * Close an idle episode in the background, off the turn queue, so distilling (possibly a model
   * call) never delays a reply and an episode becomes searchable without waiting for the next
   * message. One pass at start (catches an episode left open across a restart), then on a timer.
   */
  #startEpisodeSweep(): void {
    if (!this.#episodes || this.#sweepTimer) return;
    void this.sweepEpisodes();
    this.#sweepTimer = setInterval(() => void this.sweepEpisodes(), this.#episodeSweepMs);
    this.#sweepTimer.unref?.(); // don't keep the process alive just for the sweep
  }

  /** One sweep pass (never overlapping). Returns the id of the episode it closed, if any. */
  async sweepEpisodes(): Promise<string | null> {
    if (!this.#episodes || this.#sweeping) return null;
    this.#sweeping = true;
    try {
      return (await this.#episodes.sweep(new Date().toISOString()))?.id ?? null;
    } catch (err) {
      this.#audit.append("episode.sweep-error", { error: err instanceof Error ? err.message : String(err) });
      this.#telemetry.error("episodes.sweep", err);
      return null;
    } finally {
      this.#sweeping = false;
      this.#heartbeats.beat("episodes.sweep");
    }
  }
}

interface AuditSinkLike { append(evt: string, fields?: Record<string, unknown>): unknown }

/** A loop that hasn't beaten for this long is reported stale (scheduler 30 s, poller ≤ 65 s). */
const HEARTBEAT_STALE_MS = 5 * 60_000;

export interface HealthCheck { ok: boolean; detail?: string; [k: string]: unknown }

export interface HealthReport {
  ok: boolean;
  process: string;
  pid: number;
  uptimeS: number;
  /** Invariant ids failing right now. */
  failing: string[];
  checks: {
    memory: HealthCheck;
    ledger: HealthCheck;
    heartbeats: HealthCheck & { beats: Array<HeartbeatInfo & { stale: boolean }> };
    queue: HealthCheck & { busy: boolean; depth: number };
    mcp: HealthCheck & { servers: unknown[] };
    telemetry: HealthCheck & { dropped: number };
  };
}

/** Which guard/halt class a non-complete turn ended in (a bounded enum for telemetry). */
function haltKind(turn: BrainTurn): string {
  if (turn.stopReason === "aborted") return "aborted";
  if (turn.stopReason === "error") return /context window/.test(turn.haltReason ?? "") ? "context_overflow" : /malformed/.test(turn.haltReason ?? "") ? "malformed" : "provider_error";
  const r = turn.haltReason ?? "";
  for (const k of ["iteration cap", "timeout", "token budget", "cost budget", "stall", "error budget"]) if (r.startsWith(k)) return k.replace(/ /g, "_");
  return "guard";
}

interface BuiltCore {
  brain: Brain;
  actions: ActionSink;
  planService: PlanService;
  ledger: AuditLedger;
  auditSink: AuditSinkLike;
  logger: DebugLogger | null;
  memory: MemorySystem | null;
  episodes: EpisodeManager | null;
  world: WorldStore;
  dossier: DossierStore;
  ingestion: IngestionStore;
  scheduler: Scheduler | null;
  eventBus: EventBus;
  mcp: McpRegistry | null;
  lenses: LensService;
  registry: ProviderRegistry;
  telemetry: Telemetry;
  heartbeats: Heartbeats;
  sessionGrant: SessionGrant;
  stop: StopSwitch;
  running: RunningRegistry;
}

/**
 * Assemble the whole assistant once and bind it to a channel. Memory is optional — if it can't
 * open, the assistant still runs (no recall/timeline). Situational recall is ON for every channel
 * (the source of the earlier per-channel drift is removed here, structurally).
 */
export function createAlil(config: AlilConfig, binding: ChannelBinding): Alil {
  const registry = config.registry ?? new ProviderRegistry().register(new BedrockProvider());
  // Two different roots. The SANDBOX root is the filesystem jail the tools may touch (an operator
  // may point it at their home directory). The STATE dir is where Alil keeps its own runtime state —
  // ledger, world-model, memory DB, persona, lenses. They default to the same "workspace" folder but
  // must not be conflated: widening the jail must never move (or fork) Alil's memory. Point
  // ALIL_STATE_DIR / config.stateDir elsewhere to isolate a run completely.
  const sandboxRoot = config.sandboxRoot ?? process.env.ALIL_SANDBOX_ROOT ?? "workspace";
  const stateDir = config.stateDir ?? process.env.ALIL_STATE_DIR ?? "workspace";
  const audit = new AuditLedger(config.auditPath ?? `${stateDir}/logs/audit.jsonl`);
  // Telemetry (how things went: timings, sizes, outcomes) — per-process JSONL beside the ledger,
  // never inside it. Installed process-wide so deep components can report swallowed errors.
  const telemetry = buildTelemetry({ process: binding.channel, stateDir, ...(config.telemetry !== undefined ? { telemetry: config.telemetry } : {}) });
  installGlobalTelemetry(telemetry);
  telemetry.emit("process.start", { model: config.modelId });
  // Debug: one logger, wired below as the observer + recall/world/audit taps, so every channel
  // gets the same background trace from `--debug`.
  const logger = config.debug ? new DebugLogger() : null;
  const auditSink = tapAuditTelemetry(logger ? tapAudit(audit, logger) : audit, telemetry);
  const world = new WorldStore({
    path: config.worldPath ?? `${stateDir}/.alil/world.json`,
    markdownPath: config.worldMarkdownPath ?? `${stateDir}/WORLD.md`,
  });
  // Lenses (DESIGN §10b): operator-owned files, one active lens per channel (persisted in the memory
  // kv table once memory opens — the service restores it lazily on first use).
  const lensKv: { db?: MemorySystem["db"] } = {};
  const lensKey = `lens:${binding.channel}`;
  const lenses = new LensService({
    store: new LensStore(config.lensRoot ?? `${stateDir}/LENSES`),
    load: () => (lensKv.db?.prepare("SELECT value FROM kv WHERE key = ?").get(lensKey) as { value: string } | undefined)?.value ?? null,
    save: (id) => {
      if (!lensKv.db) return;
      if (id === null) lensKv.db.prepare("DELETE FROM kv WHERE key = ?").run(lensKey);
      else lensKv.db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(lensKey, id);
    },
  });
  /** The active lens, only if it weights this tier (a zero weight opts the tier out). */
  const lensFor = (tier: "procedures" | "episodes" | "dossier" | "canonical"): Lens | null => {
    const l = lenses.active();
    return l && l.surface[tier] > 0 ? l : null;
  };
  // Operator dossier: markdown files are the source of truth; the store reads/writes them and
  // renders the always-on operator preamble. Channel-agnostic, like the world-model. Tags go
  // through the shared lens tag registry so lens synonyms apply here too.
  const dossier = new DossierStore({ root: config.dossierRoot ?? `${sandboxRoot}/DOSSIER`, normalizeTags: (t) => lenses.registry().normalizeAll(t) });
  // One sandbox jail, shared by the executor's filesystem tools and the ingestion boundary, so an
  // attachment lands in the same workspace doc.read/fs.read later resolve paths against.
  const sandbox = new Sandbox(sandboxRoot);
  const ingestion = new IngestionStore({ sandbox });

  // Memory (optional). Recall ON by default for ALL channels; canonical stays standing context.
  let memory: MemorySystem | null = null;
  let episodes: EpisodeManager | null = null;
  let knowledge: KnowledgeSource | undefined;
  let memoryPort: MemoryPort = { recall: async () => [] };
  const memCtx: { store?: MemoryStore } = {};
  const prospCtx: { store?: ProspectiveStore } = {};
  try {
    memory = openMemory({ path: config.dbPath ?? process.env.ALIL_DB ?? `${stateDir}/memory.db` });
    // seedMemoryInstructions is async; fire-and-forget is fine (idempotent, best-effort refresh).
    void seedMemoryInstructions(memory.store);
    memCtx.store = memory.store;
    prospCtx.store = memory.prospective;
    lensKv.db = memory.db;
    // Auto-inject only the recent episodes; canonical is standing context, and searching past
    // memory is a tool the model invokes (memory.query / memory.procedure.search), not a redundant
    // per-turn semantic push. PLUS: context-triggered intentions whose cue is relevant to this turn
    // (facts-for-later), hydrated to what to surface — the §D context trigger.
    const baseRecall = new MemoryRecall(memory.store, { includeCanonical: false, semantic: false });
    const mem = memory; // narrow for the closure
    memoryPort = {
      async recall(query: string): Promise<Fragment[]> {
        const [eps, facts, lensEps] = await Promise.all([baseRecall.recall(query), matchContextFacts(mem, query), lensEpisodes(mem, lenses, query)]);
        const have = new Set(eps.map((f) => f.source));
        return [...eps, ...lensEps.filter((f) => !have.has(f.source)), ...facts];
      },
    };
    // Tagged canonical facts render only while a lens with an overlapping tag is active.
    knowledge = new CanonicalKnowledge(memory.store, { lensTags: () => lensFor("canonical")?.tags ?? [] });
    episodes = new EpisodeManager({
      db: memory.db,
      timeline: memory.timeline,
      store: memory.store,
      summarizer: episodeSummarizer(config, registry),
      onMemoryWrite: (e) => {
        auditSink.append("episode.distill", {
          episodeId: e.episodeId, lines: e.lines, ...(e.via ? { via: e.via } : {}), ...(e.fallbackReason ? { fallbackReason: e.fallbackReason } : {}),
        });
        telemetry.emit("episode.distill", {
          episodeId: e.episodeId, lines: e.lines, summaryChars: e.summary.length, facts: e.salientFacts.length, pinned: e.pinned.length,
          ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}), ...(e.via ? { via: e.via } : {}),
        }, { summary: e.summary, ...(e.fallbackReason ? { fallbackReason: e.fallbackReason } : {}) });
      },
      tagger: () => { const r = lenses.registry(); return (t: string) => r.derive(t); },
    });
  } catch (err) {
    // Native module / DB unavailable — run without persistence rather than crash.
    telemetry.error("memory.open", err);
  }
  const heartbeats = newHeartbeats(binding.channel, memory ? kvHeartbeatStore(memory.db) : undefined);
  // Shared across processes through memory.db; without memory it is this process's alone.
  const sessionGrant = new SessionGrant({ channel: binding.channel, ...(memory ? { store: kvSessionGrantStore(memory.db) } : {}) });
  const stop = new StopSwitch(memory ? { store: kvStopStore(memory.db) } : {});
  const running = new RunningRegistry({ channel: binding.channel, ...(memory ? { store: kvRunningStore(memory.db) } : {}) });

  // On-demand MCP layer: load server configs (if any) and build a lazily-connecting registry. The
  // mcp.* meta-tools are always advertised (3 stable, cheap entries), but individual MCP tool
  // schemas are NEVER injected into context — the model discovers them via mcp.search/inspect.
  const mcpRegistry = loadMcpRegistry(config.mcpConfigPath ?? "config/mcp.json", mcpTelemetry(telemetry, `${stateDir}/.alil/mcp-pins.json`));

  // Executor registry = the advertised tools PLUS the operator-only migration tool (not in the
  // model-facing catalog, so the model never sees it; reachable only via alil.migratePreferences()).
  const tools = new ToolRegistry([...DEFAULT_TOOLS, dossierMigratePreferences]);
  // Retag episodes after a lens file is written (its keywords may surface old history).
  const onLensChanged = async (): Promise<void> => {
    if (!memory) return;
    const r = lenses.registry();
    const changed = await memory.store.retagEpisodes((t) => r.derive(t));
    auditSink.append("lens.retag", { channel: binding.channel, changed });
  };
  const boundary = new PolicyBoundary({
    // Base policy + the active lens's overlay. LayeredRuleSource keeps only deny/ask overlay rules
    // and the base mode, so a lens can only tighten.
    rules: new LayeredRuleSource(new YamlRuleSource(config.policyPath ?? "config/policy.yaml"), () => lenses.overlay()),
    tools,
    hooks: [credentialBlock],
    executor: new Executor({
      sandbox,
      reads: new ReadTracker(),
      memory: memCtx,
      prospective: prospCtx,
      world: { store: world },
      dossier: { store: dossier },
      lens: { service: lenses, onChanged: onLensChanged },
      ...(mcpRegistry ? { mcp: { registry: mcpRegistry } } : {}),
      ...(binding.sendFile ? { channel: { sendFile: binding.sendFile } } : {}),
    }),
    approvals: binding.approvals,
    grants: new GrantStore(),
    sessionGrant,
    // Allow-all is shown, never silent.
    onAutoApproved: ({ action, grantId }) => binding.onAutoApproved?.({
      tool: action.tool, args: argsPreview(action.args), grantId, ...(currentTurn()?.turnId ? { turnId: currentTurn()!.turnId } : {}),
    }),
    // Alil's own source/config/ledger/memory: critical to write, however the path is spelled.
    protectedPath: selfProtection({ sandboxRoot, repoRoot: REPO_ROOT, stateDir }),
    workspaceRoot: sandboxRoot,
    audit: auditSink,
    lensId: () => lenses.activeId(),
    turnId: () => currentTurn()?.turnId,
    // A high-risk action tainted ONLY by files the operator uploaded is asked, not denied.
    ...(memory ? { operatorUpload: operatorUploadCheck({ sandboxRoot, lookup: (p) => memory!.timeline.findAttachment(p) }) } : {}),
  });

  const observer = composeObservers(binding.observer, logger, telemetryObserver(telemetry));
  const ports: BrainPorts = {
    memory: tapRecallTelemetry(logger ? tapRecall(memoryPort, logger) : memoryPort, telemetry),
    skills: { eligible: async () => [] },
    tools: new RegistryToolCatalog(DEFAULT_TOOLS),
    prompt: new PromptAssembler(new FilePersonaSource(config.personaPath ?? `${stateDir}/SOUL.md`), {
      env: { now: () => new Date() },
      ...(knowledge ? { knowledge } : {}),
      lens: () => { const l = lenses.active(); return l ? lensPromptLayer(l) : null; },
    }),
    actions: boundary,
    world: logger ? tapWorld(world, logger) : world,
    profile: { preamble: () => { const l = lensFor("dossier"); return dossier.operatorPreamble(l ? { title: l.title, tags: l.tags } : null); } },
    context: { blocks: (input) => lensContextBlocks(memory, lenses, input) },
    observer,
  };
  const brain = new Brain({ modelId: config.modelId, guards: config.guards ?? guardsFromEnv(), ...(config.providerRetry ? { retry: config.providerRetry } : {}) }, registry, ports);

  const planService = new PlanService({
    registry, modelId: config.modelId, catalog: new RegistryToolCatalog(DEFAULT_TOOLS),
    boundary, world, maxParallel: config.maxParallel ?? 2,
    // A proven method is a ready-made plan: offer the lens-focused top matches to the planner.
    ...(memory ? {
      methods: async (goal: string) => {
        const hits = await memory!.store.searchProcedures(goal, 3, { lens: lenses.focus("procedures") });
        return hits.map((h) => ({ name: h.name, trigger: h.trigger, abstractMethod: h.abstractMethod, tainted: isTaintedProv(h.provenance) }));
      },
    } : {}),
    // Plan-node subagents inherit the lens's focus (stance), never its authority.
    subagentPromptSuffix: () => { const l = lenses.active(); return l ? lensPromptLayer(l) : null; },
  });

  // The core needs `alil` to route scheduled/ambient turns; build the plumbing that closes over it.
  let alil: Alil;
  const scheduler = memory
    ? new Scheduler({
        store: memory.prospective,
        deliver: async (intention: Intention, event?: IncomingEvent) => {
          const tainted = !!event && (event.provenance.origin === "ingested" || (event.provenance.taintedBy?.length ?? 0) > 0);
          const provenance: Provenance = tainted
            ? { origin: "system", taintedBy: event!.provenance.taintedBy ?? [event!.channel] }
            : { origin: "system" };
          const banner = event ? `[event trigger fired: ${event.channel}] ` : "[scheduled reminder fired] ";
          // Fires in the lens it was created under (null ⇒ explicitly no lens).
          const turn = await alil.runTurn(`${banner}${intention.action}`, provenance, { label: "intention", lens: intention.lens });
          await binding.notify?.(turn.assistantText ?? "(no text)", { source: "scheduled", label: intention.title });
        },
        onTick: () => heartbeats.beat("scheduler.tick"),
      })
    : null;

  const eventBus = createAmbientBus({
    world, audit: auditSink,
    ...(scheduler ? { scheduler } : {}),
    ...(config.triggers ? { triggers: config.triggers } : {}),
    ...(config.ambientLimiter ? { limiter: config.ambientLimiter } : {}),
    // Lens-owned keyword watches, re-read per event so they follow the lens files.
    dynamicTriggers: () => lenses.list().lenses.flatMap((l) => l.triggers.map((t) =>
      keywordTrigger(`lens:${l.id}:${t.name}`, t.keywords, (e) => `${t.instruction ? `${t.instruction}\n\n` : ""}${defaultInstruction(`lens:${l.id}:${t.name}`, e)}`))),
    onWake: async (w) => {
      // A lens-owned watch wakes its turn in that lens.
      const lensWake = /^lens:([a-z][a-z0-9-]*):/.exec(w.rule)?.[1];
      const turn = await alil.runTurn(w.instruction, w.event.provenance, { label: `ambient:${w.rule}`, ...(lensWake ? { lens: lensWake } : {}) });
      await binding.notify?.(turn.assistantText ?? "(no action)", { source: "ambient", label: w.rule });
    },
  });

  alil = new Alil(config, binding, { brain, actions: boundary, planService, ledger: audit, auditSink, logger, memory, episodes, world, dossier, ingestion, scheduler, eventBus, mcp: mcpRegistry, lenses, registry, telemetry, heartbeats, sessionGrant, stop, running });
  return alil;
}

/**
 * Context trigger (§D): find context-intention cues relevant to the current turn and hydrate each
 * to what it wants surfaced. Only live (pending, trigger=context) items; a tainted cue surfaces
 * with its ingested provenance so the model treats it as untrusted data.
 */
const CONTEXT_COOLDOWN_MS = 30 * 60_000; // don't re-surface the same fact within this window

async function matchContextFacts(mem: MemorySystem, query: string): Promise<Fragment[]> {
  const now = Date.now();
  const hits = await mem.store.searchContextCues(query, 4);
  const out: Fragment[] = [];
  for (const h of hits) {
    const it = mem.prospective.get(h.id);
    if (!it || it.status !== "pending" || it.trigger !== "context") continue;
    // Cooldown: skip a fact surfaced very recently, so it doesn't repeat on every turn of a burst.
    if (it.lastSurfacedAt !== null && now - it.lastSurfacedAt < CONTEXT_COOLDOWN_MS) continue;
    out.push({
      text: `You saved this for when "${h.cue}" comes up: ${it.action}`,
      provenance: h.provenance,
      source: `intention:${h.id}`,
    });
    mem.prospective.markSurfaced(h.id, now);
  }
  return out;
}

const TRAIL_MAX = 20;

/**
 * The work an interrupted turn did, one line per action: tool, compact args, outcome, and the
 * first line of the harness-authored result summary (never raw tool output). Saved with the
 * interruption note so a follow-up "continue" knows what already happened (files written,
 * packages installed, what failed) instead of starting over or drifting to another topic.
 */
function actionTrail(turn: BrainTurn): string | null {
  const rows = turn.proposedActions.map((p, i) => {
    const r = turn.results[i];
    const outcome = r ? `${r.outcome}${r.summary ? `: ${r.summary.split("\n")[0]!.slice(0, 140)}` : ""}` : "not run";
    return `- ${p.action.tool} ${compactArgs(p.action.args)} → ${outcome}`;
  });
  if (rows.length === 0) return null;
  const dropped = rows.length - TRAIL_MAX;
  return [...(dropped > 0 ? [`- …${dropped} earlier action${dropped === 1 ? "" : "s"}`] : []), ...rows.slice(-TRAIL_MAX)].join("\n");
}

/** Args as compact JSON: long strings (file contents, scripts) become a length, so paths stay visible. */
function compactArgs(args: Record<string, unknown>): string {
  const json = JSON.stringify(args, (_k, v) => (typeof v === "string" && v.length > 80 ? `<${v.length} chars>` : v));
  return json.length > 160 ? `${json.slice(0, 160)}…` : json;
}

function interruptedNote(reason: string): string {
  return `[harness note] My reply to this message was interrupted (${reason}) — no complete reply was sent. Pick up from the operator's message above.`;
}

function isTaintedProv(p: Provenance): boolean {
  return p.origin === "ingested" || (p.taintedBy?.length ?? 0) > 0;
}

/**
 * The lens stream for the per-turn episode push: up to two lens-relevant past sessions matching
 * this message (beyond the recent ones already pushed). Empty with no lens / zero episode weight.
 * Taint rides along on each hit's provenance.
 */
async function lensEpisodes(mem: MemorySystem, lenses: LensService, query: string): Promise<Fragment[]> {
  const focus = lenses.focus("episodes");
  if (!focus || !query.trim()) return [];
  const hits = await mem.store.searchEpisodes(query, 4, { lens: focus });
  return hits.filter((h) => h.lensMatch).slice(0, 2).map((h) => ({
    text: `(${focus.id} lens · ${h.when ?? "undated"}) ${h.text}`,
    provenance: h.provenance,
    source: `episode:${h.episodeId}`,
  }));
}

const METHODS_PREVIEW_MAX = 8;

/**
 * Extra per-turn context blocks:
 *  - with a lens active: a capped METHODS PREVIEW — names + triggers of the lens's proven methods
 *    (never their steps; those stay pull-only via memory.procedure.fetch), so the model doesn't
 *    forget it has domain expertise to search.
 *  - with no lens active: a one-line SUGGESTION when a trusted message clearly matches a lens.
 *    Suggest only — the model can't switch lenses, and tainted input never produces a suggestion.
 */
async function lensContextBlocks(mem: MemorySystem | null, lenses: LensService, input: BrainInput): Promise<string[]> {
  const lens = lenses.active();
  if (lens) {
    if (!mem || lens.surface.procedures <= 0) return [];
    const mine = (await mem.store.procedureList())
      .filter((p) => p.status === "active" && (p.lens === lens.id || p.tags.some((t) => lens.tags.includes(t))))
      .sort((a, b) => (b.successes - b.failures) - (a.successes - a.failures) || b.uses - a.uses)
      .slice(0, METHODS_PREVIEW_MAX);
    if (mine.length === 0) return [];
    const rows = mine.map((p) => `- ${p.name} — when ${p.trigger}${isTaintedProv(p.provenance) ? " ⚠untrusted" : ""}`);
    return [`[lens methods · ${lens.id}]\nProven methods you have for this lens (fetch one with memory.procedure.fetch before improvising):\n${rows.join("\n")}`];
  }
  const p = input.message.provenance;
  const trusted = (p.origin === "operator" || p.origin === "user_channel") && !(p.taintedBy?.length);
  if (!trusted) return [];
  const suggestion = lenses.registry().suggest(input.message.text);
  return suggestion
    ? [`[lens suggestion]\nThis looks related to the "${suggestion.title}" lens (/lens ${suggestion.id}). If a focused session would help, you may suggest the operator switch; you cannot switch it yourself.`]
    : [];
}

/** The repository root (this file is src/app/core.ts). */
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** One line, at most 160 chars, for showing an auto-approved call. */
function argsPreview(args: Record<string, unknown>): string {
  const s = JSON.stringify(args);
  return s.length > 160 ? `${s.slice(0, 159)}…` : s;
}

/** An AbortSignal that fires when either input signal aborts (for merging queue + caller cancel). */
function anySignal(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  const inputs = [a, b].filter((s): s is AbortSignal => !!s);
  if (inputs.length === 0) return undefined;
  if (inputs.length === 1) return inputs[0];
  // AbortSignal.any holds its sources weakly: the long-lived Stop signal gains no listener per turn.
  return AbortSignal.any(inputs);
}

/**
 * Load MCP server configs from a JSON file and build a lazily-connecting registry, or return null
 * when the file is absent/empty/invalid (MCP off — the meta-tools then report "no servers"). The
 * file shape is `{ "servers": McpServerConfig[] }`. Connections are deferred until the model first
 * uses mcp.search/inspect/call, so a missing binary never blocks startup — it surfaces as a call
 * failure the model can report. A malformed config is ignored rather than crashing the app.
 */
function loadMcpRegistry(path: string, observer?: McpObserver): McpRegistry | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { servers?: McpServerConfig[] };
    const servers = (parsed.servers ?? []).filter((s) => s && typeof s.name === "string" && s.name.length > 0);
    if (servers.length === 0) return null;
    return new McpRegistry({ configs: servers, transportFactory: sdkTransportFactory, ...(observer ? { observer } : {}) });
  } catch (err) {
    reportError("mcp.config", err, { path });
    return null; // malformed config or read error ⇒ MCP off, never a startup crash
  }
}

// PLACED_ATTACHMENT (app/uploads.ts) is the path shape the ingestion store produces; anything else
// a channel hands in (a forged or stale path) is neither listed nor remembered, nor trusted as an
// upload by the policy boundary.
/** At most this many files listed per turn; the newest win. */
const MAX_LISTED_ATTACHMENTS = 10;

/**
 * The files referenceable this turn: those sent with this message, then the rest sent earlier in the
 * open episode (newest first, each path once). Scoped to the episode on purpose: when it closes the
 * listing ends, while the files themselves stay on disk under attachments/.
 */
function episodeAttachments(sent: AttachmentRef[], earlier: AttachmentRef[]): AttachmentRef[] {
  const seen = new Set(sent.map((a) => a.path));
  const prior: AttachmentRef[] = [];
  for (const a of [...earlier].reverse()) {
    if (seen.has(a.path) || !PLACED_ATTACHMENT.test(a.path)) continue;
    seen.add(a.path);
    prior.push({ ...a, earlier: true });
  }
  return [...sent, ...prior].slice(0, MAX_LISTED_ATTACHMENTS);
}

/** The episode summarizer the config asks for; "llm" calls the summary model with no tools. */
export function episodeSummarizer(config: AlilConfig, registry: ProviderRegistry): EpisodeSummarizer {
  const kind = process.env.ALIL_SUMMARIZER === "extractive" ? "extractive" : (config.episodeSummarizer ?? "extractive");
  if (kind === "extractive") return new ExtractiveSummarizer();
  const model = config.summaryModelId ?? process.env.ALIL_SUMMARY_MODEL ?? config.modelId;
  return new LlmSummarizer({
    complete: async (system, user) => {
      const { spec, provider } = registry.resolve(model);
      const res = await provider.invoke(
        { model, system, messages: [{ role: "user", content: user }], maxOutputTokens: 2_000 },
        spec,
        AbortSignal.timeout(120_000),
      );
      return res.text ?? "";
    },
  });
}

/** How many of the latest finished turns show their action trail in history. */
const RECENT_TRAILS = 3;
const HISTORY_MAX_LINES = 80;
const DEFAULT_HISTORY_TOKENS = 16_000;

function trailOf(l: { toolCalls?: unknown }): string | null {
  const t = (l.toolCalls as { trail?: unknown } | undefined)?.trail;
  return typeof t === "string" && t.length > 0 ? t : null;
}
