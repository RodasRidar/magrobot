# Magrobot Voice Agent — Exploration

**Change:** magrobot-voice-agent
**Date:** 2026-07-06
**Verdict:** FEASIBLE — all components exist and work on macOS M1; risks are manageable with known mitigations.

---

## Context

Greenfield Telegram voice agent on MacBook M1 8 GB / macOS. Flow: Telegram voice note (OGA, Spanish) → ffmpeg → 16 kHz mono WAV → whisper.cpp ggml-small → transcription → `claude -p` headless with `--output-format json`, cwd = selected repo, `--resume <session_id>` → parse `<voice_summary>` block → macOS `say` Paulina → AIFF → ffmpeg → OGG/Opus → Telegram voice reply + truncated text. Stack: Node 22 + TypeScript + grammY. FIFO queue, one claude process at a time, single authorized chat ID.

Operational context: Magrobot itself will be operated from Claude Code on the user's Mac, hosted inside Hermes Agent (NousResearch). Print mode (`claude -p`) is the clean integration path with Hermes. Zero-cost constraint: no paid services anywhere in the pipeline.

---

## Finding 1 — Claude Code Headless CLI Contract

### Core flags

| Flag | Behavior |
|---|---|
| `-p "<prompt>"` | Non-interactive (headless) mode. Sends prompt, exits with output. |
| `--output-format text` | Default for `-p`. Plain text stdout. |
| `--output-format json` | Single JSON object on stdout after full completion. |
| `--output-format stream-json` | Line-delimited NDJSON, streamed per event. Gives `session_id` in the first `init` line — useful if you need it before task completion. |
| `--resume <session_id>` | Resumes existing session. Accepts all other flags including `--disallowedTools`. |
| `--append-system-prompt "<text>"` | Appends to system prompt. Compatible with `--resume`. |
| `--allowedTools <tool...>` | Whitelist; only these tools are available. |
| `--disallowedTools <tool...>` | Blacklist; these tools are blocked. |
| `--permission-mode <mode>` | `default` \| `acceptEdits` \| `bypassPermissions`. |

### JSON shape — `--output-format json`

Single JSON object emitted on stdout at completion:

```json
{
  "type": "result",
  "subtype": "success",
  "is_error": false,
  "duration_ms": 45230,
  "duration_api_ms": 40000,
  "num_turns": 3,
  "result": "Assistant final text here",
  "session_id": "sess_01AbCdEfGhIj...",
  "total_cost_usd": 0.00456
}
```

- `result`: the assistant's final text (what to parse for `<voice_summary>`)
- `session_id`: opaque string for `--resume`
- `is_error: true` when Claude Code itself errors (not a model-level error in text)
- On error: `subtype` becomes `"error"`, `result` contains the error description

For `stream-json`, the first line is an init message with `session_id` immediately available:

```json
{"type":"system","subtype":"init","session_id":"sess_01Ab...","tools":[...]}
```

**Recommendation:** Use `--output-format stream-json` rather than `json` so you can capture `session_id` early, stream progress indicators, and detect `<needs_confirmation>` blocks mid-stream without waiting for full completion.

### Tool restriction syntax

`--disallowedTools` / `--allowedTools` accept tool identifiers. Bash uses a pattern syntax:

- `Bash(git push:*)` — blocks any command matching `git push` prefix
- `Bash(rm -rf:*)` — blocks `rm -rf` patterns
- Multiple values: space-separated or repeated flags

**ACTION REQUIRED before implementation:** Run `claude --help` on the target machine to verify exact pattern syntax. The colon-glob format (`Bash(git push:*)`) is the documented pattern, but behavior (prefix vs. glob vs. regex) must be confirmed empirically.

### `--resume` + `--disallowedTools` interaction

When running `--resume <session_id>`, the tool flags in the resume invocation override/extend the original session's restrictions. This is the mechanism for the confirmation flow. There is no hard constraint limiting Claude to exactly one command after unlocking — see Risk R1.

### `--permission-mode` values

- `default`: standard permission handling (asks in interactive mode, honors flags in headless)
- `acceptEdits`: auto-accepts file edits
- `bypassPermissions`: no permission checks — do NOT use in production

### Error manifestation

- Process non-zero exit code: spawn/API failure before Claude runs
- `is_error: true` in JSON: Claude Code runtime error
- Invalid/truncated JSON on stdout: Claude process killed mid-output (timeout, OOM)
- Empty stdout: initialization failure

The parser must handle all four cases with explicit fallbacks.

---

