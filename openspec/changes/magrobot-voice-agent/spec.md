# Magrobot Voice Agent — Delta Spec

**Change:** magrobot-voice-agent
**Date:** 2026-07-06
**Phase:** spec
**Artifact store:** openspec
**Source:** proposal.md (all 22 binding decisions honored)

---

## How to read this document

- Each requirement is tagged **[S1]**, **[S2]**, or **[S3]** matching the proposal slice plan.
- Requirements describe WHAT must be true, not HOW to implement it.
- Scenarios use Given / When / Then. "System" means the running Magrobot daemon.
- "Voice note" means a Telegram OGG voice message. "Text command" means a Telegram text message.
- "Owner" means the single authorized user. "Non-owner" means any other Telegram user or chat.
- Undefined term: "accent-normalized" means the string is lowercased and common Spanish diacritics
  on vowels (á→a, é→e, í→i, ó→o, ú→u, ü→u) are stripped before comparison.

---

## 1. Acceptance Criteria

These four scenarios define the outer boundary of the system. All four MUST pass for the change to
be considered done.

### AC-1 — End-to-end task with transcription gate [S1]

**Given** the owner sends the voice note "trabaja en magrolabs y corre los tests"
**And** the active repo is not already set to magrolabs
**When** the system receives the note
**Then**
1. The system transcribes the audio using whisper.cpp with `-l es`.
2. The system sends back the transcription text AND a spoken echo of it.
3. The system enters GATE_PENDING state and presents [Execute] / [Discard] controls.
4. The queue does not advance past the gate while GATE_PENDING is active.
5. When the owner replies with an affirmative keyword (see §3), the system spawns
   `claude -p` with `cwd` = the magrolabs repo path and the full transcription as the prompt.
6. On task completion the system sends a voice reply produced from the `<voice_summary>` block
   (or the fallback truncation if the block is absent).
7. The voice reply is an OGG/Opus file that Telegram renders as a waveform player (not a generic attachment).

### AC-2 — Critical-action confirmation with spoken approval [S2]

**Given** the owner is already past the transcription gate for a task that results in a push
**And** the active Claude session emits a `<needs_confirmation>` block containing "git push"
**When** the system reaches that block mid-stream
**Then**
1. The system pauses the queue immediately (no further tool calls execute until resolved).
2. The system sends a voice note asking confirmation (e.g. "¿Confirmás git push?") plus inline buttons.
3. When the owner replies with "sí, procede" (or any other affirmative keyword per §3)
   **Then**
   a. The system resumes the Claude session with a relaxed allowlist for that single action only.
   b. The system injects via `--append-system-prompt` the instruction "execute ONLY this action".
   c. The system audits every tool call emitted in the resumed stream.
   d. If any tool call exceeds the confirmed action, the system sends a TEXT ALERT to the owner.
   e. The push executes and on completion the system sends a voice confirmation of the result.
4. The system transitions to IDLE after the action completes or is aborted.

### AC-3 — FIFO queue with queued-notice [S1]

**Given** the owner sends voice note A and the system is actively processing it (not in GATE_PENDING)
**When** the owner sends voice note B before A completes
**Then**
1. Voice note B is enqueued.
2. The system sends the owner a clear notice that note B has been queued (text or voice).
3. Voice note B begins processing only after A fully completes (including any pending states).
4. The processing order of A then B is preserved (FIFO).

### AC-4 — Auth silence for non-owner [S1]

**Given** a Telegram user whose chat_id does not match `AUTHORIZED_CHAT_ID`
**When** that user sends any message, command, voice note, or media to the bot
**Then**
1. The bot sends no reply of any kind (no text, no voice, no error, no reaction).
2. No queue entry is created.
3. No log line references the unauthorized user's content.

---

## 2. Auth and Single-User Invariant

### REQ-AUTH-1 [S1]
The bot MUST apply the auth guard as the first middleware, before any other handler runs.
Any message from a `chat_id` not equal to `AUTHORIZED_CHAT_ID` (from `.env`) is dropped silently.
The bot MUST NOT reply, react, or acknowledge unauthorized messages in any way.

