# Magrobot Voice Agent — Implementation Tasks

**Change:** magrobot-voice-agent
**Date:** 2026-07-06
**Phase:** tasks
**Artifact store:** openspec
**Delivery strategy:** auto-chain (3 chained PRs: S1 → S2 → S3)
**Depends on:** spec.md, design.md, proposal.md

---

## How to read this document

- Each task is one reviewable work unit (one commit).
- Tasks are ordered by dependency within each slice.
- `[PARALLEL]` means the task can start as soon as its listed prerequisite is done, even if other tasks in the same group are still in flight.
- `[SEQUENTIAL]` means the task must wait for the immediately preceding task(s).
- `~N lines` = estimated changed lines (code + tests, excluding blank/comment-only).
- **Spec refs** link each task to the requirement(s) it satisfies.

---

## Slice S1 — Full Usable Voice Pipeline

**Status:** COMPLETED 2026-07-07 — implemented on `feat/s1-voice-pipeline`; all 16 tasks shipped; verification gate green (tsc + 129 vitest tests); Judgment Day dual review APPROVED after 5 rounds / 3 fix iterations (findings and deferrals recorded in S2-T0).
**PR boundary:** Everything in S1 ships as one PR against `main`.
**Exit criterion:** A spoken voice note drives a real Claude task in a selected repo and returns a spoken voice reply. The blocklist is active. Auth silence works. Queue and persistence survive restart.

---

### S1-T1 — Bootstrap: repo, toolchain, project skeleton

**Files touched:**
- `package.json`, `tsconfig.json`, `.gitignore`, `.env.example`, `repos.json.example`
- `vitest.config.ts`
- `src/index.ts` (stub entrypoint)
- `.github/.gitkeep` (or equivalent)

**Actions:**
1. `git init`, initial commit.
2. `npm init -y`, set `"type": "module"`, `"engines": { "node": ">=22" }`.
3. Install `grammy@^1.44`, `typescript`, `tsx`, `vitest`, `@types/node`.
4. `tsconfig.json` with `strict: true`, `module: NodeNext`, `target: ES2022`, `outDir: dist`.
5. `vitest.config.ts`: pool `forks`, include `tests/**/*.test.ts`.
6. `.env.example` with all required vars (`BOT_TOKEN`, `AUTHORIZED_CHAT_ID`, `WHISPER_MODEL`, `HEARTBEAT_MS`, `MB_BLOCKLIST`, `STATE_PATH`, `LOG_PATH`).
7. `repos.json.example` with two dummy repo entries.
8. `.gitignore` covering `node_modules`, `dist`, `.env`, `*.oga`, `*.wav`, `*.aiff`, `*.ogg`, `magrobot.state.json`.
9. Stub `src/index.ts` that prints "Magrobot starting…" and exits.

**Spec refs:** REQ-PIPE-7 (grammY ^1.44), REQ-AUTH-2 (env vars at startup), design §1.2 (src/ tree).
**Estimate:** ~80 lines
**Order:** SEQUENTIAL (first task; no dependency)

---

### S1-T2 — core/types.ts + core/parse.ts + unit tests

**Files touched:**
- `src/core/types.ts`
- `src/core/parse.ts`
- `tests/unit/parse.test.ts`

**Actions:**
1. Implement `Job`, `Pending`, `RepoSession`, `RepoState`, `FsmState`, `PendingType`, `ErrorShape` types exactly as in design §1.3.
2. Implement `extractBlock(text, tag): string | null` — strips markdown fences, applies regex, returns inner text or null.
3. Implement `truncate(text, max): string` — word-boundary truncation, appends `"… (recortado)"` marker.
4. Unit tests for `extractBlock`: plain block; markdown-fenced block; missing block; nested angle brackets; multiline content; empty inner text.
5. Unit tests for `truncate`: under limit; at limit; over limit; word boundary; marker appended.

**Spec refs:** REQ-VS-2, REQ-VS-3, REQ-VS-4, design §2.6, §8, §10.1.
**Estimate:** ~120 lines
**Order:** SEQUENTIAL (depends on S1-T1)

---

### S1-T3 — core/keywords.ts (normalize only) + unit tests

**Files touched:**
- `src/core/keywords.ts` (partial — normalize + stub matchKeyword for S1 basic needs)
- `tests/unit/keywords.test.ts` (normalize suite only)

**Actions:**
1. Implement `normalize(raw: string): string`: lowercase → NFD accent strip → punctuation strip → trim → collapse whitespace (design §6.1 exact algorithm).
2. Implement stub `matchKeyword` returning null (full implementation is S2).
3. Implement stub `classifyAnswer` returning `"affirm"` (full logic is S2).
4. Unit tests for `normalize`: accent stripping (á,é,í,ó,ú,ü); punctuation removal (¿?¡!.,;:'"'); whitespace collapse; mixed case.

**Spec refs:** REQ-KW-2, design §6.1.
**Estimate:** ~80 lines
**Order:** PARALLEL (depends on S1-T1; can run alongside S1-T2)

---

### S1-T4 — core/state-schema.ts + core/state-store.ts + unit tests

**Files touched:**
- `src/core/state-schema.ts`
- `src/core/state-store.ts`
- `tests/unit/state-store.test.ts`

**Actions:**
1. Implement `BotState` interface: `version`, `activeRepo`, `repos` (Record<alias, RepoState>), `queue` (Job[]), `pending` (Pending | null), `mode` ("text" | "driving").
2. Implement `emptyState(): BotState`.
3. Implement `validateState(raw: unknown): BotState` — hand-validates required fields, throws `StateValidationError` on corrupt data.
4. Implement `serialize(state: BotState): string` — stable `JSON.stringify` with 2-space indent.
5. Unit tests: `validateState` on a valid state object; corrupt JSON triggers throw; missing required fields triggers throw; partial state (missing `pending`) triggers throw; `serialize` + `validateState` roundtrip.

