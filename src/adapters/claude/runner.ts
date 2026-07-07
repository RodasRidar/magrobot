// Claude CLI runner — S1 subset: success + 4 error shapes, no confirmation handling
// Full confirmation/audit/resume extensions are S2.
// Design §2.1–2.5, §2.8, §2.9

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { parseStream } from "./stream-parser.js";
import type { AuditEvent, ErrorShape } from "../../core/types.js";
import type { Config } from "../../app/config.js";

export interface RunOptions {
  prompt: string;
  cwd: string;                    // repo path
  resumeSessionId: string | null;
  disallowedTools: string[];      // normal run blocklist
  allowedTools?: string[];        // relaxed single-action allowlist (S2)
  appendSystemPrompt: string;     // §7
  onHeartbeat: () => void;        // fired ~every heartbeatMs while running
  onNeedsConfirmation: (action: string, sessionId: string) => void;  // S2 stub
  onNeedsInput: (question: string, sessionId: string) => void;       // S2 stub
  onAudit: (event: AuditEvent) => void;
}

export type RunOutcome =
  | { kind: "success"; sessionId: string; result: string }
  | { kind: "cancelled"; sessionId: string | null }
  | { kind: "needs_confirmation"; sessionId: string; action: string }
  | { kind: "needs_input"; sessionId: string; question: string }
  | { kind: "error"; shape: ErrorShape; sessionId: string | null; detail: string };

export interface ClaudeRunner {
  run(opts: RunOptions): Promise<RunOutcome>;
  cancel(): void;
}

// Session-expiry pattern for shape B recovery (R2)
const SESSION_EXPIRY_PATTERN =
  /no such session|session .*not found|expired|invalid session/i;

export function createClaudeRunner(cfg: Config): ClaudeRunner {
  let proc: ChildProcess | null = null;
  let cancelled = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  return {
    async run(opts: RunOptions): Promise<RunOutcome> {
      cancelled = false;

      const outcome = await runOnce(opts, cfg, {
        get cancelled() { return cancelled; },
        setProc(p: ChildProcess) { proc = p; },
        clearKillTimer() {
          if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        },
      });

      // Shape B session-expiry: single fresh retry (R2)
      if (
        outcome.kind === "error" &&
        outcome.shape === "runtime" &&
        SESSION_EXPIRY_PATTERN.test(outcome.detail) &&
        opts.resumeSessionId !== null
      ) {
        const freshOpts = { ...opts, resumeSessionId: null };
        const retryOutcome = await runOnce(freshOpts, cfg, {
          get cancelled() { return cancelled; },
          setProc(p: ChildProcess) { proc = p; },
          clearKillTimer() {
            if (killTimer) { clearTimeout(killTimer); killTimer = null; }
          },
        });
        return retryOutcome;
      }

      return outcome;
    },

    cancel(): void {
      cancelled = true;
      if (proc && proc.pid) {
        try {
          process.kill(-proc.pid, "SIGTERM");
        } catch {
          // process may have already exited
        }
        // 5-second escalation to SIGKILL
        killTimer = setTimeout(() => {
          if (proc && proc.pid) {
            try {
              process.kill(-proc.pid, "SIGKILL");
            } catch {
              // already gone
            }
          }
        }, 5000);
      }
    },
  };
}

interface RunContext {
  readonly cancelled: boolean;
  setProc(p: ChildProcess): void;
  clearKillTimer(): void;
}

