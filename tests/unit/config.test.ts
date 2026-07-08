// Unit tests for parseReposJson — the repos.json map-format parser.

import { describe, it, expect } from "vitest";
import { parseReposJson } from "../../src/app/config.js";

describe("parseReposJson", () => {
  it("parses a valid alias -> path map", () => {
    const raw = JSON.stringify({
      magronat: "/Users/you/dev/magronat",
      landing: "/Users/you/dev/landing",
    });
    expect(parseReposJson(raw)).toEqual({
      magronat: "/Users/you/dev/magronat",
      landing: "/Users/you/dev/landing",
    });
  });

  it("rejects the legacy array shape", () => {
    const raw = JSON.stringify([{ alias: "magronat", path: "/x" }]);
    expect(() => parseReposJson(raw)).toThrow(/must be a JSON object/);
  });

  it("rejects an empty object", () => {
    expect(() => parseReposJson("{}")).toThrow(/at least one repo/);
  });

  it("rejects a non-string path value", () => {
    const raw = JSON.stringify({ magronat: 123 });
    expect(() => parseReposJson(raw)).toThrow(/non-empty absolute path string/);
  });

  it("rejects an empty path value", () => {
    const raw = JSON.stringify({ magronat: "   " });
    expect(() => parseReposJson(raw)).toThrow(/non-empty absolute path string/);
  });

  it("rejects null", () => {
    expect(() => parseReposJson("null")).toThrow(/must be a JSON object/);
  });

  it("throws on invalid JSON", () => {
    expect(() => parseReposJson("{not json")).toThrow();
  });
});