## Finding 2 — whisper.cpp via Homebrew

### Binary name (critical)

```bash
brew install whisper-cpp  # formula name
```

Binary name has changed over whisper.cpp's history:

- Pre-2024: `main` (raw repo binary, not Homebrew)
- Homebrew historic: `whisper-cpp`
- Post-rename (late 2023/early 2024 in source): `whisper-cli`
- **Current (mid-2025):** `whisper-cli` is the Homebrew-installed binary name

**ACTION REQUIRED:** Run `brew info whisper-cpp` and `which whisper-cli` on the M1 machine to confirm. Fallback: check `$(brew --prefix)/bin/` for the installed binary.

### Model download

```bash
# Homebrew helper (recommended):
whisper-cpp-download-ggml-model small
# Downloads ggml-small.bin (~466 MB)

# Manual via HuggingFace (fallback):
# https://huggingface.co/ggerganov/whisper.cpp
```

### Spanish transcription

```bash
whisper-cli \
  -m /path/to/ggml-small.bin \
  -l es \
  --output-txt \
  /tmp/input_16khz.wav
```

- `-l es`: force Spanish — skip auto-detection latency
- `--output-txt`: writes `/tmp/input_16khz.txt`; read that file after process exits
- Positional argument for input file (or `-f <file>` on some versions)

### RAM footprint on M1 8 GB

| Phase | Node | whisper | Claude | Total |
|---|---|---|---|---|
| Idle | ~150 MB | — | — | ~150 MB |
| Transcription | ~150 MB | ~600–800 MB | — | ~750–950 MB |
| Claude task | ~150 MB | — | ~300–500 MB | ~450–650 MB |
| Claude + heavy build | ~150 MB | — | ~1–2 GB | ~1.2–2.2 GB |

FIFO queue ensures whisper and Claude never run simultaneously. All scenarios are comfortably within 8 GB.

### Metal GPU acceleration

Compiled into Homebrew's whisper-cpp by default on Apple Silicon. Activates automatically — no extra flags needed. Reduces transcription time 2–4x versus CPU-only. A 30-second voice note transcribes in ~3–8 seconds; a 2-minute note in ~15–30 seconds.

---

## Finding 3 — grammY

### Receiving voice messages

```typescript
import { Bot, InputFile } from "grammy";

bot.on("message:voice", async (ctx) => {
  const voice = ctx.message.voice;
  // voice.file_id, voice.duration, voice.mime_type ("audio/ogg")

  const file = await ctx.getFile();
  // file.file_path e.g. "voice/file_60abc123.oga"

  const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
  // Fetch this URL (Node 22 built-in fetch) to download OGA binary
});
```

### Downloading OGA

```typescript
const response = await fetch(downloadUrl);
const buffer = Buffer.from(await response.arrayBuffer());
await fs.writeFile("/tmp/input.oga", buffer);
```

### Sending voice replies

```typescript
// From file path (simplest):
await ctx.replyWithVoice(new InputFile(new URL("file:///tmp/reply.ogg")));

// From buffer:
await ctx.replyWithVoice(new InputFile(buffer, "voice.ogg"));
```

**Critical:** Telegram renders the waveform player ONLY when the file is OGG container + Opus codec. A filename ending in `.ogg` is required. Any other codec produces a generic audio attachment, not a voice note.

### Long polling

`bot.start()` (simple long polling) is sufficient for single-machine, single-user bots. `@grammyjs/runner` adds complexity without benefit here.

### Non-blocking update loop

```typescript
bot.on("message:voice", async (ctx) => {
  // NEVER await the long task here
  queue.push({ chatId: ctx.chat.id, fileId: ctx.message.voice.file_id });
  await ctx.reply("Received, processing..."); // optional ACK
  // Returns immediately; queue runs independently
});
```

Queue errors must be caught internally and reported via `bot.api.sendMessage(chatId, errorText)` — NOT `ctx.reply` since ctx is no longer valid after the handler returns.

### Auth guard

```typescript
bot.use(async (ctx, next) => {
  if (ctx.from?.id !== Number(process.env.AUTHORIZED_CHAT_ID)) return; // silence
  await next();
});
```

---

## Finding 4 — macOS `say` and ffmpeg OGG/Opus

### Available Spanish voices

```bash
say -v ? | grep -i "es_"
# Common results:
# Paulina    es_MX  # Mexican Spanish, female — recommended for Latin Spanish
# Mónica     es_ES  # Castilian Spanish, female
# Juan       es_MX  # Mexican Spanish, male
# Diego      es_AR  # Argentine Spanish, male (if installed)
```

