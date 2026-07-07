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
  // waitForAnswer is a simple promise that resolves when the owner sends a voice message
  // while the FSM is not IDLE. In S1 this is handled via the bot's voice handler.
  // We use a simple event-driven approach with a resolve callback.
  let answerResolve: ((answer: "affirm" | "discard") => void) | null = null;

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
      new Promise((resolve) => {
        answerResolve = resolve;
      }),
    // Recovery NEGATE: wipe in-memory queue so restored jobs don't run (Fix B)
    onClearQueue: () => { queue.clear(); },
    // Recovery AFFIRM: FSM is now IDLE — kick advance() so restored jobs start (Fix B)
    onRequeueJobs: () => {
      queue.advance().catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        logError("[main] Error triggering advance() after recovery AFFIRM", detail);
      });
    },
  });

  // 9. Create queue processor — uses live accessor so gate transitions see real current state
  queue = createQueueProcessor({
    getFsmCtx: () => fsmCtx,
    onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
    pendingController,
    runner,
    stt,
    store,
    // Persist queue slice to state file on every mutation (REQ-PERSIST-1)
    persistQueue: async (jobs) => {
      await store.update((state) => { state.queue = jobs; });
    },
  });

  // 9b. Restore persisted jobs into the in-memory queue (Fix B — REQ-PERSIST-1).
  // advance() is blocked while FSM is in RECOVERY (state !== "IDLE"), so jobs sit
  // safely until the user answers the recovery prompt.
  for (const job of initialState.queue) {
    queue.enqueue(job);
  }
  if (initialState.queue.length > 0) {
    log(`[main] Restored ${initialState.queue.length} job(s) from persisted queue`);
  }

  /**
   * Dispatch a classified answer for RECOVERY state.
   * Owns the transition + executeEffects + fsmCtx update so bot.ts stays pure.
   */
  async function dispatchRecoveryAnswer(classified: "affirm" | "negate"): Promise<void> {
    const currentCtx = fsmCtx;
    if (currentCtx.state !== "RECOVERY") return;
    const result = transition(currentCtx, { kind: "answer", classified });
    fsmCtx = result.next;
    await pendingController.executeEffects(result.effects);
  }

  // 10. Wire bot with queue
  const botInstance = createBot({
    cfg,
    queue,
    getFsmCtx: () => fsmCtx,
    resolveGateAnswer: (answer) => {
      if (answerResolve) {
        answerResolve(answer);
        answerResolve = null;
      }
    },
    dispatchAnswer: dispatchRecoveryAnswer,
    transcribeVoice: async (fileId: string) => {
      const ogaPath = await transport.downloadVoice(fileId);
      try {
        return await stt.transcribe(ogaPath);
      } finally {
        await fs.rm(path.dirname(ogaPath), { recursive: true, force: true }).catch(() => undefined);
      }
    },
  });

  // Handle inline button callbacks for GATE (Execute/Discard) and RECOVERY
  botInstance.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const currentState = fsmCtx.state;

    if (currentState === "RECOVERY") {
      // RECOVERY button answers are dispatched via dispatchRecoveryAnswer
      if (data === "execute") {
        await dispatchRecoveryAnswer("affirm");
      } else if (data === "discard") {
        await dispatchRecoveryAnswer("negate");
      }
    } else if (answerResolve) {
      // GATE button answers are resolved via the waitForAnswer promise
      if (data === "execute") {
        answerResolve("affirm");
        answerResolve = null;
      } else if (data === "discard") {
        answerResolve("discard");
        answerResolve = null;
      }
    }
    await ctx.answerCallbackQuery();
  });

  // 11. If recovery needed, dispatch exactly once and execute effects (Announce + PersistState)
  if (needsRecovery) {
    log("[main] Recovery mode: announcing pending tasks");
    const recoveryResult = transition(fsmCtx, {
      kind: "recovery_needed",
      // Pass real context so the FSM builds a meaningful announcement (Fix C)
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
