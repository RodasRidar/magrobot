// Unit tests for queue-processor fixes
// Fix A: pre-set transcript skips download+STT
// Fix B: enqueue persists; restart flow enqueues restored jobs; negate clears both memory and disk

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createQueueProcessor } from "../../src/app/queue-processor.js";
import type { QueueProcessorDeps } from "../../src/app/queue-processor.js";
import type { Job } from "../../src/core/types.js";
import type { FsmContext } from "../../src/core/fsm.js";
import { NeedsInputError, DirtyRepoError, NeedsConfirmationError } from "../../src/app/pending-controller.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    chatId: 123,
    fileId: "file-abc",
    transcript: null,
    repo: "myrepo",
    sessionName: "default",
    enqueuedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeIdleFsmCtx(): FsmContext {
  return { state: "IDLE", pending: null };
}

function makeDeps(overrides: Partial<QueueProcessorDeps> = {}): QueueProcessorDeps & {
  persistedJobs: Job[][];
  runTranscriptionCalled: boolean;
} {
  let fsmCtx = makeIdleFsmCtx();
  const persistedJobs: Job[][] = [];
  let runTranscriptionCalled = false;

  const deps: QueueProcessorDeps & {
    persistedJobs: Job[][];
    runTranscriptionCalled: boolean;
  } = {
    getFsmCtx: () => fsmCtx,
    onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
    pendingController: {
      runTranscription: vi.fn(async (_job: Job) => {
        runTranscriptionCalled = true;
        return "transcribed text";
      }),
      runGate: vi.fn(async () => "affirm" as const),
      executeEffects: vi.fn(async () => undefined),
      runClaudeTask: vi.fn(async () => undefined),
      runInputGate: vi.fn(async () => "my answer"),
      resumeConfirmed: vi.fn(async () => undefined),
      resumeWithAnswer: vi.fn(async () => undefined),
      reportError: vi.fn(async () => undefined),
    },
    runner: {
      run: vi.fn(async () => ({ kind: "success" as const, result: "", sessionId: "s1" })),
      cancel: vi.fn(),
    },
    stt: {
      transcribe: vi.fn(async () => "stt text"),
    },
    store: {
      load: vi.fn(async () => ({
        version: 1,
        activeRepo: "",
        repos: {},
        queue: [],
        pending: null,
        mode: "text" as const,
      })),
      save: vi.fn(async () => undefined),
    },
    persistQueue: vi.fn(async (jobs: Job[]) => {
      persistedJobs.push([...jobs]);
    }),
    persistedJobs,
    get runTranscriptionCalled() { return runTranscriptionCalled; },
    ...overrides,
  };

  return deps;
}

// ---------------------------------------------------------------------------
// Fix A: pre-set transcript skips runTranscription
// ---------------------------------------------------------------------------

describe("Fix A — pre-set transcript skips download+STT", () => {
  it("job with transcript=null calls runTranscription", async () => {
    const deps = makeDeps();
    const processor = createQueueProcessor(deps);

    processor.enqueue(makeJob({ transcript: null }));
    await processor.advance();

    expect(deps.pendingController.runTranscription).toHaveBeenCalledTimes(1);
  });

  it("job with pre-set transcript does NOT call runTranscription", async () => {
    const deps = makeDeps();
    const processor = createQueueProcessor(deps);

    processor.enqueue(makeJob({ transcript: "already transcribed" }));
    await processor.advance();

    expect(deps.pendingController.runTranscription).not.toHaveBeenCalled();
  });

  it("job with pre-set transcript still goes to gate with the existing text", async () => {
    const deps = makeDeps();
    const processor = createQueueProcessor(deps);
    const job = makeJob({ transcript: "do the thing" });

    processor.enqueue(job);
    await processor.advance();

    expect(deps.pendingController.runGate).toHaveBeenCalled();
    const [calledJob, transcript] = (deps.pendingController.runGate as ReturnType<typeof vi.fn>).mock.calls[0] as [Job, string, unknown[]];
    expect(transcript).toBe("do the thing");
    expect(calledJob.id).toBe(job.id);
  });
});

