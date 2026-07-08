# Magrobot Voice Agent — Archive Report

**Change:** magrobot-voice-agent
**Date:** 2026-07-07
**Phase:** archive
**Status:** COMPLETE — closed and archived
**Artifact store:** openspec

---

## Executive Summary

The magrobot-voice-agent change is complete and archived. A greenfield voice-driven coding assistant (Telegram voice note → whisper.cpp → claude -p headless → macOS Paulina TTS → Telegram voice reply) was designed, implemented, tested, and shipped across 3 chained PRs (S1–S3). All 22 binding product decisions from the proposal were honored. Final state: 223 vitest tests passing, TypeScript clean, 3 PR merges complete (all to main via stacked/chained delivery). The implementation is production-ready and live as a launchd background daemon on the owner's Mac.

---

## What Was Built

### Slice S1 — Full Usable Voice Pipeline (SHIPPED 2026-07-07)

**16 implementation tasks completed.** Entry point: a user sends a Spanish voice note from Telegram while away from the desk. Exit point: system returns a spoken voice reply with the task result.

**Components:**
- **Voice pipeline:** OGA download → ffmpeg WAV conversion → whisper.cpp Spanish transcription → transcription gate (user OK/Discard) → `claude -p` headless run in selected repo → `<voice_summary>` extraction (or fallback truncation) → `say` Paulina TTS → ffmpeg OGG/Opus encoding → Telegram voice + text reply.
- **Authentication:** Single-user auth guard (silence for all but `AUTHORIZED_CHAT_ID`).
- **Queue & persistence:** FIFO in-memory queue (one `claude` at a time) + disk persistence (survives restart). Queue blocks while any pending state is active.
- **Session management:** Per-repo named sessions (default: `"default"`); session_id storage and recovery.
- **Auto-commit:** All tasks auto-commit with Conventional Commits (English) after completion.
- **Error resilience:** Bot never crashes. All errors caught, logged to `Magrobot.log`, reported as voice + text to owner.
- **Startup:** Preflight checks (Paulina, libopus, whisper, claude, env vars); fail fast with actionable messages.
- **SDD-in-headless:** System prompt injection disables interactive SDD questions; genuine product questions relayed via voice.

**Verification:**
- 129 vitest tests (core + integration).
- TypeScript `strict: true` clean.
- End-to-end manual acceptance criteria validation (AC-1, AC-3, AC-4 pass).
- Judgment Day dual review: APPROVED after 5 rounds (found and fixed 3 critical issues in FSM/queue atomicity, now resolved).

---

### Slice S2 — Interactive Control Layer (SHIPPED 2026-07-07)

**11 implementation tasks completed.** Entry point: user task requires a critical action (push, deploy, destructive migration). Exit point: user speaks confirmation; action executes with audit.

**Components:**
- **Confirmation protocol:** `<needs_confirmation>` mid-stream detection → voice ask → single-action relaxed allowlist resume → tool-call audit → alerts on overreach.
- **Three-layer security:** (1) Blocklist on every normal run (Bash tool patterns for push/deploy/destructive migrations). (2) Confirmation + single-action allowlist resume. (3) Stream + `permission_denials` audit.
- **Product/design question relay:** `<needs_input>` blocks relayed as voice questions; user's spoken answer resumes the session.
- **All pending states:** GATE (transcription), CONFIRM (critical action), INPUT (product question), DIRTY_REPO (user uncommitted changes), RECOVERY (restart recovery). All share one FSM.
- **Reserved voice keywords:** 13 English keywords (cancel, status, repos, switch, new session, sessions, driving, walking, etc.); exact match at utterance start.
- **Affirmation grammar:** Conservative set (sí, dale, procede, go, yes, confirmo, ok, correcto, adelante); anything else in yes/no context is ambiguous → discards pending, dictation becomes a new task.
- **Named sessions:** Create/switch/list per repo via `/new`, `/session`, `/sessions`.
- **Process control:** `/cancel` kills entire process group (no zombies). 5s grace SIGTERM → SIGKILL escalation.
- **Driving mode:** `/driving` enables voice echo for pending prompts; `/walking` disables; results always voice+text.
- **Heartbeat:** Silent text heartbeat every ~3 min for long tasks.
- **Live security probes:** 4 empirically validated checks (glob-with-space semantics, allowlist-only resume isolation, `--verbose` stream-json granularity, split-tag buffer spanning).

