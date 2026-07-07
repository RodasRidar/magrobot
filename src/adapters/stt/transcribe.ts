// STT adapter: OGA → WAV via ffmpeg → transcription via whisper.cpp
// per design §9.1 exact command lines

import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import type { Config } from "../../app/config.js";

export interface Stt {
  transcribe(ogaPath: string): Promise<string | null>;
}

export function createStt(cfg: Config): Stt {
  return {
    async transcribe(ogaPath: string): Promise<string | null> {
      const jobId = path.basename(ogaPath, path.extname(ogaPath)) + "-" + Date.now();
      const tmpDir = path.join(os.tmpdir(), "magrobot", jobId);
      await fs.mkdir(tmpDir, { recursive: true });

      const wavPath = path.join(tmpDir, "input.wav");

      try {
        // Step 1: OGA → 16 kHz mono s16 WAV
        await runProcess(cfg.ffmpegBin, [
          "-y",
          "-i", ogaPath,
          "-ar", "16000",
          "-ac", "1",
          "-sample_fmt", "s16",
          wavPath,
        ], "ffmpeg OGA→WAV");

        // Step 2: whisper transcription
        await runProcess(cfg.whisperBin, [
          "-m", cfg.whisperModel,
          "-l", "es",
          "--output-txt",
          "-f", wavPath,
        ], "whisper transcription");

        // Step 3: read the output .txt file (whisper writes <wav>.txt)
        const txtPath = wavPath + ".txt";
        const transcription = (await fs.readFile(txtPath, "utf-8")).trim();

        return transcription.length > 0 ? transcription : null;
      } finally {
        // Clean up temp dir
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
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