// ---------------------------------------------------------------------------
// Fix B: enqueue persists queue to disk
// ---------------------------------------------------------------------------

describe("Fix B — enqueue persists queue snapshot", () => {
  it("enqueue calls persistQueue with the new job", () => {
    const deps = makeDeps();
    const processor = createQueueProcessor(deps);
    const job = makeJob();

    processor.enqueue(job);

    expect(deps.persistQueue).toHaveBeenCalledTimes(1);
    const firstCall = (deps.persistQueue as ReturnType<typeof vi.fn>).mock.calls[0][0] as Job[];
    expect(firstCall).toHaveLength(1);
    expect(firstCall[0].id).toBe(job.id);
  });

  it("enqueueing two jobs persists both snapshots incrementally", () => {
    const deps = makeDeps();
    const processor = createQueueProcessor(deps);

    processor.enqueue(makeJob({ id: "j1" }));
    processor.enqueue(makeJob({ id: "j2" }));

    expect(deps.persistQueue).toHaveBeenCalledTimes(2);
    const secondCall = (deps.persistQueue as ReturnType<typeof vi.fn>).mock.calls[1][0] as Job[];
    expect(secondCall).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Fix B: clear() wipes in-memory queue and persists empty list
// ---------------------------------------------------------------------------

describe("Fix B — clear() wipes memory and disk", () => {
  it("clear() removes all jobs from the in-memory queue", () => {
    const deps = makeDeps();
    const processor = createQueueProcessor(deps);

    processor.enqueue(makeJob({ id: "j1" }));
    processor.enqueue(makeJob({ id: "j2" }));
    processor.clear();

    expect(processor.status().queued).toHaveLength(0);
  });

  it("clear() calls persistQueue with an empty array", async () => {
    const deps = makeDeps();
    const processor = createQueueProcessor(deps);

    processor.enqueue(makeJob({ id: "j1" }));

    // Flush the enqueue persist call first
    await vi.runAllTimersAsync?.().catch(() => undefined);
    vi.clearAllMocks();

    processor.clear();

    // The clear() fires persistQueue([])
    expect(deps.persistQueue).toHaveBeenCalledWith([]);
  });
});

// ---------------------------------------------------------------------------
// Fix B: restart-style flow — jobs from initialState are restored and run after AFFIRM
// ---------------------------------------------------------------------------

describe("Fix B — restart flow (restored jobs run after affirm, cleared after negate)", () => {
  it("jobs enqueued before RECOVERY are held until advance() is called", () => {
    // Simulate: FSM starts in RECOVERY so advance() is a no-op
    let fsmCtx: FsmContext = { state: "RECOVERY", pending: null };
    const deps = makeDeps({
      getFsmCtx: () => fsmCtx,
      onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
    });
    const processor = createQueueProcessor(deps);

    // Restore jobs (as main.ts would do on startup)
    processor.enqueue(makeJob({ id: "restored-1" }));
    processor.enqueue(makeJob({ id: "restored-2" }));

    // advance() is no-op in RECOVERY
    void processor.advance();

    expect(deps.pendingController.runTranscription).not.toHaveBeenCalled();
    expect(processor.status().queued).toHaveLength(2);
  });

  it("jobs run after FSM transitions to IDLE (simulates AFFIRM path)", async () => {
    let fsmCtx: FsmContext = { state: "RECOVERY", pending: null };
    const deps = makeDeps({
      getFsmCtx: () => fsmCtx,
      onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
    });
    const processor = createQueueProcessor(deps);
    processor.enqueue(makeJob({ id: "restored-1", transcript: "do thing" }));

    // Simulate recovery AFFIRM: FSM → IDLE then advance()
    fsmCtx = { state: "IDLE", pending: null };
    await processor.advance();

    expect(deps.pendingController.runGate).toHaveBeenCalledTimes(1);
  });

  it("clear() after negate leaves in-memory queue empty", () => {
    const deps = makeDeps();
    const processor = createQueueProcessor(deps);

    processor.enqueue(makeJob({ id: "j1" }));
    processor.enqueue(makeJob({ id: "j2" }));

    // Simulate recovery NEGATE: onClearQueue callback calls queue.clear()
    processor.clear();

    expect(processor.status().queued).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// CRITICAL-1: INPUT_PENDING blocks the queue (no second runner.run while waiting)
// ---------------------------------------------------------------------------

describe("CRITICAL-1 — INPUT_PENDING blocks queue (one process invariant)", () => {
  it("while runInputGate is awaited, a second enqueued job does NOT start advance()", async () => {
    let fsmCtx: FsmContext = makeIdleFsmCtx();

    // runInputGate resolves only when we release it
    let releaseInputGate: ((answer: string) => void) = () => undefined;
    const inputGatePromise = new Promise<string>((resolve) => { releaseInputGate = resolve; });

    let runClaudeTaskCallCount = 0;
    // First runClaudeTask throws NeedsInputError (simulates claude asking a question)
    const runClaudeTask = vi.fn()
      .mockImplementationOnce(async () => {
        runClaudeTaskCallCount++;
        throw new NeedsInputError("Which strategy?", "sess-1");
      })
      .mockImplementation(async () => {
        runClaudeTaskCallCount++;
      });

    const resumeWithAnswer = vi.fn(async () => undefined);
    const runInputGate = vi.fn(async () => inputGatePromise);

    const deps = makeDeps({
      getFsmCtx: () => fsmCtx,
      onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
      pendingController: {
        runTranscription: vi.fn(async () => "do the thing"),
        runGate: vi.fn(async () => "affirm" as const),
        executeEffects: vi.fn(async () => undefined),
        runClaudeTask,
        runInputGate,
        resumeConfirmed: vi.fn(async () => undefined),
        resumeWithAnswer,
        reportError: vi.fn(async () => undefined),
      },
    });

    const processor = createQueueProcessor(deps);

    // Enqueue job 1 and start advancing
    processor.enqueue(makeJob({ id: "job-1", transcript: "do the thing" }));
    const advancePromise = processor.advance();

    // Let the event loop run until runInputGate is awaited (job 1 is in INPUT_PENDING)
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Enqueue job 2 while INPUT_PENDING is active
    processor.enqueue(makeJob({ id: "job-2", transcript: "another task" }));

    // Call advance() for job 2 — it must be a no-op because FSM is in INPUT state (not IDLE)
    // and running=true (job 1 is still executing inside the queue-processor lifecycle)
    await processor.advance(); // should not start job 2

    // job 2's runClaudeTask should NOT have been called yet
    expect(runClaudeTask).toHaveBeenCalledTimes(1); // only job 1's call

    // Now release the INPUT gate so job 1 can complete
    releaseInputGate("stacked-to-main");
    await advancePromise;

    // After job 1 finishes, resumeWithAnswer should have been called with the answer
    expect(resumeWithAnswer).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "stacked-to-main"
    );
  });
});

// ---------------------------------------------------------------------------
// CRITICAL-4: dirty-repo AFFIRM skips re-check (skipDirtyCheck=true)
// ---------------------------------------------------------------------------

describe("CRITICAL-4 — dirty-repo AFFIRM skips dirty check", () => {
  it("dirty affirm calls runClaudeTask with skipDirtyCheck=true (not re-throwing DirtyRepoError)", async () => {
    let fsmCtx: FsmContext = makeIdleFsmCtx();

    // First runClaudeTask throws DirtyRepoError (no skipDirtyCheck)
    // Second runClaudeTask succeeds (skipDirtyCheck=true)
    const runClaudeTask = vi.fn()
      .mockImplementationOnce(async (_job: Job, skipDirtyCheck?: boolean) => {
        if (!skipDirtyCheck) throw new DirtyRepoError("job-1");
      })
      .mockResolvedValue(undefined);

    const deps = makeDeps({
      getFsmCtx: () => fsmCtx,
      onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
      pendingController: {
        runTranscription: vi.fn(async () => "do the thing"),
        runGate: vi.fn()
          // First call: GATE gate → affirm (proceed to runClaudeTask)
          .mockResolvedValueOnce("affirm" as const)
          // Second call: DIRTY_REPO gate → affirm ("proceed anyway")
          .mockResolvedValueOnce("affirm" as const),
        executeEffects: vi.fn(async () => undefined),
        runClaudeTask,
        runInputGate: vi.fn(async () => "answer"),
        resumeConfirmed: vi.fn(async () => undefined),
        resumeWithAnswer: vi.fn(async () => undefined),
        reportError: vi.fn(async () => undefined),
      },
    });

    const processor = createQueueProcessor(deps);
    processor.enqueue(makeJob({ id: "job-1", transcript: "do the thing" }));
    await processor.advance();

    // runClaudeTask called twice: once without skip (throws), once with skipDirtyCheck=true
    expect(runClaudeTask).toHaveBeenCalledTimes(2);
    const secondCall = (runClaudeTask as ReturnType<typeof vi.fn>).mock.calls[1] as [Job, boolean?];
    expect(secondCall[1]).toBe(true); // skipDirtyCheck=true
  });
});

// ---------------------------------------------------------------------------
// WARNING-E: errors during catch arms persist IDLE to disk
// ---------------------------------------------------------------------------

describe("WARNING-E — error in catch arm persists IDLE state", () => {
  it("unhandled error calls executeEffects with PersistState to sync disk to IDLE", async () => {
    let fsmCtx: FsmContext = makeIdleFsmCtx();

    const executeEffects = vi.fn(async () => undefined);

    const deps = makeDeps({
      getFsmCtx: () => fsmCtx,
      onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
      pendingController: {
        runTranscription: vi.fn(async () => "do the thing"),
        runGate: vi.fn(async () => "affirm" as const),
        executeEffects,
        runClaudeTask: vi.fn(async () => {
          throw new Error("unexpected failure");
        }),
        runInputGate: vi.fn(async () => "answer"),
        resumeConfirmed: vi.fn(async () => undefined),
        resumeWithAnswer: vi.fn(async () => undefined),
        reportError: vi.fn(async () => undefined),
      },
    });

    const processor = createQueueProcessor(deps);
    processor.enqueue(makeJob({ id: "job-err", transcript: "do it" }));
    await processor.advance();

    // After the error, executeEffects should have been called with [PersistState]
    const persistStateCalls = (executeEffects as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call: unknown[]) => {
        const effects = call[0] as Array<{ effect: string }>;
        return Array.isArray(effects) && effects.some((e) => e.effect === "PersistState");
      }
    );
    expect(persistStateCalls.length).toBeGreaterThan(0);

    // FSM must be in IDLE after the error
    expect(fsmCtx.state).toBe("IDLE");
    expect(fsmCtx.pending).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// FIX 1: CONFIRM affirm calls resumeConfirmed with a non-null pending (primary path)
// ---------------------------------------------------------------------------

describe("FIX 1 — CONFIRM affirm invokes resumeConfirmed with captured pending (primary path)", () => {
  it("resumeConfirmed is called with non-null pending when CONFIRM is affirmed", async () => {
    let fsmCtx: FsmContext = makeIdleFsmCtx();

    const resumeConfirmed = vi.fn(async () => undefined);

    // runClaudeTask throws NeedsConfirmationError to enter CONFIRM flow
    const runClaudeTask = vi.fn(async () => {
      throw new NeedsConfirmationError("git push origin main", "sess-confirm-1");
    });

    const deps = makeDeps({
      getFsmCtx: () => fsmCtx,
      onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
      pendingController: {
        runTranscription: vi.fn(async () => "deploy the app"),
        // GATE → affirm (run claude); CONFIRM → affirm
        runGate: vi.fn()
          .mockResolvedValueOnce("affirm" as const)
          .mockResolvedValueOnce("affirm" as const),
        executeEffects: vi.fn(async () => undefined),
        runClaudeTask,
        runInputGate: vi.fn(async () => null),
        resumeConfirmed,
        resumeWithAnswer: vi.fn(async () => undefined),
        reportError: vi.fn(async () => undefined),
      },
    });

    const processor = createQueueProcessor(deps);
    processor.enqueue(makeJob({ id: "job-confirm", transcript: "deploy the app", repo: "myrepo" }));
    await processor.advance();

    // resumeConfirmed must have been called with a non-null pending
    expect(resumeConfirmed).toHaveBeenCalledTimes(1);
    const [calledJob, calledPending] = (resumeConfirmed as ReturnType<typeof vi.fn>).mock.calls[0] as [Job, import("../../src/core/types.js").Pending];
    expect(calledJob.id).toBe("job-confirm");
    expect(calledPending).not.toBeNull();
    expect(calledPending.confirmedAction).toBe("git push origin main");
    expect(calledPending.resumeSessionId).toBe("sess-confirm-1");
    // REGRESSION-4: repo must resolve to job.repo ("myrepo"), not ""
    expect(calledPending.repo).toBe("myrepo");
  });
});

// ---------------------------------------------------------------------------
// FIX 1: CONFIRM affirm calls resumeConfirmed with non-null pending (dirty-repo→CONFIRM inner path)
// ---------------------------------------------------------------------------

describe("FIX 1 — CONFIRM affirm invokes resumeConfirmed with captured pending (dirty-repo inner path)", () => {
  it("dirty-repo AFFIRM + nested CONFIRM AFFIRM calls resumeConfirmed with non-null pending", async () => {
    let fsmCtx: FsmContext = makeIdleFsmCtx();

    const resumeConfirmed = vi.fn(async () => undefined);

    // First call: no skipDirtyCheck → DirtyRepoError
    // Second call: skipDirtyCheck=true → NeedsConfirmationError
    const runClaudeTask = vi.fn()
      .mockImplementationOnce(async (_job: Job, skipDirtyCheck?: boolean) => {
        if (!skipDirtyCheck) throw new DirtyRepoError("job-dirty");
        throw new NeedsConfirmationError("git push", "sess-dirty-confirm");
      })
      .mockImplementation(async (_job: Job, skipDirtyCheck?: boolean) => {
        if (!skipDirtyCheck) throw new DirtyRepoError("job-dirty");
        throw new NeedsConfirmationError("git push", "sess-dirty-confirm");
      });

    const deps = makeDeps({
      getFsmCtx: () => fsmCtx,
      onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
      pendingController: {
        runTranscription: vi.fn(async () => "push the code"),
        runGate: vi.fn()
          .mockResolvedValueOnce("affirm" as const)   // GATE → affirm (run claude)
          .mockResolvedValueOnce("affirm" as const)   // DIRTY_REPO → affirm (proceed anyway)
          .mockResolvedValueOnce("affirm" as const),  // inner CONFIRM → affirm
        executeEffects: vi.fn(async () => undefined),
        runClaudeTask,
        runInputGate: vi.fn(async () => null),
        resumeConfirmed,
        resumeWithAnswer: vi.fn(async () => undefined),
        reportError: vi.fn(async () => undefined),
      },
    });

    const processor = createQueueProcessor(deps);
    processor.enqueue(makeJob({ id: "job-dirty", transcript: "push the code", repo: "myrepo" }));
    await processor.advance();

    expect(resumeConfirmed).toHaveBeenCalledTimes(1);
    const [, calledPending] = (resumeConfirmed as ReturnType<typeof vi.fn>).mock.calls[0] as [Job, import("../../src/core/types.js").Pending];
    expect(calledPending).not.toBeNull();
    expect(calledPending.confirmedAction).toBe("git push");
    expect(calledPending.resumeSessionId).toBe("sess-dirty-confirm");
    // REGRESSION-4: repo must be "myrepo", not ""
    expect(calledPending.repo).toBe("myrepo");
  });
});