**Spec refs:** REQ-PERSIST-1, REQ-PERSIST-2, design §5.1, §10.1.
**Estimate:** ~150 lines
**Order:** PARALLEL (depends on S1-T2 for types; can start as soon as S1-T2 is done)

---

### S1-T5 — adapters/persistence/fs-store.ts + unit tests

**Files touched:**
- `src/adapters/persistence/fs-store.ts`
- `tests/unit/fs-store.test.ts`

**Actions:**
1. Implement `StateStore` interface: `load()` and `save(state)`.
2. `load()`: read file; parse JSON; call `validateState`; on corrupt → rename to `state.corrupt.<ts>`, return `emptyState()` and log warning.
3. `save(state)`: write to `<statePath>.tmp.<pid>` → `fsync` → `fs.rename` (temp+rename per design §5.3).
4. Unit tests (using tmp dir fixture):
   - `save` then `load` roundtrips correctly.
   - Stale `.tmp.*` file left on disk does NOT corrupt `load` (reads the authoritative file).
   - Corrupt JSON at `statePath` triggers backup rename + emptyState return.
   - `save` is idempotent on repeated calls.

**Spec refs:** REQ-PERSIST-1, REQ-PERSIST-2, design §5.3, §10.2.
**Estimate:** ~130 lines
**Order:** SEQUENTIAL (depends on S1-T4)

---

### S1-T6 — app/config.ts + app/logger.ts

**Files touched:**
- `src/app/config.ts`
- `src/app/logger.ts`

**Actions:**
1. `config.ts`: load `.env` via `process.env`; parse `repos.json`; build `Config` object (design §1.4). Validate `BOT_TOKEN` and `AUTHORIZED_CHAT_ID` present and non-empty; throw on missing. Parse `heartbeatMs` (default 180000). Parse comma-separated `MB_BLOCKLIST` env var; merge with hard-coded default blocklist (design §3.2).
2. `logger.ts`: timestamped append to `Magrobot.log`; `log(message: string)` and `logError(summary: string, detail: string)` functions. Never throws. Uses `fs.appendFile` (no-throw wrapper).

**Spec refs:** REQ-AUTH-2, REQ-ERR-3, design §1.4.
**Estimate:** ~120 lines
**Order:** PARALLEL (depends on S1-T1; can run alongside S1-T2, S1-T3, S1-T4)

---

### S1-T7 — app/bootstrap.ts (preflight, S1 checks only)

**Files touched:**
- `src/app/bootstrap.ts`

**Actions:**
1. Implement `preflight(cfg)` with checks 1–2, 4–7 from design §1.4 (skip check 8 — that is the S2 glob-semantics probe):
   - Check 1: `BOT_TOKEN` + `AUTHORIZED_CHAT_ID` present.
   - Check 2: `repos.json` parses, has ≥1 entry, each path is a real directory.
   - Check 3 (whisper): resolve `whisper-cli` → `whisper-cpp` → `main` via `which`; cache resolved path in config.
   - Check 4 (whisper model): model file exists at configured path.
   - Check 5 (ffmpeg + libopus): `ffmpeg -codecs` stdout includes `libopus`.
   - Check 6 (Paulina): `say -v 'Paulina' "test" -o /tmp/mb_preflight.aiff` exits 0.
   - Check 7 (claude): `claude --version` exits 0 and reports ≥2.x.
2. Each failed check prints an actionable error message to stderr and throws (process exits).
3. On success, returns fully-hydrated `Config` with resolved binary paths.

**Spec refs:** REQ-PREFLIGHT-1 (partial — preflight itself is S3; the checks run at startup in S1 too), REQ-AUTH-2, design §1.4.
**Estimate:** ~140 lines
**Order:** SEQUENTIAL (depends on S1-T6)

---

### S1-T8 — adapters/stt/transcribe.ts

**Files touched:**
- `src/adapters/stt/transcribe.ts`

**Actions:**
1. Implement `Stt` interface: `transcribe(ogaPath: string): Promise<string>`.
2. Step 1: spawn ffmpeg: `-y -i <oga> -ar 16000 -ac 1 -sample_fmt s16 <wav>` (exec-array, no shell).
3. Step 2: spawn whisper binary: `-m <model> -l es --output-txt -f <wav>` (exec-array).
4. Read `<wav>.txt` (or sibling `.txt`); trim whitespace.
5. Empty transcription returns null (caller speaks "No entendí el audio" and drops job).
6. Temp files under `os.tmpdir()/magrobot/<jobId>/`.
7. Throw on non-zero exit from either subprocess; surface stderr as detail.

**Spec refs:** REQ-PIPE-1, REQ-PIPE-2, design §9.1.
**Estimate:** ~110 lines
**Order:** SEQUENTIAL (depends on S1-T7 for config/binary paths)

---

### S1-T9 — adapters/tts/speak.ts

**Files touched:**
- `src/adapters/tts/speak.ts`

**Actions:**
1. Implement `Tts` interface: `synthesize(text: string): Promise<string /* ogg path */>`.
2. Step 1: spawn `say -v Paulina -o <aiff> <text>` (exec-array).
3. Step 2: spawn ffmpeg: `-y -i <aiff> -c:a libopus -b:a 32k -ar 48000 -ac 1 -vbr on -application voip <ogg>`.
4. Return ogg path. Temp files in per-job temp dir.
5. Throw on non-zero exit; surface stderr.

**Spec refs:** REQ-PIPE-3, REQ-PIPE-4, design §9.2.
**Estimate:** ~90 lines
**Order:** PARALLEL (depends on S1-T7; can run alongside S1-T8)

---

### S1-T10 — adapters/claude/stream-parser.ts + unit tests

**Files touched:**
- `src/adapters/claude/stream-parser.ts`
- `tests/unit/stream-parser.test.ts`

