// grammY Bot wiring, auth guard, and S1 command handlers for Magrobot
// Design §1.3, §8

import { Bot } from "grammy";
import type { UserFromGetMe } from "grammy/types";
import type { Config } from "../../app/config.js";
import type { QueueProcessor } from "../../app/queue-processor.js";
import type { Job } from "../../core/types.js";
import type { FsmContext } from "../../core/fsm.js";
import { classifyAnswer, normalize } from "../../core/keywords.js";

// Inline keyboard callback_data values for GATE flow (must match transport.sendGateButtons)
export const BUTTON_EXECUTE = "execute";
export const BUTTON_DISCARD = "discard";

export interface BotDeps {
  cfg: Config;
  queue: QueueProcessor;
  /** Live FSM context accessor — used to route voice answers when GATE or RECOVERY is pending */
  getFsmCtx: () => FsmContext;
  /** Resolve a pending gate answer; null when no gate is waiting */
  resolveGateAnswer: ((answer: "affirm" | "discard") => void) | (() => null);
  /**
   * Dispatch a classified answer for RECOVERY state.
   * Provided by main.ts — owns the transition + executeEffects + ctx-update logic.
   */
  dispatchAnswer?: (classified: "affirm" | "negate") => Promise<void>;
  /** STT transcription function for voice answers during GATE or RECOVERY */
  transcribeVoice: (fileId: string) => Promise<string | null>;
  // Pre-resolved bot identity; skips the getMe network call (used by offline tests)
  botInfo?: UserFromGetMe;
}

