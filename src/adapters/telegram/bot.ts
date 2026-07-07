// grammY Bot wiring, auth guard, and S1+S2 command handlers for Magrobot
// Design §1.3, §8

import { Bot } from "grammy";
import type { UserFromGetMe } from "grammy/types";
import type { Config } from "../../app/config.js";
import type { QueueProcessor } from "../../app/queue-processor.js";
import type { Job } from "../../core/types.js";
import type { FsmContext } from "../../core/fsm.js";
import type { AnswerClass } from "../../core/keywords.js";
import { classifyAnswer, matchKeyword, normalize } from "../../core/keywords.js";

// Inline keyboard callback_data values for GATE flow (must match transport.sendGateButtons)
export const BUTTON_EXECUTE = "execute";
export const BUTTON_DISCARD = "discard";

export interface BotDeps {
  cfg: Config;
  queue: QueueProcessor;
  /** Live FSM context accessor — used to route voice answers when GATE or RECOVERY is pending */
  getFsmCtx: () => FsmContext;
  /** Resolve a pending gate/confirm/dirty-repo answer; called with the AnswerClass */
  resolveGateAnswer: ((answer: AnswerClass) => void) | (() => null);
  /**
   * Dispatch a classified answer for RECOVERY state.
   * Provided by main.ts — owns the transition + executeEffects + ctx-update logic.
   */
  dispatchAnswer?: (classified: "affirm" | "negate") => Promise<void>;
  /**
   * Dispatch an INPUT_PENDING answer (free-text relay back to claude).
   * Provided by main.ts.
   */
  dispatchInputAnswer?: (text: string) => Promise<void>;
  /**
   * Cancel the current INPUT_PENDING (escape hatch: cancel/discard during INPUT).
   * Provided by main.ts. Resolves the waitForInputAnswer promise with null.
   * WARNING-D: without this, cancel/discard during INPUT hits a null answerResolve → user stuck.
   */
  cancelInputAnswer?: () => void;
  /** STT transcription function for voice answers during any pending state */
  transcribeVoice: (fileId: string) => Promise<string | null>;
  // Pre-resolved bot identity; skips the getMe network call (used by offline tests)
  botInfo?: UserFromGetMe;
}

