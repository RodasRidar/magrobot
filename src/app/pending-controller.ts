// Effects interpreter for GATE + RECOVERY FSM states (S1)
// Receives FsmResult.effects and executes them via injected adapters
// Design §4.5

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Job } from "../core/types.js";
import type { FsmEffect, FsmContext } from "../core/fsm.js";
import type { Stt } from "../adapters/stt/transcribe.js";
import type { Tts } from "../adapters/tts/speak.js";
import type { Transport } from "../adapters/telegram/transport.js";
import type { ClaudeRunner } from "../adapters/claude/runner.js";
import type { StateStore } from "../adapters/persistence/fs-store.js";
import type { Config } from "./config.js";
import { extractBlock, truncate } from "../core/parse.js";
import { BASE_SYSTEM_PROMPT } from "../core/voice-summary.js";
import { log, logError } from "./logger.js";

// N_voice: 240 chars voice_summary fallback slice (design §8)
const N_VOICE = 240;
// N_text: 3500 chars for text detail (design §8)
const N_TEXT = 3500;

export interface PendingController {
  runTranscription(job: Job): Promise<string | null>;
  runGate(job: Job, transcription: string, effects: FsmEffect[]): Promise<"affirm" | "discard">;
  executeEffects(effects: FsmEffect[]): Promise<void>;
  runClaudeTask(job: Job): Promise<void>;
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
  onFsmCtxChange: (ctx: FsmContext) => void;
  // For gate: wait for the next answer voice/command
  waitForAnswer: (job: Job) => Promise<"affirm" | "discard">;
  /** Called on ClearQueue effect to also wipe the in-memory queue (Fix B). */
  onClearQueue?: () => void;
  /** Called on RequeueJobs effect (recovery AFFIRM) to trigger advance() after FSM→IDLE (Fix B). */
  onRequeueJobs?: () => void;
}

export function createPendingController(deps: PendingControllerDeps): PendingController {
  const { cfg, stt, tts, transport, runner, store, getFsmCtx, waitForAnswer, onClearQueue, onRequeueJobs } = deps;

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

  return {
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
    ): Promise<"affirm" | "discard"> {
      // Execute gate effects (Speak transcription, ShowButtons, PersistState)
      for (const fx of effects) {
        if (fx.effect === "Speak") {
          await speakAndSend(transcription);
        } else if (fx.effect === "ShowButtons") {
          // Send inline keyboard with transcription text so user sees what they said
          await transport.sendGateButtons(cfg.authorizedChatId, transcription);
        } else if (fx.effect === "PersistState") {
          const ctx = getFsmCtx();
          await store.update((state) => { state.pending = ctx.pending; });
        }
      }

      // Wait for owner answer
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
            await store.update((state) => { state.pending = ctx.pending; });
            break;
          }
          case "ShowButtons": {
            const ctx = getFsmCtx();
            const transcriptText = ctx.pending?.prompt ?? "";
            await transport.sendGateButtons(cfg.authorizedChatId, transcriptText);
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
          case "EnqueueAsTask":
            log(`[pending] EnqueueAsTask: ${fx.text}`);
            break;
          default:
            break;
        }
      }
    },

    async runClaudeTask(job: Job): Promise<void> {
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

      const outcome = await runner.run({
        prompt: job.transcript,
        cwd: repoPath,
        resumeSessionId,
        disallowedTools: cfg.disallowedTools,
        appendSystemPrompt: BASE_SYSTEM_PROMPT,
        onHeartbeat: () => {
          const elapsedMs = Date.now() - new Date(job.enqueuedAt).getTime();
          const mm = Math.floor(elapsedMs / 60000).toString().padStart(2, "0");
          const ss = Math.floor((elapsedMs % 60000) / 1000).toString().padStart(2, "0");
          transport
            .sendHeartbeat(
              job.chatId,
              `Sigo trabajando en ${job.repo}… ${mm}:${ss}`
            )
            .catch(() => undefined);
        },
        onNeedsConfirmation: (_action, _sessionId) => {
          // S2: full implementation
          log("[pending] needs_confirmation detected (S2 not yet implemented)");
        },
        onNeedsInput: (_question, _sessionId) => {
          // S2: full implementation
          log("[pending] needs_input detected (S2 not yet implemented)");
        },
        onAudit: (event) => {
          log(`[audit] ${event.kind}: ${event.name ?? event.detail ?? ""}`);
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
      } else if (outcome.kind === "error") {
        await this.reportError(job, "Ocurrió un error al ejecutar la tarea.", outcome.detail);
      } else {
        // needs_confirmation / needs_input: handled via runner callbacks (S2 stubs in S1)
        log(`[queue] Job ${job.id} ended awaiting user interaction (${outcome.kind})`);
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
}
