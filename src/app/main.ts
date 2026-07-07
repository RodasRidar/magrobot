// Composition root — wires all adapters and app modules, starts the bot
// Design §1.3, §9.3

import * as os from "node:os";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadConfig } from "./config.js";
import { preflight } from "./bootstrap.js";
import { setLogPath, log, logError } from "./logger.js";
import { createFsStore } from "../adapters/persistence/fs-store.js";
import { createStt } from "../adapters/stt/transcribe.js";
import { createTts } from "../adapters/tts/speak.js";
import { createClaudeRunner } from "../adapters/claude/runner.js";
import { createTransport } from "../adapters/telegram/transport.js";
import { createBot } from "../adapters/telegram/bot.js";
import { createQueueProcessor } from "./queue-processor.js";
import { createPendingController } from "./pending-controller.js";
import { transition } from "../core/fsm.js";
import type { FsmContext } from "../core/fsm.js";
import type { AnswerClass } from "../core/keywords.js";
import type { Job } from "../core/types.js";
import {
  buildResumeAddendum,
  buildInputResumePrompt,
  BASE_SYSTEM_PROMPT,
} from "../core/voice-summary.js";
import { Bot } from "grammy";

// Startup sweep: remove stale magrobot temp dirs older than process start
async function sweepStaleTempDirs(): Promise<void> {
  const magroDir = path.join(os.tmpdir(), "magrobot");
  const startTime = Date.now();
  try {
    const entries = await fs.readdir(magroDir);
    for (const entry of entries) {
      const fullPath = path.join(magroDir, entry);
      try {
        const stat = await fs.stat(fullPath);
        if (stat.mtimeMs < startTime - 1000) {
          await fs.rm(fullPath, { recursive: true, force: true });
        }
      } catch {
        // Best effort
      }
    }
  } catch {
    // Temp dir may not exist yet — that's fine
  }
}

