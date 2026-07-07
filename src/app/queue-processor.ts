// FIFO queue processor — S1: IDLE→GATE flow, RECOVERY check, error handling
// Design §1.3, §14 (queue-processor section)

import type { Job } from "../core/types.js";
import type { FsmContext } from "../core/fsm.js";
import { transition } from "../core/fsm.js";
import type { PendingController } from "./pending-controller.js";
import type { ClaudeRunner } from "../adapters/claude/runner.js";
import type { Stt } from "../adapters/stt/transcribe.js";
import type { StateStore } from "../adapters/persistence/fs-store.js";
import { log, logError } from "./logger.js";

export interface QueueProcessor {
  enqueue(job: Job): void;
  clear(): void;
  advance(): Promise<void>;
  status(): { current: Job | null; queued: Job[]; runtimeMs: number | null };
  cancelCurrent(): void;
}

export interface QueueProcessorDeps {
  getFsmCtx: () => FsmContext;
  onFsmCtxChange: (ctx: FsmContext) => void;
  pendingController: PendingController;
  runner: ClaudeRunner;
  stt: Stt;
  store: StateStore;
  /** Called after enqueue or queue mutation to persist current queue snapshot (REQ-PERSIST-1). */
  persistQueue: (jobs: Job[]) => Promise<void>;
}

export function createQueueProcessor(deps: QueueProcessorDeps): QueueProcessor {
  const queue: Job[] = [];
  let current: Job | null = null;
  let startedAt: number | null = null;
  let running = false;

  const { runner } = deps;

  return {
    enqueue(job: Job): void {
      queue.push(job);
      log(`[queue] Enqueued job ${job.id} for repo "${job.repo}"`);
      // Persist queue immediately so a crash does not lose the enqueued job (REQ-PERSIST-1)
      deps.persistQueue([...queue]).catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        logError("[queue] Failed to persist queue after enqueue", detail);
      });
    },

    clear(): void {
      const dropped = queue.splice(0);
      log(`[queue] In-memory queue cleared (${dropped.length} jobs dropped)`);
      deps.persistQueue([]).catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        logError("[queue] Failed to persist queue after clear", detail);
      });
    },

    async advance(): Promise<void> {
      // No-op if not IDLE or already running
      if (deps.getFsmCtx().state !== "IDLE" || running || queue.length === 0) {
        return;
      }

      running = true;
      const job = queue.shift()!;
      current = job;
      startedAt = Date.now();

      log(`[queue] Starting job ${job.id} for repo "${job.repo}"`);

      try {
        // Step 1: transcribe the voice note — skip if transcript was already set
        // (e.g. by the ambiguous-gate path in bot.ts, which classifies then re-enqueues)
        let transcription: string | null;
        if (job.transcript !== null) {
          // Pre-transcribed: use existing transcript directly; do NOT re-download or re-STT
          log(`[queue] Job ${job.id} has pre-set transcript — skipping download+STT`);
          transcription = job.transcript;
        } else {
          try {
            // The STT adapter does not have access here directly — it's injected via pending-controller
            // We use the pending controller to run the STT + FSM gate flow
            transcription = await deps.pendingController.runTranscription(job);
          } catch (err: unknown) {
            const detail = err instanceof Error ? err.message : String(err);
            logError(`[queue] Transcription failed for job ${job.id}`, detail);
            await deps.pendingController.reportError(job, "No pude transcribir el audio.", detail);
            current = null;
            startedAt = null;
            running = false;
            // Transition FSM back to IDLE on error
            deps.onFsmCtxChange({ state: "IDLE", pending: null });
            await this.advance();
            return;
          }

          if (!transcription) {
            // Empty transcription
            log(`[queue] Empty transcription for job ${job.id}`);
            await deps.pendingController.reportError(
              job,
              "No entendí el audio.",
              "Empty transcription returned by STT"
            );
            current = null;
            startedAt = null;
            running = false;
            deps.onFsmCtxChange({ state: "IDLE", pending: null });
            await this.advance();
            return;
          }
        }

        // Step 2: FSM transcription_ready → enter GATE; store transcript on job
        job.transcript = transcription;
        const gateResult = transition(deps.getFsmCtx(), {
          kind: "transcription_ready",
          jobId: job.id,
          transcript: transcription,
        });
        deps.onFsmCtxChange(gateResult.next);

        // Step 3: run pending-controller to present gate and await answer
        const gateOutcome = await deps.pendingController.runGate(
          job,
          transcription,
          gateResult.effects
        );

        if (gateOutcome === "discard") {
          log(`[queue] Job ${job.id} discarded at gate`);
          const dropResult = transition(deps.getFsmCtx(), {
            kind: "answer",
            classified: "negate",
          });
          deps.onFsmCtxChange(dropResult.next);
          await deps.pendingController.executeEffects(dropResult.effects);
          // Persist queue after discard so the dropped job is removed from disk (REQ-PERSIST-1)
          await deps.persistQueue([...queue]).catch((err: unknown) => {
            const detail = err instanceof Error ? err.message : String(err);
            logError("[queue] Failed to persist queue after job discard", detail);
          });
          current = null;
          startedAt = null;
          running = false;
          await this.advance();
          return;
        }

        // Step 4: affirmed — transition to IDLE and run claude
        const affirmedResult = transition(deps.getFsmCtx(), {
          kind: "answer",
          classified: "affirm",
        });
        deps.onFsmCtxChange(affirmedResult.next);
        await deps.pendingController.executeEffects(affirmedResult.effects);

        // Step 5: execute the task via claude runner (handled by pending controller)
        await deps.pendingController.runClaudeTask(job);

      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        logError(`[queue] Unhandled error in job ${job.id}`, detail);
        await deps.pendingController.reportError(job, "Error procesando la tarea.", detail);
        deps.onFsmCtxChange({ state: "IDLE", pending: null });
      } finally {
        current = null;
        startedAt = null;
        running = false;
        // Persist queue after every job completion/drop (REQ-PERSIST-1)
        deps.persistQueue([...queue]).catch((err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err);
          logError("[queue] Failed to persist queue after job completion", detail);
        });
      }

      // Continue with next job if any
      setImmediate(() => {
        this.advance().catch((err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err);
          logError("[queue] Error in advance()", detail);
        });
      });
    },

    status() {
      return {
        current,
        queued: [...queue],
        runtimeMs: startedAt ? Date.now() - startedAt : null,
      };
    },

    cancelCurrent(): void {
      if (current) {
        log(`[queue] Cancelling current job ${current.id}`);
        runner.cancel();
      }
    },
  };
}