Paulina is the correct choice for "Latin Spanish." **Verify it is installed:**

```bash
say -v Paulina "Hola" && echo "OK" || echo "NOT INSTALLED"
```

On macOS Ventura/Sonoma, enhanced voices (including Paulina) may need to be downloaded via System Settings → Accessibility → Spoken Content → System Voice → Manage Voices. Include this preflight in the setup script.

### `say` flags

```bash
# Standard invocation:
say -v Paulina -o /tmp/output.aiff "Texto de respuesta aquí"

# From file (long texts):
say -v Paulina -f /tmp/text.txt -o /tmp/output.aiff

# From stdin:
echo "texto" | say -v Paulina -o /tmp/output.aiff
```

Output: AIFF, typically 22.05 kHz mono. No extra format flags needed for the pipeline.

### ffmpeg: OGA → WAV (for whisper input)

```bash
ffmpeg \
  -i /tmp/input.oga \
  -ar 16000 \
  -ac 1 \
  -sample_fmt s16 \
  /tmp/input.wav
```

### ffmpeg: AIFF → OGG/Opus (Telegram voice note)

```bash
ffmpeg \
  -i /tmp/output.aiff \
  -c:a libopus \
  -b:a 32k \
  -ar 48000 \
  -ac 1 \
  -vbr on \
  -application voip \
  /tmp/reply.ogg
```

Flag rationale:

- `-c:a libopus`: Opus codec — required for Telegram waveform player
- `-b:a 32k`: 32 kbps — good voice quality, small file (~240 KB/minute)
- `-ar 48000`: Opus native sample rate; ffmpeg resamples from say's 22050 Hz
- `-ac 1`: mono — voice synthesis is mono
- `-vbr on`: variable bitrate, better quality/size
- `-application voip`: Opus mode optimized for speech

**Verify libopus is available:**

```bash
ffmpeg -codecs 2>/dev/null | grep opus
```

If missing, install Homebrew's ffmpeg: `brew install ffmpeg` (includes libopus).

---

## Risks

### R1 — Confirmation flow: no single-command execution guarantee (HIGH)

When resuming with a relaxed `--disallowedTools` list, Claude Code has no mechanism to limit itself to exactly one command. Claude may chain additional tool calls using the temporarily unlocked permission.

Mitigations (pick one):

1. **`--append-system-prompt` on resume**: inject "You just received confirmation for exactly: [command]. Execute only that and output your result immediately." Soft constraint — prompt engineering, not a hard limit.
2. **Log and audit**: use `stream-json` to capture all tool calls; alert if more than the confirmed action is executed. Accept the risk given single authorized user.
3. **Fresh session for confirmed action**: instead of resuming, start a new restricted session with only the confirmed command allowed. Loses conversation context but is safer.

Recommendation for v1: option 2 (audit log) — simplest, acceptable for single trusted user.

### R2 — session_id TTL and expiry (MEDIUM)

Claude Code sessions expire after an unknown TTL (likely hours to a few days). Attempting `--resume` with an expired ID errors.

Mitigation: Detect expiry error → discard session_id → start fresh session → update repos state file → notify user "New session started for [repo]."

### R3 — claude -p hangs: no built-in timeout (MEDIUM)

A claude task running a long build could block the queue for 10–30 minutes with no feedback.

Mitigation:

```typescript
const timeout = setTimeout(() => {
  process.kill(-proc.pid, "SIGTERM"); // kill entire process group
  reject(new Error("Claude task timed out after 10 minutes"));
}, 10 * 60 * 1000);
proc.on("exit", () => clearTimeout(timeout));
```

Expose configurable timeout via environment variable `CLAUDE_TIMEOUT_MS`.

### R4 — Zombie child processes on /cancel (MEDIUM)

`claude -p` spawns sub-processes (compilers, build tools). Killing only the claude process orphans children.

Mitigation:

```typescript
const proc = spawn("claude", args, {
  cwd: repoCwd,
  detached: true,  // creates new process group; proc.pid is PGID
  stdio: ["pipe", "pipe", "pipe"]
});
// Cancel handler:
process.kill(-proc.pid, "SIGTERM"); // kills entire process group
```

### R5 — voice_summary / needs_confirmation parsing fragility (MEDIUM)

LLM output is non-deterministic. The block may be wrapped in markdown fences, omitted, or malformed.

Mitigation:

