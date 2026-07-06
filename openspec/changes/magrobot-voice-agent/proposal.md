# Magrobot Voice Agent — Proposal

**Change:** magrobot-voice-agent
**Date:** 2026-07-06
**Phase:** propose
**Artifact store:** openspec
**Depends on:** `explore.md` (verdict: FEASIBLE)

---

## 1. Intent

### The problem

Coding on a computer is a seated, keyboard-bound activity. When the user is away from the
desk — driving, walking, cooking, resting — good ideas and small tasks pile up until there is
time to sit down. Claude Code is already capable of executing real work autonomously in a repo,
but its interface assumes a terminal and a human watching it.

The gap: **there is no hands-free, eyes-free way to direct Claude Code to do real work in a
specific repository.** Existing options are either interactive terminals (not hands-free) or
paid cloud assistants (violate the zero-cost constraint and don't run local agentic coding).

### Why now

The three enabling pieces just matured on the target machine:

- `claude -p` headless mode with `--resume`, `--output-format stream-json`, and tool
  allow/deny flags is stable enough to script a full task loop.
- whisper.cpp with Metal acceleration transcribes a 30-second Spanish note in ~3–8 seconds
  on the M1, entirely local and free.
- macOS `say` (Paulina) + ffmpeg produce Telegram-native OGG/Opus voice notes at zero cost.

Everything needed exists locally. No component requires a paid service.

### What success looks like

The user sends a Spanish voice note from anywhere — "trabaja en magrolabs y corre los
tests" — and within a short round trip receives a **spoken** reply in natural Spanish telling
them what happened, whether tests passed, and what's next. Dangerous actions (push, deploy,
destructive migrations) never execute without an explicit spoken confirmation. The bot survives
crashes and restarts, remembers where it was, and ignores everyone except its owner. The whole
system runs free, on one Mac, as a background daemon.

---

## 2. Scope

### In scope (v1 — this change)

- **End-to-end voice pipeline:** Telegram voice note → ffmpeg → whisper.cpp → `claude -p`
  headless (per-repo `--resume` sessions) → `<voice_summary>` extraction → `say` Paulina →
  ffmpeg OGG/Opus → Telegram voice reply + truncated text detail.
- **Single-user auth:** only one authorized `chat_id` is served; every other chat is met with
  total silence (no reply, no error).
- **FIFO task queue:** one `claude` process at a time; the queue blocks while a pending answer
  is outstanding.
- **Transcription gate:** every task transcription is shown/spoken back and requires explicit
  user OK before `claude` is invoked.
- **One pending-state machine** covering all interactive gates: transcription gate, critical-action
  confirmation, `<needs_input>` relay, dirty-repo prompt, and restart-recovery prompt.
- **Critical-action security:** `--disallowedTools` blocklist + `<needs_confirmation>` protocol
  with single-action relaxed re-invocation and stream-json tool-call audit.
- **SDD-in-headless handling:** inject non-interactive SDD defaults; relay genuine product/design
  questions to the user by voice via `<needs_input>`.
- **Session management:** named sessions **per repo** (default `"default"`), create/switch/list,
  `/new` starts a fresh session without killing others.
- **Long-task support:** no timeout; silent heartbeat (~3 min, `disable_notification`);
  `/cancel` kills the whole process group; `/status` reports runtime and per-task repo.
- **Auto-commit per task** (conventional commits, English); push is always voice-confirmed.
- **Dirty-repo handling:** stop and ask by voice before running a task on a repo with the user's
  own uncommitted changes.
- **`/driving` mode toggle:** default text+buttons for pendings; `"driving"` enables voice echo
  (TTS) for anything awaiting a response; `"walking"` disables it. Results and errors are always
  voice+text regardless of mode.
- **Reserved English voice keywords** (exact match at utterance start, accent-normalized), each
  with a `/text` command equivalent.
- **Disk persistence:** queue, pendings, active repo, named sessions, and `session_id`s survive
  restart; on restart the bot announces recovered tasks and asks to resume.
- **Deliverables:** `setup.sh`, `README.md` (Spanish, ASCII architecture diagram, BotFather /
  chat_id instructions, launchd setup, Fase 2 roadmap), `.env.example`, `repos.json.example`.

### Out of scope (documented in README "Fase 2", not implemented)

- **Real-time voice calls** and the **"Hey Magrobot" wake phrase** (userbot MTProto/TDLib).
- **Parallel tasks** (v1 is strictly one `claude` process at a time via FIFO).
- **Cloud neural TTS voices** (v1 uses local macOS `say`).
- Multi-user support, web UI, remote hosting. Magrobot runs on the owner's Mac only.

---

## 3. Approach

### 3.1 High-level pipeline

