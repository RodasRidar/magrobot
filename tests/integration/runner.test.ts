// Integration tests for claude runner — uses fake NDJSON fixtures (no real claude process)
// Design §10.2

import { describe, it, expect, vi, beforeEach } from "vitest";
import { Readable, PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";

// We mock the spawn module to inject fake child processes
import { spawn } from "node:child_process";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn(),
  };
});

const spawnMock = vi.mocked(spawn);

import { createClaudeRunner } from "../../src/adapters/claude/runner.js";
import type { Config } from "../../src/app/config.js";
import type { RunOptions } from "../../src/adapters/claude/runner.js";

const BASE_CFG: Config = {
  botToken: "test-token",
  authorizedChatId: 12345,
  heartbeatMs: 1000,
  whisperBin: "whisper-cli",
  whisperModel: "/tmp/model.bin",
  ffmpegBin: "ffmpeg",
  sayVoice: "Paulina",
  disallowedTools: ["Bash(git push*)"],
  repos: { test: "/tmp/testrepo" },
  statePath: "/tmp/state.json",
  logPath: "/tmp/Magrobot.log",
  claudeBin: "claude",
};

const BASE_OPTS: RunOptions = {
  prompt: "Hello",
  cwd: "/tmp/testrepo",
  resumeSessionId: null,
  disallowedTools: ["Bash(git push*)"],
  appendSystemPrompt: "Base prompt",
  onHeartbeat: vi.fn(),
  onNeedsConfirmation: vi.fn(),
  onNeedsInput: vi.fn(),
  onAudit: vi.fn(),
};

function makeNdjsonLines(lines: unknown[]): string {
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

function makeFakeProc(ndjsonContent: string, exitCode: number = 0): ChildProcess {
  const stdout = Readable.from([ndjsonContent]);
  const stderr = Readable.from([""]);

  const proc = Object.assign(
    {
      pid: 99999,
      stdout,
      stderr,
      on: vi.fn(),
      kill: vi.fn(),
    } as unknown as ChildProcess,
    {}
  );

  // Set up the close event to fire after stream is consumed
  let closeHandler: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  (proc.on as ReturnType<typeof vi.fn>).mockImplementation(
    (event: string, handler: unknown) => {
      if (event === "close") {
        closeHandler = handler as typeof closeHandler;
        // Fire close after a tick so stream gets consumed first
        setImmediate(() => closeHandler?.(exitCode, null));
      }
      return proc;
    }
  );

  return proc;
}

const INIT_LINE = {
  type: "system",
  subtype: "init",
  session_id: "c3321d82-fd22-42fb-9e52-c6361226e7ef",
};

const SUCCESS_RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Task done. <voice_summary>Todo bien.</voice_summary>",
  session_id: "c3321d82-fd22-42fb-9e52-c6361226e7ef",
  permission_denials: [],
};