**Actions:**
1. Implement NDJSON line buffer: splits on `\n`, retains partial trailing line, JSON.parse each complete line, collects parse failures.
2. Emit typed events: `init` (capture session_id), `assistant_text`, `tool_use`, `tool_result`, `result` (success/error with `is_error`, `result`, `permission_denials`, `session_id`).
3. Accumulate `textBuffer` across assistant text chunks.
4. Export `parseStream(readable): AsyncIterable<StreamEvent>`.
5. Unit tests (using fake NDJSON fixtures):
   - init line → captures session_id.
   - Multi-chunk text buffer accumulation.
   - `tool_use` event emitted.
   - `result` success line → emits result event with correct fields.
   - `result` error line (`is_error:true`) → emits error event.
   - Truncated/partial last line (shape D: empty stdout) → emits parse-failure collection.
   - Split-tag fixture: `<needs_confirmation>` tag body split across two text chunks → buffer joins them correctly.

**Spec refs:** REQ-PIPE-5, design §2.2, §10.2 (split-tag fixture mandate).
**Estimate:** ~180 lines
**Order:** SEQUENTIAL (depends on S1-T2 for types)

---

### S1-T11 — adapters/claude/runner.ts (S1 subset: success + 4 error shapes, no confirmation)

**Files touched:**
- `src/adapters/claude/runner.ts`
- `tests/integration/runner.test.ts`

**Actions:**
1. Implement `ClaudeRunner` with `run(opts)` and `cancel()`.
2. Spawn contract from design §2.1 (detached, inherit env, stdio `["ignore","pipe","pipe"]`).
3. Wire `stream-parser` to stdout; drive NDJSON events through runner FSM (START → RUNNING → FINISH).
4. Capture `session_id` from init line; re-read from result line (result wins).
5. Classify four error shapes (A–D) per design §2.4.
6. `cancel()`: set `this.cancelled = true`, `process.kill(-pid, "SIGTERM")`, 5s escalation to SIGKILL.
7. Heartbeat timer: `setInterval(onHeartbeat, cfg.heartbeatMs)` started on RUNNING, cleared in FINISH/error/cancel.
8. Session-expiry detection on shape B (design §2.5): regex match → clear sessionId → single fresh retry (no `--resume`); if fresh run also fails → report normally (no loop).
9. NOT implemented in S1: `<needs_confirmation>` / `<needs_input>` mid-stream detection (that is S2).
10. Integration tests with fake NDJSON fixtures (mocked child process stdout via PassThrough stream):
    - Success: captures session_id, returns `{ kind:"success", result }`.
    - Shape A (non-zero exit, no result line): error outcome.
    - Shape B (`is_error:true`): error outcome.
    - Shape B (expiry pattern): single fresh-session retry fires.
    - Shape C (SIGTERM not from cancel): truncated error outcome.
    - Shape D (empty stdout): empty error outcome.
    - `cancel()` sets cancelled flag, calls `process.kill(-pid, "SIGTERM")` (spy on `process.kill`).
    - Heartbeat timer fires `onHeartbeat` callback after heartbeatMs.

**Spec refs:** REQ-PIPE-5, REQ-PIPE-6, REQ-QUEUE-1, REQ-ERR-5, REQ-REPO-7, design §2.1–2.5, §2.8, §2.9, §10.2.
**Estimate:** ~260 lines
**Order:** SEQUENTIAL (depends on S1-T10)

---

### S1-T12 — core/fsm.ts (S1 states only: IDLE + GATE + RECOVERY) + unit tests

**Files touched:**
- `src/core/fsm.ts`
- `tests/unit/fsm.test.ts` (S1 transitions)

**Actions:**
1. Implement `transition(ctx, ev): FsmResult` as a pure total function.
2. S1 states and events: `IDLE`, `GATE`, `RECOVERY`.
3. Transitions per design §4.3:
   - IDLE + `transcription_ready` → GATE + effects [Speak transcription, ShowButtons, PersistState].
   - GATE + `answer{affirm}` → IDLE + effects [SpawnJob, PersistState].
   - GATE + `answer{negate}` → IDLE + effects [DropJob, Notice, PersistState].
   - GATE + `answer{ambiguous}` → IDLE + effects [DropJob, Notice, EnqueueAsTask(dictation), PersistState] — dictation re-enters GATE via next `transcription_ready`.
   - `recovery_needed` → RECOVERY + effects [Announce, PersistState].
   - RECOVERY + `answer{affirm}` → IDLE + effects [RequeueJobs, PersistState].
   - RECOVERY + `answer{negate}` → IDLE + effects [ClearQueue, PersistState].
4. Unknown (state, event) pairs return current state unchanged with no effects (defensive).
5. Unit tests: every S1 transition pair from the table above; assert next state AND effect list; ambiguity → discard + re-gate; PersistState effect emitted on every pending enter/exit.

**Spec refs:** REQ-GATE-1 through REQ-GATE-6, REQ-RECOVERY-1 through REQ-RECOVERY-4, REQ-QUEUE-3, REQ-AMB-1, REQ-AMB-2, design §4.3, §10.1.
**Estimate:** ~200 lines
**Order:** SEQUENTIAL (depends on S1-T3 for types)

---

### S1-T13 — adapters/telegram/transport.ts + adapters/telegram/bot.ts (S1 handlers) + integration tests

**Files touched:**
- `src/adapters/telegram/transport.ts`
- `src/adapters/telegram/bot.ts`
- `tests/integration/telegram.test.ts`

**Actions:**
1. `transport.ts`: implement `Transport` interface — `sendVoice`, `sendText`, `sendHeartbeat` (disable_notification:true), `downloadVoice` (with 1 retry on failure).
2. `bot.ts`: initialize grammY `Bot`; register auth guard as first middleware (non-owner → drop silently, no log of content).
3. S1 voice handler: on voice message from owner → enqueue job (repo + sessionName captured at enqueue time); send queued-notice if queue non-empty; do NOT await long work.
4. S1 command handlers: `/repos`, `/repo <alias>`, `/text`, `/status`, `/help`.
5. Error handler: report via `bot.api.sendMessage` (not `ctx.reply`; ctx may be stale).
6. Integration tests (grammY transformer mock — captures outbound API calls without network):
   - Auth guard: non-owner update → no reply, no queue entry.
   - Voice from owner → job enqueued, queue-notice sent for second concurrent note.
   - `/repos` → text reply with repo list.
   - `/status` → reports active task runtime and repo.
   - Error in handler → `bot.api.sendMessage` path exercised (not ctx.reply).