```
[Telegram voice note OGA, Spanish]
  │ grammY long polling, auth guard (silence for any other chat_id)
  ▼
telegram: download OGA (fetch, 1 retry) ──► enqueue { chatId, fileId, repo@enqueue-time }
  ▼
queue (FIFO, one job at a time; BLOCKS while a pending awaits an answer)
  ▼
stt: ffmpeg OGA→16kHz mono WAV ──► whisper-cli -l es --output-txt ──► transcription
  ▼
pending: TRANSCRIPTION GATE  ── show/echo transcription, wait for explicit OK ──┐
  ▼ (user OK)                                                                   │ (discard)
claude-runner: spawn `claude -p <text> --output-format stream-json              │
               --resume <session_id> --disallowedTools <blocklist>` (cwd=repo)  ▼
  │  accumulate NDJSON; capture session_id from init line; audit tool calls   drop task
  │  detect <needs_confirmation> / <needs_input> mid-stream ──► pending, block queue
  ▼
parse: extractBlock(result, "voice_summary")  ||  result.slice(0, N) fallback
  ▼
git: auto-commit (conventional, English)   [push only if voice-confirmed earlier]
  ▼
tts: say -v Paulina -o out.aiff "<voice_summary>" ──► ffmpeg AIFF→OGG/Opus reply.ogg
  ▼
telegram: sendVoice(reply.ogg) + sendMessage(truncated text detail)
```

### 3.2 Module map

| Module | Responsibility | Key collaborators |
|---|---|---|
| **telegram** | grammY bot; long polling; auth guard (silence non-owner); voice download (1 retry); send voice + text; inline buttons `[Execute]`/`[Discard]`; command handlers (`/repos /repo /text /status /cancel /new` + session/driving commands). Never `await` long work in handlers — enqueue and return. Errors reported via `bot.api.sendMessage` (ctx is dead post-handler). | queue, pending, config |
| **stt** | ffmpeg OGA→16 kHz mono WAV; whisper.cpp (`-l es --output-txt`) → read `.txt`. Resolves whisper binary name at startup (R8). | claude-runner (upstream of), config |
| **tts** | `say -v Paulina` → AIFF; ffmpeg AIFF→OGG/Opus (libopus, 32k, 48k, mono, voip). Enforces the `<voice_summary>` accessibility contract at the prompt layer (decision 21). | telegram, parse |
| **claude-runner** | Spawn `claude -p` **detached** (own process group, PGID = `proc.pid`) with `--output-format stream-json`, `--resume`, `--disallowedTools`, `--append-system-prompt`. Stream NDJSON; capture `session_id` from init line; audit every tool call; detect `<needs_confirmation>` / `<needs_input>` mid-stream; classify the four error shapes; handle session-expiry (R2). No timeout — silent heartbeat only. | queue, pending, sessions/state, parse, config |
| **parse** | `extractBlock(text, tag)` with markdown-fence stripping and fallbacks for `voice_summary`, `needs_confirmation`, `needs_input`. Fallback truncation when a block is absent (R5). | claude-runner, tts, telegram |
| **queue** | FIFO in-memory + disk-persisted job list. One job at a time. **Blocks while a pending is outstanding.** Enqueue captures the repo at enqueue time. Surfaces per-task repo to `/status`. | telegram, claude-runner, sessions/state |
| **pending-state machine** | ONE machine for all interactive waits: transcription gate, critical confirmation, `<needs_input>` relay, dirty-repo prompt, restart-recovery prompt. Interprets the next voice note as the answer; `/text` is the escape hatch to enqueue without answering; conservative affirmation matching; ambiguous yes/no answer discards the pending (voice notice) and the dictation enters the gate as a new task (decision 20). | telegram, queue, claude-runner, tts |
| **sessions/state** | Per-repo named sessions (default `"default"`); create/switch/list; `session_id` storage; active repo; recovered-task announcement on restart. Owns the JSON state file (atomic writes). | queue, pending, claude-runner, config |
| **config** | Load `.env` (`BOT_TOKEN`, `AUTHORIZED_CHAT_ID`, model/paths, heartbeat interval, blocklist), `repos.json`; startup preflight checks (Paulina, libopus, whisper binary, `claude` CLI, ≥1 repo, env vars present). | all |
| **logger** | Timestamped append to `Magrobot.log`; short voice summary + full technical text on errors; the bot never dies. | all |

### 3.3 Critical-confirmation flow (state diagram)

The pending-state machine is a single FSM. `IDLE` is the only state where the queue advances.

