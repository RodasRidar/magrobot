// BotState schema definition, validation, and serialization for Magrobot
// This module is pure (no I/O). fs-store.ts handles the actual file operations.

import type { Job, Pending, RepoState } from "./types.js";

export interface BotState {
  version: number;                          // schema version (currently 1)
  activeRepo: string;                       // alias of the currently active repo
  repos: Record<string, RepoState>;         // alias → repo state (paths + sessions)
  queue: Job[];                             // FIFO job queue
  pending: Pending | null;                  // active pending state (null = IDLE)
  mode: "text" | "driving";                 // voice delivery mode
}

export class StateValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateValidationError";
  }
}

/**
 * Returns a clean empty BotState.
 */
export function emptyState(): BotState {
  return {
    version: 1,
    activeRepo: "",
    repos: {},
    queue: [],
    pending: null,
    mode: "text",
  };
}

/**
 * Validates raw parsed JSON as a BotState.
 * Throws StateValidationError on any missing or type-mismatched required field.
 */
export function validateState(raw: unknown): BotState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new StateValidationError("State must be a non-null object");
  }

  const obj = raw as Record<string, unknown>;

  if (typeof obj["version"] !== "number") {
    throw new StateValidationError("Missing or invalid field: version");
  }

  if (typeof obj["activeRepo"] !== "string") {
    throw new StateValidationError("Missing or invalid field: activeRepo");
  }

  if (typeof obj["repos"] !== "object" || obj["repos"] === null || Array.isArray(obj["repos"])) {
    throw new StateValidationError("Missing or invalid field: repos");
  }

  if (!Array.isArray(obj["queue"])) {
    throw new StateValidationError("Missing or invalid field: queue");
  }

  // pending can be null or a Pending object
  if (obj["pending"] !== null && typeof obj["pending"] !== "object") {
    throw new StateValidationError("Invalid field: pending must be null or object");
  }

  if (!("pending" in obj)) {
    throw new StateValidationError("Missing required field: pending");
  }

  if (obj["mode"] !== "text" && obj["mode"] !== "driving") {
    throw new StateValidationError("Invalid field: mode must be 'text' or 'driving'");
  }

  // Validate repos structure
  const repos = obj["repos"] as Record<string, unknown>;
  for (const [alias, repoRaw] of Object.entries(repos)) {
    if (typeof repoRaw !== "object" || repoRaw === null) {
      throw new StateValidationError(`Invalid repo entry for alias "${alias}"`);
    }
    const repo = repoRaw as Record<string, unknown>;
    if (typeof repo["path"] !== "string") {
      throw new StateValidationError(`Repo "${alias}" missing field: path`);
    }
    if (typeof repo["sessions"] !== "object" || repo["sessions"] === null) {
      throw new StateValidationError(`Repo "${alias}" missing field: sessions`);
    }
  }

  return obj as unknown as BotState;
}

/**
 * Serialize a BotState to a stable JSON string with 2-space indent.
 */
export function serialize(state: BotState): string {
  return JSON.stringify(state, null, 2);
}