**Spec refs:** AC-3, AC-4, REQ-AUTH-1, REQ-AUTH-2, REQ-QUEUE-4, REQ-QUEUE-5, REQ-REPO-1 through REQ-REPO-3, REQ-PIPE-7, design §1.3, §8, §10.2.
**Estimate:** ~220 lines
**Order:** SEQUENTIAL (depends on S1-T6 for config; S1-T12 for FSM types)

---

### S1-T14 — app/queue-processor.ts (S1: FIFO run loop, GATE flow, RECOVERY check)

**Files touched:**
- `src/app/queue-processor.ts`

**Actions:**
1. Implement `QueueProcessor`: `enqueue(job)`, `advance()`, `status()`, `cancelCurrent()`.
2. FIFO run loop: `advance()` is a no-op if `fsmCtx.state !== "IDLE"` or queue is empty.
3. On dequeue: check dirty repo (simple `git status --short` check; non-empty → FSM `dirty_repo` event — S2 pending handled later; S1 just logs and continues if FSM returns continue).
4. On dequeue: call `stt.transcribe(ogaPath)` → FSM `transcription_ready` → pending-controller runs GATE effects (present transcription, await answer).
5. On gate affirm: call `runner.run(opts)` → on success: `extractBlock(result, "voice_summary")` || `truncate(result, N_voice)` → `tts.synthesize(text)` → `transport.sendVoice` + `transport.sendText(truncated result)` → auto-commit → FSM `resolved` → `advance()`.
6. On gate discard: drop job, FSM `resolved`, `advance()`.
7. On restart: `fs-store.load()` → if queue/pending → FSM `recovery_needed` event.
8. Error handling: all errors caught, voice+text reported, log entry, FSM → IDLE, advance.
9. `status()`: returns current job (with elapsed ms) and queued jobs.

**Spec refs:** AC-1, AC-3, REQ-QUEUE-1 through REQ-QUEUE-5, REQ-GATE-1 through REQ-GATE-6, REQ-PERSIST-3, REQ-ERR-1 through REQ-ERR-4, REQ-COMMIT-1, REQ-COMMIT-2, design §1.3.
**Estimate:** ~200 lines
**Order:** SEQUENTIAL (depends on S1-T11, S1-T12, S1-T13)

---

### S1-T15 — app/pending-controller.ts (S1: effects interpreter for GATE + RECOVERY)

**Files touched:**
- `src/app/pending-controller.ts`

**Actions:**
1. Implement effects interpreter: receives `FsmResult.effects[]` and executes them via injected adapters.
2. S1 effects: `Speak(text)` → `tts.synthesize` + `transport.sendVoice`; `ShowButtons` → `transport.sendText` + inline [Execute][Discard] buttons; `SpawnJob` → calls back into queue-processor; `DropJob` → remove from queue; `Notice(text)` → `transport.sendText`; `EnqueueAsTask` → `queue.enqueue`; `PersistState` → `fs-store.save`.
3. Answer routing: incoming voice from owner while FSM != IDLE → `classifyAnswer` → FSM `answer` event → interpreter runs returned effects.
4. Atomic state save after every FSM transition (PersistState effect).

**Spec refs:** REQ-GATE-2, REQ-GATE-3, REQ-GATE-5, REQ-GATE-6, REQ-PERSIST-1, design §4.5.
**Estimate:** ~160 lines
**Order:** SEQUENTIAL (depends on S1-T14)

---

### S1-T16 — app/main.ts (composition root) + voice_summary system prompt injection

**Files touched:**
- `src/app/main.ts`
- `src/core/voice-summary.ts`

**Actions:**
1. `main.ts`: wire all adapters and app modules; call `preflight()`; load state from `fs-store`; start queue processor; start grammY long polling.
2. `voice-summary.ts`: export `BASE_SYSTEM_PROMPT` string constant (design §7.1 full text) and `buildResumeAddum(confirmedAction)` (S2; stub returning empty string in S1).
3. Pass `appendSystemPrompt` as the base template on every `runner.run()` call.
4. Startup sweep: delete stale `os.tmpdir()/magrobot/*` dirs older than process start.

**Spec refs:** REQ-SDD-1, REQ-PIPE-5, design §7.1, §9.3.
**Estimate:** ~120 lines
**Order:** SEQUENTIAL (depends on S1-T15)

---

### S1 Summary

| Task | Estimate | Order |
|---|---|---|
| S1-T1 Bootstrap | ~80 lines | SEQUENTIAL (first) |
| S1-T2 core/types + parse | ~120 lines | SEQUENTIAL after T1 |
| S1-T3 core/keywords (normalize) | ~80 lines | PARALLEL after T1 |
| S1-T4 core/state-schema + state-store | ~150 lines | PARALLEL after T2 |
| S1-T5 adapters/persistence/fs-store | ~130 lines | SEQUENTIAL after T4 |
| S1-T6 app/config + logger | ~120 lines | PARALLEL after T1 |
| S1-T7 app/bootstrap (preflight) | ~140 lines | SEQUENTIAL after T6 |
| S1-T8 adapters/stt/transcribe | ~110 lines | PARALLEL after T7 |
| S1-T9 adapters/tts/speak | ~90 lines | PARALLEL after T7 |
| S1-T10 adapters/claude/stream-parser | ~180 lines | SEQUENTIAL after T2 |
| S1-T11 adapters/claude/runner (S1) | ~260 lines | SEQUENTIAL after T10 |
| S1-T12 core/fsm (S1 states) | ~200 lines | SEQUENTIAL after T3 |
| S1-T13 adapters/telegram | ~220 lines | SEQUENTIAL after T6, T12 |
| S1-T14 app/queue-processor | ~200 lines | SEQUENTIAL after T11, T12, T13 |
| S1-T15 app/pending-controller | ~160 lines | SEQUENTIAL after T14 |
| S1-T16 app/main + voice-summary prompt | ~120 lines | SEQUENTIAL after T15 |

