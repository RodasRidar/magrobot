// Timestamped append logger for Magrobot
// Never throws — all errors are swallowed (log failures must not crash the bot).

import * as fs from "node:fs";

let logPath = "./Magrobot.log";

export function setLogPath(p: string): void {
  logPath = p;
}

export function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.appendFileSync(logPath, line, "utf-8");
  } catch {
    // Never throw from logger
  }
}

export function logError(summary: string, detail: string): void {
  const line =
    `[${new Date().toISOString()}] ERROR: ${summary}\n` +
    `  Detail: ${detail}\n`;
  try {
    fs.appendFileSync(logPath, line, "utf-8");
  } catch {
    // Never throw from logger
  }
}
