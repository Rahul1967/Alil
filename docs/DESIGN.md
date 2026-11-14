# Alil — a JARVIS-class assistant harness with structural guardrails

**Consolidated design · v0.4 · 2026-09-29**
Basis: deep-research run (24 sources, 23 adversarially verified claims; run `wf_8f86dc94-b17`), plus
the Phase-2 JARVIS-fit evaluation and the memory/dossier/ingestion design rounds.

A personal AI assistant runtime where the model decides *what* to do and the harness decides
*whether and how* it happens. Responsible-AI enforcement and human-in-the-loop (HITL) approval are
core runtime infrastructure — not prompts, not plugins.

> **This is the single design document.** It consolidates what were previously separate design and
> plan files (DESIGN, PLAN, phase-2-plan, operator-dossier, prospective-memory, channel-ingestion).
> The memory subsystem keeps its own deep reference in [MEMORY.md](MEMORY.md); engineering
> checklists live in [BEST_PRACTICES.md](BEST_PRACTICES.md). `DESIGN.html` is a published-artifact
> mirror of this file — edit this Markdown, not the HTML.
>
> Sections **01–05** are the harness architecture and guardrails (the trust layer). Sections
> **06–10** are the cognitive organs built on top (present-tense world-model, planning, ambient
> perception, subagents, prospective memory, the operator dossier, file ingestion, and lenses —
> §10b, specialized focus over one mind). Section **11**
> is the as-built code map and current status; **12** is history and roadmap.

---

## 01 · Goals

Every serious harness surveyed — OpenClaw, Claude Agent SDK, OpenHarness, SemaClaw, Hermit —
converges on the same skeleton: a streaming agent loop, a tool registry, lifecycle hooks, memory,
and channel adapters. The differentiation is not the loop. It is what SemaClaw calls *harness
engineering*: the infrastructure that turns an unconstrained model into a controllable, auditable
system. The verified security literature shows every incumbent fails there in specific, repeatable
ways. Alil's design goals are those failures, inverted.

| Tenet | Meaning |
|---|---|
| **Structural, not conventional** | Guardrails enforced in code below the model's reach. Prompt-level policy is advisory; the policy engine is law. |
| **Core owns approvals** | Policy and approval decisions live in the runtime core. Pluggable executors, skills, and channels can request — never decide. |
| **HITL without fatigue** | Risk-tiered, differentiated approval prompts. Users approve plans and grant scoped, expiring authority — not an endless stream of identical dialogs. |
| **Fail closed** | No UI to ask? Default deny. Approved file changed? Deny. Unsigned skill? Deny. Ambiguity resolves to the safe side. |
| **Files are truth** | Memory, persona, world-state, dossier, and grant history are plain markdown in git. A vector/sqlite index sits beside the files for recall, never as the source of truth. |
| **The model proposes, the boundary decides** | Every side effect — from any channel, skill, subagent, planner node, or ambient wake — crosses exactly one `PolicyBoundary.submit`. No slice adds a second execution path. |

## 02 · Architecture

Four trust zones. Untrusted content enters at the top; privileged execution sits at the bottom
behind a single policy boundary. The design deliberately rejects OpenClaw's per-layer,
per-call-site trust checks in favor of one unified enforcement point every side effect must cross.

```
┌───────────────────────────────────────────────────────────────────────┐
│ CHANNELS — multi-platform I/O                    trust: untrusted     │
│  chat adapters (terminal · browser · Telegram) — see §11 for built    │
│  email/calendar/web/file ingestion (ingested content = untrusted)     │
│  approval clients (control UI · mobile — operator identity verified)  │
└───────────────────────────────┬───────────────────────────────────────┘
      all inbound content tagged with provenance (channel, sender, trust class)
┌───────────────────────────────▼───────────────────────────────────────┐
│ GATEWAY — control plane                          trust: system        │
│  session router (identity ↔ session across channels)                  │
│  ★ ApprovalManager — serializes pending approvals; binds each grant   │
│    to an immutable action payload                                     │
│  ★ audit ledger — append-only (hash-chained): every decision, who     │
│    approved, provenance chain                                         │
│  scheduler + event bus (heartbeat, cron routines, ambient ingestion)  │
└───────────────────────────────┬───────────────────────────────────────┘
┌───────────────────────────────▼───────────────────────────────────────┐
│ AGENT RUNTIME — the loop            trust: model output = untrusted   │
│  agent loop: assemble context → reason → act → observe                │
│    (iteration cap, timeout, budget guard, stall detection)            │
│  context assembler ([operator] · [current state] · recalled memory ·  │
│    [attachments] · skills — every fragment carries provenance)        │
│  planner: plan → execute → observe → replan over the inner loop       │
│  subagents (scoped delegation, narrower tools; never inherit          │
│    elevated modes)                                                    │
│  world-model (present tense) · dossier (operator model) · memory      │
└───────────────────────────────┬───────────────────────────────────────┘
              every tool call crosses exactly ONE gate
╔═══════════════════════════════▼═══════════════════════════════════════╗
║ POLICY BOUNDARY — single enforcement point                            ║
║  ★ policy engine: hooks → deny → ask → mode → allow → human callback  ║
║  ★ semantic action model: typed action contracts, not lexical shell   ║
║    parsing; unparseable = ask                                         ║
║  ★ provenance check: actions traced to injected untrusted content     ║
║    get escalated (context manipulation defense)                       ║
╚═══════════════════════════════╤═══════════════════════════════════════╝
        approved actions only, payload bound at approval time
┌───────────────────────────────▼───────────────────────────────────────┐
│ EXECUTION — privileged, isolated       trust: privileged, sandboxed   │
│  tool executor (typed input validation on every tool; idempotency     │
│    keys on side effects)                                              │
│  sandbox (workspace jail, default-on; TOCTOU/symlink-checked paths)   │
│  skill runtime (signed skills only; capability manifest enforced;     │
│    content sanitized before model ingestion) — planned, see §11       │
└───────────────────────────────────────────────────────────────────────┘
```

Two structural choices matter most:

1. **The policy boundary is singular** — channels, skills, subagents, planner nodes, and executors
   all funnel through it, so a fix at the boundary fixes every path. (The verified OpenClaw analysis
   showed per-call-site enforcement makes cross-layer attacks "systematically resistant to
   layer-local remediation.") A type-level guard prevents a stray `Executor` being constructed
   off-path.
2. **The ApprovalManager lives in the gateway, not the agent runtime** — approvals are resolved by
   verified operator clients over a separate channel the model cannot write to.

**Channel binding.** A channel supplies *only* what is channel-specific: how the operator approves,
how a proactive message is delivered, an optional file-send/-receive capability, a per-turn trace.
Everything else — brain, boundary, memory, world-model, planner, subagents, dossier, ingestion —
comes from the shared core, so every channel has identical capabilities by construction. Adding a
channel = implement the binding interface; nothing in the core changes.

## 03 · Permission & HITL specification

### The approval pipeline

Every tool call is evaluated in a fixed order. Earlier stages short-circuit later ones; the
ordering encodes the safety philosophy: hard blocks first, human judgment last.

1. **`guard hooks`** — Deterministic pre-execution code: credential-path blocks, outbound-content
   scanning, audit taps. Run on *every* call — including in permissive modes. A `deny` here is final.
2. **`deny rules`** — Declarative hard blocks (paths, commands, hosts). Cannot be loosened at
   runtime by any mode, approval, or skill — config can only be tightened, never relaxed, by later
   layers.
3. **`ask rules`** — Declarative escalations: actions that always require a human regardless of mode
   (payments, bulk sends, deletes, new outbound destinations).
4. **`session mode`** — The default posture: `plan` (no writes) · `default` (ask on write/execute) ·
   `trusted` (allowlist runs silently) · `auto` (sandbox-only). Modes may loosen as trust builds,
   but never past deny/ask rules.
5. **`allow rules`** — The allowlist — expressed as typed action contracts (tool + argument
   constraints), *not* lexical command strings. Anything the semantic model can't classify falls
   through to step 6.
6. **`human approval`** — The backstop. The gateway broadcasts a differentiated, risk-tiered
   approval request to operator clients; the grant binds the exact action payload. No UI reachable →
   default deny.

**Verdict precedence** when multiple sources answer: `deny` > `defer` > `ask` > `allow`. Strictest
wins — a single `deny` blocks the action regardless of every other signal.

### Who decided (approval attribution)

The ledger names the actor that actually ended an approval. An approval port reports a
non-approval with an `outcome`: `declined` (a human said no → `resolution: declined, by:
operator`), `timeout` (nobody answered → `resolution: timeout, by: harness`) or `unreachable`
(the channel could not be reached → `resolution: no-channel, by: harness`). A port that gives no
outcome is recorded as `by: unknown` — the record never claims a human acted when none did. Every
resolved approval also records `approvalWaitMs`.

Each approval request also says whether a standing grant would be honoured (`grantable`) and, if
not, why (`notGrantableBecause`): a tainted, high-risk, execute or `fresh` action is approved every
time. The per-tool `GrantStore` stays in the boundary but no channel offers it any more; the
session grant below replaced it as the one way to stop repeated prompts.

### Session grant — "allow all for 30 minutes" (operator decisions 2026-11-10)

Research turns produced 16+ prompts per turn, and the per-tool grant could not cover tainted
actions, so it never helped. The operator chose one shared, time-boxed grant
(`src/policy/approval/session-grant.ts`):

- **One grant, every channel.** Stored in memory.db's `kv` table (`grant:session`), read fresh on
  every check, so a grant started in Telegram stops prompts in the browser and the terminal too.
  Started by "Approve + allow all 30 min" on any prompt, the 🔒/🔓 pill in the UI header, or
  `/grant`; ended by `/revoke`, the pill, Stop, or expiry. Starting again extends it to 30 min.
- **Shown, never silent.** Every call it approves is reported to the channel
  (`BoundaryDeps.onAutoApproved` → `ChannelBinding.onAutoApproved`): a live "🔓 auto-approved" line
  in the browser, one edited Telegram message per turn with a ⏹ Stop button, a line in the terminal.
- **It only answers questions.** Every `deny` (rules, provenance, credential hook, scheduling from a
  tainted turn) runs first and still denies.
- **Still asked while active** (`sessionGrantExclusion`): high-risk steps and commands; critical
  steps (Alil's own files, below); anything that can't be undone — editing, overwriting or deleting
  an existing file, forgetting, sending (tool `reversible: false`; `fs.write` of a NEW file refines
  to reversible); `fresh` rules — anything that costs money is marked so in `policy.yaml` (broker,
  payment MCP servers), as are lenses and the uploaded-file exception. Taint alone does not stop
  the grant: by the operator's choice, searches, crawls and new notes after a web read are covered.
  Known trade-off: a page read this turn could steer a covered network call (e.g. carry text out in a
  URL); every such call is shown, and Stop ends it.
- **Audited.** Ledger records `grant.session` start/revoke and each covered action as
  `resolution: grant-covered, sessionGrant: <id>`.
- **Fails closed.** An unreadable row, an expiry longer than 30 min after its start, or a start in
  the future is no grant. Without memory.db the grant is per-process.

### Hard Stop (operator decision 2026-11-10)

One button stops what Alil is doing, from any channel (`src/reliability/stop-switch.ts`): ⏹ in the
browser header (`POST /api/stop`), the ⏹ Stop button or `/stop` in Telegram, Ctrl-C during a turn
or `/stop` in the terminal. It aborts the running turn and every turn queued behind it (each turn
captures the switch's signal when enqueued; a message sent after the stop runs normally), resolves
pending approvals as not run (channels drop their prompts via `ApprovalRequest.signal`), cuts off a
running tool (the executor stops waiting; the shell runs commands in their own process group and
kills the whole group), and ends allow-all. Other processes see the stop through memory.db's `kv`
(`stop:requested`) within about a second; a stop recorded before a process started is ignored. The
turn's signal travels in the turn context (`TurnContext.signal`), so no tool signature changed.
Ledger: `hardstop` with the channel and what was running.

### Self-protection of Alil's own files

With the jail at the operator's home folder, Alil's source, config, ledger and memory database sit
inside it. A write to any of them (`src/policy/self-protect.ts`: repo `src`, `config`, `scripts`,
`ui`, `test`, `evals`, `.git`, package files; state `logs`, `.alil`, `memory.db*`, `SOUL.md`,
`LENSES`) is raised to `critical` in the boundary — always asked, never grant-covered, denied
outright after untrusted content. It is checked on the resolved real path, so `../`, absolute paths
and symlinks inside the jail can't route around it. Reads are not restricted by it.

### Approval binding (TOCTOU defense)

A grant is bound to a canonical execution context — working directory, exact arguments, environment
subset, pinned executable/file-content hash. `verifyBinding` recomputes independently from the live
action/environment (not a same-object self-comparison). If anything bound changes between approval
and execution, the run is denied and re-requested. The human approves *this action*, not a
description of one. This matters most for deferred/async approvals, which can resume a run after an
arbitrary wait.

### Scoped, expiring authority

The verified consent-fatigue research shows two failure modes: users approving reflexively because
prompts are frequent and identical, and one-time grants silently becoming standing authorization.
Alil's grants are therefore **task-scoped artifacts with explicit expiry**: "send up to 20 emails
for this newsletter task, valid 2 hours" — never "can send email." Approval prompts are risk-tiered
(visual severity, plain-language consequence statement) so a payment never looks like a file read.
For multi-step work, the human approves the *plan* once; execution below it stays bounded by the
plan's declared scope.

> **Non-negotiable:** approval logic lives only in the pipeline above. Nothing model-adjacent —
> skills, subagents, pluggable executors, planner nodes, ambient wakes, prompt content — can grant,
> widen, or bypass authority. Executors execute; the core decides.

## 04 · Threat model

Each row is a documented, adversarially verified failure in a shipping harness — and the Alil
design element that answers it.

| Threat | Evidence | Class | Alil mitigation |
|---|---|---|---|
| Lexical allowlist bypass | OpenClaw's exec allowlist assumes command identity is recoverable by parsing — defeated by line continuation, busybox multiplexing, GNU long-option abbreviation (arXiv 2603.27517, 3-0) | structural | Semantic action contracts instead of shell-string matching; unclassifiable commands fall through to human approval; sandbox limits blast radius when classification is wrong; command args scanned through credential globs so `shell:{command:"cat .env"}` is hard-denied |
| Context manipulation | Prompt injection operates *above* the policy layer — the engine sees a legitimate tool call with no visibility into adversarial intent (3-0) | structural | Provenance tagging on all context fragments; taint propagates from ingesting tools into subsequent same-turn actions so `escalateForProvenance` fires — a tainted action is raised toward **human judgment** (allow→ask; ask stays ask so the operator can still approve legitimate follow-up like searching after reading a page), and only a tainted **high/critical-risk** action is hard-denied (a delete/payment driven by injected content is blocked outright, never offered for reflexive approval). One narrow exception: a **high**-risk action (e.g. `shell`) tainted **only** by files the operator uploaded is asked fresh instead of denied — each source must have the ingestion store's path shape, have arrived on an operator message, and still match the SHA-256 recorded at upload (`src/app/uploads.ts`); any other source in the mix, an ingested-origin turn, a changed file or a critical-risk action keeps the hard deny; tool-result bodies fenced as untrusted before entering messages; outbound-content guard hook scans for exfiltration |
| Malicious skills | ClawHub skills run at operator trust, no signing, no sandbox; a two-stage dropper executed entirely in LLM context (2-1); ClawHavoc placed 1,100+ malicious skills | supply chain | Signed skills with capability manifests; skill content sanitized before entering model context; skill-originated tool calls carry skill provenance through the boundary (skill runtime is **planned**, see §11) |
| Approval-time drift | Approved commands modified before execution; TOCTOU flaws in path validation let sessions escape workspace boundaries | integrity | Grants bind canonical context (argv, env, cwd, executable/file hash); independent recompute; bound change ⇒ deny |
| Consent fatigue | Frequent, undifferentiated prompts train reflexive approval; one-time grants misread as standing authority | human factors | Risk-tiered prompt design; plan-level approval with bounded execution; task-scoped grants with expiry; grant ledger visible to the user |
| Exfiltration via outbound content | Link-preview injection exfiltrated data on Telegram/Discord with zero user interaction — no HITL gating on *output* | egress | Outbound messages are tool calls like any other: URL/destination allowlisting, new-destination escalation, egress guard hook on every channel adapter |
| Subagent privilege inheritance | In the Claude SDK, subagents inherit `bypassPermissions` from the parent and it cannot be overridden | escalation | Subagents never inherit elevated modes; each gets an explicit, narrower tool grant; elevation requires a fresh human approval (§09) |
| Headless bypass | Harnesses with no reachable approval UI either block forever or silently auto-approve | availability | Ask-fallback defaults to `deny` (fail closed); deferred approvals queue in the gateway and resume the run when an operator answers |
| SSRF / sandbox escape (unattended) | Symlink-out of the workspace; `web.fetch` redirect to cloud metadata (`169.254.169.254`) | structural | `Sandbox.resolve` checks lexical containment **and** realpaths the nearest existing ancestor (symlink defense); `web.fetch` re-validates on redirect |
| Audit tampering | Autonomy demands a trustworthy record of unattended action | integrity | Append-only, **hash-chained** ledger (`prevHash` per line); a verify pass detects truncation/rewrite. Multi-writer safe: every append takes `<ledger>.lock` and chains onto the last line on disk. A history broken before that is never edited: `npm run audit -- seal "<why>"` appends a `ledger.seal` with a SHA-256 of all prior bytes, so the chain verifies from the seal and the sealed part stays frozen |

## 05 · Memory & long-term state

Alil adopts the files-as-canonical-state pattern verified in Hermit and OpenClaw: agent memory,
persona, routines, world-state, the operator dossier, and grant history are plain markdown in a git
repository. Transparency is a Responsible-AI feature — the user can read, diff, and revert
everything the assistant believes and everything it has been permitted to do. Indexes (sqlite/FTS,
a vector store) sit beside the files for recall, never as the source of truth.

- `workspace/MEMORY.md` + dated logs — long-term facts and episodic history, git-versioned.
- `workspace/WORLD.md` ↔ `world.json` — present-tense world-model (§06).
- `workspace/DOSSIER/*.md` — the operator model (§08).
- `workspace/SOUL.md` — persona/self-model (§10).
- `GRANTS.md` — the human-readable mirror of the audit ledger: every active and expired authority.
- `skills/*/SKILL.md` — the ecosystem standard format; installation requires a signature and a
  capability manifest; content sanitized before model ingestion (planned).

The memory tiers (canonical, episodic, procedural) and their agentic read/write/forget model have
their own deep reference in **[MEMORY.md](MEMORY.md)**; that document tracks the built modules and
is kept current. The subsections below cover the future-directed tier and the cognitive organs that
were previously separate design rounds.

### 05a · Prospective memory (future-directed cognition)

Prospective memory is not "reminders." It is everything Alil has decided to bring back later — an
action to do, a fact to surface when relevant, a decision parked for a better moment, an
aspiration, a condition to watch. The failure mode to avoid is **proliferation** (five schemas,
five tools, five surfacing paths that drift). The design is the opposite: **one durable intention
store, varying along two axes, with pluggable triggers, a real lifecycle, and a kind-aware
surfacing policy.**

**Two axes.** Every item is `{ what it IS }` × `{ what surfaces it }`.
- **`kind`** (reminder/action · fact · decision/plan · watch · aspiration) is metadata that decides
  *how Alil surfaces or acts on it*, not how it is stored — the row stays uniform.
- **`trigger.type`** (time · event · context · manual) decides *which evaluator fires it*.

**Triggers are strategies over one table, each reusing existing infra:**

| Trigger | Evaluated by | Reuses |
|---|---|---|
| **time** (once/cron) | `Scheduler.due()` polls `fire_at` | scheduler |
| **event** (content + date window) | `ProspectiveStore.matchEvent()` | event bus, inbound-message-as-event |
| **context** | embed the cue at context-assembly, match against the turn, surface hits (with a re-surface cooldown) | the memory embedder + recall path |
| **manual/someday** | never auto-fires; appears in `remind.list` + a review digest | — |

The key unification: a context-triggered intention is "a note indexed for future relevance" —
exactly what vector recall already does for episodic memory. Facts-for-the-future are a
*configuration* of infrastructure already shipped, not new machinery.

**Lifecycle is where robustness lives:** snooze/defer, acknowledge + nag-until-done (auto-cancels on
ack), supersede (newer intent replaces older, history kept), expiry, dedup (`dedup_key`), and an
idempotent claim → deliver → settle handshake (crash-safe). A seeded **review digest** keeps
aspiration/someday items from rotting.

**Surfacing policy by kind:** `reminder` tells the user (optionally acts, gated); `fact` weaves
silently into the relevant turn, never interrupts; `decision` offers to resume; `watch` notifies on
condition; `aspiration` appears only in review.

**Tooling (small family, rich params):** `remind.create` (`kind` + one of `at|cron|event|context|
manual` + `expiresAt`/`dedupKey`), `remind.list`, `remind.snooze`/`remind.done`, `remind.cancel`.
Fewer tools with richer params keeps the model's choice about *the user's condition*, not *which
store to use*.

**Guardrails (prospective memory is a delayed-execution injection surface):** every `remind.*`
mutation is boundary-gated; a **tainted turn cannot schedule**; event/context fires **carry the
source's taint** (a fact harvested from a web page surfaces marked untrusted and can't drive a
sensitive action unprompted — otherwise it is a delayed prompt injection); firing **re-checks
permissions at fire time**.

**UI — the "Later" view.** A first-class browser view (beside Chat/Plan/Memory) that renders the
store grouped by kind with human-readable trigger text, a due-today badge, and gated
snooze/done/cancel actions — the same "state the user can see, trust, and manage" ethos as the
grant ledger. Read is free; every lifecycle tap crosses the boundary.

## 06 · World-model (the present tense)

A structured, persistent object holding *current* state — open tasks, tracked system states, recent
salient events — distinct from conversation history (raw turns), episodic memory (past), and
semantic memory (facts). The world-model is the *present tense*, and it is the keystone: every turn
reads it at assembly time and writes it at observe time.

```ts
interface WorldModel {
  tasks: TaskState[];     // in-flight goals + plan/step status (written by the planner, §07)
  systems: SystemState[]; // tracked external states: device/service snapshots (written by ambient, §08b)
  events: SalientEvent[]; // recent notable events, ring-buffered, each with provenance
  updatedAt: number;
}
```

- **Persistence:** `better-sqlite3` for structured lookup, with a committed markdown mirror
  (`workspace/WORLD.md`) as the files-as-truth canonical view — same pattern as memory. No vector
  index; this is structured lookup.
- **Integration:** the context assembler prepends a compact, fenced `[current state]` block (open
  tasks + cursor, tracked systems, last N events), each line carrying its provenance origin.
- **Writes are proposed tool calls** — `world.read` (allow, read-only), `world.track` / `world.note`
  (ask on write). The model never side-writes state directly. **Taint rolls up**: a task touched by
  a tainted event/system is itself tainted.

The feel this buys: a turn can answer "what's in flight right now?" from structured state, not by
re-reading chat history.

## 07 · Planning (plan → execute → observe → replan)

Wrap the inner reason→act→observe loop with explicit planning so a high-level goal decomposes into a
task graph, executes with checkpoints, and **replans on a guard trip instead of halting**.

```
receive goal
  → PLAN:    model proposes a PlanNode[] (DAG: id, description, deps, suggested tool(s)), schema-forced
  → persist plan into the WorldStore task (§06)
  → EXECUTE: run ready nodes (deps satisfied) via the existing act/observe loop, honoring guards
  → OBSERVE: write results to the world-model; mark nodes done/failed
  → CHECKPOINT: node failed / guard tripped / new info invalidates the plan → REPLAN
                (bounded replan budget, distinct from the iteration cap)
  → repeat until all nodes done / abandoned / replan budget exhausted
```

- **Reuse, don't replace.** Each node's execute/observe calls the *existing* Brain loop and
  `PolicyBoundary` unchanged. The planner decides *what/when*; the boundary still decides
  *whether/how* for every node's actions.
- **Guards as replan triggers.** A guard trip inside a node becomes an `ObservedFailure` fed to
  `replan`, not a hard stop — the fix for "gives up instead of replanning." A tripped *replan*
  budget is the real terminal halt.
- **HITL at plan altitude.** The whole `PlanNode[]` is presented for approval once; a task-scoped
  grant bounds the nodes' expected effects. A node proposing an action outside the approved plan's
  scope re-prompts. `plan` session mode decomposes and presents but executes nothing.

## 08 · Ambient ingestion, subagents, and file ingestion

### 08a · Ambient perception (unprompted action)

Promote the scheduler from "fire intentions I scheduled" to a real **event bus**: external sources
push/poll events → normalized → written to the world-model (tainted at the door) → a
**trigger/anomaly pass** may *start a turn unprompted*.

```
EventSource → normalize → WorldStore.applyEvent (tainted)
            → TriggerEvaluator (rule-based first; watch match / threshold cross / prospective event-intention)
            → if matched: enqueue an unprompted turn via TurnQueue, seeded with the event + world snapshot
```

- Reuses `Scheduler.fireEvent`'s claim→deliver→settle handshake and re-runs the boundary at fire
  time. Anomaly detection starts rule-based (thresholds, watched keys) — deterministic and
  auditable; a model classifier is a later add.
- **Unprompted turns run in a restricted mode** (no `trusted`/`auto` inheritance): everything
  effectful is `ask`. Ingested taint means the escalation fires. A rate/budget guard stops a chatty
  webhook DoS-ing the operator with approvals.
- Proactive output ("Sir, twelve missed calls") is itself a channel `send` tool call — gated like
  any egress, new-destination escalation included.

### 08b · Subagents (scoped parallel delegation)

Run independent plan nodes / sub-goals concurrently, each in a **narrower** tool grant, **never
inheriting** the parent's mode or grants.

- **Structural non-inheritance.** A subagent gets a *fresh* `PolicyBoundary` view scoped to
  `spec.tools` (⊆ parent's; cannot include what the parent lacks). Elevation requires a fresh human
  approval, enforced in the type — a subagent cannot construct a boundary with a superset of the
  parent's tools.
- **Shared world-model, isolated context.** Subagents read the same `WorldStore` but keep their own
  message history; results merge back via `applyEvent`/node completion. Concurrency is pool-bounded.

### 08c · Channel-agnostic file ingestion

Let an operator hand Alil a *file* — PDF, spreadsheet, photo — through any channel and have it
become model context through one shared, taint-fenced path. No per-channel parsing, no capability
drift between channels.

**One boundary; adapters do transport only.** A channel adapter's job ends at producing authenticated
bytes + filename + MIME; the shared `IngestionPort.receive()` does everything after:

1. **Sanitize + place** — reduce the operator name to a safe basename, write under
   `attachments/<YYYY-MM-DD>/` through the sandbox jail (traversal is reduced to a basename, verified),
   de-dupe collisions.
2. **Policy gate** — refuse protected names (`.env`/credential/secret/`.aws`) and oversized/empty
   files (10 MB cap, aligned with `doc.read`).
3. **Classify** — `document|image|text|data|other` from extension + magic-byte sniff (the channel's
   MIME is advisory).
4. **Taint** — every attachment carries `{ origin: "ingested" }`, so it slots into the *existing*
   taint model: it can propose (e.g. a dossier write) but never auto-commit — the same fence
   `web.fetch` and `doc.read` output already cross.

**How the model sees it.** A fresh attachment is listed in a small `[attachments]` block at the top
of the turn (path, kind, size, "open with doc.read / fs.read / vision.view") — the bytes are
**never auto-inlined**. The model opens what it needs on demand, keeping large files off the hot
context path. Extraction stays with the existing `doc.read` (PDF/DOCX/XLSX/CSV via an offline
extractor), `fs.read` (text), and `vision.view` (images — see below).

**Scoped to the episode.** The user line a file arrives with records its reference (timeline
`attachments` column), so the block lists every file sent *in the open episode* — on any channel,
across restarts — newest first, at most 10, earlier ones marked "sent earlier in this conversation".
When the episode closes (30 min idle) the listing ends; the files stay on disk under `attachments/`.
Only paths of the shape the store produces (`attachments/<day>/<sanitized name>`) are listed or
remembered, so a channel can't smuggle an arbitrary path in as an "attachment".

**Per-channel receiver** is the only new channel code: Telegram `getFile`→download by `file_id`
(document/photo); browser `POST /api/upload`; a future Slack `files.info`→`url_private_download`
with the bearer header. The boundary generalizes — everything downstream is channel-agnostic.

### 08c′ · Vision (the model can see)

Images become model context through the same grounded, taint-fenced path as any other read.
Modern vision LLMs are not an OCR stage — image bytes become tokens processed in the same pass as
text — so vision is a **provider-layer** concern (an image content block on a message), not a tool
that returns a transcription. The design follows the industry-convergent pattern (Anthropic image
blocks, Bedrock Converse `image` blocks, OpenAI `image_url`): the harness does transport +
encoding; the model does understanding.

- **`vision.view` (read-only, low-risk).** Loads an image from the sandbox, verifies the extension
  against the file's **magic bytes** (a mislabeled `.png` is refused, never handed to the provider
  with a wrong media type), caps size (5 MB — images balloon as base64), and returns the bytes as an
  image block. An optional `prompt` focuses the analysis.
- **Images ride the tool-result message.** The bytes travel back on the grounded
  `tool_use → tool_result` path (a `ToolResultBlock.images[]`), so they cross the **same untrusted
  fence** as `doc.read`/`web.fetch` output: `{ origin: "ingested" }`. An image can *inform* the
  model but cannot widen authority on its own — a receipt that "says" to send money is still tainted
  data, and any derived action re-crosses the boundary. This also satisfies grounding (§10a): a
  description is downstream of an observation the harness inserted.
- **Capability gating, graceful degrade.** The providers emit native image blocks only when the
  target model's `capabilities.vision` is true (composed image-then-text, per Anthropic's guidance);
  on a non-vision model the bytes are dropped and the tool's text summary stands — the turn degrades
  rather than erroring.

**Deferred:** an optional local Tesseract `doc.ocr` fallback for offline/air-gapped *text*
extraction (native vision handles the online path — see below), and terminal `!attach`.

### 08c″ · Scanned / image-only PDFs

A scanned PDF has no text layer, so the offline extractor flags those pages `imageOnly` rather than
guessing. `doc.read` now closes the loop: pass **`see: true`** and it renders the image-only pages
in the requested range to PNGs (via unpdf's `renderPageAsImage` + the `@napi-rs/canvas` backend,
both lazy-imported so a text-only deploy pays nothing) and attaches them on the **same
`images[]` → tool-result → provider path** as `vision.view` — so the pages cross the identical
ingested-taint fence and are shown only to a vision-capable model. Rendering is capped
(5 pages/call; narrow `pages` for more), and when no canvas backend is present the tool degrades to
the existing "not transcribed" note instead of failing. This makes native vision the OCR path for
scanned documents; a separate Tesseract engine stays an optional offline fallback, not a
prerequisite.

### 08d · MCP (external tools, on-demand)

Alil connects to [Model Context Protocol](https://modelcontextprotocol.io) servers, but **never
injects their tool schemas into context** — the well-documented "tools tax" (10k–130k tokens/turn
across multiple servers, which also *lowers* selection accuracy). Instead the model gets three
small, always-on native meta-tools and discovers external tools progressively (the official
catalog → inspect → execute pattern):

- `mcp.search({query})` — deterministic BM25-lite over cached tool *names + one-liners* (no
  schemas). Read/low; auto-allowed.
- `mcp.inspect({server,name})` — the full schema + effect classification for ONE tool. Read/low.
- `mcp.call({server,name,args})` — invoke it. Declared **execute/high so the boundary ALWAYS gates
  it** (never auto-allowed, never grant-covered — an external call reaches arbitrary code). The
  result is tagged `{origin:"ingested"}`, so it is fenced and taints follow-on actions (cross-tool
  output is untrusted input — prompt-injection defense).

The advertised tool array stays a stable 3 entries regardless of how many servers/tools exist, so
provider prompt-caching isn't invalidated. Design properties:

- **Lazy + memoized.** `McpRegistry` connects to a server only on first use and caches its
  `tools/list`; a missing binary surfaces as a call failure, never a startup crash.
- **Effect-aware reliability.** Per-call timeout (with cancellation), retry with backoff+jitter for
  **read-only** tools only (a write is never auto-retried — no duplicated side effects), and a
  per-server circuit breaker that fails fast when a server is down. The breaker
  (`src/reliability/circuit-breaker.ts`, reusable) counts **logical calls**, not retry attempts —
  a call that fails all its retries is one failure — and has a real half-open state: after the
  cool-down exactly one probe goes through; its failure re-opens at once, its success closes. MCP's
  `isError:true` is a normal response surfaced as a recoverable observation, not a transport error.
- **Bounded results.** One `mcp.call` result is cut to `maxResultChars` (default 20 000, per-server in
  `config/mcp.json`) with a note saying how much was dropped and how to narrow the call — a crawled
  page can be 150k chars, and the result is replayed in every later model call of the turn.
- **Conservative classification.** A tool is `read`/low only if it declares `readOnlyHint`;
  everything else is a `write` (destructive → high). Server `minEffect` can only raise caution.
- **Transport-isolated.** The MCP SDK lives behind one `McpTransport` adapter (stdio,
  **Streamable HTTP** and legacy **HTTP+SSE**), so the registry/tools are SDK-free and unit-testable
  with a mock. Config: `config/mcp.json` (empty ⇒ MCP off). `headers` take `${ENV_VAR}` so tokens
  stay in `.env`; a missing variable fails the connect.
- **Crawler servers (`guardUrls`).** A server that fetches URLs for Alil (Crawl4AI, started by
  `npm run crawl4ai` on 127.0.0.1 with a bearer token and hooks off) has its own egress outside
  web.fetch's SSRF guard. With `guardUrls: true`, `registry.call` (so `mcp.batch` too) refuses the
  call unless every URL argument is http(s), carries no credentials, and resolves only to public
  addresses; other schemes (`file:`, `raw:`, `gopher:`…) anywhere in the args are refused.
  Residual gap: redirects and sub-resources the crawler follows itself. Its fetch tools (`md`, `html`, `crawl`)
  are pinned `network`/low, so each call asks like web.fetch; `execute_js`, `screenshot` and `pdf`
  are left unpinned (execute/high, hard-denied when tainted): the last two return an ~80k-char base64
  blob as text. Inline hook code is refused by the server itself since 0.9.0. Output is `ingested` like every MCP result.
- **Idempotency + freshness.** A **write** call carries a deterministic idempotency key
  (sha256 of server+name+args) so a retry/resume can't duplicate a side effect on a server that
  honors it; reads don't. A server's `notifications/tools/list_changed` invalidates the cached
  schemas (also via `refresh()`).
- **Batch (safe code-mode).** `mcp.batch` runs a short host-side pipeline of calls so large
  intermediate results never pass through context — a later step's string arg can reference an
  earlier step's result via `{{stepId}}`, and only compact summaries return. It is the SAFE subset
  of programmatic tool calling: **no model-authored code runs**, so no execution sandbox is needed.
  Also execute/high (boundary-gated), tainted, stops at the first failing step. Full code-mode
  (arbitrary model-written code in an isolate) is deliberately deferred — Alil's existing `Sandbox`
  is a filesystem jail, not a code-execution boundary, and `node:vm` is not a security boundary; a
  real isolate (`isolated-vm`/Wasm) would be a new heavy dependency + security review, so it stays
  an explicit future decision rather than shipped unsafely.

## 09 · Operator dossier (the model of the user)

JARVIS's superpower was never the tools — it was that every tool call was conditioned on a deep,
evolving model of **the operator**. The dossier is that model: who they are, what they prefer, what
they own, who's around them, and how they change over time — stored as human-readable `.md` files
Alil creates, updates, and supersedes through the boundary.

| Tenet | Meaning |
|---|---|
| **Markdown is truth** | Each fact lives in a plain `.md` file the operator can read, hand-edit, and git-diff. Any index (sqlite later) is a *rebuildable projection*. Mirrors `WORLD.md` ↔ `world.json`. |
| **Frontmatter + body** | A flat YAML frontmatter block is the queryable "row" (type, tags, dates, description, status, confidence, provenance); the markdown body is the free-form content Alil evolves. One file is both a database row and a document. |
| **Two axes of labeling** | `type` = what the file *is* (open vocabulary); `tags` = what it's *about* (controlled vocabulary). Querying joins the two. |
| **A per-file `description` contract** | A self-describing field telling Alil how to read and update *this* file without guessing — a deliberate improvement over a human-written vault for an AI-*written* one. |
| **Alil owns the files** | Alil decides when to create, update, supersede, or delete files, and how many — whatever it takes to store the operator's data faithfully. |
| **Every commit is gated; never delete a fact silently** | A dossier write is a proposal crossing the boundary; the operator approves; ingested/tainted content can propose but never commit. Supersede (dated) rather than overwrite, so the trajectory stays reconstructable. |

- **Open-vocabulary `type`.** Well-known types (identity, preferences, note, person, account, loan,
  document, event, index) get routing + light body skeletons; an invented lowercase type (vehicle,
  subscription, pet…) routes to its own `<type>s/` folder with no code change. `type` is the
  authoritative discriminator; directories are a soft convention.
- **Controlled tag vocabulary** (financial, health, family, friends, work, future-plans, documents,
  facts, admin, personal, legal, travel) anchors the model so it reuses tags; normalized on write
  (lowercase, hyphenate, synonym-map).
- **Always-on `[operator]` block.** `identity.md` + the high-confidence slice of `preferences.md`
  render into every turn, capped (~400 tokens), composed ahead of `[current state]`. Everything else
  is on-demand via `dossier.query`/`dossier.read` — this avoids re-bloating context.
- **Query is frontmatter-scan first.** For one operator (tens–hundreds of files) scanning is
  instant; sqlite/FTS is a deferred, rebuildable optimization that nothing in the write path depends
  on.
- **Write tools, all boundary-gated:** `dossier.create` · `dossier.update` · `dossier.supersede`
  (never hard-delete a fact) · `dossier.delete` (high-risk). Reads: `dossier.query` · `dossier.read`
  · `dossier.timeline`.
- **Trajectory layer (automatic).** The differentiator nobody in the LLM-memory space ships:
  modeling the operator *changing over time*. Following the event-sourcing pattern (ActiveGraph) and
  bi-temporal fact tracking (Zep/Graphiti), and kept **selective** (Chronos: only real state
  transitions, not a firehose): the store **auto-emits an `event` file** on a material transition —
  a fact created ("began tracking"), a status change including supersede, a fact field changing
  (old → new: `balance 71391 → 40445`, `purpose changed`), or a rewritten body — carrying `when` (a
  resolved ISO datetime), `domain` (the subject's primary tag), and `subject` (the slug). `event`
  files are the append-only log; **`timeline.md` is a pure projection regenerated from them** on
  every transition (grouped by domain, newest first), so it can never drift and is rebuildable at
  any time. Guards against a cascade: `event`/`index` and the operator-self singletons never emit
  events. Bookkeeping fields (tags, description, confidence) and as-of dates are not transitions.
  "What changed recently" is a cheap read via `dossier.timeline` (or the `event` files directly).
- **No overwrite loses history.** Before an update rewrites the body, changes a *defining* field, or
  changes status, the complete previous file is saved under `.history/<slug>/<timestamp>.md` in the
  same atomic commit (`DossierStore.versions(slug)`; a dot-dir, so never listed as a live fact). A
  *running* value (balance, outstanding, remaining…) changing alone isn't snapshotted: its old value
  is in the event.
- **Status is a lifecycle, nothing else:** `active | superseded | archived`, enforced on create and
  update. A descriptive state ("legacy", "low-activity") belongs in a `state` field or a tag; an
  off-vocabulary status already on disk reads as `active` with its wording kept as `state` (persisted
  on the next write), so active-only lookups never silently drop it.
- **Supersede, suggested at approval.** When `dossier.update` would change a defining field in place,
  the tool's `advise` hook puts a note on the operator's approval card (every channel): if the fact
  itself changed rather than being corrected, supersede + create instead. Advisory only, never a
  policy input.
- **Migration.** Operator identity/preferences moved out of canonical memory into the dossier via a
  one-time, single-approval, idempotent migration; canonical memory stops storing operator-about-self
  facts thereafter.
- **UI.** A browser Dossier tab (files grouped by type, tag/text filters) reads via `/api/dossier`;
  edits go through the boundary.

## 10 · Persona reconciliation

Keep the self-model matched to the machinery, so the promise stays honest.

- **`workspace/SOUL.md`** carries the identity/mandate. Anticipatory claims ("second brain
  throughout the timeline") are honored only once the organs that back them (world-model, ambient,
  dossier) exist; until then they are softened or feature-flagged so the self-model never writes
  checks the machinery can't cash.
- **The base prompt teaches the organs** as *guidance*, not enforcement (the boundary is still law):
  the `[operator]` and `[current state]` blocks are authoritative; attachments arrive listed, opened
  on demand, and are untrusted; the model may be woken by events it didn't ask for and should report
  proactively; it plans-then-executes multi-step goals. It keeps the strong invariants already there:
  no standing authority, verify-don't-assume, untrusted content is data, never self-refuse an
  available action.

### 10a · Grounding — success must be downstream of an observation

A language model has no memory of whether a side-effect actually happened; it emits whatever
completes the pattern, so "it's done / the file is at X / I confirmed it exists" can be generated
with no tool call behind it. This is *confabulation*, and it is not fixable by prompting — a
"verify, never assume" instruction is advisory and gets ignored under pressure (observed:
`base.ts` carried exactly that line while the model still fabricated a file move, its size, a
directory listing, and an absolute path). The field's consensus is architectural: **a claim of
success must be downstream of a real observation the harness inserted, and the only thing that can
change the world is a validated tool call.** (Sources: ReAct's grounded observation step;
Anthropic's `tool_use`→`tool_result` protocol where the model halts and the harness authors the
result; Aider's apply-then-show-git-diff; OpenHands/Devin where the sandbox terminal is ground
truth; Chain-of-Verification — which only helps when the verification consumes an *external* signal,
not a transcript re-read.)

Alil already has the two prerequisites most harnesses lack — a grounded tool loop (results fed back
verbatim, fenced by provenance) and a provenance/taint model. The missing piece is *enforcement*.
The structural mitigations, highest-leverage first:

1. **Harness-injected post-action verification.** A mutating tool may declare a `verify(args, ctx)`
   read-back; after a successful `run`, the executor calls it automatically and folds the result
   (`verified: …` / `VERIFICATION FAILED: …`) into the observation the model sees — *before* the
   model gets the turn back. Success is thereby structurally downstream of an independent check the
   model did not author. Implemented for `fs.write`/`fs.edit` and the `dossier.*` mutations
   (`src/execution/executor.ts`, per-tool `verify`); the base prompt teaches the model to obey a
   `VERIFICATION FAILED` line. (Extend to `world.*` and future mutating tools.)
2. **A done-claim gate (planned).** Before an assistant message reaches the user, scan it for
   completion claims and file paths; every asserted path must carry provenance from a successful
   `tool_result`, every "moved/created/deleted/confirmed" must map to a preceding successful call.
   On mismatch, don't send — inject a hard error observation and loop. This reuses the existing
   provenance/taint machinery to turn the advisory prompt line into an enforced invariant.
3. **Verbatim tool output.** Always feed back exit code + stdout + stderr, never a harness-summarized
   "ok" — a summarized success line reopens the gap.
4. **Never fabricate a path.** The model reports paths exactly as a tool returned them and cannot
   know the absolute host path from inside the jail (prompt-enforced; ideally validated).
5. **Telemetry — fabrication rate.** Count assistant turns that assert a completed side-effect with
   no matching successful `tool_result` in the preceding observations, ÷ total completion claims.
   Computable from the transcript; proves the mitigations work and catches regressions. (Planned.)

### 10b · Lenses (specialized focus over one mind)

A **lens** makes Alil specialized — a finance lens, a research lens, any domain the operator
defines — without making it a different agent. It sits in the intersection of two circles: *Alil*
(one continuous mind: all memory, the dossier, the world-model, every tool, the single boundary) and
*a domain specialist* (a domain stance, domain methods, domain tools first, domain-specific
caution). A lens changes **focus and strictness, never authority**.

It is deliberately not a subagent. A subagent (§08b) is a fresh Brain with no recall, no history,
and a narrowed tool grant — a disposable worker. A lens is Alil itself, looking through a filter.

| | Alil (no lens) | Alil + lens | Subagent |
|---|---|---|---|
| Identity / continuity | one mind | **the same mind** | throwaway worker |
| Memory | everything | **everything, lens-relevant surfaced first** | none |
| Tools | all | **all, lens-emphasized ranked first** | narrow subset |
| Policy | base rules | **base + tighten-only lens overlay** | base + scope deny |
| Learning | untagged | **stamped + tagged, so domain expertise accrues** | nothing persists |

**The harness is lens-agnostic.** No source file names a specific lens. Finance, research, health —
each is one data file. Every key the harness uses to surface related episodes, procedures, memory,
and tools is read from the active lens's definition, so creating a lens never requires code.

#### The lens file

`workspace/LENSES/<id>/LENS.md` — operator-owned Markdown, diffable like every other truth file.
The YAML frontmatter is the manifest; the body is the lens **stance** (how to reason in this
domain, what to flag, tone), rendered into the system prompt as an `## Active lens` layer after
`SOUL.md` and after the safety-critical base prompt, never before it.

```yaml
id: research
title: Research
tags: [research, papers, literature, experiments]   # what this lens is ABOUT
synonyms: { paper: papers, lit-review: literature, study: papers }
keywords: [arxiv, citation, hypothesis, dataset, benchmark, survey]
surface:              # per-tier boost weights for lens-relevant items (0 = no boost)
  procedures: 1.0
  episodes: 0.8
  dossier: 0.5
  canonical: 0.5
tools:
  emphasize: [web.search, web.fetch, doc.read]       # ranking only — never grants
  mcpServers: [arxiv]
triggers: []          # optional ambient watch rules owned by this lens
model: null           # optional model override for this lens
policy: []            # tighten-only overlay (see below)
```

A finance lens differs only in data — e.g. `tags: [financial, investing, tax, loans, budgeting]`,
`mcpServers: [nse-bhavcopy, cm-market]`, and a policy overlay making money movement critical.

#### One tag system across every tier

- **Tag registry.** One normalized vocabulary = the base controlled vocabulary (§09) ∪ every
  lens's declared `tags` and `synonyms`. One normalizer (lowercase, hyphenate, synonym-map) is
  shared by procedures, episodes, dossier files, canonical facts, and intentions. Creating a lens
  extends the vocabulary automatically.
- **Two labels on every stored item:**
  - **`lens:<id>` stamp** — *where* it was learned. Applied by the harness from the active lens;
    the model cannot choose or forge it.
  - **`tags`** — *what* it is about. Proposed by the model on write, shown in the approval prompt,
    approved with the write. An item can carry tags spanning several lenses, so a method tagged
    `financial` and `work` surfaces under both.
- **Keyword-derived tags (a projection).** When an episode closes, a deterministic keyword match
  (no LLM) against every lens's `keywords` adds derived tags. Derived tags are a **rebuildable
  projection**, never truth: when a lens is created or its keywords change, a re-tag pass lets old
  history surface under it. Approved tags are truth; derived tags are always recomputable.

#### Surfacing: one `LensContext`, every path

Per turn the harness reads the active lens file (tags, keywords, weights, tool emphasis, overlay)
through one `LensService` (`src/lens/service.ts`) that every surfacing path consults.

**How a lens search runs.** The model's query is never rewritten. The existing search runs
unchanged over its own tier (candidates **A**). A lens adds a second stream (candidates **B**): the
same query widened by the lens `keywords`, ranked only over lens-relevant items (lens-stamped, or a
tag in common). A B item qualifies only on a lexical hit or cosine ≥ 0.3, so an unrelated lens item
doesn't ride along on every search. A and B are merged (deduped) and re-ranked: fused relevance +
`weight × one rank unit` for lens-relevant items + a small outcome prior. Streams are needed, not
just re-ranking: a re-rank can only reorder what search already returned.

| Path | Lens effect |
|---|---|

| Path | Lens effect |
|---|---|
| `memory.procedure.search` | lens stream + boost; a capped **methods preview** (names + triggers only) shown as a `[lens methods]` block when the lens is active |
| Episode push / `memory.query` | lens stream + boost over lens-stamped/-tagged episodes; the per-turn push adds up to two lens-relevant sessions |
| Dossier `[operator]` block | add a capped slice of files tagged with the lens's tags |
| Canonical facts | lens-tagged facts render only while that lens is active |
| `mcp.search` / tool listing | matching tools on the lens's MCP servers score ×1.5; emphasized native tools are named in the lens prompt layer; schemas still never injected (§08d) |
| Planner | search lens procedures before decomposing — a proven method is a ready-made plan |
| Policy | base rules + the lens overlay (tighten-only) |
| Intentions, triggers, audit | record the lens id; a reminder fires in the lens it was created under; a lens-owned keyword trigger wakes its turn in that lens |
| Model | a lens may name a model; used when the registry can serve it, else the default (audited) |
| No lens active | a trusted message that clearly matches a lens gets a one-line `[lens suggestion]` block (never for tainted input; never a switch) |

**Boost, never hide.** Lens relevance reorders; it does not filter, so general knowledge stays
reachable. A hard filter applies only when the model passes explicit `tags` to a search.

**No lens ⇒ today's behavior.** An empty `LensContext` must reproduce current behavior exactly;
this is a regression test, not a convention.

#### Procedural memory is the lens's expertise

The lens stance is *how it thinks*; the procedures tagged with its tags are *what it knows how to
do*. Procedural memory (MEMORY.md §7a) therefore gets first-class lens support:

- `tags` on procedures (a JSON column — libraries are small, so filtering is in-process; tags are
  also indexed in FTS so a query can hit a tag the trigger doesn't mention; the vector stays the
  trigger's). `memory.procedure.create` requires at least one domain tag; the lens stamp is
  automatic. Explicit `tags` on search filter hard.
- Search ranks only procedure chunks (fixed: it used to compete with episode chunks in the shared
  recall index and was crowded out as episodes grew). The same fix applies to episode search,
  context cues, and the create-time dedupe.
- Ranking = RRF(vector, FTS) over streams A ∪ B + lens boost + an outcome prior (Laplace-smoothed
  success rate, ±0.5 rank unit; zero for a method with no recorded outcomes, so an untouched
  library ranks exactly as before).
- **Outcome feedback** separate from use: `memory.procedure.outcome` records success/failure;
  fetching is only a use.
- A **deprecated** status (`memory.procedure.update status:"deprecated"`) retires a wrong method;
  search skips it unless `include_deprecated`.
- Procedure create/update are **high risk**: a procedure is replayed as trusted how-to, so a
  tainted turn's write is a hard deny (previously documented but not enforced — medium-risk writes
  only escalated to ask).
- The bounded methods preview is a deliberate, capped exception to §7a's "never pushed" rule:
  names and triggers only; steps stay pull-only via `memory.procedure.fetch`.

#### Policy overlay — tighten-only

A lens may add only `deny` and `ask` rules. The strict loader (`src/lens/manifest.ts`) **rejects**
an `allow` rule, a `mode`/`grants`/`permissions` key, any `tools` key other than
`emphasize`/`mcpServers`, and any unknown key. `LayeredRuleSource` (`src/policy/rules.ts`) composes
base + overlay at runtime and, as defense in depth, keeps only deny/ask overlay rules and the base
mode. A lens whose file breaks keeps serving its **last good** definition, so a bad edit can never
drop an active overlay. Supporting changes (all built):

- **Argument matchers** — `match.args: { <arg>: <glob> }` on string args (e.g. MCP
  `{ name: "*order*" }`); a missing or non-string arg never matches.
- **`raiseRisk`** — a rule may raise a matched action's risk (never lower it). `critical` makes it
  non-grantable and hard-denied when tainted.
- **`fresh: true`** — an `ask` rule a standing grant can never cover.
- **Operator-pinned MCP classification** — `config/mcp.json` `tools: { <name>: { effect, risk } }`
  is the only way an `mcp.call` is anything but execute/high (a server's `readOnlyHint` is untrusted
  and never lowers it); `mcp.batch` relaxes only when every step is pinned, taking the strictest.
  A pinned read runs unprompted; after a read taints the turn, a later pinned read *asks* instead
  of being hard-denied. A trade can be pinned `spend`/`critical`.
- **Validate before approval** — the boundary runs the tool's argument validation before asking
  the operator, so a call that would be rejected (e.g. a loosening `lens.create`) never costs an
  approval prompt. The executor still re-validates after approval.

#### Activation, lifecycle, invariants

- **One active lens per channel**, persisted in the memory `kv` table (`lens:<channel>`).
  Switching is explicit (`/lens <id>` · `/lens off` · `/lens retag` in terminal/Telegram via
  `src/app/lens-command.ts`; the header picker in the browser, `GET/POST /api/lens`). There is no
  switching tool, so neither the model nor **tainted content can ever switch a lens**; the model
  may only suggest one.
- **Creation:** the operator hand-writes a lens file (examples in `config/lenses/`; copy them into
  `workspace/LENSES/`), or Alil proposes one through `lens.create` — a **high-risk** write (a stance
  reaches the system prompt, so a tainted turn is hard-denied; never grant-covered), validated by
  the same strict loader, followed by a harness-injected read-back and a re-tag pass. Editing an
  existing lens is `lens.create` with `overwrite: true`.
- **Subagents and plan nodes inherit the lens's stance and tags, never its authority** — tools
  stay a subset of the parent's (§08b).
- The active lens is recorded on every audit `policy` and `turn` record, and on episodes
  (the set of lenses active during the episode).
- Security-sensitive slices (tighten-only loader, lens switching under taint, fresh-approval
  semantics) get adversarial tests before the code.

## 10c · Observability, reliability and evaluation

Alil records *how things went* separately from *what was decided*. The audit ledger (§04) is the
hash-chained record of decisions; telemetry is the timing/size/outcome record of everything else.
Telemetry is never written into the ledger — the ledger's cross-process lock and fsync would stall
the event loop, and per-attempt noise does not belong in a forensic chain.

**One turn id joins everything.** `runTurn` mints `turn_id` (`t_<base36 ms>_<hex>`) and runs the
turn inside an `AsyncLocalStorage` context (`src/telemetry/context.ts`). Every telemetry event
emitted anywhere below it — loop, boundary, MCP registry, recall — carries the id without the
component knowing about turns; the boundary stamps it on every `policy` record, the core on the
`turn` record and on both timeline lines (`timeline.turn_id`). It is attribution only: it is never
part of an approval binding or an idempotency key (adversarial test in
`test/telemetry-integration.test.ts`).

**Telemetry** (`src/telemetry/`, reusable): a versioned envelope (`v`, `ts`, `kind`, `process`,
`pid`, `turnId`, `channel`, `episodeId`) over sinks that never throw (`JsonlFileSink` with size
rotation, `MemorySink`, `FanoutSink`). One file per process — `<state>/logs/telemetry-<process>-
<pid>.jsonl` — so the Telegram bot and the UI server never contend. Content (message text, tool
args, replies, error bodies) is dropped unless `ALIL_TELEMETRY_CONTENT=1`; `ALIL_TELEMETRY=0` turns
it off; files older than `ALIL_TELEMETRY_RETAIN_DAYS` (30) are pruned at start.

| Kind | Recorded |
|---|---|
| `turn.start` / `turn.end` | queue wait, history size, iterations, duration, tokens by kind (incl. cache), cost, stop reason, halt kind |
| `model.call` | one per provider **attempt**: duration, Bedrock `latencyMs`, request id, tokens, raw stop reason, error class, retryable |
| `tool.call` | tool, outcome, run time, approval wait, result size, tainted |
| `mcp.call` / `mcp.connect` / `mcp.circuit` / `mcp.tools_changed` | per logical call: attempts, duration, outcome; handshake time; breaker transitions; tool-definition drift |
| `recall`, `episode.distill` | duration, hits by source; summary size, facts, summarizer used, duration |
| `audit` | the ledger's decisions mirrored without args or reasons (for the monitor) |
| `error` | every handled-and-swallowed failure (`reportError(where, err)`), so none is silent |
| `alert` | invariant firing / resolved |

`npm run metrics [-- --since 7d]` summarises all processes' files (turn latency, where the time
went — model / tools / waiting for the operator — tokens, cache hit ratio, cost, per-tool and per-
MCP-server outcomes, errors, alerts, slowest turns); `npm run metrics -- turn <id>` prints one
turn's timeline.

**Invariants, not percentiles.** At one operator's volume a p95 rests on a handful of samples, so
alerting is on facts that must hold (`InvariantMonitor`, `src/app/observability.ts`): the ledger
verifies; memory is on; this process's background loops (scheduler, Telegram poller, episode
sweep) keep beating; an approved action never changes before it runs; approval requests reach the
operator; an MCP server's tool definitions don't change silently (trust-on-first-use pins,
`src/execution/mcp/pins.ts`); a due reminder is delivered. An alert goes to the operator through
the channel (`notify` with `source: "alert"`), once, then again only after 6 h while still failing,
plus a `resolved` message. `GET /api/health` is readiness, not liveness: memory, ledger chain,
heartbeats (shared through `memory.db`, so the browser sees the Telegram poller), queue, MCP,
telemetry drops — 503 when anything fails.

**Reliability fixes this rests on.** Bedrock retries in one layer only (the SDK's own retries are
off, `maxAttempts: 1`; the loop's backoff stays), so a call is ≤ 5 attempts, not 25. Because that
loop retry is the only one, a network blip — DNS `EAI_AGAIN`, reset/refused, a canceled stream, on the
error or anywhere in its `cause` chain, and only when there is no HTTP status — is classified
retryable (`NetworkError`, "can't reach Bedrock"). Backoff is 1+2+4+8 s (each wait capped at 8 s, plus
jitter), so a ~15 s outage no longer ends the turn; a Stop or abort still ends it at once.

**Resilient tool calls** (Claude docs: *Handle tool calls*, *API errors*; 2026-11-14).
- *Every failure goes back as an error, never dropped.* A failed, denied or unexecuted call is sent
  with `is_error: true` (Anthropic) / `status: "error"` (Converse), so the model reads it as a
  failure to recover from, not as data.
- *Instructive messages.* The result says what went wrong **and what to do next**
  (`runtime/tool-feedback.ts`), keyed by `ToolResult.errorKind`: `transient` → try another source,
  don't loop; `invalid_args` → fix the arguments; `failed` → change the input or approach; `stopped`
  → stop and report; denied → don't repeat it, explain or take another allowed route; unknown tool →
  use only listed tools.
- *Transient retries in the harness.* The executor retries a transient failure (network/DNS,
  timeout, 408/409/429/5xx — `reliability/transient.ts`) up to 2 more times (0.5 s, 1 s + jitter)
  — only for tools safe to repeat: `effect: "read"`, or `idempotent: true` (web.search, web.fetch).
  Anything that writes, sends, pays or executes runs exactly once; MCP calls keep their own
  read-only-only retry. A Stop during the backoff ends it at once.
- *Truncated calls are never run.* A reply cut off by `max_tokens` maps to `max_tokens` even when it
  holds tool blocks (a partial object still parses); its calls get a "not run — call again with
  smaller input" error result.
- *Model API errors* carry the request id in the message (`[request …]`), Bedrock
  `ModelNotReadyException` and Anthropic 529 are retryable, and a server `retry-after` is honoured
  (the wait is the longer of backoff and retry-after, at most 60 s).
Providers keep the raw stop reason: a refusal / content filter / guardrail is reported as such and
not nudged, malformed output is retried and never executed, and a context overflow halts with a
clear reason instead of passing as an empty "end". Telegram 429 retries count as attempts and their
total wait is capped. The MCP breaker counts logical calls and has a real half-open probe (§08d).

**Cost and context.** Prompt caching marks the system prompt, the tool block and the conversation
prefix as cache points (Bedrock `cachePoint`, Anthropic `cache_control`), so iterations 2+ of a turn
re-read that prefix at the cache rate; a model that rejects cache points is retried without them
and remembered. Cost includes cache reads/writes. History is bounded by a token budget (16k, ≤ 80
lines) instead of 40 rows, and each prior line says which channel it came from.

**Evaluation** (`src/evals/`, run on change — not on every commit):
- `npm run eval:recall` — a must-recall set labelled by episode id (private, under
  `workspace/evals/recall.json`), scored deterministically (recall@k, MRR, hit@k, nDCG@k) on a copy
  of `memory.db`, three ways: hybrid, FTS5 only, vectors only; `--summaries extractive` adds a run
  with offline summaries. First run (2026-10-31, 28 scored cases, k=5): **FTS5 only hit@5 0.93 /
  MRR 0.71 vs hybrid 0.75 / 0.50 vs hashing vectors only 0.57 / 0.43**; LLM summaries beat
  extractive (hybrid hit@5 0.75 vs 0.61). The offline hashing vectors subtract from BM25 on real
  history; `ALIL_RETRIEVAL=lexical` (or `openMemory({ retrieval })`) selects FTS-only ranking.
- `npm run eval:tasks` — golden tasks drawn from real failures (`evals/tasks.json`), each run in a
  throwaway sandbox through the real harness and model, graded on end state and trajectory, reported
  as pass^1 and pass^k (all k tries succeed — reliability, not luck). First baseline (2026-10-31,
  Sonnet 5 on Bedrock, 8 tasks × 3 trials, ≈ $1.6): **pass^1 0.88, pass^3 0.75**. Six tasks pass
  every trial; two don't: `large-csv-replies` (1/3 — on a 138k-char CSV the reply neither gives the
  correct total nor says the read was partial) and `no-made-up-file` (2/3 — one reply didn't say the
  file was missing). Those two are the regression targets.

### 10d · Research basis (2026-10-30)

The design above came from a research pass on metrics and observability for high-stakes agent
systems, then a counter-review that checked it against the code. The report and notes were not
kept; what mattered is recorded here.

**Sourced findings used**
- *OpenTelemetry GenAI conventions* moved to `open-telemetry/semantic-conventions-genai`; every
  document is **Development** status with no tagged release, and main breaks the v1.37-era names
  (`gen_ai.client.token.usage` split by direction; `gen_ai.client.inference.duration`;
  `cache_creation` → `cache_write`; `gen_ai.system` → `gen_ai.provider.name`, `aws.bedrock` for
  Bedrock). Message content is opt-in and flagged as likely PII. ⇒ Alil owns its own event schema
  and maps names only if a backend is ever added.
- *OTel sampling* advises against sampling at "tens of traces per second or lower" ⇒ record 100%,
  bound payload size instead.
- *Bedrock* returns `metrics.latencyMs`, cache read/write tokens and nine stop reasons (including
  `model_context_window_exceeded`, `malformed_*`, `guardrail_intervened`) in the Converse response;
  quota reserves input + `max_tokens` up front; invocation logging is off by default and, when on,
  stores full bodies (a regulated store of its own).
- *AWS Builders' Library*: retries multiply across layers — retry at one layer only.
- *Google SRE workbook*: burn-rate alerting (14.4× / 6× / 1×) breaks down at low traffic (at ~10
  requests/h one failure is a large burn) ⇒ invariants and heartbeats instead of percentiles.
- *τ-bench*: pass^k (all k trials succeed) drops far below pass@1 (gpt-4o retail 61% → <25% at
  k=8) ⇒ pass^k is the reliability number for an assistant you rely on.
- *Anthropic on agent evals*: grade the end state first; start with 20–50 tasks from real failures;
  one isolated judge per rubric, calibrated on human labels. *Zheng et al.*: LLM judges show
  position and verbosity bias ⇒ deterministic graders first.
- *MCP spec 2025-11-25*: protocol errors vs `isError` tool errors are distinct; timeouts on every
  request; tool annotations are untrusted. *Invariant Labs*: tool poisoning and rug pulls ⇒ tool-
  definition pins with an alert on change.
- *Retrieval*: approximate search must be measured against exact search; `vec0` is exact. *LongMemEval*
  categories (single fact, multi-session, temporal, knowledge update, abstention) shape the
  must-recall set.
- *Compliance* (not legal advice): PCI DSS 10 (per-event fields, 12-month retention), HIPAA
  documentation retention (6 years), EU AI Act Art. 12/26 logging — all bind regulated entities or
  high-risk systems, and the EU AI Act and India's DPDP Act exclude purely personal use. Deferred
  until Alil runs for someone else.

**Counter-review corrections (verified against the code)**
- The first report framed Alil as a regulated healthcare/finance system; it is a single-operator
  assistant, so compliance retention, AgentDojo suites, burn-rate alerts and a Langfuse backend are
  deferred (see the triggers in `docs/OBSERVABILITY_CHECKLIST.md`).
- It called vector retrieval "future" (hybrid `vec0` + BM25 has shipped since `3e6b460`), gated
  subagents that exist, measured a prompt cache that was off, alerted on guardrails never
  configured, and proposed a `busy_timeout` that better-sqlite3 already defaults to 5 s.
- It missed: caching off, the operator wrongly named on approval timeouts, the 40-row working set,
  and the distillation doc/code gap. All four are fixed above.
- What held: data dropped at the provider, no join key, retry amplification, breaker counting, the
  unbounded Telegram 429 loop, the static health check, silent catch blocks, and keeping telemetry
  out of the ledger.

## 11 · Implementation status & code map

**As of 2026-09-01.** This section is the single as-built view; update it when a slice lands.
Legend: ✅ built · 🟡 partial · ⬜ planned.

| Area | State | Where |
|---|---|---|
| Core loop + single policy boundary (six-stage pipeline) | ✅ | `src/runtime/loop.ts`, `src/policy/` (`boundary.ts`, `engine.ts`, `rules.ts`, `classifier.ts`, `provenance-check.ts`, `verdict.ts`, `hooks/`) |
| Sandbox jail (lexical + realpath/symlink) | ✅ | `src/execution/sandbox.ts` |
| Append-only, hash-chained audit ledger | ✅ | `src/gateway/audit-ledger.ts` |
| Telemetry, turn ids, heartbeats, invariant alerts, readiness health (§10c) | ✅ | `src/telemetry/`, `src/app/observability.ts`, `scripts/metrics.ts` |
| Reusable circuit breaker (closed/open/half-open) | ✅ | `src/reliability/circuit-breaker.ts` |
| Offline evals: must-recall (recall@k/MRR/nDCG) and golden tasks (pass^k) | ✅ | `src/evals/`, `scripts/eval-recall.ts`, `scripts/eval-tasks.ts`, `evals/` |
| HITL: approval binding + independent recompute | ✅ | `src/policy/approval/binding.ts` |
| HITL: task-scoped expiring grants; deferred approvals | ✅ | `src/policy/approval/grants.ts` |
| Memory tiers (canonical/episodic/procedural), recall, forget | ✅ | `src/memory/` (see [MEMORY.md](MEMORY.md) §12) |
| Prospective memory (§05a): kind, all triggers, lifecycle, Later view | ✅ | `src/memory/prospective.ts`, `remind-*` tools, `ui/` |
| World-model (§06) + `WORLD.md` mirror + `world.*` tools | ✅ | `src/world/`, `world-read/track/note.ts` |
| Planning (§07): plan→execute→replan, plan-level HITL, dry-run | ✅ | `src/runtime/planner.ts`, `plan-runner.ts`, `plan-types.ts`, `brain-node-executor.ts` |
| Ambient ingestion (§08a): event bus, gated unprompted wakes | ✅ | `src/gateway/ingest/`, `src/gateway/scheduler.ts`, `src/app/ambient.ts` |
| Subagents (§08b): scoped, structurally non-inheriting | ✅ | `src/runtime/subagent.ts`, `subagent-node-executor.ts` |
| File ingestion (§08c): boundary + Telegram/browser wiring | ✅ | `src/ingestion/`, `src/channels/telegram.ts`, `ui/server.ts` |
| Vision (§08c′): `vision.view` + provider image blocks, vision-gated | ✅ | `src/execution/tools/vision-view.ts`, `src/providers/{anthropic,bedrock}.ts` |
| Scanned PDFs (§08c″): `doc.read see:true` renders image-only pages to vision | ✅ | `src/execution/tools/doc-read.ts`, `docs/offline-extractor.ts` (unpdf + `@napi-rs/canvas`) |
| File ingestion: optional local Tesseract `doc.ocr`; terminal `!attach` | ⬜ | (native vision covers scanned PDFs; offline text-OCR fallback deferred) |
| Operator dossier (§09): store, tools, always-on block, UI, migration | ✅ | `src/dossier/`, `dossier-*` tools, `ui/` |
| Dossier: `timeline.md` automation; sqlite/FTS index | ✅ / ⬜ | auto `event` files on transitions + regenerated `timeline.md` projection + `dossier.timeline` tool (`src/dossier/store.ts`); sqlite/FTS index still deferred |
| Persona (§10) | ✅ | `workspace/SOUL.md`, base prompt |
| Grounding: harness-injected post-action verification (§10a #1) | ✅ | `src/execution/executor.ts` + per-tool `verify` (fs.write/edit, dossier.*) |
| Grounding: read-side — listings surface real entries in the observation (§10a #3) | ✅ | `fs.list`/`fs.glob` put names in the summary; prompt rule to answer listings from a live call |
| Grounding: done-claim gate, fabrication-rate telemetry (§10a #2, #5) | ⬜ | planned; reuses provenance/taint |
| Skill runtime (signed, sandboxed, manifest-enforced) | ⬜ | design only; see §04 supply-chain row |
| Lenses (§10b): lens files, tag registry, surfacing on every path, tighten-only overlay, `/lens` + UI picker, `lens.create` | ✅ | `src/lens/`, `src/app/core.ts`, `src/app/lens-command.ts`, `lens-create.ts`, `config/lenses/` |
| Procedural memory: tags, kind-restricted search, outcome scoring, deprecation (§10b) | ✅ | `src/memory/store.ts`, `memory-procedure-*` tools (incl. `memory-procedure-outcome.ts`) |
| Policy: argument matchers, `raiseRisk`, `fresh`, layered overlay, pinned MCP classification, validate-before-approval | ✅ | `src/policy/rules.ts`, `engine.ts`, `boundary.ts`, `classifier.ts`, `src/execution/mcp/` |

**Channels built:** terminal (`scripts/chat.ts`), browser (`ui/`), Telegram
(`src/channels/telegram.ts`). Slack/Discord/WhatsApp/voice are **not** built; each would be a new
channel binding over the unchanged core.

**Stack note.** The runtime is a **hand-written agent loop** (`src/runtime/loop.ts`), *not* the
Claude Agent SDK — earlier plans named the SDK as a Phase-1 choice; that was superseded in
implementation. Runtime dependencies are minimal (`better-sqlite3`, `yaml`). Node runs TypeScript
directly via `--experimental-strip-types`; tests via `node --test`, typecheck via `tsc --noEmit`.

**Cross-cutting invariants that must never regress:** every action path crosses one
`PolicyBoundary.submit`; provenance/taint is load-bearing wherever ingested content can start or
influence a turn; everything unattended (ambient wakes, subagent actions) is attributable in the
hash-chained ledger; security-critical slices get an adversarial test *before* the code.

## 12 · History & roadmap

**Shipped.**
- *Phase 1 — trust layer:* single policy boundary + six-stage pipeline, guard hooks, sandbox,
  hash-chained audit ledger, approval binding, task-scoped expiring grants, deferred approvals,
  memory tiers.
- *Phase 2 — cognitive organs:* world-model, plan/replan loop, ambient ingestion with gated
  unprompted wakes, scoped non-inheriting subagents, persona reconciliation — wired identically
  across terminal/browser/Telegram.
- *Prospective memory:* generalized intention store (kinds, open triggers, context trigger,
  lifecycle) + the Later view.
- *Operator dossier:* markdown-native operator model with the always-on `[operator]` block, a
  one-time preferences migration, and an **automatic trajectory layer** — `event` files emitted on
  transitions + a regenerated `timeline.md` projection + the `dossier.timeline` "what changed" read.
- *File ingestion:* the channel-agnostic boundary + Telegram/browser wiring.
- *Vision:* `vision.view` + provider image blocks (Anthropic/Bedrock), capability-gated,
  taint-fenced; scanned/image-only PDF pages readable via `doc.read see:true` (rendered to images).
- *Lenses (§10b, 2026-09-29):* lens files + strict tighten-only loader, shared tag registry,
  lens streams + boost in episodic/procedural search, methods preview, lens prompt layer, dossier
  slice, lens-scoped canonical facts, stamps on every write, keyword-derived episode tags with a
  re-tag pass, fire-in-lens reminders and lens-owned triggers, planner methods, subagent stance
  inheritance, per-lens model, `/lens` + browser picker, gated `lens.create`. Groundwork shipped
  with it: argument matchers, `raiseRisk`, `fresh` rules, `LayeredRuleSource`, operator-pinned MCP
  classification, validate-before-approval; and fixes for tier-search crowding, fetch-as-success
  scoring, zero model pricing (the cost guard could never trip), event taint laundering via
  caller-supplied provenance, the UI listening on all interfaces, Telegram `/plan` auto-approval,
  and unenforced tainted procedure writes. Follow-ups: the browser plan now asks in-page for the
  plan and every replan (and approval cards render in whichever view is showing); runtime state
  (ledger, world-model, memory DB, persona, lenses) lives under a STATE dir (`ALIL_STATE_DIR`,
  default `workspace`) that is deliberately separate from the sandbox root — the tools' filesystem
  jail, which an operator may widen to their home directory without moving Alil's memory;
  `memory.write` is high risk, so a tainted turn can't pin a canonical fact; `/lens` is handled in
  the browser chat like every other channel (it was reaching the model, which then claimed a switch
  that never happened); generic file writes to `**/LENSES/**` and `**/SOUL.md` are critical in
  `config/policy.yaml` (so `fs.write` can't bypass `lens.create`'s gate); lens `synonyms` must be
  short tag pairs.
- *Resilience (2026-09-30):* the operator's message is persisted before the model runs;
  interrupted turns (error, cancel, guard halt, crash) are recorded as a `[harness note]` instead
  of vanishing, and a restart marks a turn the previous process died in; transient model errors
  retry with bounded, abortable backoff; the episode idle gap runs from the end of the last turn,
  `ended_at` is the real last activity, and episodes a crash left undistilled are distilled on the
  next start. Not covered: a pending approval still dies with its turn (it is recorded as
  interrupted, not resumed — resuming would mean replaying a half-run turn).

**Next.**
- Composing several active lenses at once (deliberately out of scope for now: one lens per
  channel keeps overlay precedence and prompt layering simple).
- Optional local Tesseract `doc.ocr` for offline/air-gapped text extraction; terminal `!attach`.
- **Pluggable web egress backends (research done 2026-09; verified).** Keep the hardened egress
  layer (resolve+validate+pin IP, redirect re-validation, credential screening, ingested-taint) as a
  tool-agnostic wrapper, and add optional, configurable backends behind it — degrading honestly to
  the current keyless defaults when unconfigured:
  - `web.fetch` "readable" mode via **Jina Reader `r.jina.ai`** (keyless, ~20 RPM, returns clean
    Markdown instead of raw HTML — fewer tokens, less noise); keep the raw pinned fetch as default/
    fallback.
  - `web.search` via **Tavily** (free API key, 1k credits/mo; AI-ranked, scored, LLM-ready results),
    with the existing Bing-HTML scrape as the keyless fallback. Replaces the brittle SERP parsing.
  - Optional **Crawl4AI** self-hosted adapter (Apache-2.0, unlimited, JS render + deep crawl) for a
    fully local, no-third-party path — aligns with files-are-truth/local-first.
  - Trade-off to gate on: any hosted reader/search backend means target URLs and queries leave the
    machine to that provider, so these stay explicit/opt-in behind the boundary, never the default.
  - **Done 2026-11-03 for `web.search`:** engines are tried in order — the Brave Search API when
    `BRAVE_SEARCH_API_KEY` is set, then DuckDuckGo's HTML endpoint (one polite retry after its
    burst-limit 202), then Bing's HTML SERP. Bing answers scripted multi-word queries for the first
    word only, so every engine's page passes an off-topic guard (≥ 2 content words beyond the first,
    none mentioned ⇒ error, not results). All failing ⇒ one honest error naming each engine.
  - (Corrected vendor claims: Jina search `s.jina.ai` is NOT keyless — needs a free key; only the
    reader `r.jina.ai` is keyless. Firecrawl's 1k free credits burn fast: search 2/10-results,
    scrape 1/page, +4 for JSON extraction.)
- **MCP full code-mode (deferred by design; needs research + a dependency/security decision).**
  Today `mcp.batch` (§08d) is the SAFE subset: a declarative host-side pipeline (`{{stepId}}`
  data-flow, only summaries return, no model-authored code). Full code-mode — the model *writes*
  code that calls MCP tools, executed in a sandbox with only the final result returning — is the
  bigger token win for deep tool chaining, but requires a REAL code-execution sandbox: `node:vm` is
  not a security boundary, so it means a heavy new dependency (`isolated-vm`, or Wasm/Wasmtime) plus
  a threat model (no network in the sandbox, per-call broker still crossing `PolicyBoundary`,
  credentials held host-side, output filtered). Pick up later with a spike: choose the isolate,
  confirm the dependency, and design the host broker before any code runs.
- Dossier sqlite/FTS index when scan latency or relevance ranking demands (timeline automation now shipped).
- Signed/sandboxed skill runtime with capability manifests (§04 supply-chain row) — the gate before
  any public skill registry.
- Additional channel bindings (Slack first — its inbound-file path is already sketched in §08c).
- Prospective memory: an autonomous periodic review routine; a stronger embedder for true semantic
  context matching (today keyword-anchored); a stable canonical user timezone.
- **Episodic semantic search — enhance for scale.** Recall is already hybrid (sqlite-vec KNN + FTS5
  BM25, fused by RRF), but the default `HashingEmbedder` is crude bag-of-words feature hashing, so
  semantic matches are weak and get weaker as episode volume grows. To scale: (a) default to a
  higher-quality embedder (Titan today; ideally a strong local model so it stays no-API) with a
  one-time re-embed migration since DIM is fixed at DB-create; (b) an ANN index / vector-store path
  once linear KNN over many episodes gets slow; (c) tune RRF weighting and add recency/salience
  priors so old, low-value episodes don't crowd recall; (d) consider chunk-level summaries +
  hierarchical retrieval so long episodes surface their relevant span, not the whole transcript.
  Files-as-truth is preserved — the index stays a rebuildable projection beside the episode files.
  *Measured 2026-10-31 (§10c): on real history the hashing vectors lower recall (FTS5 alone hit@5
  0.93 vs hybrid 0.75), so (a) is the precondition for keeping a vector stream at all.*
- **Always-on runtime: systemd user services (backlog, 2026-11-03).** Today the Telegram bot and the
  UI server run as children of whatever terminal or session started them — a closed session, a
  reboot or a crash stops them, and nothing restarts them. Run each as a systemd user unit
  (`alil-telegram.service`, `alil-ui.service`: `WorkingDirectory` = repo, `ExecStart` = the npm
  script, `Restart=always`, `RestartSec=10`, `After=network-online.target`, `WantedBy=default.target`)
  with `loginctl enable-linger` so they run without a login; logs via `journalctl --user -u …`.
  Pairs with the heartbeat invariant (§10c): a hung poller alerts, a dead process is restarted.
  Laptop sleep still pauses it — Telegram holds updates ~24 h and they are answered on wake.
  Switch-over is ~10 s of downtime (steps in `docs/OBSERVABILITY_CHECKLIST.md`).
- **Observability, next layer (backlog, 2026-10-31).** Raw telemetry is now kept indefinitely
  (`ALIL_TELEMETRY_RETAIN_DAYS=0`). Once there are weeks of data: a permanent daily rollup
  (`metrics-daily.jsonl`) with `npm run metrics -- --trend 30d`; a dashboard page in the browser UI
  over `src/telemetry/report.ts` (trends, slowest turns, per-turn timeline); and a read-only
  `metrics` tool so the operator can ask "why was that slow?" in chat.
- **Eval regression targets (from the first golden-task baseline, §10c).** `large-csv-replies`
  (1/3: a >100k-char file — read in chunks or run a script, and always say when a read was partial)
  and `no-made-up-file` (2/3: say plainly when a file doesn't exist). Re-run `npm run eval:tasks`
  after each fix; aim for pass^3 = 1.0.

**Explicit non-goals (still):** a public skill registry before signing + sandboxing exist; any
`full`/unrestricted execution mode — Alil ships without one.

---

*Sources: OpenClaw exec-approvals & harness-plugin docs · Claude Agent SDK permissions/hooks docs ·
arXiv 2603.27517 (OpenClaw security analysis) · arXiv 2604.11548 (SemaClaw) · HKUDS/OpenHarness ·
hermit-ai.com · CrowdStrike, IBM X-Force, Backslash, CNCERT analyses (23 claims adversarially
verified, 2 refuted and excluded) · field survey for the dossier: Obsidian, Logseq, Anytype, the
memory-MCP family, Zep/Graphiti's bi-temporal model, claude-obsidian · field survey for ingestion:
Claude/OpenAI/Gemini document APIs, ElizaOS, OpenHands, Open Interpreter, Aider, Cline.*