**S1 total estimate:** ~2,360 lines

---

## Slice S2 — Interactive Control Layer

**Status:** COMPLETED 2026-07-07 — implemented on `feat/s2-interactive-control` (stacked on merged S1); verification gate green (tsc + 223 vitest tests); the 4 live CLI security probes were run on the target machine (key finding: `--allowedTools` is a strict whitelist → confirmed-action resume is single-command-isolated by construction); Judgment Day dual review APPROVED after 4 rounds / 3 fix iterations (round 1 caught 3 security CRITICALs in the confirmation layer, round 2 caught the ResumeConfirmed no-op + nested-resume deadlock — all fixed and re-verified).
**PR boundary:** Stacked on S1 branch; targets S1 after merge (or stacks on S1 PR if chain_strategy = feature-branch-chain).
**Exit criterion:** AC-2 (spoken confirmation of push) and the full FSM (all 6 states) work end to end. All reserved keywords recognized. All integration tests pass.

---

### S2-T0 — Unify ambiguous-gate handling through FSM EnqueueAsTask effect

- [x] Unify ambiguous-gate handling through the FSM EnqueueAsTask effect (currently handled directly in bot.ts; EnqueueAsTask is a no-op stub) — see JD round 2 findings.
- [x] Re-enter a gate-pending job after restart recovery: a job in mid-GATE at crash time is off-queue and is lost on recovery affirm even though the announcement mentions it. Persist the in-flight job with the pending and re-enqueue it on affirm — see JD round 4 finding NF-3. (Known S1 limitation; only hit by a crash exactly during an open gate.)
- [x] Add clear() to the makeQueue() test mock in tests/integration/telegram.test.ts (interface drift; tests are excluded from tsconfig so TS does not catch it) — JD round 4 NF-4.

---

### S2-T1 — S2 preflight probe: glob-semantics live test

**Files touched:**
- `src/app/bootstrap.ts` (add check 8)
- `tests/fixtures/glob-probe/` (throwaway dir created at runtime)

**Actions:**
1. Add preflight check 8 (design §1.4 step 8 + §3.4 note): spawn `claude -p "run: git status" --disallowedTools "Bash(git *)" --output-format json` in a throwaway temp directory.
2. Assert the result contains `permission_denials` entry or `is_error:true` — confirming `Bash(git *)`-style glob-with-space actually denies `git status`.
3. If the probe does NOT deny: log a WARNING to stderr and `Magrobot.log`; do NOT fail fast (degraded mode — blocklist may have narrower effect than expected).
4. Also run allowlist probe: spawn `claude -p "run: ls" --allowedTools "Bash(echo hi*)" --output-format json`; assert `ls` attempt produces a `permission_denials` entry.
5. Cache probe results in `Config.globProbeResult` for audit logging.

**Spec refs:** REQ-SEC-1, design §1.4 (step 8), §3.4 (allowlist probe).
**Estimate:** ~90 lines
**Order:** SEQUENTIAL (first S2 task; blocks S2-T2)

---

### S2-T2 — S2 preflight probe: --resume merge/override probe

**Files touched:**
- `src/app/bootstrap.ts` (extend probe suite)

**Actions:**
1. Spawn `claude -p "say hello" --output-format json`; capture `session_id`.
2. Spawn resume `claude -p "run: git status" --resume <session_id> --allowedTools "Bash(echo hi*)" --output-format json`; assert `git status` is denied (confirming allowlist-only resume does NOT over-permit).
3. If assertion fails: log WARNING; continue in degraded mode.
4. Cache result in `Config.resumeProbeResult`.

**Spec refs:** REQ-SEC-3, design §3.4.
**Estimate:** ~80 lines
**Order:** SEQUENTIAL (depends on S2-T1)

---

### S2-T3 — S2 preflight probe: --verbose stream-json granularity check

**Files touched:**
- `src/app/bootstrap.ts` (extend probe suite)

**Actions:**
1. Spawn `claude -p "echo hello" --output-format stream-json --verbose --output-format json`; check that `tool_use` event objects are present in the stream output (confirms `--verbose` is necessary for event granularity).
2. Alternatively: spawn with and without `--verbose`; compare event detail in output.
3. Cache `Config.verboseConfirmed: boolean`; log result.

**Spec refs:** design §13 (`--verbose requirement`).
**Estimate:** ~60 lines
**Order:** PARALLEL (depends on S2-T1; can run alongside S2-T2)

---

### S2-T4 — S2 preflight probe: split-tag fixture for stream-parser

**Files touched:**
- `tests/fixtures/split-tag-stream.ndjson`
- `tests/unit/stream-parser.test.ts` (extend with split-tag test case)

**Actions:**
1. Create NDJSON fixture file: init line, then two assistant text chunk lines where `<needs_confirmation>git push origin dev</needs_confirmation>` is split across chunk boundary (e.g., `<needs_confirm` in line 1, `ation>git push...</needs_confirmation>` in line 2).
2. Add test asserting `stream-parser` correctly detects the full `<needs_confirmation>` block after buffer accumulation.
3. Also add a fixture and test for `<needs_input>` split across chunks.

**Spec refs:** design §2.3, §10.2 (split-tag fixture mandate), §13 (multi-text-chunk block spanning).
**Estimate:** ~60 lines
**Order:** PARALLEL (depends on S1-T10; does not block on S2-T1/T2/T3)

---

### S2-T5 — core/keywords.ts (full implementation) + unit tests

**Files touched:**
- `src/core/keywords.ts` (replace stubs)
- `tests/unit/keywords.test.ts` (extend with full suite)