async function runOnce(
  opts: RunOptions,
  cfg: Config,
  ctx: RunContext
): Promise<RunOutcome> {
  const args = buildArgs(opts, cfg);

  let proc: ChildProcess;
  try {
    proc = spawn(cfg.claudeBin, args, {
      cwd: opts.cwd,
      detached: true,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return { kind: "error", shape: "spawn", sessionId: null, detail };
  }

  ctx.setProc(proc);

  let sessionId: string | null = null;
  const stderrChunks: Buffer[] = [];
  const textBuffer: string[] = [];
  let hadInitLine = false;
  let resultOutcome: RunOutcome | null = null;

  // Collect stderr
  if (proc.stderr) {
    proc.stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
  }

  // Heartbeat timer — cleared on completion
  let heartbeatTimer: ReturnType<typeof setInterval> | null = setInterval(
    opts.onHeartbeat,
    cfg.heartbeatMs
  );

  const clearHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  // Pipe stdout through stream parser
  const stdoutStream = proc.stdout;
  if (!stdoutStream) {
    clearHeartbeat();
    return { kind: "error", shape: "empty", sessionId: null, detail: "No stdout stream" };
  }

  // We need to consume the stream while also waiting for process exit
  // Use a PassThrough to buffer the stream events
  const streamPromise = (async (): Promise<void> => {
    try {
      for await (const event of parseStream(stdoutStream)) {
        switch (event.type) {
          case "init":
            hadInitLine = true;
            sessionId = event.sessionId;
            break;

          case "assistant_text":
            textBuffer.push(event.text);
            // S2: mid-stream confirmation/input detection would happen here
            break;

          case "tool_use":
            opts.onAudit({
              kind: "tool_use",
              name: event.name,
              input: event.input,
            });
            break;

          case "result": {
            // Result line wins for sessionId
            if (event.sessionId) sessionId = event.sessionId;

            if (event.permissionDenials.length > 0) {
              opts.onAudit({
                kind: "permission_denial",
                detail: JSON.stringify(event.permissionDenials),
              });
            }

            if (event.isError) {
              resultOutcome = {
                kind: "error",
                shape: "runtime",
                sessionId,
                detail: event.result,
              };
            } else {
              resultOutcome = {
                kind: "success",
                sessionId: sessionId ?? "",
                result: event.result,
              };
            }
            break;
          }

          case "parse_failure":
            // Collected but not acted on (shape D indicator)
            break;

          default:
            break;
        }
      }
    } catch {
      // stream read errors handled below
    }
  })();

  // Wait for both process exit and stream consumption
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      proc.on("close", (code, signal) => resolve({ code, signal }));
      proc.on("error", () => resolve({ code: null, signal: null }));
    }
  );

  await Promise.all([streamPromise, exitPromise]);
  const { code, signal } = await exitPromise;

  clearHeartbeat();

  // Classify outcome
  if (ctx.cancelled) {
    // User-initiated cancel — benign, distinct outcome
    return { kind: "cancelled", sessionId };
  }

  if (resultOutcome) {
    return resultOutcome;
  }

  // No result line received
  if (!hadInitLine) {
    // Shape D: empty stdout
    const stderr = Buffer.concat(stderrChunks).toString("utf-8").trim();
    return {
      kind: "error",
      shape: "empty",
      sessionId: null,
      detail: stderr || "No output from claude",
    };
  }

  // Shape A or C: exited without result line
  const stderr = Buffer.concat(stderrChunks).toString("utf-8").trim();
  // Signal-terminated (code === null) → truncated (external kill, not a spawn/launch failure)
  if (code === null) {
    return { kind: "error", shape: "truncated", sessionId, detail: `Signal: ${signal ?? "unknown"}` };
  }
  // Non-zero exit code without any init line → spawn failure (shape A)
  if (code !== 0) {
    return { kind: "error", shape: "spawn", sessionId, detail: stderr || `Exit code: ${code}` };
  }
  // Zero exit but no result line → truncated (shape C)
  return {
    kind: "error",
    shape: "truncated",
    sessionId,
    detail: stderr || `Exit code: ${code}`,
  };
}

function buildArgs(opts: RunOptions, cfg: Config): string[] {
  const args = [
    "-p", opts.prompt,
    "--output-format", "stream-json",
    "--verbose",
    "--permission-mode", "default",
  ];

  if (opts.resumeSessionId) {
    args.push("--resume", opts.resumeSessionId);
  }

  if (opts.allowedTools && opts.allowedTools.length > 0) {
    args.push("--allowedTools", ...opts.allowedTools);
  } else {
    args.push("--disallowedTools", ...opts.disallowedTools);
  }

  args.push("--append-system-prompt", opts.appendSystemPrompt);

  if (cfg.model) {
    args.push("--model", cfg.model);
  }

  return args;
}
