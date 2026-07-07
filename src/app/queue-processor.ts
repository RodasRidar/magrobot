// FIFO queue processor — S1 + S2: IDLE→GATE flow, RECOVERY check, DIRTY_REPO, CONFIRM, INPUT
// Design §1.3, §14 (queue-processor section)

import type { Job } from "../core/types.js";
import type { FsmContext } from "../core/fsm.js";
import { transition } from "../core/fsm.js";
import type { PendingController } from "./pending-controller.js";
import { DirtyRepoError, NeedsConfirmationError, NeedsInputError } from "./pending-controller.js";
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
        // Returns AnswerClass (affirm/negate/ambiguous/keyword) — S2-T0 unification
        const gateAnswer = await deps.pendingController.runGate(
          job,
          transcription,
          gateResult.effects
        );

        // Step 4: apply FSM transition with the full answer class
        const answerResult = transition(deps.getFsmCtx(), {
          kind: "answer",
          classified: gateAnswer,
        });
        deps.onFsmCtxChange(answerResult.next);
        await deps.pendingController.executeEffects(answerResult.effects);

        // If the answer was not affirm, the job is discarded/re-enqueued — stop here
        if (gateAnswer !== "affirm") {
          log(`[queue] Job ${job.id} gate answered: ${gateAnswer} — not running claude`);
          // Persist queue after discard/ambiguous so the dropped job is removed from disk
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

        // Step 5: affirmed — execute the task via claude runner (handled by pending controller)
        try {
          await deps.pendingController.runClaudeTask(job);
        } catch (err: unknown) {
          if (err instanceof DirtyRepoError) {
            // DIRTY_REPO flow: fire FSM event and block until answer (S2-T8)
            log(`[queue] Dirty repo detected for job ${job.id} — entering DIRTY_REPO_PENDING`);
            const dirtyResult = transition(deps.getFsmCtx(), {
              kind: "dirty_repo",
              jobId: job.id,
            });
            deps.onFsmCtxChange(dirtyResult.next);
            await deps.pendingController.executeEffects(dirtyResult.effects);

            // Wait for the user's dirty-repo answer
            const dirtyAnswer = await deps.pendingController.runGate(
              job,
              dirtyResult.next.pending?.prompt ?? "¿Continuamos con la tarea?",
              [] // effects already executed above
            );

            const dirtyAnswerResult = transition(deps.getFsmCtx(), {
              kind: "answer",
              classified: dirtyAnswer,
            });
            deps.onFsmCtxChange(dirtyAnswerResult.next);
            await deps.pendingController.executeEffects(dirtyAnswerResult.effects);

            if (dirtyAnswer === "affirm") {
              // Re-run skipping the dirty check — user explicitly confirmed "proceed anyway".
              // CRITICAL-4: route NeedsConfirmationError/NeedsInputError from this second run
              // the same way as from the primary run so they are NOT silently dropped.
              try {
                await deps.pendingController.runClaudeTask(job, true);
              } catch (innerErr: unknown) {
                if (innerErr instanceof NeedsConfirmationError) {
                  const confirmResult2 = transition(deps.getFsmCtx(), {
                    kind: "needs_confirmation",
                    jobId: job.id,
                    action: innerErr.action,
                    resumeSessionId: innerErr.sessionId,
                    taskTranscript: job.transcript ?? undefined,
                  });
                  deps.onFsmCtxChange(confirmResult2.next);
                  await deps.pendingController.executeEffects(confirmResult2.effects);
                  const confirmAnswer2 = await deps.pendingController.runGate(
                    job,
                    confirmResult2.next.pending?.prompt ?? `¿Confirmás ${innerErr.action}?`,
                    []
                  );
                  // FIX 1: capture pending BEFORE transitioning FSM to IDLE
                  const confirmPending2 = confirmResult2.next.pending!;
                  const confirmAnswerResult2 = transition(deps.getFsmCtx(), {
                    kind: "answer",
                    classified: confirmAnswer2,
                  });
                  deps.onFsmCtxChange(confirmAnswerResult2.next);
                  await deps.pendingController.executeEffects(
                    confirmAnswerResult2.effects.filter((fx) => fx.effect === "PersistState")
                  );
                  if (confirmAnswer2 === "affirm") {
                    // FIX 1: drive the resume directly with the captured pending (never reads null ctx)
                    // FIX 2: resumeConfirmed loops on nested confirm/input outcomes (no deadlock)
                    // REGRESSION-4: use job.repo directly; confirmPending2.repo may be "" when
                    // entered from IDLE (pending was null), but resumeConfirmed falls back to job.repo
                    await deps.pendingController.resumeConfirmed(job, {
                      ...confirmPending2,
                      repo: confirmPending2.repo || job.repo,
                    });
                  } else {
                    await deps.pendingController.executeEffects(
                      confirmAnswerResult2.effects.filter((fx) => fx.effect !== "PersistState")
                    );
                  }
                } else if (innerErr instanceof NeedsInputError) {
                  const inputResult2 = transition(deps.getFsmCtx(), {
                    kind: "needs_input",
                    jobId: job.id,
                    question: innerErr.question,
                    resumeSessionId: innerErr.sessionId,
                  });
                  deps.onFsmCtxChange(inputResult2.next);
                  const inputAnswer2 = await deps.pendingController.runInputGate(job, inputResult2.effects);
                  if (inputAnswer2 !== null) {
                    const inputAnswerResult2 = transition(deps.getFsmCtx(), {
                      kind: "answer",
                      classified: "affirm",
                    });
                    deps.onFsmCtxChange(inputAnswerResult2.next);
                    await deps.pendingController.executeEffects(
                      inputAnswerResult2.effects.filter((fx) => fx.effect === "PersistState")
                    );
                    await deps.pendingController.resumeWithAnswer(job, inputResult2.next.pending!, inputAnswer2);
                  } else {
                    await deps.pendingController.reportError(job, "Pregunta cancelada.", "User cancelled INPUT");
                    deps.onFsmCtxChange({ state: "IDLE", pending: null });
                    await deps.pendingController.executeEffects([{ effect: "PersistState" }]);
                  }
                } else {
                  throw innerErr;
                }
              }
            } else {
              log(`[queue] Job ${job.id} dropped due to dirty repo answer: ${dirtyAnswer}`);
              await deps.persistQueue([...queue]).catch(() => undefined);
              current = null;
              startedAt = null;
              running = false;
              await this.advance();
              return;
            }
          } else if (err instanceof NeedsConfirmationError) {
            // CONFIRM flow: fire FSM event → speak/button → wait for owner (S2-T8)
            log(`[queue] Job ${job.id} needs confirmation for: ${err.action}`);
            const confirmResult = transition(deps.getFsmCtx(), {
              kind: "needs_confirmation",
              jobId: job.id,
              action: err.action,
              resumeSessionId: err.sessionId,
              // WARNING-B: thread original task transcript so ambiguous re-enqueue uses the dictation
              taskTranscript: job.transcript ?? undefined,
            });
            deps.onFsmCtxChange(confirmResult.next);
            await deps.pendingController.executeEffects(confirmResult.effects);

            // Wait for the owner's confirm/abort answer
            const confirmAnswer = await deps.pendingController.runGate(
              job,
              confirmResult.next.pending?.prompt ?? `¿Confirmás ${err.action}?`,
              [] // effects already executed above
            );

            // FIX 1: capture pending BEFORE onFsmCtxChange(IDLE) — pending is non-null here.
            // After onFsmCtxChange the FSM is IDLE and pending=null; reading it after is the bug.
            const confirmPending = confirmResult.next.pending!;
            const confirmAnswerResult = transition(deps.getFsmCtx(), {
              kind: "answer",
              classified: confirmAnswer,
            });
            deps.onFsmCtxChange(confirmAnswerResult.next);
            // Persist IDLE state; skip ResumeConfirmed/AbortAction effects (handled below)
            await deps.pendingController.executeEffects(
              confirmAnswerResult.effects.filter((fx) => fx.effect === "PersistState")
            );

            if (confirmAnswer === "affirm") {
              // FIX 1: drive the resume directly with the captured pending (never reads null ctx)
              // FIX 2: resumeConfirmed loops on nested confirm/input outcomes (no deadlock)
              // REGRESSION-4: confirmPending.repo may be "" when NeedsConfirmationError is thrown
              // from IDLE (the FSM `pending?.repo ?? ""` fallback). Use job.repo as the source of truth.
              await deps.pendingController.resumeConfirmed(job, {
                ...confirmPending,
                repo: confirmPending.repo || job.repo,
              });
            } else {
              // negate / ambiguous: execute AbortAction/EnqueueAsTask/DropJob effects
              await deps.pendingController.executeEffects(
                confirmAnswerResult.effects.filter((fx) => fx.effect !== "PersistState")
              );
            }
          } else if (err instanceof NeedsInputError) {
            // INPUT flow: fire FSM event → relay question → block until answer → resume.
            // MUST keep running=true for the entire wait so REQ-QUEUE-1 (one process at a time)
            // holds for INPUT exactly as it does for CONFIRM and DIRTY_REPO (CRITICAL-1).
            log(`[queue] Job ${job.id} needs input: ${err.question}`);
            const inputResult = transition(deps.getFsmCtx(), {
              kind: "needs_input",
              jobId: job.id,
              question: err.question,
              resumeSessionId: err.sessionId,
            });
            deps.onFsmCtxChange(inputResult.next);

            // runInputGate: executes effects (RelayQuestion, PersistState) then blocks
            const inputAnswer = await deps.pendingController.runInputGate(job, inputResult.effects);

            if (inputAnswer === null) {
              // User cancelled (escape hatch) — abort INPUT, notify, continue queue
              log(`[queue] Job ${job.id} INPUT cancelled by user`);
              await deps.pendingController.reportError(job, "Pregunta cancelada.", "User cancelled INPUT");
              deps.onFsmCtxChange({ state: "IDLE", pending: null });
              await deps.pendingController.executeEffects([{ effect: "PersistState" }]);
            } else {
              // Transition FSM to IDLE and resume with the answer inline (running stays true)
              const inputAnswerResult = transition(deps.getFsmCtx(), {
                kind: "answer",
                classified: "affirm",
              });
              deps.onFsmCtxChange(inputAnswerResult.next);
              // Persist IDLE state before resuming
              await deps.pendingController.executeEffects(
                inputAnswerResult.effects.filter((fx) => fx.effect === "PersistState")
              );
              // Resume inline — this is the actual runner.run call (CRITICAL-1)
              const currentPending = inputResult.next.pending!;
              await deps.pendingController.resumeWithAnswer(job, currentPending, inputAnswer);
            }
          } else {
            throw err;
          }
        }

      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        logError(`[queue] Unhandled error in job ${job.id}`, detail);
        await deps.pendingController.reportError(job, "Error procesando la tarea.", detail);
        deps.onFsmCtxChange({ state: "IDLE", pending: null });
        // WARNING-E: persist the IDLE state so disk and memory agree after a crash in a catch arm.
        // Without this, disk still shows a pending state; next restart would RECOVERing a dead pending.
        await deps.pendingController.executeEffects([{ effect: "PersistState" }]).catch((persistErr: unknown) => {
          const persistDetail = persistErr instanceof Error ? persistErr.message : String(persistErr);
          logError("[queue] Failed to persist IDLE state after error recovery", persistDetail);
        });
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