### REQ-AUTH-2 [S1]
`AUTHORIZED_CHAT_ID` MUST be a required startup variable.
If it is absent or empty at startup, the bot MUST fail fast with an error logged to `Magrobot.log`
and printed to stderr. The bot MUST NOT start without it.

---

## 3. Reserved Voice Keywords

### 3.1 Keyword table [S2]

The following English keywords are reserved. They are matched ONLY at the start of the utterance
after accent normalization and lowercasing. They are NEVER passed to `claude -p` as task text.
Each keyword has an equivalent text command.

| Utterance keyword (start-of-utterance) | Text equivalent | Action |
|---|---|---|
| `cancel` | `/cancel` | Kill the active claude process group (SIGTERM to PGID); transition to IDLE. |
| `status` | `/status` | Report active task runtime and per-task repo. |
| `discard` | `/discard` | Discard the current pending state; transition to IDLE. |
| `go` | — (inline button) | Affirmative answer in the active pending state. |
| `yes` | — (inline button) | Affirmative answer in the active pending state. |
| `no` | — (inline button) | Negative answer in the active pending state. |
| `repos` | `/repos` | List configured repos. |
| `switch <alias>` | `/repo <alias>` | Set the active repo. |
| `new session` | `/new` | Start a fresh named session (default name = "default") for the active repo. |
| `new session <name>` | `/new <name>` | Start a fresh named session with the given name. |
| `switch session <name>` | `/session <name>` | Switch to a named session for the active repo. |
| `sessions` | `/sessions` | List named sessions for the active repo. |
| `help` | `/help` | Display available commands. |
| `driving` | `/driving` | Enable driving mode (see §9). |
| `walking` | `/walking` | Disable driving mode. |

### 3.2 Matching rules [S2]

**REQ-KW-1:** Keyword matching MUST be performed BEFORE task interpretation. If a reserved keyword
matches, the utterance is NEVER enqueued as a task.

**REQ-KW-2:** Matching MUST be accent-normalized. The normalization steps are:
1. Lowercase the entire string.
2. Replace á→a, é→e, í→i, ó→o, ú→u, ü→u.
3. Strip leading/trailing whitespace.

**REQ-KW-3:** Matching MUST occur at the start of the normalized utterance only (prefix match).
The keyword `cancel` matches "Cancel the build" but does NOT match "please cancel".

**REQ-KW-4:** The keywords `go` and `yes` are valid affirmative answers ONLY when the system is in
a pending state (GATE_PENDING, CONFIRM_PENDING, INPUT_PENDING, DIRTY_REPO_PENDING, RECOVERY_PENDING).
Outside a pending state they are treated as regular task text.

**REQ-KW-5:** The keywords `no` and `discard` are valid negative/discard answers ONLY when the
system is in a pending state. Outside a pending state they are treated as regular task text.

### 3.3 Conservative affirmation grammar [S2]

In any yes/no pending context the ONLY tokens that count as affirmative are:
`sí`, `si`, `dale`, `procede`, `go`, `yes`
(each after accent normalization and lowercasing).

Any other utterance in a yes/no pending context is treated as ambiguous (see §5.6 Ambiguous-answer rule).

**Scenario — keyword precedence:**
Given the system is in IDLE (no pending active)
And the owner sends a voice note whose normalized text starts with "cancel"
Then the system MUST kill the active process group (if any) and acknowledge the command.
Then the system MUST NOT enqueue any task.

**Scenario — affirmation outside pending:**
Given the system is in IDLE
And the owner sends a voice note whose normalized text is "go"
Then the system MUST treat the utterance as a task and enqueue it (keyword `go` is only active in pending states).

---

## 4. `<voice_summary>` Accessibility Contract

### 4.1 Requirements [S1]

**REQ-VS-1:** Every Claude response that will be spoken aloud MUST be generated with a system
prompt instruction that requires a `<voice_summary>` block conforming to the following rules:

1. **Language:** 100% Spanish. No English words when a Spanish equivalent exists.
   Examples: "repositorio" not "repo", "ejecutar" not "run", "error" is acceptable (no Spanish
   equivalent in common technical usage), "rama" not "branch".