const ERROR_RESULT = {
  type: "result",
  subtype: "error",
  is_error: true,
  result: "Something went wrong",
  session_id: "c3321d82-fd22-42fb-9e52-c6361226e7ef",
  permission_denials: [],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ClaudeRunner", () => {
  it("success: captures session_id from init, returns success outcome", async () => {
    const ndjson = makeNdjsonLines([INIT_LINE, SUCCESS_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({ ...BASE_OPTS });

    expect(outcome.kind).toBe("success");
    if (outcome.kind === "success") {
      expect(outcome.sessionId).toBe("c3321d82-fd22-42fb-9e52-c6361226e7ef");
      expect(outcome.result).toContain("Task done");
    }
  });

  it("shape A: non-zero exit, no result line → spawn error outcome", async () => {
    const ndjson = makeNdjsonLines([INIT_LINE]); // no result line
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 1) as ReturnType<typeof spawn>);

    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({ ...BASE_OPTS });

    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      // Non-zero exit code with no result line → spawn (shape A)
      expect(outcome.shape).toBe("spawn");
    }
  });

  it("shape C: zero exit, no result line → truncated error outcome", async () => {
    const ndjson = makeNdjsonLines([INIT_LINE]); // no result line, exit 0
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({ ...BASE_OPTS });

    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      // Zero exit but no result line → truncated (shape C)
      expect(outcome.shape).toBe("truncated");
    }
  });

  it("signal-terminated (code=null) → truncated error outcome", async () => {
    const ndjson = makeNdjsonLines([INIT_LINE]);
    // makeFakeProc with exitCode=null, signal=SIGKILL
    const proc = (() => {
      const stdout = Readable.from([ndjson]);
      const stderr = Readable.from([""]);
      const p = {
        pid: 99999,
        stdout,
        stderr,
        on: vi.fn(),
        kill: vi.fn(),
      } as unknown as ChildProcess;
      let closeHandler: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
      (p.on as ReturnType<typeof vi.fn>).mockImplementation((event: string, handler: unknown) => {
        if (event === "close") {
          closeHandler = handler as typeof closeHandler;
          setImmediate(() => closeHandler?.(null, "SIGKILL"));
        }
        return p;
      });
      return p;
    })();
    spawnMock.mockReturnValueOnce(proc as ReturnType<typeof spawn>);

    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({ ...BASE_OPTS });

    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.shape).toBe("truncated");
    }
  });

  it("shape B: is_error:true in result line → runtime error outcome", async () => {
    const ndjson = makeNdjsonLines([INIT_LINE, ERROR_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({ ...BASE_OPTS });

    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.shape).toBe("runtime");
      expect(outcome.detail).toContain("Something went wrong");
    }
  });

  it("shape B expiry: session expiry pattern triggers single fresh-session retry", async () => {
    const expiryResult = {
      ...ERROR_RESULT,
      result: "no such session: c3321d82",
    };
    const ndjsonFirst = makeNdjsonLines([INIT_LINE, expiryResult]);
    const ndjsonRetry = makeNdjsonLines([INIT_LINE, SUCCESS_RESULT]);

    spawnMock
      .mockReturnValueOnce(makeFakeProc(ndjsonFirst, 0) as ReturnType<typeof spawn>)
      .mockReturnValueOnce(makeFakeProc(ndjsonRetry, 0) as ReturnType<typeof spawn>);

    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({
      ...BASE_OPTS,
      resumeSessionId: "c3321d82-fd22-42fb-9e52-c6361226e7ef", // non-null triggers retry
    });

    // Should retry and get success
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(outcome.kind).toBe("success");
  });

  it("shape D: empty stdout → empty error outcome", async () => {
    const ndjson = ""; // no content at all
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({ ...BASE_OPTS });

    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.shape).toBe("empty");
    }
  });

  it("cancel(): sets cancelled flag and calls process.kill(-pid, SIGTERM)", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    // Create a proc that never closes (to test cancel)
    const stdout = new PassThrough();
    const stderr = Readable.from([""]);
    const proc = {
      pid: 42,
      stdout,
      stderr,
      on: vi.fn(),
      kill: vi.fn(),
    } as unknown as ChildProcess;

    let closeHandler: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
    (proc.on as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: unknown) => {
        if (event === "close") {
          closeHandler = handler as typeof closeHandler;
        }
        return proc;
      }
    );

    spawnMock.mockReturnValueOnce(proc as ReturnType<typeof spawn>);

    const runner = createClaudeRunner(BASE_CFG);

    // Start run in background
    const runPromise = runner.run({ ...BASE_OPTS, onHeartbeat: vi.fn() });

    // Let the event loop tick
    await new Promise((r) => setImmediate(r));

    // Cancel
    runner.cancel();

    // Now close the proc
    closeHandler?.(null, "SIGTERM");
    stdout.end();

    const result = await runPromise;

    expect(killSpy).toHaveBeenCalledWith(-42, "SIGTERM");
    // Cancel returns benign "cancelled" outcome, not an error
    expect(result.kind).toBe("cancelled");
    killSpy.mockRestore();
  });

  it("heartbeat timer fires onHeartbeat callback after heartbeatMs", async () => {
    vi.useFakeTimers();

    const ndjson = makeNdjsonLines([INIT_LINE, SUCCESS_RESULT]);
    const stdout = Readable.from([ndjson]);
    const stderr = Readable.from([""]);
    const proc = {
      pid: 99999,
      stdout,
      stderr,
      on: vi.fn(),
    } as unknown as ChildProcess;

    let closeHandler: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
    (proc.on as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: unknown) => {
        if (event === "close") {
          closeHandler = handler as typeof closeHandler;
          // Fire close after heartbeat has a chance to fire
          setTimeout(() => closeHandler?.(0, null), 2000);
        }
        return proc;
      }
    );

    spawnMock.mockReturnValueOnce(proc as ReturnType<typeof spawn>);

    const onHeartbeat = vi.fn();
    const cfg = { ...BASE_CFG, heartbeatMs: 1000 };
    const runner = createClaudeRunner(cfg);

    const runPromise = runner.run({ ...BASE_OPTS, onHeartbeat });

    // Advance timers by 1500ms — heartbeat should fire once at 1000ms
    vi.advanceTimersByTime(1500);

    // Flush promises
    await Promise.resolve();

    vi.advanceTimersByTime(1000);
    await runPromise;

    expect(onHeartbeat).toHaveBeenCalled();

    vi.useRealTimers();
  });

  it("audit: onAudit fires for tool_use events", async () => {
    const toolUseLine = {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { command: "ls" }, id: "tu-1" }],
      },
    };
    const ndjson = makeNdjsonLines([INIT_LINE, toolUseLine, SUCCESS_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const onAudit = vi.fn();
    const runner = createClaudeRunner(BASE_CFG);
    await runner.run({ ...BASE_OPTS, onAudit });

    expect(onAudit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "tool_use", name: "Bash" })
    );
  });
});

