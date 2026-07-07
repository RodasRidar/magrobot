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

  // If there were pending jobs on restart → RECOVERY
  const needsRecovery =
    initialState.pending !== null || initialState.queue.length > 0;

  if (needsRecovery) {
    const recoveryResult = transition(fsmCtx, { kind: "recovery_needed" });
    fsmCtx = recoveryResult.next;
  }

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
  });

  // 9. Create queue processor
  const queue = createQueueProcessor({
    fsmCtx,
    onFsmCtxChange: (ctx) => { fsmCtx = ctx; },
    pendingController,
    runner,
    stt,
    store,
  });

  // 10. Wire bot with queue
  const botInstance = createBot({ cfg, queue });

  // Handle inline button callbacks for GATE (Execute/Discard)
  botInstance.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    if (answerResolve) {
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

  // 11. If recovery needed, run recovery flow
  if (needsRecovery) {
    log("[main] Recovery mode: announcing pending tasks");
    const recoveryResult = transition(fsmCtx, { kind: "recovery_needed" });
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
