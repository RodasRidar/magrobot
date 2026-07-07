// Pure FSM for Magrobot pending-state machine
// S1 states: IDLE, GATE, RECOVERY
// S2 states: CONFIRM, INPUT, DIRTY_REPO (added in S2-T6)
// Design §4.3 — total function, no I/O, no side effects

import type { FsmState, PendingType } from "./types.js";
import type { Pending } from "./types.js";

// FSM events
export type FsmEvent =
  | { kind: "transcription_ready"; jobId: string; transcript: string }
  | { kind: "needs_confirmation"; jobId: string; action: string; resumeSessionId: string; taskTranscript?: string }
  | { kind: "needs_input"; jobId: string; question: string; resumeSessionId: string }
  | { kind: "dirty_repo"; jobId: string }
  | {
      kind: "recovery_needed";
      /** Number of queued jobs restored from disk. */
      queuedCount: number;
      /** Text of the task that was pending gate confirmation, if any. */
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
  | { effect: "Announce"; text: string }
  // S2 effects
  | { effect: "SpawnConfirmVoice"; text: string }         // speak "¿Confirmás <action>?"
  | { effect: "AbortAction" }                             // abort and notify
  | { effect: "ResumeConfirmed" }                         // resume with strict allowlist
  | { effect: "RelayQuestion"; text: string }             // relay <needs_input> question
  | { effect: "ResumeWithAnswer"; answer: string }        // resume session with owner answer
  | { effect: "SpokenDirtyPrompt" };                      // speak dirty-repo prompt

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

      if (ev.kind === "needs_confirmation") {
        // IDLE + needs_confirmation → CONFIRM (design §4.3)
        const confirmPending: Pending = {
          type: "confirm",
          jobId: ev.jobId,
          repo: pending?.repo ?? "",
          sessionName: pending?.sessionName ?? "default",
          prompt: `¿Confirmás ${ev.action}?`,
          confirmedAction: ev.action,
          resumeSessionId: ev.resumeSessionId,
          allowlist: [`Bash(${ev.action}*)`],
          // WARNING-B: preserve original task dictation so ambiguous re-enqueue uses it
          taskTranscript: ev.taskTranscript,
          createdAt: new Date().toISOString(),
        };
        return {
          next: { state: "CONFIRM", pending: confirmPending },
          effects: [
            { effect: "SpawnConfirmVoice", text: ev.action },
            { effect: "PersistState" },
          ],
        };
      }

      if (ev.kind === "needs_input") {
        // IDLE + needs_input → INPUT (design §4.3)
        const inputPending: Pending = {
          type: "input",
          jobId: ev.jobId,
          repo: pending?.repo ?? "",
          sessionName: pending?.sessionName ?? "default",
          prompt: ev.question,
          claudeQuestion: ev.question,
          resumeSessionId: ev.resumeSessionId,
          createdAt: new Date().toISOString(),
        };
        return {
          next: { state: "INPUT", pending: inputPending },
          effects: [
            { effect: "RelayQuestion", text: ev.question },
            { effect: "PersistState" },
          ],
        };
      }

      if (ev.kind === "dirty_repo") {
        // IDLE + dirty_repo → DIRTY_REPO (design §4.3)
        const dirtyPending: Pending = {
          type: "dirty_repo",
          jobId: ev.jobId,
          repo: pending?.repo ?? "",
          sessionName: pending?.sessionName ?? "default",
          prompt: "El repositorio tiene cambios sin confirmar. ¿Continuamos?",
          createdAt: new Date().toISOString(),
        };
        return {
          next: { state: "DIRTY_REPO", pending: dirtyPending },
          effects: [
            { effect: "SpokenDirtyPrompt" },
            { effect: "PersistState" },
          ],
        };
      }

      if (ev.kind === "recovery_needed") {
        // Build a meaningful announcement from the payload
        let announcementText: string;
        if (ev.pendingPrompt !== null && ev.queuedCount === 0) {
          announcementText =
            `Al reiniciar encontré una tarea en espera de confirmación: "${ev.pendingPrompt}". ¿La retomamos?`;
        } else if (ev.queuedCount === 0 && ev.pendingPrompt === null) {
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
          // Discard current pending; dictation re-enters as a new task → GATE (decision 20)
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

    case "CONFIRM": {
      if (ev.kind === "answer") {
        const jobId = pending?.jobId ?? "";

        if (ev.classified === "affirm") {
          // Resume with relaxed allowlist for the single confirmed action (REQ-CONF-4)
          return {
            next: { state: "IDLE", pending: null },
            effects: [
              { effect: "ResumeConfirmed" },
              { effect: "PersistState" },
            ],
          };
        }

        if (ev.classified === "negate") {
          // Abort the action; notify owner (REQ-CONF-5)
          return {
            next: { state: "IDLE", pending: null },
            effects: [
              { effect: "AbortAction" },
              { effect: "Notice", text: "Acción cancelada." },
              { effect: "PersistState" },
            ],
          };
        }

        if (ev.classified === "ambiguous") {
          // Ambiguous → discard pending; dictation → GATE (decision 20, REQ-CONF-6).
          // WARNING-B: use taskTranscript (original dictation) not prompt (the "¿Confirmás X?" text).
          const dictation = pending?.taskTranscript ?? pending?.prompt ?? "";
          return {
            next: { state: "IDLE", pending: null },
            effects: [
              { effect: "DropJob", jobId },
              { effect: "Notice", text: "No entendí. La dictación queda como nueva tarea." },
              { effect: "EnqueueAsTask", text: dictation },
              { effect: "PersistState" },
            ],
          };
        }

        if (ev.classified === "keyword") {
          // WARNING-B: use taskTranscript for keyword re-enqueue too
          const dictation = pending?.taskTranscript ?? pending?.prompt ?? "";
          return {
            next: ctx,
            effects: [
              { effect: "EnqueueAsTask", text: dictation },
            ],
          };
        }
      }

      // needs_confirmation can arrive in CONFIRM too (treat as a new confirm request)
      if (ev.kind === "needs_confirmation") {
        // Replace current confirm pending with new one
        const confirmPending: Pending = {
          type: "confirm",
          jobId: ev.jobId,
          repo: pending?.repo ?? "",
          sessionName: pending?.sessionName ?? "default",
          prompt: `¿Confirmás ${ev.action}?`,
          confirmedAction: ev.action,
          resumeSessionId: ev.resumeSessionId,
          allowlist: [`Bash(${ev.action}*)`],
          // WARNING-B: carry original task transcript forward through chained confirmations
          taskTranscript: ev.taskTranscript ?? pending?.taskTranscript,
          createdAt: new Date().toISOString(),
        };
        return {
          next: { state: "CONFIRM", pending: confirmPending },
          effects: [
            { effect: "SpawnConfirmVoice", text: ev.action },
            { effect: "PersistState" },
          ],
        };
      }

      return { next: ctx, effects: [] };
    }

    case "INPUT": {
      if (ev.kind === "answer") {
        // INPUT accepts any free-text as the answer (design §6.3, REQ-INPUT-3)
        // "keyword" classified means /text escape-hatch — enqueue as new task
        if (ev.classified === "keyword") {
          return {
            next: ctx,
            effects: [
              { effect: "EnqueueAsTask", text: pending?.claudeQuestion ?? "" },
            ],
          };
        }

        // Any other answer (including "affirm" as the free-text sentinel) → resume
        // The actual answer text is carried in the ResumeWithAnswer effect
        // The bot/controller must pass the literal text separately
        return {
          next: { state: "IDLE", pending: null },
          effects: [
            { effect: "ResumeWithAnswer", answer: "" }, // answer text set by controller
            { effect: "PersistState" },
          ],
        };
      }

      if (ev.kind === "needs_input") {
        // Replace current input pending with new question
        const inputPending: Pending = {
          type: "input",
          jobId: ev.jobId,
          repo: pending?.repo ?? "",
          sessionName: pending?.sessionName ?? "default",
          prompt: ev.question,
          claudeQuestion: ev.question,
          resumeSessionId: ev.resumeSessionId,
          createdAt: new Date().toISOString(),
        };
        return {
          next: { state: "INPUT", pending: inputPending },
          effects: [
            { effect: "RelayQuestion", text: ev.question },
            { effect: "PersistState" },
          ],
        };
      }

      return { next: ctx, effects: [] };
    }

    case "DIRTY_REPO": {
      if (ev.kind === "answer") {
        const jobId = pending?.jobId ?? "";

        if (ev.classified === "affirm") {
          // Proceed with the task despite dirty repo (REQ-DIRTY-3)
          return {
            next: { state: "IDLE", pending: null },
            effects: [
              { effect: "SpawnJob", jobId },
              { effect: "PersistState" },
            ],
          };
        }

        // negate or ambiguous → drop the job (REQ-DIRTY-4)
        return {
          next: { state: "IDLE", pending: null },
          effects: [
            { effect: "DropJob", jobId },
            { effect: "Notice", text: "Tarea cancelada debido al estado del repositorio." },
            { effect: "PersistState" },
          ],
        };
      }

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

    default: {
      // Exhaustive check — should never happen with proper FsmState typing
      return { next: ctx, effects: [] };
    }
  }
}