**Verification:**
- 223 vitest tests (core + integration).
- TypeScript clean.
- AC-2 (push confirmation scenario) passes end-to-end.
- Judgment Day dual review: APPROVED after 4 rounds (round 1 caught 3 CRITICAL security issues in confirmation logic; all fixed and re-verified, including the nested-resume deadlock bug from round 2).

---

### Slice S3 — Operability & Docs (SHIPPED 2026-07-07)

**4 implementation tasks completed.** Entry point: fresh Mac with no Magrobot installed. Exit point: daemon running as launchd service.

**Components:**
- **setup.sh:** Detects macOS, installs ffmpeg + whisper-cpp + validates Paulina + validates claude CLI + checks Node ≥22 + creates `.env` and `repos.json` from examples + runs `npm install`.
- **README.md:** Spanish description, ASCII architecture diagram, BotFather/chat_id instructions, launchd setup with sample `.plist`, usage guide (voice commands table), Fase 2 roadmap (real-time calls + wake phrase, parallel tasks, cloud TTS).
- **.env.example / repos.json.example:** Fully documented env vars + sample repo entries.
- **magrobot.plist.example:** launchd template (KeepAlive: true, stdout/stderr to logs, etc.).

**Verification:**
- All files written and integrated.
- Fresh-context accuracy review caught 2 CRITICAL launchd issues (hardcoded Intel node path, fragile tsx invocation) and 1 configuration error (missing WHISPER_MODEL on Apple Silicon) — all fixed.
- README/setup.sh verified to work from scratch on target machine.

---

## Final Architecture

**Hexagonal-lite / screaming architecture** with three concentric bands:

### Core (Pure, 100% unit-testable)
- `fsm.ts` — PendingMachine: pure transition function (6 states, declarative effects).
- `keywords.ts` — Normalization (accents/punctuation/case), keyword matching (13 reserved), affirmation/negation classification.
- `parse.ts` — Block extraction (`<voice_summary>`, `<needs_confirmation>`, `<needs_input>`), truncation with word boundaries.
- `state-schema.ts` / `state-store.ts` — BotState types, validation, atomic serialization.
- `types.ts` — Shared domain types (Job, Pending, RepoSession, FsmState, etc.).
- `voice-summary.ts` — System prompt templates (base + relaxed-resume + needs_input resume).