**Actions:**
1. Full `matchKeyword(utteranceStart: string): KeywordMatch | null` — anchored prefix match on normalized text for all 13 keywords in spec §3.1 table (including arg keywords: `switch <alias>`, `new session [name]`, `switch session <name>`).
2. Full `classifyAnswer(text, pendingType): AnswerClass` per design §6.3:
   - `INPUT` → free-text passthrough (returns `"affirm"` sentinel).
   - Yes/no context → test leading token against affirmation set (design §6.2: `si dale procede go yes confirmo ok correcto adelante`), negation set (`no cancela aborta para detente negativo`; multi-word `mejor no`), then keyword, then `"ambiguous"`.
3. Unit tests:
   - `matchKeyword`: anchored start matches; mid-utterance keyword does NOT match; arg keywords extract arg; zero-arg keywords; `switch <alias>` extracts alias; `new session <name>` extracts name; `new session` (no name) → default name.
   - `classifyAnswer` per pending type: affirm / negate / ambiguous / keyword; `INPUT` free-text; multi-word negation `mejor no`; affirmation outside pending (spec §3.2 scenario).

**Spec refs:** REQ-KW-1 through REQ-KW-5, spec §3.3, design §6.2, §6.3, §10.1.
**Estimate:** ~200 lines
**Order:** SEQUENTIAL (depends on S2-T4 for context; must complete before S2-T6)

---

### S2-T6 — core/fsm.ts (full: add CONFIRM, INPUT, DIRTY_REPO states) + unit tests

**Files touched:**
- `src/core/fsm.ts` (extend)
- `tests/unit/fsm.test.ts` (extend with full transition suite)

**Actions:**
1. Add FSM events: `needs_confirmation`, `needs_input`, `dirty_repo`.
2. Add states and transitions per design §4.3:
   - IDLE/RUNNING + `needs_confirmation` → CONFIRM + effects [SpawnConfirmVoice, ShowButtons, PersistState].
   - CONFIRM + `answer{affirm}` → IDLE + effects [ResumeConfirmed, PersistState].
   - CONFIRM + `answer{negate}` → IDLE + effects [AbortAction, Notice, PersistState].
   - CONFIRM + `answer{ambiguous}` → IDLE + effects [DropJob, Notice, EnqueueAsTask, PersistState].
   - IDLE + `needs_input` → INPUT + effects [RelayQuestion, PersistState].
   - INPUT + `answer{any free text}` → IDLE + effects [ResumeWithAnswer, PersistState].
   - INPUT + keyword(`/text`) → (stays INPUT) + effects [EnqueueAsTask].
   - IDLE + `dirty_repo` → DIRTY_REPO + effects [SpokenDirtyPrompt, PersistState].
   - DIRTY_REPO + `answer{affirm}` → IDLE + effects [SpawnJob, PersistState].
   - DIRTY_REPO + `answer{negate|ambiguous}` → IDLE + effects [DropJob, Notice, PersistState].
3. Unit tests: exhaustive table coverage for S2 transitions (AC-2 confirm flow, ambiguity, INPUT passthrough, dirty-repo flow).

**Spec refs:** REQ-CONF-1 through REQ-CONF-6, REQ-INPUT-1 through REQ-INPUT-4, REQ-DIRTY-1 through REQ-DIRTY-4, REQ-AMB-1, REQ-AMB-2, design §4.3, §10.1.
**Estimate:** ~250 lines
**Order:** SEQUENTIAL (depends on S2-T5)

---

### S2-T7 — adapters/claude/runner.ts (S2 extensions: confirmation, audit, allowlist resume)

**Files touched:**
- `src/adapters/claude/runner.ts` (extend)
- `tests/integration/runner.test.ts` (extend)

**Actions:**
1. Add mid-stream scanning for `<needs_confirmation>` and `<needs_input>` in `textBuffer` (via `parse.extractBlock`; design §2.3).
2. On first full `<needs_confirmation>` match: fire `onNeedsConfirmation(action, sessionId)`; let process finish naturally. RunOutcome → `needs_confirmation`.
3. On first full `<needs_input>` match: fire `onNeedsInput(question, sessionId)`; RunOutcome → `needs_input`.
4. Implement audit in `onAudit`: log every `tool_use` event to Magrobot.log; during a relaxed-resume run, compare executed tool names/args against `confirmedAction`; trigger text alert if exceeded.
5. `permission_denials` audit: in FINISH, if `permission_denials` is non-empty during a relaxed resume AND the denied tool was the confirmed action → log + text alert (allowlist computed wrong).
6. Implement allowlist-only resume invocation: when `opts.allowedTools` provided, use `--allowedTools` and omit `--disallowedTools`.
7. Extend integration tests:
   - `<needs_confirmation>` mid-stream detection with split-tag fixture.
   - `<needs_input>` detection.
   - Audit text alert fires when tool exceeds confirmed scope (spy on transport.sendText).
   - `permission_denials` non-empty during relaxed resume triggers alert.
   - Allowlist-only invocation uses `--allowedTools` flag.

**Spec refs:** REQ-CONF-1, REQ-CONF-2, REQ-CONF-3, REQ-CONF-4, REQ-SEC-2 through REQ-SEC-4, REQ-INPUT-1, design §2.3, §2.7, §3.3, §10.2.
**Estimate:** ~220 lines
**Order:** SEQUENTIAL (depends on S2-T6 and S2-T4)

---

### S2-T8 — app/pending-controller.ts (S2: CONFIRM + INPUT + DIRTY_REPO effects)

**Files touched:**
- `src/app/pending-controller.ts` (extend)

**Actions:**
1. Implement S2 effects: `SpawnConfirmVoice` → TTS "¿Confirmás <action>?"; `ResumeConfirmed(pending)` → runner relaxed resume with `--allowedTools`; `RelayQuestion(text)` → TTS + sendVoice; `ResumeWithAnswer(pending, text)` → runner resume with answer prepended; `SpokenDirtyPrompt` → TTS dirty-repo question; `AbortAction` → notify owner.
2. Wire dirty-repo check in queue-processor: before spawning claude, `git status --short` in repo dir; if non-empty (user files) → FSM `dirty_repo` event.
3. `/text` escape-hatch: command/voice "text" while pending → `EnqueueAsTask` effect, pending unchanged.

