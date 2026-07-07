import { describe, it, expect } from "vitest";
import { normalize } from "../../src/core/keywords.js";

describe("normalize", () => {
  it("lowercases input", () => {
    expect(normalize("HOLA Mundo")).toBe("hola mundo");
  });

  it("strips acute accent from a (á → a)", () => {
    expect(normalize("á")).toBe("a");
  });

  it("strips acute accent from e (é → e)", () => {
    expect(normalize("é")).toBe("e");
  });

  it("strips acute accent from i (í → i)", () => {
    expect(normalize("í")).toBe("i");
  });

  it("strips acute accent from o (ó → o)", () => {
    expect(normalize("ó")).toBe("o");
  });

  it("strips acute accent from u (ú → u)", () => {
    expect(normalize("ú")).toBe("u");
  });

  it("strips diaeresis from u (ü → u)", () => {
    expect(normalize("ü")).toBe("u");
  });

  it("strips inverted question mark", () => {
    expect(normalize("¿qué?")).toBe("que");
  });

  it("strips inverted exclamation mark", () => {
    expect(normalize("¡hola!")).toBe("hola");
  });

  it("strips period and comma", () => {
    expect(normalize("sí, procede.")).toBe("si procede");
  });

  it("strips semicolon and colon", () => {
    expect(normalize("dale; procede: ahora")).toBe("dale procede ahora");
  });

  it("strips single and double quotes", () => {
    expect(normalize("\"dale\" 'ahora'")).toBe("dale ahora");
  });

  it("collapses multiple spaces into one", () => {
    expect(normalize("hola   mundo")).toBe("hola mundo");
  });

  it("trims leading and trailing whitespace", () => {
    expect(normalize("  hola  ")).toBe("hola");
  });

  it("handles mixed case with accents and punctuation", () => {
    expect(normalize("¿Confirmás el envío?")).toBe("confirmas el envio");
  });

  it("produces empty string for whitespace-only input", () => {
    expect(normalize("   ")).toBe("");
  });
});
