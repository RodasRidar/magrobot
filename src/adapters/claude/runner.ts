// Claude CLI runner — S1 + S2: success + 4 error shapes + confirmation/audit/allowlist
// Design §2.1–2.5, §2.7, §2.8, §2.9, §3.3

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { parseStream } from "./stream-parser.js";
import { extractBlock } from "../../core/parse.js";
import type { AuditEvent, ErrorShape } from "../../core/types.js";
import type { Config } from "../../app/config.js";

export interface RunOptions {
  prompt: string;
  cwd: string;                    // repo path
  resumeSessionId: string | null;
  disallowedTools: string[];      // normal run blocklist
  allowedTools?: string[];        // relaxed single-action allowlist (S2, §3.3)
  appendSystemPrompt: string;     // §7
  onHeartbeat: () => void;        // fired ~every heartbeatMs while running
  onNeedsConfirmation: (action: string, sessionId: string) => void;
  onNeedsInput: (question: string, sessionId: string) => void;
  onAudit: (event: AuditEvent) => void;
  /** During a relaxed-resume run: the single confirmed action for audit comparison */
  confirmedAction?: string;
  /** Transport sendText for text alerts (S2-T7 audit) */
  sendTextAlert?: (text: string) => void;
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
  // Running buffer: accumulates all assistant text for mid-stream block scanning (S2-T7)
  let runningTextBuffer = "";
  // Track if we've already fired confirmation/input so we don't fire twice
  let confirmedFired = false;
  let inputFired = false;
  // The detected action/question from mid-stream scan
  let detectedConfirmation: string | null = null;
  let detectedInput: string | null = null;
  let hadInitLine = false;
  let resultOutcome: RunOutcome | null = null;

  // Whether this is a relaxed-resume run (allowedTools is set)
  const isRelaxedResume = !!(opts.allowedTools && opts.allowedTools.length > 0);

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

  const streamPromise = (async (): Promise<void> => {
    try {
      for await (const event of parseStream(stdoutStream)) {
        switch (event.type) {
          case "init":
            hadInitLine = true;
            sessionId = event.sessionId;
            break;

          case "assistant_text": {
            // Append to running buffer for split-tag detection (S2-T7, design §2.3)
            runningTextBuffer += event.text;

            // Scan running buffer for <needs_confirmation> (security-first)
            if (!confirmedFired) {
              const action = extractBlock(runningTextBuffer, "needs_confirmation");
              if (action !== null) {
                confirmedFired = true;
                detectedConfirmation = action.trim();
                opts.onNeedsConfirmation(detectedConfirmation, sessionId ?? "");
              }
            }

            // Scan for <needs_input> (only if no confirmation already found)
            if (!confirmedFired && !inputFired) {
              const question = extractBlock(runningTextBuffer, "needs_input");
              if (question !== null) {
                inputFired = true;
                detectedInput = question.trim();
                opts.onNeedsInput(detectedInput, sessionId ?? "");
              }
            }
            break;
          }

          case "tool_use": {
            // Log every tool_use for audit (design §2.7)
            opts.onAudit({
              kind: "tool_use",
              name: event.name,
              input: event.input,
            });

            // During a relaxed-resume run: compare against confirmed action (S2-T7, CRITICAL-3).
            // Defense-in-depth: alert unless the command is EXACTLY the confirmed action
            // (trimmed). A prefix-only match lets shell-chaining attacks like
            // "git push origin dev && rm -rf /" pass silently — we treat those as scope
            // violations regardless of the --allowedTools allowlist.
            if (isRelaxedResume && opts.confirmedAction) {
              const toolInput = event.input as Record<string, unknown> | null;
              const command = typeof toolInput?.["command"] === "string"
                ? toolInput["command"].trim()
                : "";
              if (command !== opts.confirmedAction.trim()) {
                const alert =
                  `Atención: se ejecutó más de la acción confirmada. ` +
                  `Confirmada: "${opts.confirmedAction}" — Ejecutada: "${event.name}(${command})"`;
                opts.sendTextAlert?.(alert);
              }
            }
            break;
          }

          case "result": {
            // Result line wins for sessionId
            if (event.sessionId) sessionId = event.sessionId;

            // Audit permission_denials (design §2.7)
            if (event.permissionDenials.length > 0) {
              opts.onAudit({
                kind: "permission_denial",
                detail: JSON.stringify(event.permissionDenials),
              });

              // During relaxed resume: if the CONFIRMED action was denied → allowlist computed wrong
              if (isRelaxedResume && opts.confirmedAction) {
                const confirmedDenied = event.permissionDenials.some((d: unknown) => {
                  const denial = d as Record<string, unknown>;
                  const input = denial["tool_input"] as Record<string, unknown> | undefined;
                  const cmd = typeof input?.["command"] === "string" ? input["command"] : "";
                  return cmd.startsWith(opts.confirmedAction ?? "");
                });
                if (confirmedDenied) {
                  const alert =
                    `Atención: la acción confirmada "${opts.confirmedAction}" fue bloqueada. ` +
                    `La lista de herramientas permitidas puede ser incorrecta.`;
                  opts.sendTextAlert?.(alert);
                }
              }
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

  const [, { code, signal }] = await Promise.all([streamPromise, exitPromise]);

  clearHeartbeat();

  // Classify outcome
  if (ctx.cancelled) {
    return { kind: "cancelled", sessionId };
  }

  // Mid-stream confirmation/input detected → return appropriate outcome
  if (detectedConfirmation !== null) {
    return {
      kind: "needs_confirmation",
      sessionId: sessionId ?? "",
      action: detectedConfirmation,
    };
  }

  if (detectedInput !== null) {
    return {
      kind: "needs_input",
      sessionId: sessionId ?? "",
      question: detectedInput,
    };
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
  // Signal-terminated (code === null) → truncated (external kill)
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

  // Allowlist XOR disallowlist — never both (design §2.1, §3.3)
  if (opts.allowedTools && opts.allowedTools.length > 0) {
    // Strict allowlist for confirmed-action resume (S2-T7)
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
