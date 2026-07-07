import { describe, it, expect } from "vitest";
import { extractBlock, truncate } from "../../src/core/parse.js";

describe("extractBlock", () => {
  it("returns inner text of a plain block", () => {
    const text = "<voice_summary>Los tests pasaron.</voice_summary>";
    expect(extractBlock(text, "voice_summary")).toBe("Los tests pasaron.");
  });

  it("strips markdown fences before matching", () => {
    const text = "```xml\n<voice_summary>Todo bien.</voice_summary>\n```";
    expect(extractBlock(text, "voice_summary")).toBe("Todo bien.");
  });

  it("returns null when the tag is missing", () => {
    const text = "No hay bloque aquí.";
    expect(extractBlock(text, "voice_summary")).toBeNull();
  });

  it("handles nested angle brackets in inner text", () => {
    const text = "<voice_summary>El resultado fue <correcto>.</voice_summary>";
    expect(extractBlock(text, "voice_summary")).toBe("El resultado fue <correcto>.");
  });

  it("handles multiline content", () => {
    const text = "<voice_summary>\nLínea uno.\nLínea dos.\n</voice_summary>";
    expect(extractBlock(text, "voice_summary")).toBe("Línea uno.\nLínea dos.");
  });

  it("returns null for empty inner text", () => {
    const text = "<voice_summary></voice_summary>";
    expect(extractBlock(text, "voice_summary")).toBeNull();
  });

  it("extracts different tag names", () => {
    const text = "<needs_confirmation>git push origin dev</needs_confirmation>";
    expect(extractBlock(text, "needs_confirmation")).toBe("git push origin dev");
  });
});

describe("truncate", () => {
  it("returns text unchanged when under limit", () => {
    const text = "Hola mundo.";
    expect(truncate(text, 50)).toBe("Hola mundo.");
  });

  it("returns text unchanged when exactly at limit", () => {
    const text = "1234567890";
    expect(truncate(text, 10)).toBe("1234567890");
  });

  it("truncates on a word boundary", () => {
    const text = "palabra uno dos tres cuatro";
    const result = truncate(text, 15);
    // Should cut at word boundary before position 15
    expect(result).toContain("… (recortado)");
    expect(result.length).toBeLessThan(text.length + 20);
    // Should not split a word
    expect(result).not.toMatch(/palabra uno d… \(recortado\)/);
  });

  it("truncates long text and appends marker", () => {
    const text = "Esta es una frase bastante larga que supera el límite configurado.";
    const result = truncate(text, 20);
    expect(result.endsWith("… (recortado)")).toBe(true);
  });

  it("falls back to hard cut when no space found", () => {
    const text = "abcdefghijklmnopqrstuvwxyz";
    const result = truncate(text, 10);
    expect(result.endsWith("… (recortado)")).toBe(true);
  });
});
