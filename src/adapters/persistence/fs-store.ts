// Filesystem-backed atomic state store for Magrobot
// Implements temp+fsync+rename strategy per design §5.3

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { emptyState, serialize, validateState, StateValidationError } from "../../core/state-schema.js";
import type { BotState } from "../../core/state-schema.js";

export interface StateStore {
  load(): Promise<BotState>;
  save(state: BotState): Promise<void>;
}

export function createFsStore(statePath: string): StateStore {
  return {
    async load(): Promise<BotState> {
      let raw: string;
      try {
        raw = await fs.readFile(statePath, "utf-8");
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          // No state file yet — start fresh
          return emptyState();
        }
        throw err;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        await backupCorrupt(statePath);
        console.warn(`[magrobot] State file corrupt (invalid JSON). Backed up, starting fresh.`);
        return emptyState();
      }

      try {
        return validateState(parsed);
      } catch (err: unknown) {
        if (err instanceof StateValidationError) {
          await backupCorrupt(statePath);
          console.warn(`[magrobot] State validation failed: ${err.message}. Backed up, starting fresh.`);
          return emptyState();
        }
        throw err;
      }
    },

    async save(state: BotState): Promise<void> {
      const tmp = `${statePath}.tmp.${process.pid}`;
      const data = serialize(state);

      const fh = await fs.open(tmp, "w");
      try {
        await fh.writeFile(data, "utf-8");
        await fh.sync();
      } finally {
        await fh.close();
      }

      await fs.rename(tmp, statePath);
    },
  };
}

async function backupCorrupt(statePath: string): Promise<void> {
  const backupPath = `${statePath}.corrupt.${Date.now()}`;
  try {
    await fs.rename(statePath, backupPath);
  } catch {
    // If rename fails, try a copy then delete
    try {
      await fs.copyFile(statePath, backupPath);
      await fs.unlink(statePath);
    } catch {
      // Best effort — continue with empty state regardless
    }
  }
}
