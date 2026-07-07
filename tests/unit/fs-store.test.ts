import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createFsStore } from "../../src/adapters/persistence/fs-store.js";
import { emptyState, serialize } from "../../src/core/state-schema.js";
import type { BotState } from "../../src/core/state-schema.js";

let tmpDir: string;
let statePath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "magrobot-test-"));
  statePath = path.join(tmpDir, "state.json");
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function buildState(overrides: Partial<BotState> = {}): BotState {
  return {
    ...emptyState(),
    activeRepo: "testrepo",
    repos: {
      testrepo: {
        path: "/home/user/testrepo",
        sessions: { default: { sessionId: null, startedAt: null } },
      },
    },
    ...overrides,
  };
}

describe("fs-store", () => {
  it("returns emptyState when no file exists", async () => {
    const store = createFsStore(statePath);
    const state = await store.load();
    expect(state.queue).toHaveLength(0);
    expect(state.pending).toBeNull();
  });

  it("save then load roundtrips correctly", async () => {
    const store = createFsStore(statePath);
    const original = buildState();
    await store.save(original);
    const loaded = await store.load();
    expect(loaded.activeRepo).toBe("testrepo");
    expect(loaded.repos["testrepo"]?.path).toBe("/home/user/testrepo");
  });

  it("save is idempotent on repeated calls", async () => {
    const store = createFsStore(statePath);
    const state = buildState();
    await store.save(state);
    await store.save(state);
    await store.save(state);
    const loaded = await store.load();
    expect(loaded.activeRepo).toBe("testrepo");
  });

  it("stale .tmp file on disk does NOT corrupt load (reads authoritative file)", async () => {
    const store = createFsStore(statePath);
    const state = buildState();
    await store.save(state);

    // Simulate a stale temp file left from a previous crash
    const staleTemp = `${statePath}.tmp.99999`;
    await fs.writeFile(staleTemp, "CORRUPT CONTENT", "utf-8");

    // load should still return the good state from the authoritative file
    const loaded = await store.load();
    expect(loaded.activeRepo).toBe("testrepo");

    // Clean up stale temp
    await fs.unlink(staleTemp);
  });

  it("concurrent update() calls all apply without losing writes", async () => {
    // Fix 2: N concurrent update() calls that each push to queue must all be present at the end
    const store = createFsStore(statePath);
    // Start from an empty queue
    await store.save(emptyState());

    const N = 20;
    // Fire all updates concurrently — each appends one item to the queue
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        store.update((state) => {
          state.queue.push({
            id: `job-${i}`,
            chatId: 1,
            fileId: `file-${i}`,
            transcript: null,
            repo: "r",
            sessionName: "default",
            enqueuedAt: new Date().toISOString(),
          });
        })
      )
    );

    const final = await store.load();
    expect(final.queue).toHaveLength(N);
    // Every id must be present (no lost updates)
    const ids = new Set(final.queue.map((j) => j.id));
    for (let i = 0; i < N; i++) {
      expect(ids.has(`job-${i}`)).toBe(true);
    }
  });

  it("corrupt JSON at statePath triggers backup rename + emptyState return", async () => {
    // Write invalid JSON to the state file
    await fs.writeFile(statePath, "{ this is not json }", "utf-8");

    const store = createFsStore(statePath);
    const loaded = await store.load();

    // Should return empty state
    expect(loaded.queue).toHaveLength(0);
    expect(loaded.pending).toBeNull();

    // The original file should be gone (backed up)
    const exists = await fs
      .access(statePath)
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(false);

    // A backup file should exist
    const files = await fs.readdir(tmpDir);
    const backup = files.find((f) => f.includes(".corrupt."));
    expect(backup).toBeDefined();
  });
});
