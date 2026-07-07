// Filesystem-backed atomic state store for Magrobot
// Implements temp+fsync+rename strategy per design §5.3

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { emptyState, serialize, validateState, StateValidationError } from "../../core/state-schema.js";
import type { BotState } from "../../core/state-schema.js";

export interface StateStore {
  load(): Promise<BotState>;
  save(state: BotState): Promise<void>;
  /**
   * Atomically load → mutate → save, serialized through an internal write queue.
   * Concurrent update() calls are strictly sequenced so no update is lost.
   * Design §5.3.
   */
  update(mutator: (state: BotState) => void | BotState): Promise<void>;
}

export function createFsStore(statePath: string): StateStore {
  // Internal serial write queue — each operation chains on the previous one.
  // This prevents concurrent load-modify-save races across all callers (design §5.3).
  let writeChain: Promise<void> = Promise.resolve();

  async function loadInternal(): Promise<BotState> {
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
  }

  async function saveInternal(state: BotState): Promise<void> {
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
  }

  return {
    async load(): Promise<BotState> {
      return loadInternal();
    },

    async save(state: BotState): Promise<void> {
      // Route through the write chain so direct save() calls cannot interleave with update() calls.
      const pending = writeChain.then(() => saveInternal(state));
      writeChain = pending.then(() => undefined, () => undefined);
      return pending;
    },

    update(mutator: (state: BotState) => void | BotState): Promise<void> {
      // Chain strictly after the previous write so concurrent callers are serialized.
      const pending = writeChain.then(async () => {
        const state = await loadInternal();
        const result = mutator(state);
        await saveInternal(result !== undefined ? result : state);
      });
      // Capture the settled promise (resolved OR rejected) as the new tail of the chain
      // so a failed update does not permanently break subsequent updates.
      writeChain = pending.then(() => undefined, () => undefined);
      return pending;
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