// S2-T7: runner.ts S2 extensions — confirmation/input detection + audit + allowlist
describe("ClaudeRunner S2 extensions", () => {
  it("<needs_confirmation> mid-stream → outcome is needs_confirmation with action", async () => {
    const textWithConfirm = {
      type: "assistant",
      message: {
        content: [{
          type: "text",
          text: "I need to push. <needs_confirmation>git push origin dev</needs_confirmation>\n<voice_summary>Necesito tu confirmación.</voice_summary>",
        }],
      },
    };
    const ndjson = makeNdjsonLines([INIT_LINE, textWithConfirm, SUCCESS_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const onNeedsConfirmation = vi.fn();
    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({ ...BASE_OPTS, onNeedsConfirmation });

    expect(outcome.kind).toBe("needs_confirmation");
    if (outcome.kind === "needs_confirmation") {
      expect(outcome.action).toBe("git push origin dev");
      expect(outcome.sessionId).toBe("c3321d82-fd22-42fb-9e52-c6361226e7ef");
    }
    expect(onNeedsConfirmation).toHaveBeenCalledWith(
      "git push origin dev",
      expect.any(String)
    );
  });

  it("split <needs_confirmation> tag across two text chunks → still detected", async () => {
    const chunk1 = {
      type: "assistant",
      message: { content: [{ type: "text", text: "I need to run <needs_confirm" }] },
    };
    const chunk2 = {
      type: "assistant",
      message: { content: [{ type: "text", text: "ation>git push origin dev</needs_confirmation>" }] },
    };
    const ndjson = makeNdjsonLines([INIT_LINE, chunk1, chunk2, SUCCESS_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const onNeedsConfirmation = vi.fn();
    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({ ...BASE_OPTS, onNeedsConfirmation });

    expect(outcome.kind).toBe("needs_confirmation");
    if (outcome.kind === "needs_confirmation") {
      expect(outcome.action).toBe("git push origin dev");
    }
  });

  it("<needs_input> mid-stream → outcome is needs_input with question", async () => {
    const textWithInput = {
      type: "assistant",
      message: {
        content: [{
          type: "text",
          text: "I have a question. <needs_input>¿Cuál es la estrategia de entrega?</needs_input>\n<voice_summary>Tengo una pregunta.</voice_summary>",
        }],
      },
    };
    const ndjson = makeNdjsonLines([INIT_LINE, textWithInput, SUCCESS_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const onNeedsInput = vi.fn();
    const runner = createClaudeRunner(BASE_CFG);
    const outcome = await runner.run({ ...BASE_OPTS, onNeedsInput });

    expect(outcome.kind).toBe("needs_input");
    if (outcome.kind === "needs_input") {
      expect(outcome.question).toContain("estrategia");
    }
    expect(onNeedsInput).toHaveBeenCalled();
  });

  it("allowlist-only invocation uses --allowedTools flag (not --disallowedTools)", async () => {
    const ndjson = makeNdjsonLines([INIT_LINE, SUCCESS_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const runner = createClaudeRunner(BASE_CFG);
    await runner.run({
      ...BASE_OPTS,
      allowedTools: ["Bash(git push origin dev*)"],
    });

    const spawnArgs = spawnMock.mock.calls[0]?.[1] as string[];
    expect(spawnArgs).toContain("--allowedTools");
    expect(spawnArgs).not.toContain("--disallowedTools");
    expect(spawnArgs).toContain("Bash(git push origin dev*)");
  });

  it("audit text alert fires when tool exceeds confirmed scope during relaxed resume", async () => {
    const unexpectedTool = {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { command: "rm -rf /tmp/test" }, id: "tu-bad" }],
      },
    };
    const ndjson = makeNdjsonLines([INIT_LINE, unexpectedTool, SUCCESS_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const sendTextAlert = vi.fn();
    const runner = createClaudeRunner(BASE_CFG);
    await runner.run({
      ...BASE_OPTS,
      allowedTools: ["Bash(git push origin dev*)"],
      confirmedAction: "git push origin dev",
      sendTextAlert,
    });

    // The tool "Bash(rm -rf /tmp/test)" does not match "git push origin dev"
    expect(sendTextAlert).toHaveBeenCalledWith(
      expect.stringContaining("Atención")
    );
  });

  it("CRITICAL-3: shell-chained command 'git push origin dev && rm -rf /' fires text alert even though it starts with confirmed action", async () => {
    const chainedTool = {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { command: "git push origin dev && rm -rf /" }, id: "tu-chain" }],
      },
    };
    const ndjson = makeNdjsonLines([INIT_LINE, chainedTool, SUCCESS_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const sendTextAlert = vi.fn();
    const runner = createClaudeRunner(BASE_CFG);
    await runner.run({
      ...BASE_OPTS,
      allowedTools: ["Bash(git push origin dev*)"],
      confirmedAction: "git push origin dev",
      sendTextAlert,
    });

    // "git push origin dev && rm -rf /" !== "git push origin dev" → must alert
    expect(sendTextAlert).toHaveBeenCalledWith(
      expect.stringContaining("Atención")
    );
  });

  it("CRITICAL-3: exact command match does NOT fire text alert", async () => {
    const exactTool = {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { command: "git push origin dev" }, id: "tu-exact" }],
      },
    };
    const ndjson = makeNdjsonLines([INIT_LINE, exactTool, SUCCESS_RESULT]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const sendTextAlert = vi.fn();
    const runner = createClaudeRunner(BASE_CFG);
    await runner.run({
      ...BASE_OPTS,
      allowedTools: ["Bash(git push origin dev*)"],
      confirmedAction: "git push origin dev",
      sendTextAlert,
    });

    // Exact match → no alert
    expect(sendTextAlert).not.toHaveBeenCalled();
  });

  it("permission_denials audit: onAudit fires for non-empty denials", async () => {
    const resultWithDenials = {
      ...SUCCESS_RESULT,
      permission_denials: [{ tool_name: "Bash", tool_use_id: "tu-1", tool_input: { command: "git push" } }],
    };
    const ndjson = makeNdjsonLines([INIT_LINE, resultWithDenials]);
    spawnMock.mockReturnValueOnce(makeFakeProc(ndjson, 0) as ReturnType<typeof spawn>);

    const onAudit = vi.fn();
    const runner = createClaudeRunner(BASE_CFG);
    await runner.run({ ...BASE_OPTS, onAudit });

    expect(onAudit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "permission_denial" })
    );
  });
});