async function main(): Promise<void> {
  // 1. Load raw config
  let cfg = loadConfig();

  // 2. Set log path before anything else
  setLogPath(cfg.logPath);
  log("[main] Magrobot starting…");

  // 3. Run preflight checks
  try {
    cfg = await preflight(cfg);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[Magrobot] Preflight failed: ${detail}\n`);
    process.exit(1);
  }

  // 4. Sweep stale temp dirs
  await sweepStaleTempDirs();

  // 5. Initialize state store and load state
  const store = createFsStore(cfg.statePath);
  const initialState = await store.load();

  // 6. Initialize FSM context
  let fsmCtx: FsmContext = {
    state: "IDLE",
    pending: initialState.pending
      ? { ...initialState.pending }
      : null,
  };

  // Restore active repo from persisted state (REQ-REPO-1)
  if (initialState.activeRepo && cfg.repos[initialState.activeRepo]) {
    cfg.activeRepo = initialState.activeRepo;
  } else {
    // Default to first repo if saved activeRepo is no longer valid
    const firstRepo = Object.keys(cfg.repos)[0];
    if (firstRepo) cfg.activeRepo = firstRepo;
  }

  // Restore driving mode from state (REQ-DRIVE-4)
  if (initialState.mode === "driving") {
    cfg.mode = "driving";
  }

  // If there were pending jobs on restart → RECOVERY (dispatched after pendingController exists)
  const needsRecovery =
    initialState.pending !== null || initialState.queue.length > 0;

  // 7. Create adapters
  const stt = createStt(cfg);
  const tts = createTts(cfg);
  const runner = createClaudeRunner(cfg);

  const bot = new Bot(cfg.botToken);
  const transport = createTransport(bot);

  // 8. Create pending controller
  // answerResolve is called by the bot's voice/button handlers with the AnswerClass
  let answerResolve: ((answer: AnswerClass) => void) | null = null;
  // inputAnswerResolve is called by the bot's INPUT voice handler with the free-text answer
  // (null signals a cancel/escape). CRITICAL-1: the queue-processor blocks on this promise
  // so running=true is held until the resume completes inside the job lifecycle.
  let inputAnswerResolve: ((answer: string | null) => void) | null = null;

  // queue is declared before pendingController; closures capture it by reference and are
  // only called after queue is assigned below (Fix B — late-binding pattern).
  // eslint-disable-next-line prefer-const
  let queue: ReturnType<typeof createQueueProcessor> = undefined!;

  const pendingController = createPendingController({
    cfg,
    stt,
    tts,
    transport,
    runner,
    store,
    getFsmCtx: () => fsmCtx,
    onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
    waitForAnswer: (_job) =>
      new Promise<AnswerClass>((resolve) => {
        answerResolve = resolve;
      }),
    waitForInputAnswer: (_job) =>
      new Promise<string | null>((resolve) => {
        inputAnswerResolve = resolve;
      }),
    // EnqueueAsTask: create a text-only job and enqueue it (S2-T0 unification)
    onEnqueueAsTask: (text: string, repo: string, chatId: number) => {
      const job: Job = {
        id: crypto.randomUUID(),
        chatId,
        fileId: "",          // text-only job has no voice file
        transcript: text,    // already transcribed
        repo,
        sessionName: cfg.activeSessionName ?? "default",
        enqueuedAt: new Date().toISOString(),
      };
      queue.enqueue(job);
      queue.advance().catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        logError("[main] Error triggering advance() after EnqueueAsTask", detail);
      });
    },
    // Recovery NEGATE: wipe in-memory queue so restored jobs don't run (Fix B)
    onClearQueue: () => { queue.clear(); },
    // Recovery AFFIRM: FSM is now IDLE — kick advance() so restored jobs start (Fix B)
    onRequeueJobs: () => {
      queue.advance().catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        logError("[main] Error triggering advance() after recovery AFFIRM", detail);
      });
    },
    // ResumeConfirmed: resume claude session with strict allowlist (S2-T8)
    onResumeConfirmed: async (pending) => {
      const repoPath = cfg.repos[pending.repo];
      if (!repoPath || !pending.confirmedAction || !pending.resumeSessionId) {
        logError("[main] ResumeConfirmed: missing required pending fields", JSON.stringify(pending));
        return;
      }
      const addendum = buildResumeAddendum(pending.confirmedAction);
      const appendSystemPrompt = BASE_SYSTEM_PROMPT + "\n" + addendum;

      log(`[main] Resuming session with allowlist for: ${pending.confirmedAction}`);
      const outcome = await runner.run({
        prompt: "",   // empty prompt — resume continues from where it left off
        cwd: repoPath,
        resumeSessionId: pending.resumeSessionId,
        disallowedTools: [],
        allowedTools: pending.allowlist ?? [`Bash(${pending.confirmedAction}*)`],
        appendSystemPrompt,
        confirmedAction: pending.confirmedAction,
        sendTextAlert: (text) => {
          transport.sendText(cfg.authorizedChatId, text).catch(() => undefined);
        },
        onHeartbeat: () => {
          transport
            .sendHeartbeat(cfg.authorizedChatId, `Sigo trabajando… (acción confirmada)`)
            .catch(() => undefined);
        },
        // CRITICAL-2: log mid-stream events; outcome routing handles them below
        onNeedsConfirmation: (action, sessionId) => {
          log(`[audit/resume] nested needs_confirmation detected: ${action} (session: ${sessionId})`);
        },
        onNeedsInput: (question, sessionId) => {
          log(`[audit/resume] nested needs_input detected: ${question} (session: ${sessionId})`);
        },
        onAudit: (event) => {
          log(`[audit/resume] ${event.kind}: ${event.name ?? event.detail ?? ""}`);
        },
      });

      if (outcome.kind === "success") {
        const { extractBlock, truncate } = await import("../core/parse.js");
        const voiceText = extractBlock(outcome.result, "voice_summary") ?? truncate(outcome.result, 240);
        try {
          const oggPath = await tts.synthesize(voiceText);
          await transport.sendVoice(cfg.authorizedChatId, oggPath);
        } catch {
          await transport.sendText(cfg.authorizedChatId, voiceText).catch(() => undefined);
        }
        await transport.sendText(cfg.authorizedChatId, truncate(outcome.result, 3500));
      } else if (outcome.kind === "needs_confirmation") {
        // CRITICAL-2: resume emitted another needs_confirmation — re-enter CONFIRM pending
        log(`[main] ResumeConfirmed: nested needs_confirmation for "${outcome.action}" — re-entering CONFIRM`);
        const nestedResult = transition(fsmCtx, {
          kind: "needs_confirmation",
          jobId: pending.jobId ?? "",
          action: outcome.action,
          resumeSessionId: outcome.sessionId,
          // WARNING-B: preserve the original task transcript through chained confirmations
          taskTranscript: pending.taskTranscript,
        });
        fsmCtx = nestedResult.next;
        await pendingController.executeEffects(nestedResult.effects);
      } else if (outcome.kind === "needs_input") {
        // CRITICAL-2: resume emitted a needs_input — re-enter INPUT pending
        log(`[main] ResumeConfirmed: nested needs_input — re-entering INPUT`);
        const nestedResult = transition(fsmCtx, {
          kind: "needs_input",
          jobId: pending.jobId ?? "",
          question: outcome.question,
          resumeSessionId: outcome.sessionId,
        });
        fsmCtx = nestedResult.next;
        await pendingController.executeEffects(nestedResult.effects);
      } else if (outcome.kind === "error") {
        logError("[main] ResumeConfirmed error", outcome.detail);
        await transport
          .sendText(cfg.authorizedChatId, `Error en la acción confirmada: ${outcome.detail}`)
          .catch(() => undefined);
      }
    },
    // ResumeWithAnswer: resume claude session passing owner's answer (S2-T8)
    onResumeWithAnswer: async (pending, answer) => {
      const repoPath = cfg.repos[pending.repo];
      if (!repoPath || !pending.resumeSessionId) {
        logError("[main] ResumeWithAnswer: missing required pending fields", JSON.stringify(pending));
        return;
      }

      // Guard: answer must not be empty (WARNING-F — prevent empty-answer resume)
      if (!answer || answer.trim() === "") {
        logError("[main] ResumeWithAnswer: called with empty answer — aborting resume", JSON.stringify(pending));
        await transport
          .sendText(cfg.authorizedChatId, "No pude procesar la respuesta. Por favor intentá de nuevo.")
          .catch(() => undefined);
        return;
      }

      const prompt = buildInputResumePrompt(answer);
      log(`[main] Resuming INPUT session with answer: ${answer}`);

      const outcome = await runner.run({
        prompt,
        cwd: repoPath,
        resumeSessionId: pending.resumeSessionId,
        disallowedTools: cfg.disallowedTools,
        appendSystemPrompt: BASE_SYSTEM_PROMPT,
        onHeartbeat: () => {
          transport
            .sendHeartbeat(cfg.authorizedChatId, `Sigo trabajando… (respondiendo pregunta)`)
            .catch(() => undefined);
        },
        // CRITICAL-2: log mid-stream events; outcome routing handles them below
        onNeedsConfirmation: (action, sessionId) => {
          log(`[audit/input] nested needs_confirmation detected: ${action} (session: ${sessionId})`);
        },
        onNeedsInput: (question, sessionId) => {
          log(`[audit/input] nested needs_input detected: ${question} (session: ${sessionId})`);
        },
        onAudit: (event) => {
          log(`[audit/input] ${event.kind}: ${event.name ?? event.detail ?? ""}`);
        },
      });

      if (outcome.kind === "success") {
        const { extractBlock, truncate } = await import("../core/parse.js");
        const voiceText = extractBlock(outcome.result, "voice_summary") ?? truncate(outcome.result, 240);
        try {
          const oggPath = await tts.synthesize(voiceText);
          await transport.sendVoice(cfg.authorizedChatId, oggPath);
        } catch {
          await transport.sendText(cfg.authorizedChatId, voiceText).catch(() => undefined);
        }
        await transport.sendText(cfg.authorizedChatId, truncate(outcome.result, 3500));
      } else if (outcome.kind === "needs_confirmation") {
        // CRITICAL-2: input resume emitted a needs_confirmation — re-enter CONFIRM pending
        log(`[main] ResumeWithAnswer: nested needs_confirmation for "${outcome.action}" — re-entering CONFIRM`);
        const nestedResult = transition(fsmCtx, {
          kind: "needs_confirmation",
          jobId: pending.jobId ?? "",
          action: outcome.action,
          resumeSessionId: outcome.sessionId,
          // WARNING-B: no task transcript to carry from an INPUT resume
        });
        fsmCtx = nestedResult.next;
        await pendingController.executeEffects(nestedResult.effects);
      } else if (outcome.kind === "needs_input") {
        // CRITICAL-2: input resume emitted another needs_input — re-enter INPUT pending
        log(`[main] ResumeWithAnswer: nested needs_input — re-entering INPUT`);
        const nestedResult = transition(fsmCtx, {
          kind: "needs_input",
          jobId: pending.jobId ?? "",
          question: outcome.question,
          resumeSessionId: outcome.sessionId,
        });
        fsmCtx = nestedResult.next;
        await pendingController.executeEffects(nestedResult.effects);
      } else if (outcome.kind === "error") {
        logError("[main] ResumeWithAnswer error", outcome.detail);
        await transport
          .sendText(cfg.authorizedChatId, `Error al continuar la tarea: ${outcome.detail}`)
          .catch(() => undefined);
      }
    },
  });

  // 9. Create queue processor
  queue = createQueueProcessor({
    getFsmCtx: () => fsmCtx,
    onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
    pendingController,
    runner,
    stt,
    store,
    persistQueue: async (jobs) => {
      await store.update((state) => { state.queue = jobs; });
    },
  });

  // 9b. Restore persisted jobs into the in-memory queue (Fix B — REQ-PERSIST-1)
  for (const job of initialState.queue) {
    queue.enqueue(job);
  }
  if (initialState.queue.length > 0) {
    log(`[main] Restored ${initialState.queue.length} job(s) from persisted queue`);
  }

  /**
   * Dispatch a classified answer for RECOVERY state.
   */
  async function dispatchRecoveryAnswer(classified: "affirm" | "negate"): Promise<void> {
    const currentCtx = fsmCtx;
    if (currentCtx.state !== "RECOVERY") return;
    const result = transition(currentCtx, { kind: "answer", classified });
    fsmCtx = result.next;
    await pendingController.executeEffects(result.effects);
  }

  /**
   * Dispatch an INPUT_PENDING answer.
   * CRITICAL-1: The queue-processor now blocks on waitForInputAnswer, so all we do here
   * is resolve that promise with the answer text. The queue-processor handles the FSM
   * transition and resume inline under the job lifecycle (running=true throughout).
   */
  async function dispatchInputAnswer(text: string): Promise<void> {
    if (fsmCtx.state !== "INPUT") return;
    if (inputAnswerResolve) {
      inputAnswerResolve(text);
      inputAnswerResolve = null;
    }
  }

  // 10. Wire bot with queue
  const botInstance = createBot({
    cfg,
    queue,
    getFsmCtx: () => fsmCtx,
    resolveGateAnswer: (answer: AnswerClass) => {
      if (answerResolve) {
        answerResolve(answer);
        answerResolve = null;
      }
    },
    cancelInputAnswer: () => {
      // WARNING-D: resolve the INPUT wait with null (signals cancellation to queue-processor)
      if (inputAnswerResolve) {
        inputAnswerResolve(null);
        inputAnswerResolve = null;
      }
    },
    dispatchAnswer: dispatchRecoveryAnswer,
    dispatchInputAnswer,
    transcribeVoice: async (fileId: string) => {
      const ogaPath = await transport.downloadVoice(fileId);
      try {
        return await stt.transcribe(ogaPath);
      } finally {
        await fs.rm(path.dirname(ogaPath), { recursive: true, force: true }).catch(() => undefined);
      }
    },
  });

  // Handle inline button callbacks for GATE/CONFIRM/DIRTY_REPO and RECOVERY
  botInstance.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const currentState = fsmCtx.state;

    if (currentState === "RECOVERY") {
      if (data === "execute") {
        await dispatchRecoveryAnswer("affirm");
      } else if (data === "discard") {
        await dispatchRecoveryAnswer("negate");
      }
    } else if (answerResolve) {
      // GATE / CONFIRM / DIRTY_REPO button answers
      if (data === "execute") {
        answerResolve("affirm");
        answerResolve = null;
      } else if (data === "discard") {
        answerResolve("negate");
        answerResolve = null;
      }
    }
    await ctx.answerCallbackQuery();
  });

  // 11. If recovery needed, dispatch exactly once and execute effects
  if (needsRecovery) {
    log("[main] Recovery mode: announcing pending tasks");
    const recoveryResult = transition(fsmCtx, {
      kind: "recovery_needed",
      queuedCount: initialState.queue.length,
      pendingPrompt: initialState.pending?.prompt ?? null,
    });
    fsmCtx = recoveryResult.next;
    await pendingController.executeEffects(recoveryResult.effects);
  }

  // 12. Start grammY long polling
  log("[main] Starting Telegram bot polling…");
  await botInstance.start({
    onStart: () => {
      log("[main] Bot started successfully");
    },
  });
}

main().catch((err: unknown) => {
  const detail = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[Magrobot] Fatal error: ${detail}\n`);
  process.exit(1);
});