2. **Numbers:** Written out in Spanish words, not as digits.
   Examples: "tres archivos" not "3 archivos", "cero errores" not "0 errores".
3. **Length:** Maximum approximately 60 words. The system MUST truncate at 60 words before passing
   to `say` if the block exceeds this limit.
4. **No file paths, no jargon beyond common terms.** File paths MUST be omitted or paraphrased.
   Stack traces MUST NOT appear in the summary.
5. **No anglicisms with accepted Spanish equivalents.** The system prompt MUST enumerate the
   forbidden words and their required substitutes (at a minimum: repo→repositorio, branch→rama,
   commit→confirmación or "el cambio", push→enviar or "subir los cambios", PR→solicitud de cambio,
   merge→fusionar).

**REQ-VS-2:** The `<voice_summary>` block MUST be parsed with `extractBlock(result, "voice_summary")`.
The parser MUST strip markdown fences (` ```xml ` etc.) before applying the regex match.

### 4.2 Fallback when the block is absent [S1]

**REQ-VS-3:** If `extractBlock` returns null (block absent or malformed), the system MUST fall back
to the first N characters of the `result` field (N = a configurable value, default 200 characters).
The fallback text is passed directly to `say` without further processing.

**REQ-VS-4:** The system MUST NOT fail or throw when `<voice_summary>` is absent. Fallback is
always available.

**Scenario — block present:**
Given Claude's result contains `<voice_summary>Los tests pasaron. Dos archivos modificados. Sin errores.</voice_summary>`
When the system processes the result
Then the system MUST pass exactly that inner text to `say -v Paulina`
And the system MUST send the full `result` text (truncated to the configured text-detail limit) as a text message.

**Scenario — block absent:**
Given Claude's result does NOT contain a `<voice_summary>` block
When the system processes the result
Then the system MUST fall back to `result.slice(0, N)` for TTS
And the system MUST log a warning that the block was missing.

---

## 5. Pending-State Machine

### 5.1 States [S2]

The system MUST implement a single FSM with exactly the following states:

| State | Description | Queue behavior |
|---|---|---|
| `IDLE` | No pending; normal queue advance. | Advances. |
| `GATE_PENDING` | Transcription gate awaiting user OK/Discard. | Blocked. |
| `CONFIRM_PENDING` | Critical-action confirmation awaiting spoken yes/no. | Blocked. |
| `INPUT_PENDING` | `<needs_input>` relay; awaiting spoken answer. | Blocked. |
| `DIRTY_REPO_PENDING` | Dirty-repo prompt awaiting OK/abort. | Blocked. |
| `RECOVERY_PENDING` | Restart-recovery prompt awaiting resume/discard. | Blocked. |

There MUST be exactly ONE active state at any time. A transition to a new pending state is only
valid from IDLE or from the active pending state resolving.

### 5.2 GATE_PENDING transitions [S1]

**REQ-GATE-1:** Entered immediately after whisper produces a transcription.

**REQ-GATE-2:** The system MUST present the transcription to the owner as both text and spoken audio.

**REQ-GATE-3:** The system MUST present [Execute] and [Discard] inline buttons.

**REQ-GATE-4:** The queue MUST NOT advance past the gate until GATE_PENDING resolves.

**REQ-GATE-5:** On affirmative answer (§3.3), the system MUST spawn `claude -p` with the transcription
as the prompt and transition to IDLE (claude-runner now owns progress).

**REQ-GATE-6:** On negative/discard answer OR if the owner presses [Discard], the task MUST be
dropped and the system MUST transition to IDLE.

**Scenario — gate OK:**
Given GATE_PENDING is active with transcription "corre los tests"
When the owner sends the voice note "dale"
Then the system spawns claude -p with prompt "corre los tests"
And the system transitions to IDLE.

**Scenario — gate discard:**
Given GATE_PENDING is active
When the owner presses [Discard]
Then the task is dropped and the system transitions to IDLE.

### 5.3 CONFIRM_PENDING transitions [S2]

**REQ-CONF-1:** Entered when claude-runner detects a `<needs_confirmation>` block mid-stream.

**REQ-CONF-2:** The system MUST pause the Claude stream immediately (no further tool calls must
execute until confirmation resolves). This MUST be implemented at the process level, not just
logically.

**REQ-CONF-3:** The system MUST send a voice note of the form "¿Confirmás [action]?" plus inline
buttons.

**REQ-CONF-4:** On affirmative answer:
- The system MUST resume the session with a relaxed allowlist covering only the confirmed action.
- The system MUST inject `--append-system-prompt` with "execute ONLY this action".
- The system MUST audit every subsequent tool call in the stream.
- If any tool call name/arguments exceed the scope of the confirmed action, the system MUST send
  a TEXT ALERT to the owner (not a voice note) describing the overage.

**REQ-CONF-5:** On negative answer: the system MUST abort the action, notify the owner, and
transition to IDLE.

**REQ-CONF-6:** On ambiguous answer: see §5.6.

### 5.4 INPUT_PENDING transitions [S2]

**REQ-INPUT-1:** Entered when claude-runner detects a `<needs_input>` block mid-stream. This block
represents a genuine product/design question from Claude (not a configuration question).

**REQ-INPUT-2:** The system MUST relay the question to the owner as a voice note.

**REQ-INPUT-3:** The next voice note received from the owner is interpreted as the answer and MUST
be passed to the Claude session via resume to continue the task.

**REQ-INPUT-4:** The `/text` command in INPUT_PENDING MUST enqueue a new task rather than answer
the pending input. The pending state remains active; the text note does NOT escape the pending.
(See §5.7 for the `/text` escape hatch clarification.)

### 5.5 DIRTY_REPO_PENDING transitions [S2]

**REQ-DIRTY-1:** Entered before spawning `claude -p` when the target repo has uncommitted changes
authored by the user (i.e., `git status` reports modified/untracked files not created by Magrobot).

**REQ-DIRTY-2:** The system MUST ask by voice before running any task on a dirty repo.

**REQ-DIRTY-3:** On affirmative answer, the system MUST proceed with the task.

**REQ-DIRTY-4:** On negative/discard answer, the system MUST abort the task and transition to IDLE.

### 5.6 Ambiguous-answer rule (Decision 20) [S2]

**REQ-AMB-1:** In any yes/no pending context (GATE_PENDING, CONFIRM_PENDING, DIRTY_REPO_PENDING,
RECOVERY_PENDING), if the owner's reply is neither a recognized affirmative (§3.3) nor a recognized
negative (`no`, `discard`), the answer is considered AMBIGUOUS.

**REQ-AMB-2:** On ambiguous answer:
1. The system MUST discard the current pending state (as if the user pressed Discard).
2. The system MUST send a voice notice that the pending was discarded due to ambiguity.
3. The dictation that caused the ambiguity MUST enter the transcription gate as a NEW task
   (i.e., the system transitions to GATE_PENDING with the ambiguous utterance as the new transcription).

**Scenario — ambiguous answer during gate:**
Given GATE_PENDING is active with transcription "corre los tests"
When the owner sends the voice note "qué pasó con los tests anteriores"
Then the system discards the pending for "corre los tests"
And the system sends a voice notice of the discard
And the system enters GATE_PENDING with the new transcription "qué pasó con los tests anteriores".

### 5.7 `/text` escape hatch [S2]

**REQ-TEXT-1:** The `/text` command (or "text" as a voice keyword) is ALWAYS interpreted as
"enqueue this dictation as a new task" without answering any active pending state.

**REQ-TEXT-2:** If a pending state is active when `/text` is received, the pending state remains
unchanged. The new task is added to the queue behind the pending resolution.

**REQ-TEXT-3:** `/text` MUST work in all five pending states and in IDLE.

### 5.8 RECOVERY_PENDING transitions [S1]

**REQ-RECOVERY-1:** On bot restart, if disk state contains any queued jobs or an active pending,
the system MUST enter RECOVERY_PENDING before processing any new messages.

**REQ-RECOVERY-2:** The system MUST announce the recovered tasks to the owner (voice + text).

**REQ-RECOVERY-3:** On affirmative answer, the system MUST resume processing from the front of the
recovered queue.

**REQ-RECOVERY-4:** On negative/discard answer, the system MUST discard all recovered tasks and
transition to IDLE.

---

## 6. FIFO Queue and One-Process Invariant

### REQ-QUEUE-1 [S1]
There MUST be exactly one `claude` process running at any time. The queue MUST NOT spawn a second
process while one is active.

### REQ-QUEUE-2 [S1]
The queue is FIFO. Jobs MUST be processed in the order they were received.

### REQ-QUEUE-3 [S1]
The queue MUST block (not advance) while any pending state is active.

### REQ-QUEUE-4 [S1]
The repo for each job MUST be captured at enqueue time (not at execution time). If the owner
switches repos between enqueue and execution, the job still runs in the repo it was enqueued for.

### REQ-QUEUE-5 [S1]
`/status` MUST report, for the currently running task: elapsed runtime and the repo the task is running in.

---

## 7. Repo Binding and Named Sessions

### REQ-REPO-1 [S1]
The system MUST support a configurable set of repos defined in `repos.json`. Each repo has a short
alias and an absolute filesystem path.

### REQ-REPO-2 [S1]
There is exactly one "active repo" at any time. The active repo is the default target for new tasks.
It MUST be persisted to disk so it survives restarts.

### REQ-REPO-3 [S1]
The owner can switch the active repo via `switch <alias>` (voice) or `/repo <alias>` (text).

### REQ-REPO-4 [S1]
Each repo MUST have at least one named session. The default session name is `"default"`.

### REQ-REPO-5 [S2]
Named sessions per repo:
- `/new` (or "new session"): create and switch to a fresh session named "default" for the active repo.
- `/new <name>` (or "new session <name>"): create and switch to a fresh named session.
- `/session <name>` (or "switch session <name>"): switch to an existing named session.
- `/sessions`: list all named sessions for the active repo.

### REQ-REPO-6 [S1]
Each named session stores exactly one `session_id` (the Claude Code session opaque identifier).
`session_id`s MUST be persisted to disk.

### REQ-REPO-7 [S1]
On `--resume` with an expired `session_id`, the system MUST:
1. Detect the expiry error.
2. Discard the stored `session_id` for that session.
3. Start a fresh session (no `--resume`).
4. Update the state file.
5. Notify the owner with a text message: "New session started for [repo alias]."

---

## 8. Persistence and Restart Recovery

### REQ-PERSIST-1 [S1]
All of the following MUST survive a process restart:
- The job queue (all pending jobs).
- Any active pending state and its associated data.
- The active repo.
- All per-repo named sessions and their `session_id`s.

### REQ-PERSIST-2 [S1]
State MUST be written atomically (write to a temp file, then rename/replace the target file).
Partial writes MUST NOT corrupt the state file.

### REQ-PERSIST-3 [S1]
On restart, the system MUST enter RECOVERY_PENDING if any jobs or pendings are found in disk state
(see §5.8).

---

## 9. `/driving` Mode

### REQ-DRIVE-1 [S2]
`/driving` (voice: "driving") toggles driving mode ON. `/walking` (voice: "walking") toggles it OFF.
Default is OFF.

### REQ-DRIVE-2 [S2]
When driving mode is OFF:
- Pending-state prompts (gate, confirm, input, dirty-repo) are delivered as text + inline buttons.
- Results and errors are always delivered as voice + text regardless of mode.

### REQ-DRIVE-3 [S2]
When driving mode is ON:
- Pending-state prompts are also delivered as voice notes (TTS via Paulina).
- Results and errors continue to be delivered as voice + text.

### REQ-DRIVE-4 [S2]
Driving mode MUST be persisted across restarts.

---

## 10. Critical-Action Security

### REQ-SEC-1 [S2]
Every `claude -p` invocation (task phase) MUST include a `--disallowedTools` list blocking at minimum:
- `Bash(git push *)` — git push (any remote, any branch)
- All deploy commands configured in the project (e.g., Vercel CLI, fly deploy)
- Destructive migration commands (e.g., `prisma migrate reset`)
- `Bash(rm -rf *)` — recursive forced removal
- Package publish commands (e.g., `npm publish`, `pnpm publish`)

The exact syntax of Bash tool patterns (`"Bash(git push *)"` glob-with-space form) is confirmed by
the machine facts provided to this spec phase: the correct form is glob-with-space, not colon form.

**REQ-SEC-2 [S2]:** When Claude needs a blocked action it MUST emit a `<needs_confirmation>` block
in its output. Magrobot MUST detect this mid-stream and transition to CONFIRM_PENDING (see §5.3).

**REQ-SEC-3 [S2]:** On confirmation, the system resumes with a RELAXED allowlist for that single
action only. The `--append-system-prompt` injection "execute ONLY this action" MUST be included.

**REQ-SEC-4 [S2]:** The system MUST audit every tool call in the resumed stream using the
`--output-format stream-json` tool-call records AND the `permission_denials` field from the final
JSON object. If either source indicates actions beyond the confirmed scope, the system MUST send
a TEXT ALERT.

**REQ-SEC-5 [S2]:** The security model explicitly accepts residual risk given the single trusted
user. The audit (Layer 3) is the final safety net. No automated rollback is required for v1.

---

## 11. Auto-Commit and Dirty-Repo

### REQ-COMMIT-1 [S1]
After each completed task that modifies files in the repo, the system MUST create a git commit.
Commit messages MUST use Conventional Commits format and MUST be in English.

### REQ-COMMIT-2 [S1]
Push is NEVER automatic. Push requires voice confirmation via the CONFIRM_PENDING flow (see §5.3).

### REQ-COMMIT-3 [S2]
Before running any task, the system MUST check if the target repo has uncommitted changes not
created by Magrobot. If dirty, the system MUST enter DIRTY_REPO_PENDING before proceeding (see §5.5).

---

## 12. Heartbeat for Long Tasks

### REQ-HB-1 [S2]
For tasks running longer than approximately 3 minutes, the system MUST send a heartbeat message
to the owner.

### REQ-HB-2 [S2]
Heartbeat messages MUST be sent with `disable_notification: true` (silent, no device alert).

### REQ-HB-3 [S2]
Heartbeat messages MUST be text only (no voice). They MUST include elapsed time and the active repo.

### REQ-HB-4 [S2]
The heartbeat interval MUST be configurable via an environment variable (default ~3 minutes).

### REQ-HB-5 [S2]
There is NO automatic timeout or kill. The owner uses `/cancel` to abort a long-running task.

---

## 13. Error Reporting

### REQ-ERR-1 [S1]
The bot MUST NEVER crash or exit due to a task error. All errors MUST be caught, logged, and
reported to the owner without killing the process.

### REQ-ERR-2 [S1]
All errors MUST be reported to the owner as both a voice note (short summary via Paulina) and
a text message (full technical detail).

### REQ-ERR-3 [S1]
All errors MUST be appended to `Magrobot.log` with a timestamp. Log entries MUST include:
the short voice summary and the full technical error text.

### REQ-ERR-4 [S1]
Voice download MUST be retried exactly once on failure before reporting an error to the owner.

### REQ-ERR-5 [S1]
The four claude process error shapes MUST each be handled explicitly:
1. Non-zero process exit code (spawn/API failure).
2. `is_error: true` in the JSON output (Claude Code runtime error).
3. Invalid or truncated JSON on stdout (process killed mid-output).
4. Empty stdout (initialization failure).
Each shape MUST produce an error report (voice + text + log) and transition the system to IDLE.

---

## 14. Startup Preflight Checks

### REQ-PREFLIGHT-1 [S3]
On startup, the bot MUST perform the following checks in order and MUST fail fast (exit with error)
if any check fails:

1. `AUTHORIZED_CHAT_ID` env var present and non-empty.
2. `BOT_TOKEN` env var present and non-empty.
3. `say -v Paulina` works (Paulina voice installed).
4. `ffmpeg -codecs` output includes `libopus`.
5. whisper binary found (probe `whisper-cli`, then `whisper-cpp`, then `main`; cache the resolved path).
6. `claude` CLI found on PATH.
7. `repos.json` exists and contains at least one repo entry.

### REQ-PREFLIGHT-2 [S3]
Each failed preflight MUST print an actionable error message indicating what is missing and how
to install or configure it.

---

## 15. SDD-in-Headless Handling

### REQ-SDD-1 [S1]
Every `claude -p` invocation MUST include `--append-system-prompt` with a non-interactive SDD
defaults instruction. This instruction MUST at minimum state:
- "You are running headless. Never ask configuration questions."
- "Use automatic mode."
- "Use the default artifact store."
- "Use ask-on-risk delivery strategy."

### REQ-SDD-2 [S2]
Genuine product/design questions from Claude (emitted as `<needs_input>` blocks) MUST be relayed
to the owner as a voice note via INPUT_PENDING (see §5.4). They MUST NOT be silently discarded.

---

## 16. Voice Pipeline Technical Requirements

### REQ-PIPE-1 [S1]
Audio conversion: OGA → WAV MUST use ffmpeg with `-ar 16000 -ac 1 -sample_fmt s16`.

### REQ-PIPE-2 [S1]
Transcription: whisper MUST be invoked with `-l es --output-txt`. Output MUST be read from the
generated `.txt` file after process exit.

### REQ-PIPE-3 [S1]
TTS: `say -v Paulina` MUST be used. Output MUST be AIFF, then converted with ffmpeg to OGG/Opus
using `-c:a libopus -b:a 32k -ar 48000 -ac 1 -vbr on -application voip`.

### REQ-PIPE-4 [S1]
The reply voice file MUST be a `.ogg` container with Opus codec so Telegram renders a waveform
player and not a generic audio attachment.

### REQ-PIPE-5 [S1]
Claude MUST be invoked with `--output-format stream-json`. The `session_id` MUST be captured from
the first `init` line (field `session_id` on the object with `type: "system"` and `subtype: "init"`).
The final result MUST be read from the object where `type: "result"` using field `result` (not `content` or `text`).

### REQ-PIPE-6 [S1]
`claude -p` MUST be spawned as a detached process (own process group). `/cancel` kills the entire
process group via `SIGTERM` to the negated PGID.

### REQ-PIPE-7 [S1]
grammY MUST be pinned at `^1.44` (v1.x API). Voice replies MUST be sent via `sendVoice` with an
`InputFile` wrapping the OGG file. Text detail MUST be sent via `sendMessage`.

---

## 17. Out-of-Scope (v1)

The following are explicitly NOT requirements for this change. They are documented for "Fase 2":

- Real-time voice calls and "Hey Magrobot" wake phrase.
- Parallel task execution (v1 is strictly FIFO, one process).
- Cloud neural TTS voices.
- Multi-user support, web UI, or remote hosting.
- Configurable task timeout (the proposal explicitly chose NO timeout; `/cancel` is the mechanism).

---

## 18. Slice Boundary Summary

| Requirement group | Slice |
|---|---|
| Auth silence, FIFO queue, one-process invariant, repo binding at enqueue | S1 |
| Transcription gate (GATE_PENDING), RECOVERY_PENDING, /text escape, queue-blocked notice | S1 |
| `<voice_summary>` accessibility contract + fallback | S1 |
| Session persistence (default session per repo, session_id, active repo, queue on disk) | S1 |
| Auto-commit per task (no push) | S1 |
| Voice pipeline (OGA→WAV→whisper→claude→parse→TTS→OGG→Telegram) | S1 |
| SDD-in-headless system prompt injection | S1 |
| Error reporting (voice+text+log, bot never dies, 1 retry on download) | S1 |
| 4 claude error shapes | S1 |
| Startup preflight (Paulina, libopus, whisper, claude, repos.json, env vars) | S3 |
| CONFIRM_PENDING (critical-action security, 3 layers, audit) | S2 |
| INPUT_PENDING (`<needs_input>` relay) | S2 |
| DIRTY_REPO_PENDING | S2 |
| Named sessions per repo (create/switch/list) | S2 |
| Reserved keyword parser (full table) | S2 |
| Ambiguous-answer rule | S2 |
| `/cancel` process-group kill, `/new`, `/driving` toggle | S2 |
| Heartbeat for long tasks | S2 |
| `setup.sh`, `README.md`, `.env.example`, `repos.json.example` | S3 |