**Spec refs:** REQ-CONF-3, REQ-CONF-4, REQ-CONF-5, REQ-INPUT-2, REQ-INPUT-3, REQ-INPUT-4, REQ-DIRTY-2 through REQ-DIRTY-4, REQ-TEXT-1 through REQ-TEXT-3, REQ-COMMIT-3, design §4.5.
**Estimate:** ~180 lines
**Order:** SEQUENTIAL (depends on S2-T7)

---

### S2-T9 — Named sessions per repo (/new, /session, /sessions) + bot handlers

**Files touched:**
- `src/adapters/telegram/bot.ts` (add S2 command handlers)
- `src/app/queue-processor.ts` (session create/switch logic)

**Actions:**
1. `/new [name]` handler: create fresh named session (sessionId: null) for active repo; switch to it; persist state; reply with confirmation.
2. `/session <name>` handler: switch to existing named session for active repo; persist; reply.
3. `/sessions` handler: list all named session names for active repo with current session marked.
4. Session capture at enqueue: use current `activeRepo` + `activeSessionName` from state.
5. Session-expiry R2: already in runner (S1-T11); ensure `queue-processor` uses updated sessionId after fresh-session start and persists.

**Spec refs:** REQ-REPO-4, REQ-REPO-5, REQ-REPO-6, REQ-REPO-7, design §2.5.
**Estimate:** ~140 lines
**Order:** PARALLEL (depends on S2-T8 and S1-T13; can run alongside S2-T10)

---

### S2-T10 — /cancel (process-group kill), /driving + /walking toggle + heartbeat

**Files touched:**
- `src/adapters/telegram/bot.ts` (add handlers)
- `src/app/queue-processor.ts` (integrate cancel)
- `src/adapters/telegram/transport.ts` (sendHeartbeat already present from S1)

**Actions:**
1. `/cancel` handler: call `queue.cancelCurrent()` which calls `runner.cancel()` → SIGTERM → 5s SIGKILL (already in runner S1-T11); FSM `resolved`; advance queue.
2. "cancel" voice keyword: wire through `matchKeyword` → same flow.
3. `/driving` handler: set `state.mode = "driving"`; persist; reply "Modo conducción activado."
4. `/walking` handler: set `state.mode = "walking"` (text); persist; reply.
5. "driving" / "walking" voice keywords: same handler.
6. `pending-controller`: in driving mode, additionally call `tts.synthesize` + `sendVoice` for pending prompts (text-mode already done in S1).
7. Heartbeat: already in runner (`onHeartbeat` callback); `queue-processor` wires callback to `transport.sendHeartbeat(chatId, "Sigo trabajando en <repo>… <mm:ss>")`.

**Spec refs:** REQ-DRIVE-1 through REQ-DRIVE-4, REQ-HB-1 through REQ-HB-5, spec §3.1 (cancel/driving/walking keywords), design §2.9.
**Estimate:** ~140 lines
**Order:** PARALLEL (depends on S2-T8; can run alongside S2-T9)

---

### S2-T11 — voice-summary.ts (relaxed-resume addendum + needs_input resume prompt)

**Files touched:**
- `src/core/voice-summary.ts` (replace stubs with full implementation)

**Actions:**
1. Implement `buildResumeAddendum(confirmedAction: string): string` — design §7.2 text with `confirmedAction` interpolated.
2. Implement `buildInputResumePrompt(answer: string): string` — design §7.3 prefix (`El usuario respondió: "<answer>". Continuá la tarea.`).
3. These are pure string functions; no tests needed (covered by FSM + runner integration tests).

**Spec refs:** REQ-CONF-4, REQ-INPUT-3, REQ-SDD-2, design §7.2, §7.3.
**Estimate:** ~40 lines
**Order:** PARALLEL (depends on S2-T8; short task, can run at any point in S2)

---

### S2 Summary

| Task | Estimate | Order |
|---|---|---|
| S2-T1 Glob-semantics probe | ~90 lines | SEQUENTIAL (first S2) |
| S2-T2 --resume merge/override probe | ~80 lines | SEQUENTIAL after S2-T1 |
| S2-T3 --verbose stream-json check | ~60 lines | PARALLEL after S2-T1 |
| S2-T4 Split-tag fixture | ~60 lines | PARALLEL (after S1-T10) |
| S2-T5 core/keywords full impl | ~200 lines | SEQUENTIAL after S2-T4 |
| S2-T6 core/fsm full (CONFIRM+INPUT+DIRTY_REPO) | ~250 lines | SEQUENTIAL after S2-T5 |
| S2-T7 runner.ts S2 extensions | ~220 lines | SEQUENTIAL after S2-T6, S2-T4 |
| S2-T8 pending-controller S2 effects | ~180 lines | SEQUENTIAL after S2-T7 |
| S2-T9 Named sessions + handlers | ~140 lines | PARALLEL after S2-T8 |
| S2-T10 /cancel + /driving + heartbeat | ~140 lines | PARALLEL after S2-T8 |
| S2-T11 voice-summary prompts (stubs → full) | ~40 lines | PARALLEL after S2-T8 |

**S2 total estimate:** ~1,460 lines

---

## Slice S3 — Operability & Docs

**Status:** COMPLETED 2026-07-07 — implemented on `feat/s3-operability-docs`; all 4 tasks done. Fresh-context accuracy review caught 2 launchd-plist CRITICALs (hardcoded Intel node path; fragile tsx invocation) and a WHISPER_MODEL default that didn't exist on Apple Silicon — all fixed; README/setup.sh/plist neutralized to professional Spanish. 223 vitest tests still green.
**PR boundary:** Stacked on S2 (or against main after S2 merges).
**Exit criterion:** A fresh Mac can install and run Magrobot as a launchd daemon from the docs alone.

---

### S3-T1 — .env.example, repos.json.example (finalize from S1 stubs) [x]

**Files touched:**
- `.env.example` (update with any S2-added variables)
- `repos.json.example` (finalize format)

