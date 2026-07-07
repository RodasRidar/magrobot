// grammY Bot wiring, auth guard, and S1 command handlers for Magrobot
// Design §1.3, §8

import { Bot, type Context } from "grammy";
import type { UserFromGetMe } from "grammy/types";
import type { Config } from "../../app/config.js";
import type { QueueProcessor } from "../../app/queue-processor.js";
import type { Job } from "../../core/types.js";

// Inline keyboard labels for GATE flow
export const BUTTON_EXECUTE = "Execute";
export const BUTTON_DISCARD = "Discard";

export interface BotDeps {
  cfg: Config;
  queue: QueueProcessor;
  // Pre-resolved bot identity; skips the getMe network call (used by offline tests)
  botInfo?: UserFromGetMe;
}

export function createBot(deps: BotDeps): Bot {
  const { cfg, queue } = deps;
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

  // Voice message handler: enqueue job, notify if queue non-empty
  bot.on("message:voice", async (ctx) => {
    const voice = ctx.message.voice;
    const chatId = ctx.chat.id;

    // Build the job
    const job: Job = {
      id: crypto.randomUUID(),
      chatId,
      fileId: voice.file_id,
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
        `Repositorio "${alias}" no encontrado. Usá /repos para ver la lista.`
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