export function createBot(deps: BotDeps): Bot {
  const {
    cfg,
    queue,
    getFsmCtx,
    resolveGateAnswer,
    dispatchAnswer,
    dispatchInputAnswer,
    cancelInputAnswer,
    transcribeVoice,
  } = deps;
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

  // Voice message handler: route to correct pending state resolver, else enqueue
  bot.on("message:voice", async (ctx) => {
    const voice = ctx.message.voice;
    const chatId = ctx.chat.id;
    const fsmCtx = getFsmCtx();
    const fsmState = fsmCtx.state;

    if (fsmState === "GATE" || fsmState === "CONFIRM" || fsmState === "DIRTY_REPO") {
      // Voice received during a yes/no pending — transcribe and classify
      const transcript = await transcribeVoice(voice.file_id).catch(() => null);
      if (!transcript) {
        await ctx.reply("No pude entender el audio. Usa los botones para responder.");
        return;
      }

      const pendingType = fsmState === "GATE"
        ? "gate"
        : fsmState === "CONFIRM"
          ? "confirm"
          : "dirty_repo";

      // Check for reserved keyword first (REQ-KW-1)
      const norm = normalize(transcript);
      const kw = matchKeyword(norm);
      if (kw && (kw.keyword === "cancel" || kw.keyword === "discard")) {
        resolveGateAnswer("negate");
        return;
      }

      const classification = classifyAnswer(transcript, pendingType);

      if (classification === "ambiguous") {
        // Per spec decision 20: for GATE, discard pending and enqueue dictation as new task.
        // For CONFIRM/DIRTY_REPO ambiguous → also discard (FSM handles the EnqueueAsTask).
        resolveGateAnswer("ambiguous");
        return;
      }

      if (classification === "affirm") {
        resolveGateAnswer("affirm");
        return;
      }

      if (classification === "negate") {
        resolveGateAnswer("negate");
        return;
      }

      // WARNING-C: keyword classification in a yes/no pending.
      // cancel/discard are already handled above (negate). Any OTHER command keyword
      // (status, repos, etc.) must NOT silently abort the pending — that violates §3.2/REQ-KW.
      // Handle the command and leave the pending intact (re-prompt).
      // kw is already the matched keyword (if any); cancel/discard were handled earlier.
      if (kw) {
        // Execute the command inline without resolving the gate
        if (kw.keyword === "status") {
          const status = queue.status();
          const msg = status.current
            ? `Tarea activa en repo "${status.current.repo}". Pendiente: ${fsmCtx.state}.`
            : `Sin tareas activas. Pendiente: ${fsmCtx.state}.`;
          await ctx.reply(msg + "\nPor favor responde con sí/no (o usa los botones).");
        } else if (kw.keyword === "repos") {
          const repoList = Object.entries(cfg.repos)
            .map(([alias]) => `• ${alias}`)
            .join("\n");
          await ctx.reply(
            (repoList.length > 0 ? `Repositorios: ${repoList}` : "Sin repositorios.") +
              "\nPendiente en espera, por favor responde con sí/no."
          );
        } else if (kw.keyword === "help") {
          await ctx.reply("Responde sí/dale/procede/go/yes para confirmar, no para cancelar.");
        } else {
          // Any other command keyword: inform and re-prompt
          await ctx.reply("Hay una confirmación pendiente. Por favor respondé sí/no (o usá los botones).");
        }
        // Pending remains intact — do NOT call resolveGateAnswer
      }
      return;
    }

    if (fsmState === "INPUT") {
      // Voice received during INPUT_PENDING — relay free text as answer
      const transcript = await transcribeVoice(voice.file_id).catch(() => null);
      if (!transcript) {
        await ctx.reply("No pude entender el audio.");
        return;
      }

      // Check for /text keyword escape hatch (REQ-INPUT-4, WARNING-D)
      const norm = normalize(transcript);
      const kw = matchKeyword(norm);
      if (kw?.keyword === "cancel" || kw?.keyword === "discard") {
        // Abort INPUT via the dedicated cancel path — resolveGateAnswer has no answerResolve
        // during INPUT (it is null), so calling it is a no-op that leaves the user stuck.
        if (cancelInputAnswer) {
          cancelInputAnswer();
        }
        await ctx.reply("Pregunta cancelada.");
        return;
      }

      // Any other text is the answer to the INPUT_PENDING question
      if (dispatchInputAnswer) {
        await dispatchInputAnswer(transcript);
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

      const classification = classifyAnswer(transcript, "recovery");
      const recovNorm = normalize(transcript);
      const recovKw = matchKeyword(recovNorm);

      if (classification === "affirm") {
        await dispatchAnswer?.("affirm");
      } else if (classification === "negate") {
        await dispatchAnswer?.("negate");
      } else if (classification === "keyword" && recovKw) {
        // WARNING-C: keyword during RECOVERY.
        // cancel/discard → discard the recovery (negate). Do NOT enqueue "cancel" as a task.
        if (recovKw.keyword === "cancel" || recovKw.keyword === "discard") {
          await dispatchAnswer?.("negate");
        } else {
          // Other command keywords (status, repos, etc.) → execute without resolving RECOVERY.
          if (recovKw.keyword === "status") {
            const status = queue.status();
            await ctx.reply(
              `${status.current ? `Tarea activa en "${status.current.repo}".` : "Sin tareas activas."} Recovery en espera, por favor responde sí/no.`
            );
          } else if (recovKw.keyword === "repos") {
            const repoList = Object.entries(cfg.repos).map(([a]) => `• ${a}`).join("\n");
            await ctx.reply(
              (repoList || "Sin repositorios.") + "\nRecovery en espera, por favor responde sí/no."
            );
          } else {
            await ctx.reply("Recovery en espera. Por favor respondé sí o no para continuar.");
          }
          // Recovery remains intact — do NOT call dispatchAnswer
        }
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

    // IDLE: check for reserved keywords before enqueuing (REQ-KW-1)
    // Transcription happens asynchronously in the queue-processor; we check inline for keywords
    // that are transcribed before enqueueing (the voice note is transcribed in runTranscription).
    // For keyword detection at enqueue time, we rely on queue-processor's keyword check.
    // In IDLE, just enqueue and advance.
    const job: Job = {
      id: crypto.randomUUID(),
      chatId,
      fileId: voice.file_id,
      transcript: null,
      repo: cfg.activeRepo ?? Object.keys(cfg.repos)[0] ?? "",
      sessionName: cfg.activeSessionName ?? "default",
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

  // /cancel — kill the active claude process group (REQ-SEC, §3.1).
  // During INPUT there is no claude process in flight (it exited after emitting <needs_input>),
  // so cancelCurrent() alone would leave waitForInputAnswer unresolved and the queue stuck.
  // /cancel is the natural "get me out of here" command, so also release the INPUT waiter.
  bot.command("cancel", async (ctx) => {
    queue.cancelCurrent();
    if (getFsmCtx().state === "INPUT" && cancelInputAnswer) {
      cancelInputAnswer();
    }
    await ctx.reply("Solicitud de cancelación enviada.");
  });

  // /discard — discard the current pending state (keyword alias).
  // FIX 3: state-aware — during INPUT the answerResolve is null (it tracks GATE/CONFIRM/DIRTY_REPO
  // only), so resolveGateAnswer is a no-op that leaves waitForInputAnswer unresolved → queue stuck.
  // During INPUT we must call cancelInputAnswer() instead, mirroring the voice handler (line ~161).
  bot.command("discard", async (ctx) => {
    const fsmState = getFsmCtx().state;
    if (fsmState === "INPUT") {
      if (cancelInputAnswer) {
        cancelInputAnswer();
      }
      await ctx.reply("Pregunta cancelada.");
    } else if (fsmState !== "IDLE") {
      resolveGateAnswer("negate");
      await ctx.reply("Pendiente descartado.");
    } else {
      await ctx.reply("No hay ninguna tarea pendiente activa.");
    }
  });

  // /driving — enable driving mode (REQ-DRIVE-1)
  bot.command("driving", async (ctx) => {
    cfg.mode = "driving";
    await ctx.reply("Modo conducción activado.");
  });

  // /walking — disable driving mode (REQ-DRIVE-1)
  bot.command("walking", async (ctx) => {
    cfg.mode = "text";
    await ctx.reply("Modo texto activado.");
  });

  // /new [name] — create and switch to a fresh named session (REQ-REPO-5)
  bot.command("new", async (ctx) => {
    const sessionName = ctx.match?.trim() || "default";
    const activeRepo = cfg.activeRepo ?? Object.keys(cfg.repos)[0] ?? "";
    if (!activeRepo) {
      await ctx.reply("No hay repositorio activo. Usa /repo <alias> primero.");
      return;
    }
    // Create fresh session (sessionId: null = fresh next run)
    if (!cfg.repoSessions) cfg.repoSessions = {};
    if (!cfg.repoSessions[activeRepo]) cfg.repoSessions[activeRepo] = {};
    cfg.repoSessions[activeRepo]![sessionName] = { sessionId: null, startedAt: null };
    cfg.activeSessionName = sessionName;
    await ctx.reply(`Sesión "${sessionName}" creada y activada en ${activeRepo}.`);
  });

  // /session <name> — switch to an existing named session (REQ-REPO-5)
  bot.command("session", async (ctx) => {
    const sessionName = ctx.match?.trim();
    if (!sessionName) {
      await ctx.reply("Uso: /session <nombre>");
      return;
    }
    const activeRepo = cfg.activeRepo ?? Object.keys(cfg.repos)[0] ?? "";
    if (!activeRepo) {
      await ctx.reply("No hay repositorio activo. Usa /repo <alias> primero.");
      return;
    }
    cfg.activeSessionName = sessionName;
    await ctx.reply(`Sesión activa: "${sessionName}" en ${activeRepo}.`);
  });

  // /sessions — list all named sessions for the active repo (REQ-REPO-5)
  bot.command("sessions", async (ctx) => {
    const activeRepo = cfg.activeRepo ?? Object.keys(cfg.repos)[0] ?? "";
    if (!activeRepo) {
      await ctx.reply("No hay repositorio activo. Usa /repo <alias> primero.");
      return;
    }
    const sessions = cfg.repoSessions?.[activeRepo] ?? { default: { sessionId: null, startedAt: null } };
    const current = cfg.activeSessionName ?? "default";
    const list = Object.keys(sessions)
      .map((name) => `${name === current ? "▶ " : "  "}${name}`)
      .join("\n");
    await ctx.reply(`Sesiones en ${activeRepo}:\n${list}`);
  });

  // /help — list available commands
  bot.command("help", async (ctx) => {
    await ctx.reply(
      "Comandos disponibles:\n" +
        "/repos — listar repositorios\n" +
        "/repo <alias> — cambiar repositorio activo\n" +
        "/text — modo texto\n" +
        "/driving — modo conducción\n" +
        "/walking — modo texto (alias)\n" +
        "/status — estado actual\n" +
        "/cancel — cancelar tarea activa\n" +
        "/discard — descartar pendiente actual\n" +
        "/new [nombre] — nueva sesión\n" +
        "/session <nombre> — cambiar sesión\n" +
        "/sessions — listar sesiones\n" +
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
    activeSessionName?: string;
    mode?: "text" | "driving";
    repoSessions?: Record<string, Record<string, import("../../core/types.js").RepoSession>>;
  }
}
