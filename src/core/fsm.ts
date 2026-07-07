// Pure FSM for Magrobot pending-state machine
// S1 states: IDLE, GATE, RECOVERY
// Full states (S2): CONFIRM, INPUT, DIRTY_REPO added later
// Design §4.3 — total function, no I/O, no side effects

import type { FsmState, PendingType } from "./types.js";
import type { Pending } from "./types.js";

// FSM events
export type FsmEvent =
  | { kind: "transcription_ready"; jobId: string; transcript: string }
  | { kind: "needs_confirmation"; jobId: string; action: string; resumeSessionId: string }
  | { kind: "needs_input"; jobId: string; question: string; resumeSessionId: string }
  | { kind: "dirty_repo"; jobId: string }
  | {
      kind: "recovery_needed";
      /** Number of queued jobs restored from disk (Fix C). */
      queuedCount: number;
      /** Text of the task that was pending gate confirmation, if any (Fix C). */
      pendingPrompt: string | null;
    }
  | { kind: "answer"; classified: AnswerClass }
  | { kind: "resolved" };

export type AnswerClass = "affirm" | "negate" | "keyword" | "ambiguous";

export interface FsmContext {
  state: FsmState;
  pending: Pending | null;
}

// Declarative effects the app must execute
export type FsmEffect =
  | { effect: "Speak"; text: string }
  | { effect: "ShowButtons"; labels: ["Execute", "Discard"] }
  | { effect: "SpawnJob"; jobId: string }
  | { effect: "DropJob"; jobId: string }
  | { effect: "Notice"; text: string }
  | { effect: "EnqueueAsTask"; text: string }
  | { effect: "PersistState" }
  | { effect: "RequeueJobs" }
  | { effect: "ClearQueue" }
  | { effect: "Announce"; text: string };

export interface FsmResult {
  next: FsmContext;
  effects: FsmEffect[];
}

/**
 * Pure total transition function.
 * Given state + event → next state + declarative effects list.
 * Unknown (state, event) pairs return current state unchanged with no effects (defensive).
 */
export function transition(ctx: FsmContext, ev: FsmEvent): FsmResult {
  const { state, pending } = ctx;

  switch (state) {
    case "IDLE": {
      if (ev.kind === "transcription_ready") {
        const newPending: Pending = {
          type: "gate",
          jobId: ev.jobId,
          repo: pending?.repo ?? "",
          sessionName: pending?.sessionName ?? "default",
          prompt: ev.transcript,
          createdAt: new Date().toISOString(),
        };
        return {
          next: { state: "GATE", pending: newPending },
          effects: [
            { effect: "Speak", text: newPending.prompt },
            { effect: "ShowButtons", labels: ["Execute", "Discard"] },
            { effect: "PersistState" },
          ],
        };
      }

      if (ev.kind === "recovery_needed") {
        // Build a meaningful announcement from the payload (Fix C)
        let announcementText: string;
        if (ev.pendingPrompt !== null && ev.queuedCount === 0) {
          // Only a gate-pending was found, no queued jobs — show only the pending-task sentence
          announcementText =
            `Al reiniciar encontré una tarea en espera de confirmación: "${ev.pendingPrompt}". ¿La retomamos?`;
        } else if (ev.queuedCount === 0 && ev.pendingPrompt === null) {
          // Edge case: only the FSM pending was set (e.g. GATE mid-flight) but no queued jobs
          announcementText = "Al reiniciar encontré una tarea pendiente de confirmación. ¿La retomamos?";
        } else if (ev.pendingPrompt !== null) {
          announcementText =
            `Al reiniciar encontré ${ev.queuedCount} tarea${ev.queuedCount !== 1 ? "s" : ""} pendiente${ev.queuedCount !== 1 ? "s" : ""}. ` +
            `La tarea en espera de confirmación era: "${ev.pendingPrompt}". ¿Las retomamos?`;
        } else {
          announcementText =
            `Al reiniciar encontré ${ev.queuedCount} tarea${ev.queuedCount !== 1 ? "s" : ""} pendiente${ev.queuedCount !== 1 ? "s" : ""}. ¿Las retomamos?`;
        }

        const recoveryPending: Pending = {
          type: "recovery",
          jobId: null,
          repo: "",
          sessionName: "default",
          prompt: announcementText,
          createdAt: new Date().toISOString(),
        };
        return {
          next: { state: "RECOVERY", pending: recoveryPending },
          effects: [
            { effect: "Announce", text: recoveryPending.prompt },
            { effect: "ShowButtons", labels: ["Execute", "Discard"] },
            { effect: "PersistState" },
          ],
        };
      }

      // Unknown event in IDLE — defensive no-op
      return { next: ctx, effects: [] };
    }

    case "GATE": {
      if (ev.kind === "answer") {
        const jobId = pending?.jobId ?? "";

        if (ev.classified === "affirm") {
          return {
            next: { state: "IDLE", pending: null },
            effects: [
              { effect: "SpawnJob", jobId },
              { effect: "PersistState" },
            ],
          };
        }

        if (ev.classified === "negate") {
          return {
            next: { state: "IDLE", pending: null },
            effects: [
              { effect: "DropJob", jobId },
              { effect: "Notice", text: "Tarea descartada." },
              { effect: "PersistState" },
            ],
          };
        }

        if (ev.classified === "ambiguous") {
          // Discard current pending; dictation re-enters as a new task → GATE
          return {
            next: { state: "IDLE", pending: null },
            effects: [
              { effect: "DropJob", jobId },
              { effect: "Notice", text: "No entendí. La dictación queda como nueva tarea." },
              { effect: "EnqueueAsTask", text: pending?.prompt ?? "" },
              { effect: "PersistState" },
            ],
          };
        }

        if (ev.classified === "keyword") {
          // Enqueue as task without answering the gate
          return {
            next: ctx,
            effects: [
              { effect: "EnqueueAsTask", text: pending?.prompt ?? "" },
            ],
          };
        }
      }

      // Unknown event in GATE — defensive no-op
      return { next: ctx, effects: [] };
    }

    case "RECOVERY": {
      if (ev.kind === "answer") {
        if (ev.classified === "affirm") {
          return {
            next: { state: "IDLE", pending: null },
            effects: [
              { effect: "RequeueJobs" },
              { effect: "PersistState" },
            ],
          };
        }

        if (ev.classified === "negate" || ev.classified === "ambiguous") {
          return {
            next: { state: "IDLE", pending: null },
            effects: [
              { effect: "ClearQueue" },
              { effect: "PersistState" },
            ],
          };
        }
      }

      // Unknown event in RECOVERY — defensive no-op
      return { next: ctx, effects: [] };
    }

    // S2 states — defensive no-op in S1
    case "CONFIRM":
    case "INPUT":
    case "DIRTY_REPO":
      return { next: ctx, effects: [] };

    default: {
      // Exhaustive check — should never happen with proper FsmState typing
      return { next: ctx, effects: [] };
    }
  }
}