```
                     ┌─────────────────────────────────────────────────────┐
                     │                       IDLE                           │
                     │            (queue advances; no pending)              │
                     └───────┬───────────────────────────────┬─────────────┘
             transcription   │                                │  claude emits
             ready           ▼                                ▼  <needs_confirmation>
                   ┌───────────────────┐            ┌───────────────────────────┐
                   │  GATE_PENDING     │            │  CONFIRM_PENDING          │
                   │  echo transcript; │            │  spoken: "¿Confirmás X?"  │
                   │  [Execute][Discard]           │  yes/no + [buttons]        │
                   └───┬───────────┬───┘            └────┬──────────┬──────┬────┘
        OK (sí/dale/   │           │ discard         yes │       no │      │ ambiguous
        procede/go/yes)│           ▼                     ▼          ▼      ▼
                       ▼      drop task,          resume with     abort   discard pending
              spawn claude    back to IDLE        RELAXED allow-  action, (voice notice) +
              (blocklist on)                      list for THIS   notify, dictation → GATE
                       │                          single action,  IDLE    (new task)
                       │                          --append-system-
                       │                          prompt: "execute
                       │                          ONLY this action"
                       │                                 │
                       │                          audit stream-json tool calls
                       │                          ├─ within confirmed action ─► apply result ─► IDLE
                       │                          └─ EXCEEDS confirmed action ─► TEXT ALERT ─► IDLE
                       │
       claude emits <needs_input> (real product/design question)
                       ▼
              ┌───────────────────────────┐
              │  INPUT_PENDING            │
              │  relay question by voice; │
              │  next note = the answer   │
              │  (/text escape to enqueue)│
              └───────────┬───────────────┘
                          ▼ spoken answer
                  resume session with answer ──► continue task ──► IDLE

  Additional entries into the machine (same rules; queue blocked while pending):
    • DIRTY_REPO_PENDING  — before running a task on a repo with the user's uncommitted
                            changes: stop, ask by voice, wait for OK/abort.
    • RECOVERY_PENDING    — on restart: announce recovered tasks, ask to resume/discard.
```

**Confirmation security model (decision 1, mitigating R1):**

1. **Layer 1 — blocklist:** every task runs with `--disallowedTools` blocking `git push`,
   deploys, destructive migrations, `rm -rf`, and package publish.
2. **Layer 2 — confirmation protocol:** when Claude needs a blocked action it emits
   `<needs_confirmation>`. Magrobot pauses, asks by voice, and only on explicit spoken
   confirmation resumes with a **relaxed allowlist for that single action**, injecting
   "execute ONLY this action" via `--append-system-prompt`.
3. **Layer 3 — audit:** because there is no hard single-command guarantee (R1), Magrobot
   audits every tool call in the stream-json output; if Claude exceeds the confirmed action it
   sends a **text alert**. Acceptable for a single trusted user (R1 mitigation option 2).

### 3.4 SDD-in-headless handling (decision 2, R9)

The owner's global `~/.claude/CLAUDE.md` activates an interactive SDD orchestrator that asks
configuration questions. In headless mode nobody can answer. Magrobot resolves this in two moves:

