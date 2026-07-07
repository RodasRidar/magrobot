// TTS adapter: text → AIFF via say → OGG/Opus via ffmpeg
// per design §9.2 exact command lines

import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import type { Config } from "../../app/config.js";

export interface Tts {
  synthesize(text: string, jobId?: string): Promise<string>;
}

export function createTts(cfg: Config): Tts {
  return {
    async synthesize(text: string, jobId?: string): Promise<string> {
      const id = jobId ?? "tts-" + Date.now();
      const tmpDir = path.join(os.tmpdir(), "magrobot", id);
      await fs.mkdir(tmpDir, { recursive: true });

      const aiffPath = path.join(tmpDir, "out.aiff");
      const oggPath = path.join(tmpDir, "reply.ogg");

      // Step 1: text → AIFF via Paulina voice
      // Note: exec-array spawn, no shell quoting needed
      await runProcess("say", [
        "-v", cfg.sayVoice,
        "-o", aiffPath,
        text,
      ], "say TTS");

      // Step 2: AIFF → OGG/Opus (Telegram waveform requirements)
      await runProcess(cfg.ffmpegBin, [
        "-y",
        "-i", aiffPath,
        "-c:a", "libopus",
        "-b:a", "32k",
        "-ar", "48000",
        "-ac", "1",
        "-vbr", "on",
        "-application", "voip",
        oggPath,
      ], "ffmpeg AIFF→OGG");

      return oggPath;
    },
  };
}

function runProcess(
  bin: string,
  args: string[],
  label: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stderrChunks: Buffer[] = [];
    proc.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    proc.on("close", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        const detail = Buffer.concat(stderrChunks).toString("utf-8").trim();
        reject(
          new Error(
            `[${label}] exited with code=${code} signal=${signal}.\n${detail}`
          )
        );
      }
    });

    proc.on("error", (err) => {
      reject(new Error(`[${label}] spawn error: ${err.message}`));
    });
  });
}