**Actions:**
1. Ensure all env vars introduced in S1 and S2 are documented in `.env.example` with inline comments.
2. `repos.json.example`: two sample repos with alias + absolute path; inline JSON comment block above.

**Spec refs:** REQ-PREFLIGHT-1, REQ-PREFLIGHT-2, proposal §5 S3.
**Estimate:** ~30 lines
**Order:** SEQUENTIAL (first S3 task; no S2 task deps within S3)

---

### S3-T2 — setup.sh [x]

**Files touched:**
- `setup.sh`

**Actions:**
1. Detect OS (macOS only; fail fast on Linux).
2. Check / install `ffmpeg` via Homebrew; verify `libopus` in codecs.
3. Check / install `whisper-cpp` via Homebrew; resolve binary name (whisper-cli → whisper-cpp → main); download `ggml-small.bin` if not present.
4. Check Paulina voice: `say -v ? | grep -i paulina`; print instructions to download from System Preferences → Accessibility → Spoken Content if missing.
5. Check `claude` CLI on PATH; print `npm i -g @anthropic-ai/claude-code` if missing.
6. Check Node ≥22.
7. Create `.env` from `.env.example` if `.env` does not exist; prompt user to fill in `BOT_TOKEN` and `AUTHORIZED_CHAT_ID`.
8. Create `repos.json` from `repos.json.example` if not present; prompt user to customize.
9. Run `npm install`.
10. Print next steps.

**Spec refs:** REQ-PREFLIGHT-1, REQ-PREFLIGHT-2, design §0 (zsh quoting gotcha: quote Paulina voice arg).
**Estimate:** ~120 lines
**Order:** PARALLEL (depends on S3-T1; can run alongside S3-T3)

---

### S3-T3 — README.md (Spanish, ASCII diagram, launchd, Fase 2) [x]

**Files touched:**
- `README.md`

**Actions:**
1. Title + one-paragraph Spanish description of what Magrobot does.
2. ASCII architecture diagram (voice pipeline flow + module map).
3. Prerequisites: Node ≥22, Homebrew, BotFather setup (create bot, get token), how to get `chat_id`.
4. Installation: clone → `./setup.sh` → configure `.env` and `repos.json`.
5. launchd daemon setup: sample `.plist` file content; `launchctl load` instructions; log tailing.
6. Usage: voice commands table (mirrors spec §3.1); mode descriptions (/driving, /walking).
7. Fase 2 roadmap: real-time voice calls + "Hey Magrobot" wake phrase, parallel tasks, cloud neural TTS.

**Spec refs:** proposal §5 S3, proposal §2 (out-of-scope Fase 2 list).
**Estimate:** ~150 lines
**Order:** PARALLEL (depends on S3-T1; can run alongside S3-T2)

---

### S3-T4 — launchd .plist template [x]

**Files touched:**
- `magrobot.plist.example`

**Actions:**
1. Template `com.magrobot.daemon.plist` with placeholders for install path.
2. `KeepAlive: true`, `RunAtLoad: true`, stdout/stderr to log files.
3. Reference in README.

**Spec refs:** proposal §5 S3 (launchd daemon setup).
**Estimate:** ~30 lines
**Order:** PARALLEL (depends on S3-T3 for README reference; both can proceed together)

---

### S3 Summary

| Task | Estimate | Order |
|---|---|---|
| S3-T1 .env.example + repos.json.example | ~30 lines | SEQUENTIAL (first S3) |
| S3-T2 setup.sh | ~120 lines | PARALLEL after S3-T1 |
| S3-T3 README.md | ~150 lines | PARALLEL after S3-T1 |
| S3-T4 launchd .plist template | ~30 lines | PARALLEL after S3-T1 |

**S3 total estimate:** ~330 lines

---

## Dependency Graph

```
S1-T1 ──► S1-T2 ──► S1-T4 ──► S1-T5
       ├──► S1-T3 ──► S1-T12
       ├──► S1-T6 ──► S1-T7 ──► S1-T8
       │                    └──► S1-T9
       └──► (S1-T2) ──► S1-T10 ──► S1-T11
                                     └──► S1-T14 ──► S1-T15 ──► S1-T16
S1-T13 (after S1-T6, S1-T12) ──► S1-T14

S1 DONE
  └──► S2-T1 ──► S2-T2
              └──► S2-T3
  └──► S2-T4 ──► S2-T5 ──► S2-T6 ──► S2-T7 ──► S2-T8
                                                    ├──► S2-T9
                                                    ├──► S2-T10
                                                    └──► S2-T11

S2 DONE
  └──► S3-T1 ──► S3-T2
              ├──► S3-T3
              └──► S3-T4
```

---

## Review Workload Forecast

| Metric | Value |
|---|---|
| S1 estimated changed lines | ~2,360 |
| S2 estimated changed lines | ~1,460 |
| S3 estimated changed lines | ~330 |
| **Total estimated changed lines** | **~4,150** |
| S1 PR size | LARGE (~2,360 lines) — exceeds 400-line review target |
| S2 PR size | LARGE (~1,460 lines) — exceeds 400-line review target |
| S3 PR size | Small (~330 lines) — within target |
| Chained PRs recommended | **Yes** (3 slices, already planned) |
| 400-line budget risk | **High** (each slice independently exceeds 400 lines; this is a greenfield project — no existing code to incrementally patch) |
| Decision needed before apply | **Yes** — chain_strategy not yet chosen (stacked-to-main vs feature-branch-chain). Orchestrator should ask before launching sdd-apply. |
| Mitigation note | S1 alone (16 tasks) is a greenfield bootstrap. Core module tasks (T2, T3, T4, T5, T10, T12) can be reviewed in an initial sub-batch before the integration/app tasks. If the review budget is a hard constraint, consider splitting S1 into S1a (core/ + adapters stubs) and S1b (app/ wiring + bot) within the same PR, using clearly labeled commits, rather than two separate PRs (since S1b depends on S1a working together). |