- **Silence harness questions:** inject non-interactive SDD defaults via `--append-system-prompt`
  ("you are running headless; never ask configuration questions; use automatic mode / the
  default artifact store / ask-on-risk"). Config-shaped questions never reach the user.
- **Relay real questions:** genuine product/design questions are surfaced by Claude as
  `<needs_input>` blocks, relayed to the user as a voice note, and the spoken answer resumes the
  session. This reuses the pending-state machine — no separate machinery.

### 3.5 Reserved voice keywords (decision 19)

English keywords, exact match at utterance start, accent-normalized, never treated as task text;
each has a `/text` command equivalent:
`cancel · status · discard · go/yes · no · repos · switch <alias> · new session [name] ·
switch session <name> · sessions · help · driving · walking`.

Conservative affirmation matching (decision 9): only explicit `sí / dale / procede / go / yes`
count as confirmation. Everything else in a yes/no context is treated as ambiguous (decision 20).

---

## 4. Risks carried from exploration

| ID | Risk | Chosen mitigation for v1 |
|---|---|---|
| **R1** | Confirmation flow: no single-command execution guarantee | Three-layer model (blocklist + single-action relaxed re-invocation + stream-json audit with text alert on overreach). Accept residual risk for the single trusted user. |
| **R2** | `session_id` TTL / expiry | On `--resume` expiry error: discard `session_id`, start fresh session, update state file, notify "nueva sesión iniciada para [repo]". |
| **R3** | `claude -p` long runs block the queue | **No timeout** (decision 3). Silent heartbeat text (~3 min, `disable_notification`); `/cancel` and `/status` give the user control instead of an arbitrary kill. |
| **R4** | Zombie child processes on `/cancel` | Spawn `detached: true` (own process group); cancel via `process.kill(-pid, "SIGTERM")` to kill the whole group. |
| **R5** | `<voice_summary>` / `<needs_confirmation>` parsing fragility | `extractBlock` strips markdown fences + regex; fallback truncation of `result` when a block is absent. |
| **R6** | Paulina voice not installed | Startup preflight `say -v Paulina "test"`; fail fast with actionable setup message; setup.sh documents Manage Voices download. |
| **R7** | ffmpeg libopus missing | Startup preflight `ffmpeg -codecs \| grep opus`; error with `brew install ffmpeg` instruction. |
| **R8** | whisper-cli binary name mismatch | Startup probe `which whisper-cli \|\| which whisper-cpp \|\| which main`; cache resolved path in config. |
| **R9** | Global SDD orchestrator vs headless | Inject non-interactive SDD defaults via `--append-system-prompt`; relay genuine questions via `<needs_input>` (see 3.4). |

---

## 5. Slice plan (auto-chain delivery)

Chained slices; **S1 is independently usable** on its own.

### S1 — Full usable voice pipeline
Voice → ffmpeg → whisper → `claude` → parse → `say` → ffmpeg → voice reply, plus:
single-`chat_id` auth (silence for everyone else), FIFO queue, transcription gate,
commands `/repos /repo /text /status`, auto-commit per task, logger, config + preflight checks,
per-repo `session_id` persistence (single default session), disk-persisted queue.
**Exit:** a spoken note can drive a real task in a selected repo and get a spoken result back.

### S2 — Interactive control layer
Critical-action confirmation flow (`<needs_confirmation>` + relaxed single-action re-invocation +
audit), `<needs_input>` voice relay, `/cancel` (process-group kill) + `/new`, named sessions per
repo (create/switch/list), dirty-repo prompt, restart-recovery prompt, `/driving` toggle,
reserved-keyword parser, the unified pending-state machine, heartbeat for long tasks.
**Exit:** the acceptance-criteria push scenario works end to end; all interactive gates share one FSM.

### S3 — Operability & docs
`setup.sh` (installs/probes whisper, ffmpeg/libopus, Paulina, `claude`; writes `.env`/`repos.json`
from examples), `README.md` (Spanish, ASCII architecture diagram, BotFather + chat_id instructions,
launchd daemon setup, **Fase 2** roadmap: real-time calls + wake phrase, parallel tasks, cloud
neural TTS), `.env.example`, `repos.json.example`.
**Exit:** a fresh Mac can install and run Magrobot as a launchd daemon from the docs alone.

> Slice boundaries may be refined in `design`/`tasks` if a cleaner split emerges, provided S1
> stays independently usable and no binding decision is dropped.

---

## 6. Acceptance criteria (from binding decisions, gate step included)

1. "trabaja en magrolabs y corre los tests" → repo switches immediately (voice confirm) →
   transcription + **gate** → user OK → ack → on completion, a voice note with the result.
2. "haz push de los cambios" → gate OK → task runs → voice note asking confirmation →
   spoken "sí, procede" → push executes → voice confirmation.
3. Two consecutive notes → the second queues with a clear notice.
4. Messages from any other `chat_id` are completely ignored (silence).

---

## 7. Open technical questions deferred to design

These do not block the proposal but must be resolved empirically before the corresponding module
is built. Design should verify against the target M1 machine.

1. **`--disallowedTools` pattern syntax** — confirm `Bash(git push:*)` prefix/glob/regex behavior
   via `claude --help` + empirical test. (Blocks S2 confirmation module.)
2. **`--resume` + tool-flag interaction** — does resume merge or override the original session's
   restrictions? Determines whether the relaxed-allowlist re-invocation is safe as designed.
3. **`session_id` TTL** — expiry window and whether any keep-alive exists (informs R2 UX).
4. **`--output-format` field names** — confirm `result` (not `content`/`text`) and the stream-json
   init line shape via `echo "say hi" | claude -p --output-format stream-json`.
5. **whisper binary name** on the target machine (`brew info whisper-cpp` + `ls $(brew --prefix)/bin`).
6. **Paulina availability** (`say -v ? | grep -i paulina`).
7. **grammY major version** — pin before implementation (v1.x vs v2.x API differences).
8. **Affirmation word list** — finalize the exact accent-normalized confirmation/keyword tokens
   and the ambiguity boundary (decisions 9, 19, 20).
9. **State file schema** — final JSON shape for queue + pendings + active repo + per-repo named
   sessions + `session_id`s, plus atomic-write and restart-recovery semantics.
10. **Truncation length N** — max characters for the text-detail message and the voice_summary
    fallback slice.

---

## 8. Handoff

- **Next:** `sdd-spec` and `sdd-design` may run in parallel from this proposal.
  - `design` should resolve open questions 1–4, 9 (CLI semantics, confirmation security, state
    schema) and lock the module contracts.
  - `spec` should formalize the acceptance criteria, the reserved-keyword grammar, the
    `<voice_summary>` accessibility contract (decision 21), and the pending-state-machine
    transitions as testable requirements.
- All 22 binding product decisions are honored above; none are deferred or weakened.
