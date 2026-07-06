# Magrobot Voice Agent — Technical Design

**Change:** magrobot-voice-agent
**Date:** 2026-07-06
**Phase:** design
**Artifact store:** openspec
**Depends on:** `proposal.md` (all 22 binding decisions), `explore.md` (FEASIBLE)
**Scope of this doc:** the HOW at architectural level — module contracts, claude-runner internals, security flags, FSM, state schema, prompts, pipelines, testing. Tasks (WHAT-to-do steps) are produced by `sdd-tasks`.

> **Ground truth override:** Section 0 records empirically verified machine facts. Where these
> contradict `explore.md` assumptions, these facts win. `explore.md` guesses (colon-glob syntax,
> `sess_...` id shape, 10-minute timeout) are explicitly corrected below.

---

## 0. Verified machine facts (ground truth)

| Fact | Verified value | Impact on design |
|---|---|---|
| claude CLI version | 2.1.181 on PATH | Baseline for flag support |
| Output formats | `text` \| `json` \| `stream-json` | Use `stream-json` (§2) |
| Resume flag | `--resume <session_id>` | R2 recovery, per-repo sessions |
| System prompt | `--append-system-prompt <text>` | Prompt injection (§7) |
| Tool flags | `--allowedTools` / `--disallowedTools`, comma OR space separated | Blocklist/allowlist (§3) |
| **Tool pattern syntax** | **`"Bash(git *)"` — GLOB WITH SPACE**, NOT colon form `Bash(git push:*)` | §3 blocklist rewritten to glob-with-space. `explore.md`/proposal Q1 colon form is WRONG. One live glob-semantics probe kept as an S2 task before trusting edge patterns. |
| `--output-format json` object | `type:"result"`, `subtype:"success"`, `is_error:bool`, `result` (final text), `session_id` (**UUID** e.g. `c3321d82-fd22-42fb-9e52-c6361226e7ef`), `num_turns`, `duration_ms`, `total_cost_usd`, `usage`, `modelUsage`, `permission_denials` (ARRAY), `terminal_reason`, `stop_reason` | `result` field confirmed (Q4). `session_id` is a UUID, not `sess_...`. `permission_denials` is a first-class audit signal (§2.7). |
| `--permission-mode` choices | `acceptEdits`, `auto`, `bypassPermissions`, `default`, `dontAsk`, `plan` | §3.4 decides `default`. |
| Paulina (es_MX) | INSTALLED | R6 preflight still runs, but no download expected |
| whisper-cpp / ffmpeg | NOT installed yet (setup.sh installs via brew) | Binary-name resolution at startup still required (R8) |
| grammY | pin `^1.44.0` (v1.x API) | §1 telegram contract uses v1.x |
| Node | v24 on machine, target `>=22` | `spawn detached`, built-in `fetch`, `fs.rename` all available |
| zsh gotcha | `say -v '?'` needs quotes | setup.sh / preflight must quote |

**`permission_denials`**: every blocked-tool attempt is recorded here by the CLI. This is a
hard, machine-emitted audit trail — stronger than parsing stream tool calls. The audit layer
(§2.7) treats a non-empty `permission_denials` as a first-class overreach/needs-confirmation
signal, complementary to the `<needs_confirmation>` block.

---

## 1. Architecture: screaming layout + module contracts

### 1.1 Approach and layering

Pattern: **hexagonal-lite / screaming architecture**. The `src/` tree names the domain
(voice agent pipeline), not the framework. Three concentric bands:

- **core** (pure, no I/O): FSM, keyword/affirmation normalization, parse, truncation, state
  schema types + atomic write logic. 100% unit-testable, zero external processes.
- **adapters** (I/O at the edges): telegram, stt, tts, claude-runner (child process),
  fs persistence. Each wraps one external dependency behind a narrow interface.
- **app** (composition + orchestration): queue processor, pending controller, bootstrap/
  preflight, config load, logger. Wires core + adapters; owns the run loop.

