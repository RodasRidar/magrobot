// Unit tests for pending-controller FIX 1 + FIX 2
// FIX 1: resumeConfirmed uses captured pending (never reads null ctx post-IDLE)
// FIX 2: nested needs_confirmation/needs_input from a resume re-arms the waiter (no deadlock)

import { describe, it, expect, vi } from "vitest";
import { createPendingController } from "../../src/app/pending-controller.js";
import type { PendingControllerDeps } from "../../src/app/pending-controller.js";
import type { Job, Pending } from "../../src/core/types.js";
import type { FsmContext } from "../../src/core/fsm.js";
import type { AnswerClass } from "../../src/core/keywords.js";
import type { RunOutcome } from "../../src/adapters/claude/runner.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    chatId: 123,
    fileId: "file-abc",
    transcript: "deploy the app",
    repo: "myrepo",
    sessionName: "default",
    enqueuedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeConfirmPending(overrides: Partial<Pending> = {}): Pending {
  return {
    type: "confirm",
    jobId: "job-1",
    repo: "myrepo",
    sessionName: "default",
    prompt: "¿Confirmás git push origin main?",
    confirmedAction: "git push origin main",
    resumeSessionId: "sess-confirm-1",
    allowlist: ["Bash(git push*)"],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeInputPending(overrides: Partial<Pending> = {}): Pending {
  return {
    type: "input",
    jobId: "job-1",
    repo: "myrepo",
    sessionName: "default",
    prompt: "¿Cuál es la estrategia?",
    claudeQuestion: "¿Cuál es la estrategia?",
    resumeSessionId: "sess-input-1",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeIdleFsmCtx(): FsmContext {
  return { state: "IDLE", pending: null };
}

interface TestDepsOptions {
  runnerOutcomes?: RunOutcome[];
  waitForAnswerResponses?: AnswerClass[];
  waitForInputAnswerResponses?: Array<string | null>;
}

function makeDeps(options: TestDepsOptions = {}): PendingControllerDeps & {
  fsmCtxRef: { current: FsmContext };
  runnerRunMock: ReturnType<typeof vi.fn>;
  waitForAnswerMock: ReturnType<typeof vi.fn>;
  waitForInputAnswerMock: ReturnType<typeof vi.fn>;
} {
  const fsmCtxRef: { current: FsmContext } = { current: makeIdleFsmCtx() };

  const runnerOutcomes = options.runnerOutcomes ?? [
    { kind: "success" as const, result: "<voice_summary>done</voice_summary>", sessionId: "s1" },
  ];
  let runnerCallIdx = 0;
  const runnerRunMock = vi.fn(async () => {
    const outcome = runnerOutcomes[runnerCallIdx] ?? runnerOutcomes[runnerOutcomes.length - 1]!;
    runnerCallIdx++;
    return outcome;
  });

  const answerResponses = options.waitForAnswerResponses ?? ["affirm" as AnswerClass];
  let answerIdx = 0;
  const waitForAnswerMock = vi.fn(async (_job: Job): Promise<AnswerClass> => {
    const ans = answerResponses[answerIdx] ?? answerResponses[answerResponses.length - 1]!;
    answerIdx++;
    return ans;
  });

  const inputAnswerResponses = options.waitForInputAnswerResponses ?? ["my answer"];
  let inputIdx = 0;
  const waitForInputAnswerMock = vi.fn(async (_job: Job): Promise<string | null> => {
    const ans = inputAnswerResponses[inputIdx] ?? inputAnswerResponses[inputAnswerResponses.length - 1]!;
    inputIdx++;
    return ans;
  });

  const deps: PendingControllerDeps & {
    fsmCtxRef: { current: FsmContext };
    runnerRunMock: ReturnType<typeof vi.fn>;
    waitForAnswerMock: ReturnType<typeof vi.fn>;
    waitForInputAnswerMock: ReturnType<typeof vi.fn>;
  } = {
    cfg: {
      botToken: "test-token",
      authorizedChatId: 123,
      heartbeatMs: 180000,
      whisperBin: "whisper-cli",
      whisperModel: "/tmp/model.bin",
      ffmpegBin: "ffmpeg",
      sayVoice: "Paulina",
      disallowedTools: [],
      repos: { myrepo: "/Users/user/myrepo" },
      statePath: "/tmp/state.json",
      logPath: "/tmp/Magrobot.log",
      claudeBin: "claude",
    },
    stt: { transcribe: vi.fn(async () => "transcript") },
    tts: {
      synthesize: vi.fn(async (_text: string) => "/tmp/tts-output.ogg"),
    },
    transport: {
      sendText: vi.fn(async () => undefined),
      sendVoice: vi.fn(async () => undefined),
      sendGateButtons: vi.fn(async () => undefined),
      sendHeartbeat: vi.fn(async () => undefined),
      downloadVoice: vi.fn(async () => "/tmp/voice.oga"),
    },
    runner: { run: runnerRunMock, cancel: vi.fn() },
    store: {
      load: vi.fn(async () => ({
        version: 1,
        activeRepo: "myrepo",
        repos: { myrepo: { path: "/Users/user/myrepo", sessions: { default: { sessionId: null, startedAt: null } } } },
        queue: [],
        pending: null,
        mode: "text" as const,
      })),
      update: vi.fn(async () => undefined),
      save: vi.fn(async () => undefined),
    },
    getFsmCtx: () => fsmCtxRef.current,
    onFsmCtxChange: (ctx) => { fsmCtxRef.current = ctx; },
    waitForAnswer: waitForAnswerMock,
    waitForInputAnswer: waitForInputAnswerMock,
    fsmCtxRef,
    runnerRunMock,
    waitForAnswerMock,
    waitForInputAnswerMock,
  };

  return deps;
}

// ---------------------------------------------------------------------------
// FIX 1 + FIX 2: resumeConfirmed success path
// ---------------------------------------------------------------------------

describe("resumeConfirmed — success path", () => {
  it("runs runner.run with correct session and action, sends voice reply", async () => {
    const deps = makeDeps();
    const controller = createPendingController(deps);
    const job = makeJob();
    const pending = makeConfirmPending();

    await controller.resumeConfirmed(job, pending);

    expect(deps.runnerRunMock).toHaveBeenCalledTimes(1);
    const runOpts = (deps.runnerRunMock as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      resumeSessionId: string;
      confirmedAction: string;
      cwd: string;
    };
    expect(runOpts.resumeSessionId).toBe("sess-confirm-1");
    expect(runOpts.confirmedAction).toBe("git push origin main");
    expect(runOpts.cwd).toBe("/Users/user/myrepo");
    // Voice reply was sent
    expect((deps.transport.sendVoice as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it("falls back to job.repo when pending.repo is empty (REGRESSION-4)", async () => {
    const deps = makeDeps();
    const controller = createPendingController(deps);
    const job = makeJob({ repo: "myrepo" });
    // repo = "" simulates the FSM `pending?.repo ?? ""` fallback from IDLE
    const pending = makeConfirmPending({ repo: "" });

    await controller.resumeConfirmed(job, pending);

    expect(deps.runnerRunMock).toHaveBeenCalledTimes(1);
    const runOpts = (deps.runnerRunMock as ReturnType<typeof vi.fn>).mock.calls[0][0] as { cwd: string };
    // Must resolve using job.repo fallback, NOT pending.repo ("")
    expect(runOpts.cwd).toBe("/Users/user/myrepo");
  });
});

// ---------------------------------------------------------------------------
// FIX 2: nested needs_confirmation from resumeConfirmed → re-arms CONFIRM waiter → loops
// ---------------------------------------------------------------------------

describe("FIX 2 — resumeConfirmed: nested needs_confirmation → re-arms waiter, loops", () => {
  it("first runner call emits needs_confirmation → CONFIRM waiter armed → affirm → second runner call runs", async () => {
    const deps = makeDeps({
      // First run: nested needs_confirmation; second run: success
      runnerOutcomes: [
        {
          kind: "needs_confirmation" as const,
          sessionId: "sess-nested",
          action: "git push --force",
        },
        {
          kind: "success" as const,
          result: "<voice_summary>acción confirmada</voice_summary>",
          sessionId: "sess-nested",
        },
      ],
      // First waitForAnswer call: affirm (confirm the nested action)
      waitForAnswerResponses: ["affirm"],
    });

    const controller = createPendingController(deps);
    const job = makeJob();
    const pending = makeConfirmPending();

    await controller.resumeConfirmed(job, pending);

    // runner.run called twice: first returns needs_confirmation, second returns success
    expect(deps.runnerRunMock).toHaveBeenCalledTimes(2);
    // waitForAnswer was called once (for the nested CONFIRM)
    expect(deps.waitForAnswerMock).toHaveBeenCalledTimes(1);
    // Two voice notes: the relayed nested confirmation question + the final success summary
    expect((deps.transport.sendVoice as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
  });

  it("nested CONFIRM answered with negate → aborts without second runner call", async () => {
    const deps = makeDeps({
      runnerOutcomes: [
        {
          kind: "needs_confirmation" as const,
          sessionId: "sess-nested",
          action: "git push --force",
        },
      ],
      waitForAnswerResponses: ["negate"],
    });

    const controller = createPendingController(deps);
    const job = makeJob();
    const pending = makeConfirmPending();

    await controller.resumeConfirmed(job, pending);

    // Only one runner.run call; negate aborts, no second run
    expect(deps.runnerRunMock).toHaveBeenCalledTimes(1);
    expect(deps.waitForAnswerMock).toHaveBeenCalledTimes(1);
    // One voice note: the relayed nested confirmation question (the abort itself uses text)
    expect((deps.transport.sendVoice as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// FIX 2: nested needs_input from resumeConfirmed → re-arms INPUT waiter → continues
// ---------------------------------------------------------------------------

describe("FIX 2 — resumeConfirmed: nested needs_input → re-arms INPUT waiter, delegates to resumeWithAnswer", () => {
  it("nested needs_input → user answers → second runner run → success", async () => {
    const deps = makeDeps({
      runnerOutcomes: [
        {
          kind: "needs_input" as const,
          sessionId: "sess-input-nested",
          question: "¿Cuál es el nombre del branch?",
        },
        {
          kind: "success" as const,
          result: "<voice_summary>listo</voice_summary>",
          sessionId: "sess-input-nested",
        },
      ],
      waitForInputAnswerResponses: ["feature-x"],
    });

    const controller = createPendingController(deps);
    const job = makeJob();
    const pending = makeConfirmPending();

    await controller.resumeConfirmed(job, pending);

    // runner.run called twice (first needs_input, second success via resumeWithAnswer)
    expect(deps.runnerRunMock).toHaveBeenCalledTimes(2);
    expect(deps.waitForInputAnswerMock).toHaveBeenCalledTimes(1);
    // Two voice notes: the relayed nested input question + the final success summary
    expect((deps.transport.sendVoice as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// FIX 2: nested needs_confirmation from resumeWithAnswer → re-arms CONFIRM waiter
// ---------------------------------------------------------------------------

describe("FIX 2 — resumeWithAnswer: nested needs_confirmation → re-arms CONFIRM waiter", () => {
  it("first runner call emits needs_confirmation → CONFIRM waiter armed → affirm → resumeConfirmed runs", async () => {
    const deps = makeDeps({
      runnerOutcomes: [
        {
          kind: "needs_confirmation" as const,
          sessionId: "sess-conf-from-input",
          action: "git push",
        },
        {
          kind: "success" as const,
          result: "<voice_summary>empujado</voice_summary>",
          sessionId: "sess-conf-from-input",
        },
      ],
      waitForAnswerResponses: ["affirm"],
    });

    const controller = createPendingController(deps);
    const job = makeJob();
    const pending = makeInputPending();

    await controller.resumeWithAnswer(job, pending, "feature-x");

    // runner.run called twice: needs_confirmation then success (via resumeConfirmed loop)
    expect(deps.runnerRunMock).toHaveBeenCalledTimes(2);
    expect(deps.waitForAnswerMock).toHaveBeenCalledTimes(1);
    // Two voice notes: the relayed nested confirmation question + the final success summary
    expect((deps.transport.sendVoice as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
  });

  it("nested CONFIRM negate → aborts, no further runner call", async () => {
    const deps = makeDeps({
      runnerOutcomes: [
        {
          kind: "needs_confirmation" as const,
          sessionId: "sess-conf-negate",
          action: "git push",
        },
      ],
      waitForAnswerResponses: ["negate"],
    });

    const controller = createPendingController(deps);
    const job = makeJob();
    const pending = makeInputPending();

    await controller.resumeWithAnswer(job, pending, "feature-x");

    expect(deps.runnerRunMock).toHaveBeenCalledTimes(1);
    expect(deps.waitForAnswerMock).toHaveBeenCalledTimes(1);
    // One voice note: the relayed nested confirmation question (the abort itself uses text)
    expect((deps.transport.sendVoice as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// FIX 2: nested needs_input from resumeWithAnswer → re-arms INPUT waiter, loops
// ---------------------------------------------------------------------------

describe("FIX 2 — resumeWithAnswer: nested needs_input → re-arms INPUT waiter, loops", () => {
  it("first run: needs_input, second run: success → two runner calls, one input wait", async () => {
    const deps = makeDeps({
      runnerOutcomes: [
        {
          kind: "needs_input" as const,
          sessionId: "sess-nested-input",
          question: "¿Qué estrategia?",
        },
        {
          kind: "success" as const,
          result: "<voice_summary>hecho</voice_summary>",
          sessionId: "sess-nested-input",
        },
      ],
      waitForInputAnswerResponses: ["stacked-to-main"],
    });

    const controller = createPendingController(deps);
    const job = makeJob();
    const pending = makeInputPending();

    await controller.resumeWithAnswer(job, pending, "initial answer");

    expect(deps.runnerRunMock).toHaveBeenCalledTimes(2);
    expect(deps.waitForInputAnswerMock).toHaveBeenCalledTimes(1);
    // Two voice notes: the relayed nested input question + the final success summary
    expect((deps.transport.sendVoice as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
  });

  it("user cancels nested input → reports error, FSM returns to IDLE", async () => {
    const deps = makeDeps({
      runnerOutcomes: [
        {
          kind: "needs_input" as const,
          sessionId: "sess-nested-cancel",
          question: "¿Qué estrategia?",
        },
      ],
      waitForInputAnswerResponses: [null],  // null = user cancelled
    });

    const controller = createPendingController(deps);
    const job = makeJob();
    const pending = makeInputPending();

    await controller.resumeWithAnswer(job, pending, "initial answer");

    // runner called once (got needs_input), then user cancelled → no second run
    expect(deps.runnerRunMock).toHaveBeenCalledTimes(1);
    expect(deps.waitForInputAnswerMock).toHaveBeenCalledTimes(1);
    // FSM was reset to IDLE
    expect(deps.fsmCtxRef.current.state).toBe("IDLE");
    expect(deps.fsmCtxRef.current.pending).toBeNull();
  });
});
