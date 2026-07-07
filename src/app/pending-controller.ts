// Effects interpreter for FSM states (S1 + S2)
// Receives FsmResult.effects and executes them via injected adapters
// Design §4.5

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Job, Pending } from "../core/types.js";
import type { FsmEffect, FsmContext } from "../core/fsm.js";
import { transition } from "../core/fsm.js";
import type { AnswerClass } from "../core/keywords.js";
import type { Stt } from "../adapters/stt/transcribe.js";
import type { Tts } from "../adapters/tts/speak.js";
import type { Transport } from "../adapters/telegram/transport.js";
import type { ClaudeRunner } from "../adapters/claude/runner.js";
import type { StateStore } from "../adapters/persistence/fs-store.js";
import type { Config } from "./config.js";
import { extractBlock, truncate } from "../core/parse.js";
import {
  BASE_SYSTEM_PROMPT,
  buildResumeAddendum,
  buildInputResumePrompt,
} from "../core/voice-summary.js";
import { log, logError } from "./logger.js";

const execFileAsync = promisify(execFile);

// N_voice: 240 chars voice_summary fallback slice (design §8)
const N_VOICE = 240;
// N_text: 3500 chars for text detail (design §8)
const N_TEXT = 3500;

/** Sentinel error thrown when the repo has uncommitted changes (S2-T8). */
export class DirtyRepoError extends Error {
  constructor(public readonly jobId: string) {
    super(`Repo is dirty for job ${jobId}`);
    this.name = "DirtyRepoError";
  }
}

/** Sentinel error thrown when claude emits <needs_confirmation> — surfaces to queue-processor (S2-T8). */
export class NeedsConfirmationError extends Error {
  constructor(
    public readonly action: string,
    public readonly sessionId: string,
  ) {
    super(`Needs confirmation for: ${action}`);
    this.name = "NeedsConfirmationError";
  }
}

/** Sentinel error thrown when claude emits <needs_input> — surfaces to queue-processor (S2-T8). */
export class NeedsInputError extends Error {
  constructor(
    public readonly question: string,
    public readonly sessionId: string,
  ) {
    super(`Needs input: ${question}`);
    this.name = "NeedsInputError";
  }
}

export interface PendingController {
  runTranscription(job: Job): Promise<string | null>;
  /** Returns the FSM-classified answer from the owner so queue-processor can apply the proper transition. */
  runGate(job: Job, transcription: string, effects: FsmEffect[]): Promise<AnswerClass>;
  executeEffects(effects: FsmEffect[]): Promise<void>;
  /**
   * Run the claude task for a job.
   * @param skipDirtyCheck - when true, skip the git-dirty check (used on dirty-repo AFFIRM path).
   */
  runClaudeTask(job: Job, skipDirtyCheck?: boolean): Promise<void>;
  /**
   * Execute INPUT pending effects (RelayQuestion etc.) and then block until the owner
   * provides a free-text answer (or cancel). Returns the answer text, or null if cancelled.
   * Runs under the queue-processor job lifecycle so running=true for the whole wait.
   */
  runInputGate(job: Job, effects: FsmEffect[]): Promise<string | null>;
  /**
   * Resume a CONFIRM-pending claude session (FIX 1 + FIX 2).
   * Uses the captured pending from BEFORE onFsmCtxChange(IDLE) so the pending is
   * never null. Loops on nested needs_confirmation/needs_input outcomes — re-arms
   * the appropriate waiter each iteration so no deadlock can occur.
   * Runs entirely within the queue-processor job lifecycle (running=true throughout).
   */
  resumeConfirmed(job: Job, pending: Pending): Promise<void>;
  /**
   * Resume the claude session with the given answer text (INPUT resume path).
   * Loops on nested needs_confirmation/needs_input outcomes (FIX 2) — re-arms
   * the appropriate waiter each iteration so no deadlock can occur.
   * Runs entirely within the queue-processor job lifecycle (running=true throughout).
   */
  resumeWithAnswer(job: Job, pending: Pending, answer: string): Promise<void>;
  reportError(job: Job, voiceSummary: string, detail: string): Promise<void>;
}