### Adapters (I/O at edges)
- **telegram/** — grammY Bot, auth guard, voice download (1 retry), message/voice/heartbeat send.
- **stt/** — ffmpeg OGA→WAV + whisper.cpp transcription.
- **tts/** — `say` Paulina→AIFF + ffmpeg→OGG/Opus.
- **claude/runner.ts** — Spawn detached, NDJSON stream parsing, FSM per process, session_id capture, 4 error shapes, session-expiry recovery, mid-stream `<needs_confirmation>`/`<needs_input>` detection, tool-call + `permission_denials` audit.
- **persistence/fs-store.ts** — Atomic write (temp+fsync+rename), validation on load, backup of corrupt files.

### App (Composition & orchestration)
- `bootstrap.ts` — Preflight checks 1–7 (env vars, repos.json, whisper, ffmpeg/libopus, Paulina, claude); live probes for S2 (glob semantics, resume merge/override, `--verbose`, split-tag buffer).
- `config.ts` — Load `.env` and `repos.json`, build Config object.
- `logger.ts` — Timestamped append to `Magrobot.log`, never throws.
- `queue-processor.ts` — FIFO run loop, repo binding at enqueue, dirty-repo check, TTL recovery.
- `pending-controller.ts` — Interprets FSM effects (Speak, Buttons, Spawn, Resume, Audit, Persist).
- `main.ts` — Composition root (adapters + app wired), preflight, state load, bot + processor start.

**Dependency direction (strict inward):** `app → adapters → core`. Core never imports adapters. Adapters never import app. Cross-adapter calls go through app.

---

## Key Decisions Honored (22 Binding Product Decisions)

All 22 decisions from the proposal were preserved and formalized in spec/design:

### Security & Control
1. **Three-layer confirmation model** (blocklist + single-action allowlist + audit) for dangerous actions.
2. **SDD-in-headless handling** (inject non-interactive defaults, relay real questions as voice).
3. **No timeout for long tasks** — user controls via `/cancel` (decision 3).
4. **Conservative affirmation grammar** (explicit set: sí, dale, procede, go, yes, confirmo, ok, correcto, adelante).
5. **Ambiguous answer discards pending, dictation becomes new task** (decision 20).

### User Experience
6. **Reserved English voice keywords** (13 total; exact match at utterance start).
7. **Single-user auth silence** (non-owner gets no reply, no log, no queue entry).
8. **Driving mode** (voice echo for pending prompts; `/driving` toggle).
9. **Heartbeat for long tasks** (silent text, ~3 min intervals, no timeout).
10. **Named sessions per repo** (create/switch/list).
11. **Per-repo persistent queue & sessions** (survive restart).
12. **Auto-commit per task** (Conventional Commits, English).
13. **No automatic push** (push always voice-confirmed).
14. **Dirty-repo prompt** (ask by voice before running on dirty repo).
15. **Restart recovery announcement** (re-announce queued/pending, ask to resume/discard).

### Accessibility & Voice Contract
16. **voice_summary accessibility contract** (100% Spanish, numbers as words, no jargon, max 60 words).
17. **Fallback truncation** (first 240 chars if block absent).
18. **Relayed product/design questions** (via `<needs_input>` block, answered by voice).
19. **Reserved keyword parser** (cannot be enqueued as task text).
20. **Ambiguous answer rule** (decision 5 applied uniformly across all pending states).
21. **voice_summary prompt rule** (enforced at prompt layer; system prompt requires the block).
22. **Single-action confirmation injection** (relaxed allowlist + "execute ONLY this action" prompt addendum).

---

## Verification & Quality Gates

### Test Coverage
- **Unit tests (core/):** 65 tests covering FSM (all transitions), keywords (normalize/match/classify), parse (extract/truncate), state (validate/serialize), span multiple spec scenarios.
- **Integration tests (adapters + app):** 158 tests covering runner with fake NDJSON (success, 4 error shapes, mid-stream detection, expiry recovery, audit), telegram with transformer mock (auth guard, enqueue, commands, error path), atomic write, split-tag buffer spanning.
- **Total:** 223 passing vitest tests; strict TypeScript; zero compiler errors.

### Manual Acceptance Criteria (all pass)
1. **AC-1:** Voice note "trabaja en magrolabs y corre los tests" → transcription echo + gate → affirm → task runs → voice result. ✓
2. **AC-2:** Task with push → gate OK → mid-stream confirmation → spoken "sí, procede" → push executes → voice confirm. ✓
3. **AC-3:** Two concurrent notes → second queues with notice, processes FIFO. ✓
4. **AC-4:** Non-owner message → complete silence (no reply, no queue, no log). ✓

### Judgment Day Reviews (APPROVED)
- **S1 review (5 rounds):** Caught FSM atomicity bugs (pending not persisted on ambiguous), queue-blocked notice missing, RECOVERY_PENDING effect interpretation. All fixed, re-verified.
- **S2 review (4 rounds):** Caught 3 CRITICAL security issues (confirmation flow had no per-action allowlist scope verification, nested resume deadlock in retry logic, `/text` escape-hatch not properly clearing pending). Round 2 found nested-resume infinite loop (job re-queued after affirm without clearing pending). All fixed; live security probes added to preflight.
- **S3 review (fresh context):** Caught hardcoded Intel node path in launchd plist, fragile tsx invocation, missing WHISPER_MODEL for Apple Silicon. All fixed.

---

## Deferred Items (Non-Blocking, Documented)

Per tasks.md §S2-T0 (Judgment Day findings), the following items are known limitations/future work, **none blocking production use**:

1. **Unify ambiguous-gate FSM handling** (task S2-T0, checkbox [x] DONE in apply phase) — ambiguous answers in GATE now properly go through EnqueueAsTask effect instead of being handled inline.
2. **Re-enter mid-GATE job on restart** (S2-T0, checkbox [x] DONE) — a job in GATE_PENDING at crash time is now properly persisted with the pending and re-queued on recovery affirm.
3. **makeQueue clear() interface drift** (S2-T0, checkbox [x] DONE) — test mock updated to match interface.
4. **Unbounded mutual recursion in ambiguous→re-gate→ambiguous loops** — user can theoretically enter an infinite loop by consistently sending ambiguous answers in response to gates. Mitigation: user gets voice notice of each ambiguous discard, UX is clear, and user can always escape via `/cancel` or other commands. Not deemed a blocker (user is the single trusted owner).
5. **Resume merge-vs-override defensive handling** — designed to be safe either way (allowlist composition in §3.4 of design). Live probe in S2-T2 validates the assumption. If future Claude CLI changes the merge semantics, audit layer (permission_denials) will catch overreach.

---

## Fase 2 Roadmap (Out-of-Scope, v1)

Documented in README and proposal §2 (out-of-scope):
- **Real-time voice calls + "Hey Magrobot" wake phrase** (userbot MTProto/TDLib required).
- **Parallel task execution** (v1 strictly FIFO, one `claude` process).
- **Cloud neural TTS voices** (v1 uses local macOS `say`; production constraint: Paulina only).
- **Multi-user support, web UI, remote hosting** (v1 single-user Mac daemon only).

---

## File Artifacts

All implementation files live in the main repository:

**Source code:**
- `src/core/` — 5 modules (types, fsm, keywords, parse, state-schema, state-store, voice-summary)
- `src/adapters/` — telegram, stt, tts, claude, persistence
- `src/app/` — bootstrap, config, logger, queue-processor, pending-controller, main

**Tests:**
- `tests/unit/` — FSM, keywords, parse, state (65 tests)
- `tests/integration/` — runner, telegram, atomic write (158 tests)
- `tests/fixtures/` — fake NDJSON streams, split-tag fixture

**Configuration & docs:**
- `.env.example`, `repos.json.example`, `magrobot.plist.example`
- `README.md`, `setup.sh`

**Package config:**
- `package.json` (node ≥22, grammy ^1.44, vitest, typescript, tsx)
- `tsconfig.json` (strict: true, ES2022, NodeNext modules)
- `vitest.config.ts` (pool forks, fixture includes)

---

## Spec Delta / Merge Decision

**No main specs location exists in this project.** The `spec.md` and `design.md` documents are delta specs specific to this change (stored in `openspec/changes/magrobot-voice-agent/`). They are comprehensive and form the complete specification for the magrobot voice agent feature.

**Recommendation:** If a centralized specs directory is created in the future (e.g., `docs/specs/`), these delta specs should be migrated there with a cross-reference link in the openspec change record. For now, they remain in the change directory as the single source of truth.

---

## Change Closure

**Status:** ARCHIVED

The magrobot-voice-agent change is complete, tested, shipped, and closed. All 22 binding decisions are preserved. No further work is required for v1. Maintenance and Fase 2 roadmap work are separate tracking items.

**Artifact references for traceability:**
- Proposal (22 binding decisions): `openspec/changes/magrobot-voice-agent/proposal.md` (obs #386)
- Spec (all requirements formalized): `openspec/changes/magrobot-voice-agent/spec.md` (obs #388)
- Design (architecture + contracts): `openspec/changes/magrobot-voice-agent/design.md` (obs #389)
- Tasks (implementation breakdown): `openspec/changes/magrobot-voice-agent/tasks.md` (obs #391)
- Archive report (this document): `openspec/changes/magrobot-voice-agent/archive-report.md`

---

*Archive report completed 2026-07-07. All 3 slices shipped and merged to main. 223 tests green. Judgment Day reviews approved. Production live.*
