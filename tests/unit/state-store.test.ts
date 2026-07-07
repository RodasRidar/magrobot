import { describe, it, expect } from "vitest";
import {
  validateState,
  serialize,
  emptyState,
  StateValidationError,
} from "../../src/core/state-schema.js";
import type { BotState } from "../../src/core/state-schema.js";

const validState: BotState = {
  version: 1,
  activeRepo: "magronat",
  repos: {
    magronat: {
      path: "/home/user/magronat",
      sessions: {
        default: { sessionId: "abc-123", startedAt: "2026-01-01T00:00:00Z" },
      },
    },
  },
  queue: [],
  pending: null,
  mode: "text",
};

describe("validateState", () => {
  it("accepts a valid state object", () => {
    const result = validateState(validState);
    expect(result.version).toBe(1);
    expect(result.activeRepo).toBe("magronat");
    expect(result.pending).toBeNull();
  });

  it("throws StateValidationError on non-object input", () => {
    expect(() => validateState("not an object")).toThrow(StateValidationError);
  });

  it("throws on null input", () => {
    expect(() => validateState(null)).toThrow(StateValidationError);
  });

  it("throws when version is missing", () => {
    const bad = { ...validState, version: undefined };
    expect(() => validateState(bad)).toThrow(StateValidationError);
  });

  it("throws when activeRepo is missing", () => {
    const bad = { ...validState, activeRepo: undefined };
    expect(() => validateState(bad)).toThrow(StateValidationError);
  });

  it("throws when repos is not an object", () => {
    const bad = { ...validState, repos: "bad" };
    expect(() => validateState(bad)).toThrow(StateValidationError);
  });

  it("throws when queue is not an array", () => {
    const bad = { ...validState, queue: "bad" };
    expect(() => validateState(bad)).toThrow(StateValidationError);
  });

  it("throws when pending field is entirely missing", () => {
    const bad = { version: 1, activeRepo: "", repos: {}, queue: [], mode: "text" };
    expect(() => validateState(bad)).toThrow(StateValidationError);
  });

  it("throws when mode is invalid", () => {
    const bad = { ...validState, mode: "flying" };
    expect(() => validateState(bad)).toThrow(StateValidationError);
  });
});

describe("serialize + validateState roundtrip", () => {
  it("roundtrips a valid state through serialize and validateState", () => {
    const json = serialize(validState);
    const parsed = JSON.parse(json) as unknown;
    const result = validateState(parsed);
    expect(result.activeRepo).toBe("magronat");
    expect(result.mode).toBe("text");
    expect(result.queue).toHaveLength(0);
  });

  it("produces 2-space indented JSON", () => {
    const json = serialize(validState);
    expect(json).toContain("  \"version\"");
  });
});

describe("emptyState", () => {
  it("returns a valid state", () => {
    const state = emptyState();
    expect(() => validateState(state)).not.toThrow();
  });

  it("starts with an empty queue", () => {
    const state = emptyState();
    expect(state.queue).toHaveLength(0);
  });

  it("starts with null pending", () => {
    const state = emptyState();
    expect(state.pending).toBeNull();
  });
});