export interface PendingControllerDeps {
  cfg: Config;
  stt: Stt;
  tts: Tts;
  transport: Transport;
  runner: ClaudeRunner;
  store: StateStore;
  getFsmCtx: () => FsmContext;
  /**
   * Called to update the shared FSM context (FIX 2 loop needs this to apply nested transitions).
   * Must be the same setter used by queue-processor.
   */
  onFsmCtxChange: (ctx: FsmContext) => void;
  /** For gate: wait for the next answer voice/command — returns FSM AnswerClass. */
  waitForAnswer: (job: Job) => Promise<AnswerClass>;
  /**
   * For INPUT pending: wait for the owner's free-text answer.
   * Returns the raw answer string, or null if the owner cancelled (escape hatch).
   */
  waitForInputAnswer: (job: Job) => Promise<string | null>;
  /** Called on EnqueueAsTask effect to enqueue a text-only task as a new job. */
  onEnqueueAsTask?: (text: string, repo: string, chatId: number) => void;
  /** Called on ClearQueue effect to also wipe the in-memory queue (Fix B). */
  onClearQueue?: () => void;
  /** Called on RequeueJobs effect (recovery AFFIRM) to trigger advance() after FSM→IDLE (Fix B). */
  onRequeueJobs?: () => void;
  /**
   * @deprecated No longer used for the primary CONFIRM resume path — resumeConfirmed() drives
   * the resume inline within the queue-processor lifecycle (FIX 1). Kept for potential external
   * callers; the ResumeConfirmed effect handler still calls it if present.
   */
  onResumeConfirmed?: (pending: Pending) => Promise<void>;
  /**
   * @deprecated No longer used for the primary INPUT resume path — resumeWithAnswer() drives
   * the resume inline within the queue-processor lifecycle (CRITICAL-1). Kept for external
   * callers; the ResumeWithAnswer effect handler still calls it if present.
   */
  onResumeWithAnswer?: (pending: Pending, answer: string) => Promise<void>;
}

/**
 * Check if a git repo has uncommitted changes authored by the user.
 * Returns true if `git status --short` yields non-empty output.
 */
async function checkDirtyRepo(repoPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("git", ["status", "--short"], { cwd: repoPath });
    return stdout.trim().length > 0;
  } catch {
    // If git fails (not a repo, no git, etc.) — treat as not dirty to avoid blocking
    return false;
  }
}

