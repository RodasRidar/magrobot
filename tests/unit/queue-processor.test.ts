// Unit tests for queue-processor fixes
// Fix A: pre-set transcript skips download+STT
// Fix B: enqueue persists; restart flow enqueues restored jobs; negate clears both memory and disk

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createQueueProcessor } from "../../src/app/queue-processor.js";
import type { QueueProcessorDeps } from "../../src/app/queue-processor.js";
import type { Job } from "../../src/core/types.js";
import type { FsmContext } from "../../src/core/fsm.js";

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