```typescript
function extractBlock(text: string, tag: string): string | null {
  // Strip markdown fences first
  const stripped = text.replace(/```(?:xml)?\n?/g, "");
  const match = stripped.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
  return match ? match[1].trim() : null;
}
// Fallback: if no voice_summary, truncate result to 200 chars for say()
```

### R6 — Paulina voice not installed (LOW)

Paulina may need manual download on macOS Ventura/Sonoma.

Mitigation: Preflight check at bot startup; fail fast with actionable error message.

### R7 — ffmpeg libopus missing (LOW)

System ffmpeg (non-Homebrew) may lack libopus.

Mitigation: Preflight check: `ffmpeg -codecs | grep opus`; error with install instructions.

### R8 — whisper-cli binary name mismatch (LOW)

The binary name changed over time; setup must probe the actual installed name.

Mitigation: Preflight: `which whisper-cli || which whisper-cpp || which main` and cache the resolved path.

### R9 — Global SDD orchestrator CLAUDE.md vs headless mode (MEDIUM, added by orchestrator)

The user's global `~/.claude/CLAUDE.md` activates the Gentle AI SDD orchestrator, which asks interactive questions (execution mode, artifact store, delivery strategy) on SDD-shaped requests. In a headless `claude -p` run there is no one to answer, and the task may stall or produce a question as its final output.

Mitigation options: inject non-interactive defaults via `--append-system-prompt` ("you are running headless; never ask configuration questions; use auto mode / engram / ask-on-risk defaults"), and/or relay Claude's questions back to the user as a voice note using the same confirmation-state machinery.

---

## Open Questions

1. **Exact `--disallowedTools` pattern syntax**: Is `Bash(git push:*)` correct? Verify with `claude --help` or empirical test.
2. **`--resume` + `--disallowedTools` interaction**: Does resume merge or override the original session's restrictions? Test before implementing confirmation flow.
3. **session_id TTL**: How long before a session_id expires? Is there a keep-alive mechanism?
4. **`--output-format json` exact field names**: Verify `result` (not `content` or `text`) with: `echo "say hi" | claude -p --output-format json`.
5. **whisper-cli binary name on target machine**: `brew info whisper-cpp` + `ls $(brew --prefix)/bin/ | grep whisper`.
6. **Paulina availability**: `say -v ? | grep -i paulina` on the M1 machine.
7. **grammY major version**: v1.x vs v2.x have different API shapes; pin version before implementation.

---

## Recommended Approach Sketch

### Job processor pipeline

```
[Telegram voice note OGA]
  ↓ download (Node fetch)
  ↓ ffmpeg -i input.oga -ar 16000 -ac 1 output.wav
  ↓ whisper-cli -m ggml-small.bin -l es --output-txt output.wav → output.txt
  ↓ spawn claude -p <transcription> --output-format stream-json --resume <session_id> (cwd = repo)
     → accumulate NDJSON lines
     → detect <needs_confirmation> mid-stream → pause queue, confirm via voice
     → on completion: extract session_id + result text
  ↓ extractBlock(result, "voice_summary") || result.slice(0, 200)
  ↓ say -v Paulina -o output.aiff "<voice_summary text>"
  ↓ ffmpeg -i output.aiff -c:a libopus -b:a 32k -ar 48000 -ac 1 reply.ogg
  ↓ bot.api.sendVoice(chatId, InputFile("reply.ogg"))
  ↓ bot.api.sendMessage(chatId, result.slice(0, 3000))
```

### Session state (repos.json)

```json
{
  "repos": {
    "magronat": {
      "path": "/Users/x/magronat",
      "session_id": "sess_01Ab...",
      "session_started": "2026-07-06T10:00:00Z"
    }
  },
  "active_repo": "magronat"
}
```

### Preflight checks (bot startup)

1. `say -v Paulina "test"` → Paulina installed
2. `ffmpeg -codecs | grep opus` → libopus available
3. `which whisper-cli || which whisper-cpp` → whisper binary found
4. `command -v claude` → Claude Code CLI installed
5. `cat repos.json` → at least one repo defined
6. `AUTHORIZED_CHAT_ID` and `BOT_TOKEN` env vars present

### Overall feasibility

**FEASIBLE.** All components are mature and proven on macOS M1. The FIFO queue keeps RAM within comfortable bounds. The main implementation risk is the confirmation-flow security model (R1) and the exact Claude Code flag syntax (Open Questions 1+2), both of which can be resolved empirically before writing that module. Recommend implementing in this order: basic voice pipeline first (transcribe → claude → speak), then confirmation flow, then `/cancel` and session management.
