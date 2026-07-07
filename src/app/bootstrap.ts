// Preflight checks for Magrobot — validates all required binaries and config
// S1 implements checks 1–7; check 8 (glob-semantics probe) is S2.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Config } from "./config.js";

const execFileAsync = promisify(execFile);

export async function preflight(cfg: Config): Promise<Config> {
  // Check 1: BOT_TOKEN + AUTHORIZED_CHAT_ID present (already validated in config.ts)
  if (!cfg.botToken || !cfg.authorizedChatId) {
    fail("BOT_TOKEN and AUTHORIZED_CHAT_ID are required.", "Set them in your .env file.");
  }

  // Check 2: repos.json parses, has ≥1 entry, each path is a real directory
  const repoAliases = Object.keys(cfg.repos);
  if (repoAliases.length === 0) {
    fail("repos.json must contain at least one repo entry.", "Edit repos.json to add a repo.");
  }
  for (const alias of repoAliases) {
    const repoPath = cfg.repos[alias]!;
    try {
      const stat = await fs.stat(repoPath);
      if (!stat.isDirectory()) {
        fail(
          `Repo path for "${alias}" is not a directory: ${repoPath}`,
          "Update repos.json with the correct absolute path to your git repository."
        );
      }
    } catch {
      fail(
        `Repo path for "${alias}" does not exist: ${repoPath}`,
        "Update repos.json with the correct absolute path to your git repository."
      );
    }
  }

  // Check 3: resolve whisper binary (whisper-cli → whisper-cpp → main)
  const resolvedWhisper = await resolveWhisperBin();
  if (!resolvedWhisper) {
    fail(
      "whisper binary not found (tried: whisper-cli, whisper-cpp, main).",
      "Install whisper.cpp: brew install whisper-cpp"
    );
  }
  cfg = { ...cfg, whisperBin: resolvedWhisper! };

  // Check 4: whisper model file exists
  try {
    await fs.access(cfg.whisperModel);
  } catch {
    fail(
      `Whisper model not found at: ${cfg.whisperModel}`,
      `Download a model: whisper-cpp --download-model small\n` +
        `Or set WHISPER_MODEL in .env to the correct path.`
    );
  }

  // Check 5: ffmpeg present AND libopus available
  const ffmpegBin = await which("ffmpeg");
  if (!ffmpegBin) {
    fail(
      "ffmpeg not found on PATH.",
      "Install it: brew install ffmpeg"
    );
  }
  cfg = { ...cfg, ffmpegBin: ffmpegBin! };

  try {
    const { stdout } = await execFileAsync(ffmpegBin!, ["-codecs"], {
      timeout: 10000,
    });
    if (!stdout.includes("libopus") && !stdout.includes("opus")) {
      fail(
        "ffmpeg does not include libopus codec.",
        "Reinstall ffmpeg with libopus support: brew install ffmpeg"
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    fail(
      `ffmpeg -codecs failed: ${msg}`,
      "Ensure ffmpeg is correctly installed."
    );
  }

  // Check 6: Paulina TTS voice works
  try {
    await execFileAsync("say", ["-v", "Paulina", "test", "-o", "/tmp/mb_preflight.aiff"], {
      timeout: 15000,
    });
  } catch {
    fail(
      "Paulina TTS voice not available.",
      "Go to System Settings → Accessibility → Spoken Content and download the Paulina (Spanish Mexico) voice."
    );
  }

  // Check 7: claude CLI found and is ≥2.x
  const claudeBin = await which("claude");
  if (!claudeBin) {
    fail(
      "claude CLI not found on PATH.",
      "Install it: npm install -g @anthropic-ai/claude-code"
    );
  }
  cfg = { ...cfg, claudeBin: claudeBin! };

  try {
    const { stdout } = await execFileAsync(claudeBin!, ["--version"], {
      timeout: 10000,
    });
    const versionLine = stdout.trim();
    const versionMatch = versionLine.match(/(\d+)\.\d+\.\d+/);
    if (!versionMatch || parseInt(versionMatch[1]!, 10) < 2) {
      fail(
        `claude CLI version too old: ${versionLine}`,
        "Update claude: npm install -g @anthropic-ai/claude-code"
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    fail(
      `claude --version failed: ${msg}`,
      "Ensure the claude CLI is correctly installed."
    );
  }

  return cfg;
}

// Helper: find a binary on PATH, returns null if not found
async function which(bin: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("which", [bin], { timeout: 5000 });
    const result = stdout.trim();
    return result || null;
  } catch {
    return null;
  }
}

// Helper: try candidate whisper binary names in order
async function resolveWhisperBin(): Promise<string | null> {
  for (const name of ["whisper-cli", "whisper-cpp", "main"]) {
    const found = await which(name);
    if (found) return found;
  }
  return null;
}

// Helper: print actionable error and throw
function fail(message: string, hint: string): never {
  const text = `[Magrobot preflight] ${message}\n  → ${hint}`;
  process.stderr.write(text + "\n");
  throw new Error(text);
}