export function createPendingController(deps: PendingControllerDeps): PendingController {
  const {
    cfg,
    stt,
    tts,
    transport,
    runner,
    store,
    getFsmCtx,
    onFsmCtxChange,
    waitForAnswer,
    waitForInputAnswer,
    onEnqueueAsTask,
    onClearQueue,
    onRequeueJobs,
    onResumeConfirmed,
    onResumeWithAnswer,
  } = deps;

  async function speakAndSend(text: string): Promise<void> {
    let oggPath: string | null = null;
    try {
      oggPath = await tts.synthesize(text);
      await transport.sendVoice(cfg.authorizedChatId, oggPath);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      logError("[pending] TTS/send failed", detail);
      // Fall back to text only
      await transport.sendText(cfg.authorizedChatId, text).catch(() => undefined);
    } finally {
      // Remove TTS temp dir after sendVoice completes (fix 8: TTS temp dir leak)
      if (oggPath) {
        const ttsDir = path.dirname(oggPath);
        await fs.rm(ttsDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  async function runClaudeForJob(
    job: Job,
    repoPath: string,
    resumeSessionId: string | null,
    controller: PendingController
  ): Promise<void> {
    const outcome = await runner.run({
      prompt: job.transcript!,
      cwd: repoPath,
      resumeSessionId,
      disallowedTools: cfg.disallowedTools,
      appendSystemPrompt: BASE_SYSTEM_PROMPT,
      onHeartbeat: () => {
        const elapsedMs = Date.now() - new Date(job.enqueuedAt).getTime();
        const mm = Math.floor(elapsedMs / 60000).toString().padStart(2, "0");
        const ss = Math.floor((elapsedMs % 60000) / 1000).toString().padStart(2, "0");
        transport
          .sendHeartbeat(job.chatId, `Sigo trabajando en ${job.repo}… ${mm}:${ss}`)
          .catch(() => undefined);
      },
      onNeedsConfirmation: (action, sessionId) => {
        // Handled by the runner returning needs_confirmation outcome (S2-T7)
        log(`[pending] needs_confirmation detected: ${action} (sessionId: ${sessionId})`);
      },
      onNeedsInput: (question, sessionId) => {
        // Handled by the runner returning needs_input outcome (S2-T7)
        log(`[pending] needs_input detected: ${question} (sessionId: ${sessionId})`);
      },
      onAudit: (event) => {
        log(`[audit] ${event.kind}: ${event.name ?? event.detail ?? ""}`);
        // S2: text alert if tool exceeds confirmed scope is handled inside runner (S2-T7)
      },
    });

    if (outcome.kind === "cancelled") {
      log(`[queue] Job ${job.id} cancelled by user`);
      await transport.sendText(job.chatId, "Tarea cancelada.").catch(() => undefined);
      return;
    }

    if (outcome.kind === "success") {
      // Persist new sessionId (serialized through the write chain)
      await store.update((freshState) => {
        if (!freshState.repos[job.repo]) {
          freshState.repos[job.repo] = {
            path: repoPath,
            sessions: { default: { sessionId: null, startedAt: null } },
          };
        }
        const repoStateObj = freshState.repos[job.repo]!;
        if (!repoStateObj.sessions[job.sessionName]) {
          repoStateObj.sessions[job.sessionName] = { sessionId: null, startedAt: null };
        }
        repoStateObj.sessions[job.sessionName]!.sessionId = outcome.sessionId;
        repoStateObj.sessions[job.sessionName]!.startedAt = new Date().toISOString();
      });

      // Extract voice_summary or truncate (REQ-VS-3: warn when falling back)
      const voiceSummaryBlock = extractBlock(outcome.result, "voice_summary");
      if (!voiceSummaryBlock) {
        log("[pending] WARNING: no <voice_summary> block in Claude output — using truncation fallback");
      }
      const voiceText = voiceSummaryBlock ?? truncate(outcome.result, N_VOICE);
      const textDetail = truncate(outcome.result, N_TEXT);

      await speakAndSend(voiceText);
      await transport.sendText(job.chatId, textDetail);
      log(`[queue] Job ${job.id} completed successfully`);
    } else if (outcome.kind === "needs_confirmation") {
      // Throw sentinel so queue-processor can fire the FSM event and wait for answer (S2-T8)
      log(`[queue] Job ${job.id} needs confirmation for: ${outcome.action}`);
      throw new NeedsConfirmationError(outcome.action, outcome.sessionId);
    } else if (outcome.kind === "needs_input") {
      // Throw sentinel so queue-processor can fire the FSM event and wait for input (S2-T8)
      log(`[queue] Job ${job.id} needs input: ${outcome.question}`);
      throw new NeedsInputError(outcome.question, outcome.sessionId);
    } else if (outcome.kind === "error") {
      await controller.reportError(job, "Ocurrió un error al ejecutar la tarea.", outcome.detail);
    }
  }

  const controller: PendingController = {
    async runTranscription(job: Job): Promise<string | null> {
      const ogaPath = await transport.downloadVoice(job.fileId);
      try {
        return await stt.transcribe(ogaPath);
      } finally {
        // Remove the dl-* temp directory created by downloadVoice (fix 7: OGA download leak)
        const dlDir = path.dirname(ogaPath);
        await fs.rm(dlDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    async runGate(
      job: Job,
      transcription: string,
      effects: FsmEffect[]
    ): Promise<AnswerClass> {
      // Execute gate effects (Speak transcription, ShowButtons, PersistState)
      for (const fx of effects) {
        if (fx.effect === "Speak") {
          await speakAndSend(transcription);
        } else if (fx.effect === "ShowButtons") {
          // Send inline keyboard with transcription text so user sees what they said
          await transport.sendGateButtons(cfg.authorizedChatId, transcription);
          // In driving mode, additionally speak the prompt (REQ-DRIVE-3)
          if (cfg.mode === "driving") {
            await speakAndSend(transcription).catch(() => undefined);
          }
        } else if (fx.effect === "PersistState") {
          const ctx = getFsmCtx();
          await store.update((state) => { state.pending = ctx.pending; });
        }
      }

      // Wait for owner answer — returns full AnswerClass (affirm/negate/ambiguous/keyword)
      return waitForAnswer(job);
    },

    async executeEffects(effects: FsmEffect[]): Promise<void> {
      for (const fx of effects) {
        switch (fx.effect) {
          case "Speak":
            await speakAndSend(fx.text);
            break;
          case "Notice":
            await transport.sendText(cfg.authorizedChatId, fx.text);
            break;
          case "Announce":
            await speakAndSend(fx.text);
            break;
          case "PersistState": {
            const ctx = getFsmCtx();
            await store.update((state) => {
              state.pending = ctx.pending;
              // Persist driving mode if set (S2-T10)
              if (cfg.mode) {
                state.mode = cfg.mode === "driving" ? "driving" : "text";
              }
              // Persist active repo if set (REQ-REPO-1)
              if (cfg.activeRepo) {
                state.activeRepo = cfg.activeRepo;
              }
            });
            break;
          }
          case "ShowButtons": {
            const ctx = getFsmCtx();
            const transcriptText = ctx.pending?.prompt ?? "";
            await transport.sendGateButtons(cfg.authorizedChatId, transcriptText);
            // In driving mode, additionally speak the prompt (REQ-DRIVE-3)
            if (cfg.mode === "driving") {
              await speakAndSend(transcriptText).catch(() => undefined);
            }
            break;
          }
          case "SpawnConfirmVoice": {
            // Speak "¿Confirmás <action>?" (REQ-CONF-3)
            const action = getFsmCtx().pending?.confirmedAction ?? fx.text;
            const question = `¿Confirmás ${action}?`;
            await speakAndSend(question);
            await transport.sendGateButtons(cfg.authorizedChatId, question);
            break;
          }
          case "RelayQuestion": {
            // Relay <needs_input> question by voice (REQ-INPUT-2)
            const question = fx.text;
            await speakAndSend(question);
            await transport.sendText(cfg.authorizedChatId, `Pregunta: ${question}`);
            break;
          }
          case "SpokenDirtyPrompt": {
            // Speak the dirty-repo question (REQ-DIRTY-2)
            const ctx = getFsmCtx();
            const repoAlias = ctx.pending?.repo ?? "el repositorio";
            const question =
              `El repositorio ${repoAlias} tiene cambios sin confirmar. ` +
              `¿Continuamos con la tarea de todas formas?`;
            await speakAndSend(question);
            await transport.sendGateButtons(cfg.authorizedChatId, question);
            break;
          }
          case "AbortAction": {
            // Abort the confirmed action and notify owner (REQ-CONF-5)
            const msg = "Acción cancelada.";
            await transport.sendText(cfg.authorizedChatId, msg);
            break;
          }
          case "ResumeConfirmed": {
            // Resume claude session with strict allowlist for the single confirmed action (REQ-CONF-4)
            const ctx = getFsmCtx();
            const pending = ctx.pending;
            if (pending && onResumeConfirmed) {
              await onResumeConfirmed(pending);
            }
            break;
          }
          case "ResumeWithAnswer": {
            // Resume claude session passing the owner's answer (REQ-INPUT-3).
            // WARNING-F: guard against empty-answer placeholder — the primary INPUT path now goes
            // through resumeWithAnswer() directly (CRITICAL-1 fix). If executeEffects is called
            // with a ResumeWithAnswer effect, the answer must not be blank.
            if (!fx.answer || fx.answer.trim() === "") {
              logError(
                "[pending] ResumeWithAnswer effect has empty answer — skipping to prevent blank resume",
                JSON.stringify(fx)
              );
              break;
            }
            const ctx = getFsmCtx();
            const pending = ctx.pending;
            if (pending && onResumeWithAnswer) {
              await onResumeWithAnswer(pending, fx.answer);
            }
            break;
          }
          case "ClearQueue": {
            // Clear disk state (serialized through the write chain)
            await store.update((state) => { state.queue = []; state.pending = null; });
            // Also wipe the in-memory queue so restored jobs don't run (Fix B)
            if (onClearQueue) onClearQueue();
            break;
          }
          case "RequeueJobs": {
            // Jobs are already in the in-memory queue (enqueued in main.ts startup).
            // Trigger advance() now that the FSM has transitioned to IDLE (Fix B).
            log("[pending] Requeuing jobs from recovery — triggering advance()");
            if (onRequeueJobs) onRequeueJobs();
            break;
          }
          case "DropJob":
            log(`[pending] Dropping job ${fx.jobId}`);
            break;
          case "SpawnJob":
            log(`[pending] SpawnJob effect noted for job ${fx.jobId}`);
            break;
          case "EnqueueAsTask": {
            // Route ambiguous-gate re-enqueue through FSM effect (S2-T0 unification)
            log(`[pending] EnqueueAsTask: ${fx.text}`);
            if (onEnqueueAsTask) {
              const ctx = getFsmCtx();
              const repo =
                ctx.pending?.repo ?? cfg.activeRepo ?? Object.keys(cfg.repos)[0] ?? "";
              onEnqueueAsTask(fx.text, repo, cfg.authorizedChatId);
            }
            break;
          }
          default:
            break;
        }
      }
    },

    async runClaudeTask(job: Job, skipDirtyCheck = false): Promise<void> {
      const repoPath = cfg.repos[job.repo];
      if (!repoPath) {
        throw new Error(`Repo "${job.repo}" not found in config`);
      }

      // Retrieve current session for this repo
      const state = await store.load();
      const repoState = state.repos[job.repo];
      const session = repoState?.sessions[job.sessionName] ?? null;
      const resumeSessionId = session?.sessionId ?? null;

      if (!job.transcript) {
        throw new Error(`Job ${job.id} has no transcript — cannot run Claude task`);
      }

      // Check for dirty repo before spawning claude (REQ-DIRTY-1, S2-T8).
      // Skip when called from the dirty-repo AFFIRM path (user said "proceed anyway").
      if (!skipDirtyCheck) {
        const isDirty = await checkDirtyRepo(repoPath);
        if (isDirty) {
          throw new DirtyRepoError(job.id);
        }
      }

      await runClaudeForJob(job, repoPath, resumeSessionId, controller);
    },

    async runInputGate(job: Job, effects: FsmEffect[]): Promise<string | null> {
      // Execute INPUT entry effects (RelayQuestion, PersistState) inline
      await controller.executeEffects(effects);
      // Block until the owner provides the free-text answer (or cancel)
      return waitForInputAnswer(job);
    },

    /**
     * FIX 1 + FIX 2: Resume a CONFIRM-pending claude session inline.
     *
     * The caller MUST pass the Pending captured BEFORE calling onFsmCtxChange(IDLE)
     * so that pending is never null. This mirrors the proven INPUT path pattern.
     *
     * FIX 2: loops on nested needs_confirmation/needs_input outcomes — re-arms the
     * appropriate waiter each iteration so no deadlock can occur.
     */
    async resumeConfirmed(job: Job, pending: Pending): Promise<void> {
      let currentPending = pending;

      // eslint-disable-next-line no-constant-condition
      while (true) {
        const repoPath = cfg.repos[currentPending.repo] ?? cfg.repos[job.repo];
        if (!repoPath || !currentPending.confirmedAction || !currentPending.resumeSessionId) {
          logError(
            "[pending] resumeConfirmed: missing required pending fields",
            JSON.stringify(currentPending)
          );
          return;
        }

        const addendum = buildResumeAddendum(currentPending.confirmedAction);
        const appendSystemPrompt = BASE_SYSTEM_PROMPT + "\n" + addendum;

        log(`[pending] Resuming CONFIRM session for action: ${currentPending.confirmedAction}`);
        const outcome = await runner.run({
          prompt: "",
          cwd: repoPath,
          resumeSessionId: currentPending.resumeSessionId,
          disallowedTools: [],
          allowedTools: currentPending.allowlist ?? [`Bash(${currentPending.confirmedAction}*)`],
          appendSystemPrompt,
          confirmedAction: currentPending.confirmedAction,
          sendTextAlert: (text) => {
            transport.sendText(cfg.authorizedChatId, text).catch(() => undefined);
          },
          onHeartbeat: () => {
            transport
              .sendHeartbeat(cfg.authorizedChatId, `Sigo trabajando… (acción confirmada)`)
              .catch(() => undefined);
          },
          onNeedsConfirmation: (action, sessionId) => {
            log(`[pending/resumeConfirmed] nested needs_confirmation: ${action} (session: ${sessionId})`);
          },
          onNeedsInput: (question, sessionId) => {
            log(`[pending/resumeConfirmed] nested needs_input: ${question} (session: ${sessionId})`);
          },
          onAudit: (event) => {
            log(`[pending/resumeConfirmed] ${event.kind}: ${event.name ?? event.detail ?? ""}`);
          },
        });

        if (outcome.kind === "success") {
          const voiceText =
            extractBlock(outcome.result, "voice_summary") ?? truncate(outcome.result, N_VOICE);
          await speakAndSend(voiceText);
          await transport.sendText(cfg.authorizedChatId, truncate(outcome.result, N_TEXT));
          return;
        }

        if (outcome.kind === "cancelled") {
          log(`[pending] resumeConfirmed: session cancelled by user`);
          await transport.sendText(cfg.authorizedChatId, "Tarea cancelada.").catch(() => undefined);
          return;
        }

        if (outcome.kind === "error") {
          logError("[pending] resumeConfirmed error", outcome.detail);
          await transport
            .sendText(cfg.authorizedChatId, `Error en la acción confirmada: ${outcome.detail}`)
            .catch(() => undefined);
          return;
        }

        if (outcome.kind === "needs_confirmation") {
          // FIX 2: nested CONFIRM — fire FSM event, re-arm waiter, loop
          log(
            `[pending] resumeConfirmed: nested needs_confirmation for "${outcome.action}" — re-arming CONFIRM`
          );
          const nestedResult = transition(getFsmCtx(), {
            kind: "needs_confirmation",
            jobId: currentPending.jobId ?? job.id,
            action: outcome.action,
            resumeSessionId: outcome.sessionId,
            taskTranscript: currentPending.taskTranscript,
          });
          onFsmCtxChange(nestedResult.next);
          await controller.executeEffects(nestedResult.effects);

          // Re-arm the CONFIRM waiter and wait for the owner's answer
          const confirmAnswer = await waitForAnswer(job);

          const answerResult = transition(getFsmCtx(), {
            kind: "answer",
            classified: confirmAnswer,
          });
          // Capture the nested pending BEFORE transitioning FSM to IDLE
          const nestedPending = getFsmCtx().pending;
          onFsmCtxChange(answerResult.next);
          await controller.executeEffects(
            answerResult.effects.filter((fx) => fx.effect === "PersistState")
          );

          if (confirmAnswer === "affirm" && nestedPending) {
            // Loop: resume with the new nested pending
            currentPending = nestedPending;
            continue;
          }
          // negate / ambiguous / no pending → abort
          await controller.executeEffects(
            answerResult.effects.filter((fx) => fx.effect !== "PersistState")
          );
          return;
        }

        if (outcome.kind === "needs_input") {
          // FIX 2: nested INPUT from a CONFIRM resume — fire FSM event, re-arm INPUT waiter, resume
          log(
            `[pending] resumeConfirmed: nested needs_input "${outcome.question}" — re-arming INPUT`
          );
          const nestedResult = transition(getFsmCtx(), {
            kind: "needs_input",
            jobId: currentPending.jobId ?? job.id,
            question: outcome.question,
            resumeSessionId: outcome.sessionId,
          });
          onFsmCtxChange(nestedResult.next);
          const inputEffects = nestedResult.effects;
          const inputAnswer = await controller.runInputGate(job, inputEffects);

          if (inputAnswer === null) {
            await controller.reportError(job, "Pregunta cancelada.", "User cancelled INPUT during CONFIRM resume");
            onFsmCtxChange({ state: "IDLE", pending: null });
            await controller.executeEffects([{ effect: "PersistState" }]);
            return;
          }

          // Transition FSM to IDLE and tail-call into resumeWithAnswer loop
          const inputAnswerResult = transition(getFsmCtx(), {
            kind: "answer",
            classified: "affirm",
          });
          const inputPending = getFsmCtx().pending!;
          onFsmCtxChange(inputAnswerResult.next);
          await controller.executeEffects(
            inputAnswerResult.effects.filter((fx) => fx.effect === "PersistState")
          );
          // Delegate to resumeWithAnswer to continue the loop from INPUT perspective
          await controller.resumeWithAnswer(job, inputPending, inputAnswer);
          return;
        }
      }
    },

    /**
     * FIX 2: Resume an INPUT-pending claude session inline, looping on nested outcomes.
     *
     * Previously this called onResumeWithAnswer (a callback in main.ts) which returned
     * fire-once — nested confirm/input had no live waiter → deadlock.
     * Now the loop runs here, within the queue-processor job lifecycle (running=true).
     */
    async resumeWithAnswer(job: Job, pending: Pending, answer: string): Promise<void> {
      // Guard: answer must not be empty (WARNING-F)
      if (!answer || answer.trim() === "") {
        logError(
          "[pending] resumeWithAnswer: called with empty answer — aborting resume",
          JSON.stringify(pending)
        );
        await transport
          .sendText(cfg.authorizedChatId, "No pude procesar la respuesta. Por favor intentá de nuevo.")
          .catch(() => undefined);
        return;
      }

      let currentPending = pending;
      let currentAnswer = answer;

      // eslint-disable-next-line no-constant-condition
      while (true) {
        const repoPath = cfg.repos[currentPending.repo] ?? cfg.repos[job.repo];
        if (!repoPath || !currentPending.resumeSessionId) {
          logError(
            "[pending] resumeWithAnswer: missing required pending fields",
            JSON.stringify(currentPending)
          );
          return;
        }

        const prompt = buildInputResumePrompt(currentAnswer);
        log(`[pending] Resuming INPUT session with answer: ${currentAnswer}`);

        const outcome = await runner.run({
          prompt,
          cwd: repoPath,
          resumeSessionId: currentPending.resumeSessionId,
          disallowedTools: cfg.disallowedTools,
          appendSystemPrompt: BASE_SYSTEM_PROMPT,
          onHeartbeat: () => {
            transport
              .sendHeartbeat(cfg.authorizedChatId, `Sigo trabajando… (respondiendo pregunta)`)
              .catch(() => undefined);
          },
          onNeedsConfirmation: (action, sessionId) => {
            log(`[pending/resumeWithAnswer] nested needs_confirmation: ${action} (session: ${sessionId})`);
          },
          onNeedsInput: (question, sessionId) => {
            log(`[pending/resumeWithAnswer] nested needs_input: ${question} (session: ${sessionId})`);
          },
          onAudit: (event) => {
            log(`[pending/resumeWithAnswer] ${event.kind}: ${event.name ?? event.detail ?? ""}`);
          },
        });

        if (outcome.kind === "success") {
          const voiceText =
            extractBlock(outcome.result, "voice_summary") ?? truncate(outcome.result, N_VOICE);
          await speakAndSend(voiceText);
          await transport.sendText(cfg.authorizedChatId, truncate(outcome.result, N_TEXT));
          return;
        }

        if (outcome.kind === "cancelled") {
          log(`[pending] resumeWithAnswer: session cancelled by user`);
          await transport.sendText(cfg.authorizedChatId, "Tarea cancelada.").catch(() => undefined);
          return;
        }

        if (outcome.kind === "error") {
          logError("[pending] resumeWithAnswer error", outcome.detail);
          await transport
            .sendText(cfg.authorizedChatId, `Error al continuar la tarea: ${outcome.detail}`)
            .catch(() => undefined);
          return;
        }

        if (outcome.kind === "needs_confirmation") {
          // FIX 2: nested CONFIRM from an INPUT resume — fire FSM event, re-arm CONFIRM waiter
          log(
            `[pending] resumeWithAnswer: nested needs_confirmation for "${outcome.action}" — re-arming CONFIRM`
          );
          const nestedResult = transition(getFsmCtx(), {
            kind: "needs_confirmation",
            jobId: currentPending.jobId ?? job.id,
            action: outcome.action,
            resumeSessionId: outcome.sessionId,
            // Carry the original dictation so an ambiguous answer re-enqueues the task,
            // not the "¿Confirmás …?" question (mirrors resumeConfirmed).
            taskTranscript: currentPending.taskTranscript ?? job.transcript ?? undefined,
          });
          onFsmCtxChange(nestedResult.next);
          await controller.executeEffects(nestedResult.effects);

          const confirmAnswer = await waitForAnswer(job);
          const answerResult = transition(getFsmCtx(), {
            kind: "answer",
            classified: confirmAnswer,
          });
          // Capture nested pending BEFORE FSM→IDLE
          const nestedPending = getFsmCtx().pending;
          onFsmCtxChange(answerResult.next);
          await controller.executeEffects(
            answerResult.effects.filter((fx) => fx.effect === "PersistState")
          );

          if (confirmAnswer === "affirm" && nestedPending) {
            // Tail-call into resumeConfirmed for the CONFIRM perspective
            await controller.resumeConfirmed(job, nestedPending);
            return;
          }
          await controller.executeEffects(
            answerResult.effects.filter((fx) => fx.effect !== "PersistState")
          );
          return;
        }

        if (outcome.kind === "needs_input") {
          // FIX 2: nested INPUT — fire FSM event, re-arm INPUT waiter, loop
          log(
            `[pending] resumeWithAnswer: nested needs_input "${outcome.question}" — re-arming INPUT`
          );
          const nestedResult = transition(getFsmCtx(), {
            kind: "needs_input",
            jobId: currentPending.jobId ?? job.id,
            question: outcome.question,
            resumeSessionId: outcome.sessionId,
          });
          onFsmCtxChange(nestedResult.next);
          const inputEffects = nestedResult.effects;
          const inputAnswer = await controller.runInputGate(job, inputEffects);

          if (inputAnswer === null) {
            await controller.reportError(job, "Pregunta cancelada.", "User cancelled INPUT");
            onFsmCtxChange({ state: "IDLE", pending: null });
            await controller.executeEffects([{ effect: "PersistState" }]);
            return;
          }

          // Transition FSM to IDLE and loop with the new answer
          const inputAnswerResult = transition(getFsmCtx(), {
            kind: "answer",
            classified: "affirm",
          });
          currentPending = getFsmCtx().pending!;
          onFsmCtxChange(inputAnswerResult.next);
          await controller.executeEffects(
            inputAnswerResult.effects.filter((fx) => fx.effect === "PersistState")
          );
          currentAnswer = inputAnswer;
          continue;
        }
      }
    },

    async reportError(job: Job, voiceSummary: string, detail: string): Promise<void> {
      logError(`[queue] Error in job ${job.id}`, detail);
      await speakAndSend(voiceSummary).catch(() => undefined);
      await transport
        .sendText(job.chatId, `Error: ${truncate(detail, N_TEXT)}`)
        .catch(() => undefined);
    },
  };

  return controller;
}