export function createBot(deps: BotDeps): Bot {
  const { cfg, queue, getFsmCtx, resolveGateAnswer, dispatchAnswer, transcribeVoice } = deps;
  const bot = new Bot(cfg.botToken, deps.botInfo ? { botInfo: deps.botInfo } : undefined);

  // Auth guard: non-owner → silently drop (no log of content, per design)
  bot.use(async (ctx, next) => {
    const chatId = ctx.chat?.id ?? ctx.from?.id;
    if (chatId !== cfg.authorizedChatId) {
      // Silent drop — do NOT reply or log message content
      return;
    }
    await next();
  });

  // Voice message handler: route to gate resolver while GATE is pending, else enqueue
  bot.on("message:voice", async (ctx) => {
    const voice = ctx.message.voice;
    const chatId = ctx.chat.id;
    const fsmState = getFsmCtx().state;

    if (fsmState === "GATE") {
      // Voice received during GATE — transcribe and classify as gate answer
      const transcript = await transcribeVoice(voice.file_id).catch(() => null);
      if (!transcript) {
        await ctx.reply("No pude entender el audio. Usa los botones para responder.");
        return;
      }

      const classification = classifyAnswer(normalize(transcript), "gate");

      if (classification === "ambiguous") {
        // Per spec decision 20: discard pending gate, enqueue dictation as new task
        resolveGateAnswer("discard");
        await ctx.reply("No entendí la respuesta. La dictación queda como nueva tarea.");
        const newJob: Job = {
          id: crypto.randomUUID(),
          chatId,
          fileId: voice.file_id,
          transcript,
          repo: cfg.activeRepo ?? Object.keys(cfg.repos)[0] ?? "",
          sessionName: "default",
          enqueuedAt: new Date().toISOString(),
        };
        queue.enqueue(newJob);
        queue.advance().catch(() => undefined);
        return;
      }

      if (classification === "affirm") {
        resolveGateAnswer("affirm");
      } else {
        // negate or keyword → discard
        resolveGateAnswer("discard");
      }
      return;
    }

    if (fsmState === "RECOVERY") {
      // Voice received during RECOVERY — transcribe and classify as recovery answer
      const transcript = await transcribeVoice(voice.file_id).catch(() => null);
      if (!transcript) {
        await ctx.reply("No pude entender el audio. Usa los botones para responder.");
        return;
      }

      const classification = classifyAnswer(normalize(transcript), "recovery");

      if (classification === "affirm") {
        // Dispatch RECOVERY affirm — main.ts executes RequeueJobs effects
        await dispatchAnswer?.("affirm");
      } else if (classification === "negate") {
        // Dispatch RECOVERY negate — main.ts executes ClearQueue effects
        await dispatchAnswer?.("negate");
      } else {
        // ambiguous: per REQ-AMB-2 and spec §5.6, discard the recovery pending (negate),
        // notify the owner, and enqueue the dictation as a new task so it enters GATE
        await ctx.reply(
          "No entendí la respuesta, así que descarté la recuperación. Tu dictado queda como nueva tarea."
        );
        await dispatchAnswer?.("negate");
        const newJob: Job = {
          id: crypto.randomUUID(),
          chatId,
          fileId: voice.file_id,
          transcript,
          repo: cfg.activeRepo ?? Object.keys(cfg.repos)[0] ?? "",
          sessionName: "default",
          enqueuedAt: new Date().toISOString(),
        };
        queue.enqueue(newJob);
        queue.advance().catch(() => undefined);
      }
      return;
    }

    // Normal case: enqueue as new job
    const job: Job = {
      id: crypto.randomUUID(),
      chatId,
      fileId: voice.file_id,
      transcript: null,
      repo: cfg.activeRepo ?? Object.keys(cfg.repos)[0] ?? "",
      sessionName: "default",
      enqueuedAt: new Date().toISOString(),
    };

    queue.enqueue(job);

    // If more than one job is queued, send a notice
    const status = queue.status();
    if (status.queued.length > 0) {
      await ctx.reply(
        `Nota de voz en cola (posición ${status.queued.length + 1}). ` +
          `Termino la tarea actual primero.`
      );
    }

    // Advance the queue (non-blocking: fire-and-forget with error handling)
    queue.advance().catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      bot.api
        .sendMessage(chatId, `Error procesando tarea: ${detail}`)
        .catch(() => undefined);
    });
  });

  // /repos — list configured repos
  bot.command("repos", async (ctx) => {
    const repoList = Object.entries(cfg.repos)
      .map(([alias, repoPath]) => `• ${alias}: ${repoPath}`)
      .join("\n");

    await ctx.reply(
      repoList.length > 0
        ? `Repositorios configurados:\n${repoList}`
        : "No hay repositorios configurados."
    );
  });

  // /repo <alias> — switch active repo
  bot.command("repo", async (ctx) => {
    const alias = ctx.match?.trim();
    if (!alias) {
      await ctx.reply("Uso: /repo <alias>");
      return;
    }
    if (!cfg.repos[alias]) {
      await ctx.reply(
        `Repositorio "${alias}" no encontrado. Usa /repos para ver la lista.`
      );
      return;
    }
    cfg.activeRepo = alias;
    await ctx.reply(`Repositorio activo: ${alias}`);
  });

  // /text — switch to text mode
  bot.command("text", async (ctx) => {
    cfg.mode = "text";
    await ctx.reply("Modo texto activado.");
  });

  // /status — show current task runtime and repo
  bot.command("status", async (ctx) => {
    const status = queue.status();
    if (!status.current) {
      const queuedCount = status.queued.length;
      await ctx.reply(
        queuedCount > 0
          ? `Sin tarea activa. ${queuedCount} tarea(s) en cola.`
          : "Sin tareas activas ni en cola."
      );
      return;
    }

    const elapsedSec = Math.floor((status.runtimeMs ?? 0) / 1000);
    const mm = Math.floor(elapsedSec / 60).toString().padStart(2, "0");
    const ss = (elapsedSec % 60).toString().padStart(2, "0");
    await ctx.reply(
      `Tarea activa en repo "${status.current.repo}" — ${mm}:${ss} transcurridos.\n` +
        `${status.queued.length} tarea(s) en cola.`
    );
  });

  // /help — list available commands
  bot.command("help", async (ctx) => {
    await ctx.reply(
      "Comandos disponibles:\n" +
        "/repos — listar repositorios\n" +
        "/repo <alias> — cambiar repositorio activo\n" +
        "/text — modo texto\n" +
        "/status — estado actual\n" +
        "/help — esta ayuda"
    );
  });

  // Error handler — uses bot.api.sendMessage (ctx may be stale)
  bot.catch((err) => {
    const chatId = err.ctx?.chat?.id ?? cfg.authorizedChatId;
    const detail = err.error instanceof Error ? err.error.message : String(err.error);
    bot.api
      .sendMessage(chatId, `Error interno: ${detail}`)
      .catch(() => undefined);
  });

  return bot;
}

// Extend Config with runtime-mutable fields used by bot handlers
declare module "../../app/config.js" {
  interface Config {
    activeRepo?: string;
    mode?: "text" | "driving";
  }
}
