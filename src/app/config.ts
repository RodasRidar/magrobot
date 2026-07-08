// Configuration loader for Magrobot voice agent
// Reads .env via process.env and repos.json from disk.

import * as fs from "node:fs";
import * as path from "node:path";

export interface Config {
  botToken: string;
  authorizedChatId: number;
  model?: string;                  // optional --model override
  heartbeatMs: number;             // default 180_000
  whisperBin: string;              // resolved at preflight
  whisperModel: string;            // ggml-small.bin path
  ffmpegBin: string;               // resolved at preflight
  sayVoice: string;                // "Paulina"
  disallowedTools: string[];       // default blocklist (overridable via MB_BLOCKLIST env)
  repos: Record<string, string>;   // alias -> abs path (from repos.json)
  statePath: string;               // BotState JSON file path
  logPath: string;                 // Magrobot.log path
  claudeBin: string;               // resolved at preflight
}

// Default blocklist per design §3.2 (glob-with-space syntax, verified)
const DEFAULT_BLOCKLIST: string[] = [
  "Bash(git push*)",
  "Bash(git push --force*)",
  "Bash(gh pr merge*)",
  "Bash(vercel*)",
  "Bash(vercel deploy*)",
  "Bash(npm publish*)",
  "Bash(pnpm publish*)",
  "Bash(yarn publish*)",
  "Bash(npx prisma migrate deploy*)",
  "Bash(pnpm prisma migrate deploy*)",
  "Bash(prisma migrate reset*)",
  "Bash(pnpm prisma:migrate*)",
  "Bash(rm -rf*)",
  "Bash(rm -fr*)",
  "Bash(git clean -fdx*)",
  "Bash(dropdb*)",
  "Bash(DROP TABLE*)",
  "Bash(DROP DATABASE*)",
];

/**
 * Parse the raw contents of repos.json.
 * Expected shape: a JSON object mapping alias -> absolute repo path,
 * e.g. { "magronat": "/Users/you/dev/magronat" }.
 * Throws with an actionable message on any malformed input.
 */
export function parseReposJson(raw: string): Record<string, string> {
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      'repos.json must be a JSON object mapping alias -> absolute path, e.g. { "magronat": "/Users/you/dev/magronat" }.'
    );
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    throw new Error("repos.json must define at least one repo.");
  }
  const repos: Record<string, string> = {};
  for (const [alias, repoPath] of entries) {
    if (typeof repoPath !== "string" || repoPath.trim() === "") {
      throw new Error(
        `repos.json entry "${alias}" must map to a non-empty absolute path string. Got: ${JSON.stringify(repoPath)}`
      );
    }
    repos[alias] = repoPath;
  }
  return repos;
}

export function loadConfig(): Config {
  const botToken = process.env["BOT_TOKEN"];
  if (!botToken || botToken.trim() === "") {
    throw new Error(
      "Missing required environment variable: BOT_TOKEN\n" +
        "Set it in your .env file or environment."
    );
  }

  const authorizedChatIdRaw = process.env["AUTHORIZED_CHAT_ID"];
  if (!authorizedChatIdRaw || authorizedChatIdRaw.trim() === "") {
    throw new Error(
      "Missing required environment variable: AUTHORIZED_CHAT_ID\n" +
        "Set it in your .env file (get your chat_id from @userinfobot)."
    );
  }
  const authorizedChatId = parseInt(authorizedChatIdRaw, 10);
  if (isNaN(authorizedChatId)) {
    throw new Error(
      `Invalid AUTHORIZED_CHAT_ID: "${authorizedChatIdRaw}" is not a number.`
    );
  }

  const heartbeatMs = parseInt(process.env["HEARTBEAT_MS"] ?? "180000", 10);

  // Default matches where setup.sh downloads the model on Apple Silicon Homebrew.
  const whisperModel =
    process.env["WHISPER_MODEL"] ??
    "/opt/homebrew/share/whisper-cpp/models/ggml-small.bin";

  const statePath =
    process.env["STATE_PATH"] ??
    path.join(process.cwd(), "magrobot.state.json");

  const logPath =
    process.env["LOG_PATH"] ?? path.join(process.cwd(), "Magrobot.log");

  // Parse and merge blocklist from env
  const extraBlocklist = (process.env["MB_BLOCKLIST"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const disallowedTools = [...DEFAULT_BLOCKLIST, ...extraBlocklist];

  // Load repos.json — a JSON object mapping alias -> absolute repo path.
  const reposJsonPath = path.join(process.cwd(), "repos.json");
  let repos: Record<string, string>;
  try {
    const raw = fs.readFileSync(reposJsonPath, "utf-8");
    repos = parseReposJson(raw);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to load repos.json: ${msg}`);
  }

  return {
    botToken,
    authorizedChatId,
    heartbeatMs,
    whisperBin: "whisper-cli", // resolved at preflight
    whisperModel,
    ffmpegBin: "ffmpeg",       // resolved at preflight
    sayVoice: "Paulina",
    disallowedTools,
    repos,
    statePath,
    logPath,
    claudeBin: "claude",       // resolved at preflight
  };
}