**Dependency direction (strict, inward-only):** `app → adapters → core`. Core never imports
adapters. Adapters never import app. Cross-adapter calls go through app, never adapter→adapter.
The one documented exception in the proposal ("stt upstream of claude-runner", "tts depends on
telegram") is resolved by making **app** the sequencer: stt and claude-runner do not call each
other; the queue processor calls them in order.

### 1.2 `src/` tree

```
src/
  core/
    fsm.ts                 # PendingMachine: pure transition function (§4)
    keywords.ts            # normalize(), matchKeyword(), classifyAnswer() (§6)
    parse.ts               # extractBlock(), truncate() (§2.6, §8)
    state-schema.ts        # BotState types + zod-free hand validation (§5)
    state-store.ts         # pure serialize + atomic-write plan (fs injected) (§5.3)
    voice-summary.ts       # voice_summary length/lang assertions (prompt-side contract)
    types.ts               # shared domain types (Job, Pending, RepoSession, ...)
  adapters/
    telegram/
      bot.ts               # grammY Bot wiring, auth guard, handlers (§1.3)
      transport.ts         # sendVoice/sendText/heartbeat via bot.api (§8)
    stt/
      transcribe.ts        # ffmpeg OGA→WAV + whisper-cli (§9)
    tts/
      speak.ts             # say Paulina → AIFF → ffmpeg OGG/Opus (§9)
    claude/
      runner.ts            # spawn + stream state machine + audit (§2)
      stream-parser.ts     # NDJSON line → typed events (§2.2)
    persistence/
      fs-store.ts          # temp+rename atomic writer (implements core write plan)
  app/
    bootstrap.ts           # preflight checks, resolve binaries, load config (§1.4)
    config.ts              # .env + repos.json load + validation
    queue-processor.ts     # FIFO run loop; blocks on pending (§1.3)
    pending-controller.ts  # drives PendingMachine + side effects (voice/text) (§4)
    logger.ts              # timestamped append to Magrobot.log; never throws
    main.ts                # composition root; starts bot + processor
  index.ts                 # entrypoint → app/main.ts
tests/
  unit/                    # core/* (fsm, keywords, parse, state)
  integration/             # runner w/ fake NDJSON, telegram w/ transformer mocks (§10)
  fixtures/
```

### 1.3 Module contracts (signatures only)

All interfaces live at the boundary; implementations are injected for testability.

**core/types.ts**
```typescript
export type PendingType =
  | "gate"            // transcription gate
  | "confirm"         // <needs_confirmation> critical action
  | "input"           // <needs_input> product/design question
  | "dirty_repo"      // uncommitted user changes before a task
  | "recovery";       // restart-recovery prompt

export type FsmState = "IDLE" | "GATE" | "CONFIRM" | "INPUT" | "DIRTY_REPO" | "RECOVERY";

export interface Job {
  id: string;                 // uuid
  chatId: number;
  fileId: string;             // telegram voice file_id (download at run time)
  repo: string;               // repo alias captured at ENQUEUE time (decision)
  sessionName: string;        // named session captured at enqueue time (default "default")
  enqueuedAt: string;         // ISO
}

export interface Pending {
  type: PendingType;
  jobId: string | null;       // the job this pending blocks (null for recovery)
  repo: string;
  sessionName: string;
  prompt: string;             // human-readable question already spoken/shown
  // confirm-only:
  confirmedAction?: string;   // the exact blocked action Claude asked to run
  resumeSessionId?: string;   // session to resume with relaxed allowlist
  allowlist?: string[];       // computed allowlist for the single action (§3.3)
  // input-only:
  claudeQuestion?: string;    // relayed <needs_input> text
  createdAt: string;
}

export interface RepoSession {
  sessionId: string | null;   // UUID; null = fresh session next run
  startedAt: string | null;
}

export interface RepoState {
  path: string;               // absolute repo path (from repos.json)
  sessions: Record<string, RepoSession>;  // name -> session ("default" always present)
}
```

**core/fsm.ts** — pure, no side effects
```typescript
export type FsmEvent =
  | { kind: "transcription_ready"; jobId: string }
  | { kind: "needs_confirmation"; jobId: string; action: string; resumeSessionId: string }
  | { kind: "needs_input"; jobId: string; question: string; resumeSessionId: string }
  | { kind: "dirty_repo"; jobId: string }
  | { kind: "recovery_needed" }
  | { kind: "answer"; classified: AnswerClass }   // from keywords.classifyAnswer
  | { kind: "resolved" };                          // side effect completed → back to IDLE

export interface FsmContext { state: FsmState; pending: Pending | null; }

export interface FsmResult {
  next: FsmContext;
  effects: FsmEffect[];   // declarative: what app must DO (spawn, speak, discard, enqueue...)
}

export function transition(ctx: FsmContext, ev: FsmEvent): FsmResult;
```
`transition` is a **pure total function**: given state + event it returns the next state and a
list of *declarative effects*. It performs no I/O. `pending-controller.ts` interprets effects.

**core/keywords.ts**
```typescript
export function normalize(raw: string): string;        // §6 normalization
export type Keyword =
  | "cancel" | "status" | "discard" | "affirm" | "negate"
  | "repos" | "switch" | "new_session" | "switch_session"
  | "sessions" | "help" | "driving" | "walking";
export interface KeywordMatch { keyword: Keyword; arg?: string; }
export function matchKeyword(utteranceStart: string): KeywordMatch | null;

export type AnswerClass = "affirm" | "negate" | "keyword" | "ambiguous";
export function classifyAnswer(text: string, pendingType: PendingType): AnswerClass;
```

**core/parse.ts**
```typescript
export function extractBlock(text: string, tag: string): string | null;
export function truncate(text: string, max: number): string;   // §8
```

**core/state-store.ts** (pure planning; fs injected)
```typescript
export interface BotState { /* §5.1 */ }
export function emptyState(): BotState;
export function validateState(raw: unknown): BotState;   // throws on corrupt
export function serialize(state: BotState): string;      // stable JSON
```

**adapters/persistence/fs-store.ts**
```typescript
export interface StateStore {
  load(): Promise<BotState>;              // validate; on corrupt → backup + emptyState
  save(state: BotState): Promise<void>;   // temp + fsync + rename (§5.3)
}
```

**adapters/claude/runner.ts** (§2 for internals)
```typescript
export interface RunOptions {
  prompt: string;
  cwd: string;                    // repo path
  resumeSessionId: string | null;
  disallowedTools: string[];      // normal run blocklist (§3.2)
  allowedTools?: string[];        // relaxed single-action allowlist (§3.3)
  appendSystemPrompt: string;     // §7
  onHeartbeat: () => void;        // fired ~every heartbeatMs while running
  onNeedsConfirmation: (action: string, sessionId: string) => void;
  onNeedsInput: (question: string, sessionId: string) => void;
  onAudit: (event: AuditEvent) => void;   // tool call / permission_denial
}
export type RunOutcome =
  | { kind: "success"; sessionId: string; result: string }
  | { kind: "needs_confirmation"; sessionId: string; action: string }
  | { kind: "needs_input"; sessionId: string; question: string }
  | { kind: "error"; shape: ErrorShape; sessionId: string | null; detail: string };
export interface ClaudeRunner {
  run(opts: RunOptions): Promise<RunOutcome>;
  cancel(): void;                 // process-group kill (§2.8)
}
```

**adapters/stt/transcribe.ts**
```typescript
export interface Stt { transcribe(ogaPath: string): Promise<string>; }
```

**adapters/tts/speak.ts**
```typescript
export interface Tts { synthesize(text: string): Promise<string /* ogg path */>; }
```

**adapters/telegram/transport.ts**
```typescript
export interface Transport {
  sendVoice(chatId: number, oggPath: string): Promise<void>;
  sendText(chatId: number, text: string): Promise<void>;
  sendHeartbeat(chatId: number, text: string): Promise<void>;  // disable_notification
  downloadVoice(fileId: string): Promise<string /* oga temp path */>; // 1 retry
}
```

**app/queue-processor.ts**
```typescript
export interface QueueProcessor {
  enqueue(job: Job): void;
  advance(): Promise<void>;       // runs next job if state === IDLE
  status(): { current: Job | null; queued: Job[]; runtimeMs: number | null };
  cancelCurrent(): void;
}
```

### 1.4 config + bootstrap contract

```typescript
export interface Config {
  botToken: string;
  authorizedChatId: number;
  model?: string;                 // optional --model override
  heartbeatMs: number;            // default 180_000
  whisperBin: string;             // resolved at preflight (R8)
  whisperModel: string;           // ggml-small.bin path
  ffmpegBin: string;              // resolved
  sayVoice: string;               // "Paulina"
  disallowedTools: string[];      // §3.2 default blocklist (overridable via .env)
  repos: Record<string, string>;  // alias -> abs path (repos.json)
  statePath: string;              // BotState json
  logPath: string;                // Magrobot.log
}
export function preflight(cfg: Partial<Config>): Promise<Config>;  // §1.4 checks, fail fast
```

**Preflight order (fail fast, actionable messages):**
1. env: `BOT_TOKEN`, `AUTHORIZED_CHAT_ID` present and numeric chat id.
2. `repos.json` parses and has ≥1 repo; each path exists and is a git repo.
3. whisper binary: `which whisper-cli || which whisper-cpp || which main` → cache (R8).
4. whisper model file exists.
5. ffmpeg present AND libopus: `ffmpeg -codecs | grep opus` (R7).
6. `say -v 'Paulina' "test" -o /tmp/mb_preflight.aiff` succeeds (R6; note quoted voice arg).
7. `command -v claude` and `claude --version` (expect ≥2.x).
8. **glob-semantics probe (S2 gate):** one live `claude -p` run asserting a `Bash(git *)`
   blocklist actually denies `git status` inside a throwaway dir — confirms glob-with-space
   before the confirmation module trusts edge patterns.

---

## 2. claude-runner design

### 2.1 Spawn contract

```typescript
const args = [
  "-p", opts.prompt,
  "--output-format", "stream-json",
  "--verbose",                       // required for stream-json event detail
  "--permission-mode", "default",    // §3.4
  ...(opts.resumeSessionId ? ["--resume", opts.resumeSessionId] : []),
  ...(opts.allowedTools ? ["--allowedTools", ...opts.allowedTools]
                        : ["--disallowedTools", ...opts.disallowedTools]),
  "--append-system-prompt", opts.appendSystemPrompt,
  ...(cfg.model ? ["--model", cfg.model] : []),
];
const proc = spawn(cfg.claudeBin, args, {
  cwd: opts.cwd,
  detached: true,                    // own process group; PGID = proc.pid (R4)
  env: { ...process.env },           // inherit; claude reads ~/.claude auth
  stdio: ["ignore", "pipe", "pipe"], // no stdin needed (prompt via -p)
});
```
- **detached:true** → `proc.pid` is the PGID. Cancel = `process.kill(-proc.pid, "SIGTERM")`
  kills the whole group (compilers, builds), preventing zombies (R4).
- **cwd = repo path** — Claude operates inside the selected repo.
- **env inherit** — Claude Code reads `~/.claude` credentials from the owner's HOME.
- Prompt passed as `-p` arg (not stdin) so `stdin:"ignore"`.

**Allowlist XOR disallowlist:** a normal run sends `--disallowedTools <blocklist>`. The relaxed
single-action resume sends ONLY `--allowedTools <allowlist>` (§3.3). Never both in one invocation.

### 2.2 NDJSON parsing state machine

`stream-parser.ts` consumes stdout as a line buffer (split on `\n`, retain partial trailing
line). Each complete line is `JSON.parse`d; parse failures are collected (see error shape D).

Event kinds observed on the stream:
```
{ type:"system", subtype:"init", session_id, tools, ... }   → capture session_id (early)
{ type:"assistant", message:{ content:[{type:"text",text}, {type:"tool_use",name,input}]}}
{ type:"user", message:{ content:[{type:"tool_result",...}]}}
{ type:"result", subtype:"success"|"error", result, session_id, permission_denials, ... }
```

Runner FSM (per process):
```
START
  └─(first line, subtype:init)──► capture sessionId ──► RUNNING
RUNNING
  ├─ assistant text chunk ──► append to textBuffer; scan for <needs_confirmation>/<needs_input>
  ├─ assistant tool_use   ──► onAudit({ kind:"tool_use", name, input })
  ├─ user tool_result     ──► (ignored except audit correlation)
  ├─ heartbeat timer fires ─► onHeartbeat()   (does NOT change state)
  └─ result line          ──► FINISH
FINISH
  └─ classify RunOutcome from result line + textBuffer + permission_denials
```

`session_id` is captured from the **init line** (available before completion) AND re-read from
the final `result` line; the result-line value wins if present (both should match).

### 2.3 Mid-stream detection of `<needs_confirmation>` / `<needs_input>`

Scanning happens on accumulated assistant text (blocks may span multiple text chunks, so we
scan the running `textBuffer`, not individual chunks). On first full match:

- `<needs_confirmation>ACTION</needs_confirmation>` → fire `onNeedsConfirmation(action, sessionId)`,
  then **let the process finish naturally** (Claude is instructed to STOP and emit its result
  right after the block; §7). We do NOT kill it — killing loses the session's clean stop point.
  The RunOutcome becomes `needs_confirmation`.
- `<needs_input>QUESTION</needs_input>` → fire `onNeedsInput(question, sessionId)`; RunOutcome
  becomes `needs_input`.

If BOTH appear, `needs_confirmation` takes precedence (security-first). Detection uses
`parse.extractBlock` so markdown-fence wrapping is tolerated (R5).

### 2.4 The four error shapes + classification

| Shape | Signal | Handling |
|---|---|---|
| **A — spawn/exit failure** | process exits non-zero with no `result` line | `error{shape:"spawn", detail:stderr}`; voice+text; job dropped, queue → IDLE |
| **B — Claude runtime error** | `result` line with `is_error:true` / `subtype:"error"` | `error{shape:"runtime", detail:result}`; if detail matches session-expiry pattern → R2 recovery (§2.5) |
| **C — killed mid-output** | truncated/partial final line, or exit signal SIGTERM/SIGKILL not from `/cancel` | `error{shape:"truncated"}`; report; job dropped |
| **D — empty stdout** | zero bytes on stdout, init line never seen | `error{shape:"empty"}`; likely init failure; report |

`/cancel` is NOT an error: a user-initiated group kill sets a `cancelled` flag so the exit
handler resolves as a benign cancellation, not shape C.

### 2.5 Session-expiry recovery (R2)

On shape B where `detail` matches an expiry signal (heuristic set:
`/no such session|session .*not found|expired|invalid session/i`):
1. Set `RepoSession.sessionId = null` for that repo+session name; persist state (atomic).
2. Re-run the SAME job once with `resumeSessionId = null` (fresh session).
3. On success, capture the new `session_id`, persist, and speak the normal result PLUS a short
   notice: "Inicié una nueva sesión para <repo>." (Spanish, decision 21 rules apply).
4. If the fresh run also fails → report as a normal error (no infinite loop; single retry only).

### 2.6 voice_summary extraction + fallback

After a `success` outcome: `extractBlock(result, "voice_summary")`. If null →
`truncate(result, N_voice)` fallback (R5, §8). The extracted/fallback text goes to TTS.

### 2.7 Audit layer

Two independent audit channels, both surfaced to `onAudit`:
1. **Stream tool calls** — every `tool_use` event is logged (name + summarized input) to
   `Magrobot.log`. During a **relaxed single-action resume**, the app compares executed tool
   calls against `pending.confirmedAction`; anything beyond it triggers a **text alert**
   ("Atención: se ejecutó más de la acción confirmada") — R1 mitigation option 2.
2. **`permission_denials`** — the final `result` line's array. Non-empty during a NORMAL run is
   expected/benign (blocklist working). Non-empty during a **relaxed resume** where the denial
   is the confirmed action means the allowlist was computed wrong → log + text alert. This is
   the machine-emitted, non-heuristic half of the audit and is preferred over text scanning.

### 2.8 /cancel kill semantics (R4)

`cancel()` sets `this.cancelled = true` then `process.kill(-this.proc.pid, "SIGTERM")`. A 5s
grace timer escalates to `SIGKILL` on the group if the process has not exited. The queue
processor then transitions to IDLE and advances. No timeout exists otherwise (decision 3):
long tasks run to completion with silent heartbeats.

### 2.9 Heartbeat scheduling

A `setInterval(onHeartbeat, cfg.heartbeatMs)` starts when RUNNING begins and is cleared in
FINISH/error/cancel. `onHeartbeat` sends a Telegram text with `disable_notification:true`
("Sigo trabajando en <repo>… <mm:ss>"). Heartbeats are **silent** (no voice) and never fire
in a pending state (the process is not running during a pending).

---

## 3. Critical-confirmation security design (R1)

### 3.1 Three layers (proposal 3.3), made concrete

1. Blocklist on every normal run (§3.2).
2. `<needs_confirmation>` protocol → relaxed single-action allowlist resume (§3.3).
3. Audit via stream tool calls + `permission_denials` (§2.7).

### 3.2 Normal-run blocklist (glob-with-space, verified syntax)

Default `disallowedTools` (overridable via `.env` `MB_BLOCKLIST`, comma-separated):
```
Bash(git push*)
Bash(git push --force*)
Bash(gh pr merge*)
Bash(vercel*)
Bash(vercel deploy*)
Bash(npm publish*)
Bash(pnpm publish*)
Bash(yarn publish*)
Bash(npx prisma migrate deploy*)
Bash(pnpm prisma migrate deploy*)
Bash(prisma migrate reset*)
Bash(pnpm prisma:migrate*)
Bash(rm -rf*)
Bash(rm -fr*)
Bash(git clean -fdx*)
Bash(dropdb*)
Bash(DROP TABLE*)
Bash(DROP DATABASE*)
```
Rationale per proposal category: **git push** (incl. force), **deploys** (vercel, gh pr merge),
**destructive DB migrations** (prisma deploy/reset, dropdb, raw DROP), **rm -rf** (both flag
orders + `git clean -fdx`), **package publish** (npm/pnpm/yarn). Syntax is `Bash(<prefix>*)`
glob-with-space per verified fact — NOT the colon form. The S2 preflight probe (§1.4 step 8)
validates that `Bash(git *)`-style globs actually deny before this list is trusted at edges.

> Note: the blocklist is defense-in-depth, not a sandbox. Claude could in principle rephrase a
> command. The confirmation protocol + audit are what make residual risk acceptable for one
> trusted user.

### 3.3 Relaxed single-action resume (allowlist composition)

When the user confirms a `<needs_confirmation>` action, we resume with an **allowlist**, NOT a
shrunken blocklist. This is the defensive core of the design:

```
allowlist = [ Bash(<exact confirmed prefix>*) ]      // ONLY the confirmed action family
```
Example: Claude asks to `git push origin dev`. `confirmedAction = "git push origin dev"`.
Allowlist = `["Bash(git push origin dev*)"]`. Resume invocation uses `--allowedTools` with that
single entry and NO `--disallowedTools`.

`--append-system-prompt` for the relaxed resume:
```
You received explicit user confirmation for EXACTLY this action:
  <confirmed>{confirmedAction}</confirmed>
Execute ONLY that action, then immediately output your <voice_summary> and stop.
Do not run any other command. Do not chain follow-up actions.
```

### 3.4 permission-mode + merge-vs-override defensive handling

**Decision: `--permission-mode default`.** Rationale: `bypassPermissions` disables the very
gate we rely on; `acceptEdits` only auto-accepts file edits (irrelevant to Bash guarding);
`dontAsk`/`auto` risk silently executing without honoring the confirmation contract in headless.
`default` honors the tool flags in headless mode — exactly what we need.

**Merge-vs-override uncertainty (Q2) — designed defensively so safety degrades safely:**
We do NOT rely on knowing whether `--resume` merges or overrides the original session's
restrictions. Instead:

1. **Allowlist-only on resume** (§3.3): using `--allowedTools` with a single entry is a
   *whitelist*. If resume OVERRIDES → only that action is permitted (intended). If resume
   MERGES with the original blocklist → the intersection is at most the single allowlisted
   action (still safe — merge can only *further restrict*, never relax beyond the one action).
   Either way the outcome never relaxes more than the single confirmed action.
2. **Audit as backstop** (§2.7): even if the allowlist were somehow wider than expected, the
   tool-call audit + `permission_denials` catch and alert on overreach.
3. **Single-action prompt** (§3.3): soft constraint reinforcing (1).

This layering means an unknown/adverse merge semantics cannot escalate privilege — the worst
case is "the confirmed action itself is blocked" (fail-closed), which surfaces as a
`permission_denials` entry and a retry-with-fresh-session decision, never an over-permissive run.

The S2 glob-semantics probe (§1.4) plus a follow-up allowlist probe (assert an
`--allowedTools ["Bash(echo hi*)"]` resume denies `ls`) empirically confirm this before the
confirmation module is trusted.

---

## 4. Pending-state machine (FSM)

### 4.1 States

`IDLE` (queue advances; no pending) · `GATE` · `CONFIRM` · `INPUT` · `DIRTY_REPO` · `RECOVERY`.
Only `IDLE` allows the queue to advance. Any non-IDLE state **blocks** the queue.

### 4.2 Timeout-free semantics

No pending ever times out (decision 3). A pending persists across restarts (§5). The user is the
only thing that resolves it (voice answer or `/text`).

### 4.3 Transitions

| From | Event | Guard/Answer | To | Effects |
|---|---|---|---|---|
| IDLE | transcription_ready | — | GATE | speak/show transcription + [Execute][Discard] |
| GATE | answer | affirm | IDLE→(run) | effect: spawn claude for job (blocklist) |
| GATE | answer | negate/discard | IDLE | drop job; voice notice |
| GATE | answer | ambiguous | IDLE | discard pending (voice notice); dictation becomes a NEW task → re-enters GATE (decision 20) |
| GATE | keyword(`/text`) | — | (stays) | enqueue dictation as task WITHOUT answering |
| IDLE/RUNNING | needs_confirmation | — | CONFIRM | speak "¿Confirmás <action>?" + buttons |
| CONFIRM | answer | affirm | IDLE | resume with relaxed allowlist (§3.3) |
| CONFIRM | answer | negate | IDLE | abort action; notify; job ends |
| CONFIRM | answer | ambiguous | IDLE | discard pending (voice notice); dictation → GATE (decision 20) |
| IDLE/RUNNING | needs_input | — | INPUT | relay question by voice |
| INPUT | answer | any free text | IDLE | resume session with the answer text; continue task |
| INPUT | keyword(`/text`) | — | (stays) | enqueue as new task without answering |
| IDLE | dirty_repo | — | DIRTY_REPO | speak "El repo <r> tiene cambios sin commitear. ¿Continúo?" |
| DIRTY_REPO | answer | affirm | IDLE→(run) | spawn claude for job |
| DIRTY_REPO | answer | negate/ambiguous | IDLE | drop job; notice |
| (startup) | recovery_needed | — | RECOVERY | announce recovered tasks; ask resume/discard |
| RECOVERY | answer | affirm | IDLE | requeue recovered jobs |
| RECOVERY | answer | negate | IDLE | clear recovered jobs |

**Answer interpretation is pending-type aware** (decision 20). `INPUT` accepts free text as the
literal answer (no yes/no gating). `GATE`/`CONFIRM`/`DIRTY_REPO`/`RECOVERY` are yes/no contexts:
only the affirmation set confirms; only the negation set aborts; anything else is `ambiguous`.

### 4.4 Persistence of pending

The active `Pending` is a field of `BotState` (§5). Every transition that enters/exits a pending
triggers an atomic state save. On restart, a persisted `Pending` is re-announced (its `prompt`
is re-spoken) — the FSM resumes exactly where it left off. This is why RECOVERY exists: it wraps
"there were queued jobs and/or an open pending at shutdown."

### 4.5 Effects interpreter

`pending-controller.ts` receives `FsmResult.effects` and executes them via injected adapters:
`Speak(text)`, `ShowButtons`, `SpawnJob(jobId, mode)`, `ResumeConfirmed(pending)`,
`ResumeWithAnswer(pending, text)`, `DropJob(jobId)`, `EnqueueAsTask(text)`, `Notice(text)`,
`PersistState`. The FSM stays pure; all I/O is here.

---

## 5. State file schema (Q9)

### 5.1 Final JSON shape

```jsonc
{
  "version": 1,
  "activeRepo": "magronat",
  "repos": {
    "magronat": {
      "path": "/Users/richard/dev/magronat",
      "sessions": {
        "default":   { "sessionId": "c3321d82-fd22-42fb-9e52-c6361226e7ef", "startedAt": "2026-07-06T10:00:00Z" },
        "refactor":  { "sessionId": null, "startedAt": null }
      }
    },
    "magroscrapper": {
      "path": "/Users/richard/dev/magroscrapper",
      "sessions": { "default": { "sessionId": null, "startedAt": null } }
    }
  },
  "queue": [
    { "id": "job-uuid-1", "chatId": 123, "fileId": "AwAC...", "repo": "magronat",
      "sessionName": "default", "enqueuedAt": "2026-07-06T10:01:00Z" }
  ],
  "pending": {
    "type": "confirm",
    "jobId": "job-uuid-1",
    "repo": "magronat",
    "sessionName": "default",
    "prompt": "¿Confirmás hacer push a dev?",
    "confirmedAction": "git push origin dev",
    "resumeSessionId": "c3321d82-fd22-42fb-9e52-c6361226e7ef",
    "allowlist": ["Bash(git push origin dev*)"],
    "createdAt": "2026-07-06T10:05:00Z"
  },
  "mode": "text"  // "text" | "driving" | "walking"
}
```
`pending` is `null` when IDLE. `queue[0]` is the in-flight/next job. `session_id`s are UUIDs
(verified). `activeRepo` + per-repo named sessions cover session create/switch/list. `mode` is
the `/driving` toggle state (persisted so it survives restart).

### 5.2 Restart-recovery algorithm

```
load state (validate; on corrupt → move to state.corrupt.<ts>, start empty, warn)
if state.pending != null OR state.queue.length > 0:
    build RECOVERY announcement listing pending (if any) + queued job count
    set FSM → RECOVERY; speak announcement; await resume/discard answer
else:
    FSM → IDLE; start queue processor normally
```
On RECOVERY affirm: re-announce nothing further; if there was an open pending, re-enter that
pending's state (re-speak its prompt). Queued jobs stay queued. On negate: clear queue + pending,
go IDLE.

### 5.3 Atomic write strategy (temp + rename)

```typescript
async function save(state: BotState) {
  const tmp = `${statePath}.tmp.${process.pid}`;
  const data = serialize(state);
  const fh = await fs.open(tmp, "w");
  await fh.writeFile(data);
  await fh.sync();          // fsync: durability before rename
  await fh.close();
  await fs.rename(tmp, statePath);   // atomic on same filesystem (POSIX)
}
```
`rename` is atomic on the same volume — readers never see a half-written file. `fsync` before
rename guarantees the bytes hit disk. Saves are serialized (a single in-process write lock /
promise chain) so concurrent transitions cannot interleave temp files destructively.

---

## 6. Affirmation / keyword tokens (Q8)

### 6.1 Normalization function

```typescript
export function normalize(raw: string): string {
  return raw
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")  // strip accents (í→i, ó→o)
    .replace(/[¿?¡!.,;:'"]/g, "")                       // strip punctuation
    .trim()
    .replace(/\s+/g, " ");
}
```
So "Sí, procede." → `si procede`; "¿Confirmás?" → `confirmas`.

### 6.2 Token sets (accent-normalized, compared post-`normalize`)

**Affirmations (decision 9 — conservative):**
```
si · dale · procede · go · yes · confirmo · ok · correcto · adelante
```
> Proposal decision 9 core set is `sí/dale/procede/go/yes`; `confirmo` added per verified-fact
> hint and open-question 8 ("confirmo"). `ok/correcto/adelante` are natural affirmations kept in
> the set; the ambiguity rule (decision 20) means anything NOT in this set is ambiguous, so the
> set stays explicit and small. Final set is closed — no fuzzy matching.

**Negations:**
```
no · cancela · aborta · para · detente · negativo · mejor no
```

**Reserved keywords (13, decision 19)** — exact match at *utterance start* on normalized text,
each with a `/text` command equivalent:
```
1  cancel            (/cancel)
2  status            (/status)
3  discard           (/discard)
4  go | yes          (/go)      → affirm keyword
5  no                (/no)      → negate keyword
6  repos             (/repos)
7  switch <alias>    (/repo <alias>)
8  new session [name](/new [name])
9  switch session <n>(/session <n>)
10 sessions          (/sessions)
11 help              (/help)
12 driving           (/driving)
13 walking           (/walking)
```
`matchKeyword` only fires when the normalized utterance *starts with* the keyword token
(anchored), so a task like "cancel the deploy job in code" is NOT mis-parsed as `/cancel` unless
the utterance literally starts with "cancel". Ambiguity here is resolved by requiring the keyword
to be the leading token AND (for zero-arg keywords) the entire utterance, or (for arg keywords
like `switch`) the leading token followed by an argument.

### 6.3 classifyAnswer algorithm

```
n = normalize(text)
if pendingType == "input":                      // free-text relay
    if matchKeyword(n) is /text-escape:  return "keyword"
    return "affirm"  // sentinel meaning "use as literal answer" (INPUT has no yes/no gate)
else:                                            // yes/no context
    if firstToken(n) in AFFIRMATIONS: return "affirm"
    if firstToken(n) in NEGATIONS:    return "negate"
    if matchKeyword(n):               return "keyword"
    return "ambiguous"                            // decision 20: discard + dictation→GATE
```
For yes/no contexts we test the **leading token** (utterance start) so "si, procede" affirms via
`si`. Multi-word negations (`mejor no`) are matched as a whole-utterance fallback before
declaring ambiguous.

---

## 7. Prompt engineering (`--append-system-prompt`)

### 7.1 Base template (every normal run)

```
You are running fully headless, invoked by a voice assistant. A human cannot see your terminal
and can only hear a short spoken summary. Follow these rules exactly.

OUTPUT CONTRACT
- End every response with a <voice_summary>…</voice_summary> block.
- voice_summary rules: 100% Spanish; write ALL numbers as Spanish words (e.g. "tres pruebas",
  not "3"); no English words or anglicisms; no file paths, no code, no CLI/tech jargon;
  maximum 60 words; describe what you did, the outcome (tests passed/failed), and the next step.
- Speak plainly, as if telling a person what happened.

CRITICAL ACTIONS
- Never run: git push, deploys, destructive DB migrations, rm -rf, or package publish.
- If a task truly requires one, STOP before running it and output:
    <needs_confirmation>EXACT shell command you want to run</needs_confirmation>
  then your <voice_summary> explaining what you need and why. Do not attempt the action.

PRODUCT / DESIGN QUESTIONS
- If you hit a genuine product or design decision only the user can make, STOP and output:
    <needs_input>the question, phrased for a person to answer by voice</needs_input>
  then your <voice_summary>. Do NOT ask configuration/harness questions here.

SDD / HARNESS DEFAULTS (never ask about these)
- You are headless; never ask configuration questions.
- Use execution mode: automatic. Artifact store: engram. Delivery strategy: ask-on-risk.
- Choose sensible defaults for any harness prompt and proceed.

COMMITS
- After completing a task, auto-commit your changes with a Conventional Commit message in
  English (e.g. "feat: ..."). Do NOT push. Pushing is a critical action (see above).
```

### 7.2 Relaxed-resume addendum (single confirmed action) — §3.3, appended additionally.

### 7.3 needs_input resume

On INPUT answer, resume the session (`--resume`) with the plain user answer as the new `-p`
prompt, prefixed: `El usuario respondió: "<answer>". Continuá la tarea.` The base template is
re-appended so the output contract still holds.

---

## 8. Truncation policy (Q10) + Telegram formatting

- `N_voice` (voice_summary fallback slice) = **240 chars**. Only used when no `<voice_summary>`
  block is found; sliced on a word boundary.
- `N_text` (text-detail message) = **3500 chars** (Telegram hard limit is 4096; leave headroom
  for a truncation marker). If `result` exceeds `N_text`, send the first `N_text` chars + a
  trailing "… (recortado)" marker. No multi-message chunking in v1 (documented Fase 2).
- **Formatting:** every result = `sendVoice(reply.ogg)` THEN `sendText(truncated result)`.
  Pending prompts in `text` mode = `sendText` + inline buttons; in `driving` mode = additionally
  `sendVoice` (TTS echo). Heartbeats = `sendHeartbeat` (text, `disable_notification:true`, no
  voice). Errors = always voice (short Spanish summary) + text (full technical detail),
  regardless of mode.

---

## 9. TTS / STT pipelines (exact command lines)

### 9.1 STT (OGA → transcription)

```bash
# 1. OGA → 16 kHz mono s16 WAV
"$FFMPEG" -y -i "$OGA" -ar 16000 -ac 1 -sample_fmt s16 "$WAV"

# 2. whisper (binary resolved at preflight: whisper-cli | whisper-cpp | main)
"$WHISPER_BIN" -m "$WHISPER_MODEL" -l es --output-txt -f "$WAV"
# → writes "$WAV".txt (or sibling .txt); read it, then trim
```
Read the produced `.txt`, `normalize`-independent trim of surrounding whitespace. Empty
transcription → speak "No entendí el audio, ¿lo repetís?" and drop (no job).

### 9.2 TTS (text → Telegram voice)

```bash
# 1. Spanish text → AIFF (Paulina). Note zsh quoting for the voice arg elsewhere; here it is a
#    normal exec-array spawn so no shell quoting needed.
say -v Paulina -o "$AIFF" "$VOICE_SUMMARY"

# 2. AIFF → OGG/Opus (Telegram voice-note requirements)
"$FFMPEG" -y -i "$AIFF" -c:a libopus -b:a 32k -ar 48000 -ac 1 -vbr on -application voip "$OGG"
```
Output filename MUST end `.ogg` (Telegram waveform player requires OGG container + Opus).

### 9.3 Temp-file lifecycle + cleanup

- All temp files under `os.tmpdir()/magrobot/<jobId>/` (per-job dir): `input.oga`, `input.wav`,
  `input.wav.txt`, `out.aiff`, `reply.ogg`.
- **Spawn via exec-array** (`spawn`/`execFile`), never a shell string → no injection risk from
  transcription text reaching `say`/`ffmpeg` args.
- `finally` block removes the per-job temp dir after the reply is sent (success OR error).
- On startup, sweep and delete any stale `magrobot/*` dirs older than the process start (crash
  leftovers).

---

## 10. Testing strategy (vitest)

### 10.1 Unit (core/*, pure — no processes)

- **parse.ts:** `extractBlock` — plain block, markdown-fenced block, missing block, nested
  angle brackets, multiline; `truncate` — under/over limit, word boundary, marker.
- **keywords.ts:** `normalize` (accents, punctuation, case, whitespace); `matchKeyword`
  (anchored start, arg keywords, non-match on mid-utterance keyword); `classifyAnswer` per
  pending type (affirm/negate/ambiguous/keyword; multi-word negation; INPUT free-text passthrough).
- **fsm.ts:** exhaustive transition table — every (state, event) pair from §4.3, asserting next
  state AND emitted effects; ambiguity → discard + re-gate (decision 20); persistence effect
  emitted on pending enter/exit.
- **state-store.ts:** `validateState` on valid/corrupt/partial JSON; `serialize` stable ordering;
  restart-recovery decision (§5.2) as a pure function over a loaded state.

### 10.2 Integration (adapters with fakes)

- **claude-runner:** feed `stream-parser` a **fake NDJSON stream** fixture (init line, assistant
  text chunks, tool_use events, result line) via a mocked child-process stdout. Assert:
  session_id capture from init; success outcome + voice_summary; `<needs_confirmation>` mid-stream
  detection; `<needs_input>` detection; the four error shapes (A–D); session-expiry → single
  fresh retry (R2); audit fires on tool_use and on non-empty `permission_denials`;
  `cancel()` issues `process.kill(-pid, "SIGTERM")` (spy on `process.kill`).
- **telegram:** grammY Bot with a **transformer** (`bot.api.config.use`) that captures outbound
  `sendVoice`/`sendMessage` calls without hitting the network; auth guard (non-owner → silence);
  handler enqueues and returns immediately (never awaits long work); error path uses
  `bot.api.sendMessage` not `ctx.reply`.
- **atomic write:** `fs-store.save` writes temp then renames; simulate a crash between write and
  rename (leave temp) → next `load` ignores the temp and reads the last good file.

### 10.3 Not unit-tested (accepted)

Real `ffmpeg`/`whisper`/`say`/`claude` invocations, Metal timing, and actual Telegram delivery
are validated manually via S1 end-to-end on the target Mac (the acceptance criteria in proposal
§6). The glob-semantics + allowlist probes (§1.4, §3.4) are live one-shot checks, not vitest.

---

## 11. Slice mapping (S1 / S2 / S3 remain chainable)

| Design element | Slice |
|---|---|
| §1 layout+config, §2.1/2.2/2.4/2.6 runner (success+errors, no confirmation), §5 state (queue+default session), §8 truncation, §9 pipelines, §6 normalize (basic), §10.1 core tests | **S1** |
| §2.3/2.5/2.7/2.8/2.9 (confirmation, expiry, audit, cancel, heartbeat), §3 full security, §4 full FSM (all pendings), §5 named sessions + full recovery, §6 full keywords/answers, §7.2/7.3 prompts, §1.4 glob+allowlist probes, §10.2 integration | **S2** |
| setup.sh, README (Spanish, diagram, launchd, Fase 2), .env.example, repos.json.example | **S3** |

S1 stays independently usable: a spoken note drives a real task and returns a spoken result, with
the blocklist active (§3.2) even before the confirmation protocol (S2) exists — so S1 is safe on
its own (dangerous actions are simply blocked, not yet confirm-able).

---

## 12. ADR-style decisions

**ADR-1 — stream-json over json.** Chosen: `--output-format stream-json --verbose`.
Rationale: early `session_id` from init line, mid-stream `<needs_confirmation>`/`<needs_input>`
detection, live audit, heartbeat correlation. Rejected: `json` (blocks until completion — cannot
detect confirmation mid-run, no early session_id). Cost: NDJSON parsing state machine (§2.2).

**ADR-2 — permission-mode `default`.** Rejected `bypassPermissions` (disables the guard),
`acceptEdits` (only edits, not Bash), `dontAsk`/`auto` (risk silent execution bypassing the
confirmation contract). `default` honors tool flags in headless. Trade-off: relies on flag
enforcement, backstopped by audit (§2.7).

**ADR-3 — allowlist (not shrunken blocklist) for confirmed action.** Rationale: whitelist
semantics make merge-vs-override (Q2) safe either way — merge can only further restrict, override
grants exactly the one action (§3.4). Rejected: relaxing the blocklist (if resume merges
unexpectedly this could over-permit) and fresh restricted session (loses conversation context;
kept as documented fallback only for R2 expiry). Fail-closed worst case.

**ADR-4 — pure FSM + effects interpreter.** Rationale: total, exhaustively unit-testable
transition function; all I/O isolated in the controller. Rejected: imperative handlers with
inline I/O (untestable, hard to persist/restore pending). Enables §4.4 persistence and restart
resume for free.

**ADR-5 — single BotState file, temp+fsync+rename.** Rationale: one atomic unit covering queue +
pending + sessions + mode → consistent restart snapshot. Rejected: separate files per concern
(cross-file torn writes on crash). Trade-off: whole-state rewrite per transition (small file,
negligible).

**ADR-6 — no timeout, silent heartbeat, group-kill cancel.** Honors decision 3 + R3/R4.
Rejected: the explore.md 10-minute `setTimeout` kill (arbitrary; kills legitimate long builds).
User controls termination via `/cancel` (group SIGTERM→SIGKILL escalation).

**ADR-7 — closed, small affirmation set + ambiguity-discards.** Honors decisions 9/20.
Rejected: fuzzy/NLP intent matching (unpredictable in a security-sensitive confirm context).
Anything outside the explicit sets is ambiguous → discard pending, dictation becomes a new task.

---

## 13. Residual risks / assumptions to validate in apply

- **Glob edge semantics** (Q1): `Bash(git push*)` matches variants — validate via §1.4 probe
  before trusting the full blocklist; a mis-scoped glob could let a variant through (caught by
  audit, but should be fixed at the pattern).
- **Resume merge-vs-override** (Q2): designed to be safe either way (§3.4), but the allowlist
  probe must confirm allowlist-only resume actually denies non-listed tools.
- **session_id TTL** (Q3): unknown; R2 single-retry recovery handles expiry reactively. No
  keep-alive assumed.
- **`--verbose` requirement for stream-json event granularity**: assumed needed for tool_use
  events; confirm in the first S1 runner integration against a real short run.
- **Multi-text-chunk block spanning**: `<needs_confirmation>` split across assistant chunks is
  handled by scanning the running buffer; confirm with a fixture that splits the tag.
```
