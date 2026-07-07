import { describe, it, expect } from "vitest";
import { normalize, classifyAnswer } from "../../src/core/keywords.js";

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

describe("classifyAnswer", () => {
  // Affirm tokens
  it("classifies 'si' as affirm", () => {
    expect(classifyAnswer("si", "gate")).toBe("affirm");
  });

  it("classifies 'sí' (accented) as affirm after normalization", () => {
    expect(classifyAnswer("sí", "gate")).toBe("affirm");
  });

  it("classifies 'dale' as affirm", () => {
    expect(classifyAnswer("dale", "gate")).toBe("affirm");
  });

  it("classifies 'procede' as affirm", () => {
    expect(classifyAnswer("procede", "gate")).toBe("affirm");
  });

  it("classifies 'go' as affirm", () => {
    expect(classifyAnswer("go", "gate")).toBe("affirm");
  });

  it("classifies 'yes' as affirm", () => {
    expect(classifyAnswer("yes", "gate")).toBe("affirm");
  });

  it("classifies 'confirmo' as affirm", () => {
    expect(classifyAnswer("confirmo", "gate")).toBe("affirm");
  });

  it("classifies 'ejecuta' as affirm", () => {
    expect(classifyAnswer("ejecuta", "gate")).toBe("affirm");
  });

  it("classifies 'Sí.' (uppercase + punctuation) as affirm", () => {
    expect(classifyAnswer("Sí.", "gate")).toBe("affirm");
  });

  it("classifies '  dale  ' (padded whitespace) as affirm", () => {
    expect(classifyAnswer("  dale  ", "gate")).toBe("affirm");
  });

  // Negate tokens
  it("classifies 'no' as negate", () => {
    expect(classifyAnswer("no", "gate")).toBe("negate");
  });

  it("classifies 'descarta' as negate", () => {
    expect(classifyAnswer("descarta", "gate")).toBe("negate");
  });

  it("classifies 'discard' as negate", () => {
    expect(classifyAnswer("discard", "gate")).toBe("negate");
  });

  it("classifies 'cancela' as negate", () => {
    expect(classifyAnswer("cancela", "gate")).toBe("negate");
  });

  it("classifies 'No.' (uppercase + punctuation) as negate", () => {
    expect(classifyAnswer("No.", "gate")).toBe("negate");
  });

  // Ambiguous cases
  it("classifies arbitrary sentence as ambiguous", () => {
    expect(classifyAnswer("no sé qué hacer", "gate")).toBe("ambiguous");
  });

  it("classifies mixed affirm+negate tokens as ambiguous", () => {
    expect(classifyAnswer("si no", "gate")).toBe("ambiguous");
  });

  it("classifies unknown single word as ambiguous", () => {
    expect(classifyAnswer("quizás", "gate")).toBe("ambiguous");
  });

  it("classifies empty string as ambiguous", () => {
    expect(classifyAnswer("", "gate")).toBe("ambiguous");
  });

  it("classifies long dictation as ambiguous", () => {
    expect(classifyAnswer("haz un commit con los cambios del día", "gate")).toBe("ambiguous");
  });
});
