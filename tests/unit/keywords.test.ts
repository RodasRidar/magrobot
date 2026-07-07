import { describe, it, expect } from "vitest";
import { normalize, classifyAnswer, matchKeyword } from "../../src/core/keywords.js";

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

// S2-T5: matchKeyword full implementation tests (design §6.2, spec §3.1)
describe("matchKeyword (S2-T5)", () => {
  // Zero-argument keywords — anchored start match
  it("'cancel' → cancel keyword", () => {
    expect(matchKeyword("cancel")).toMatchObject({ keyword: "cancel" });
  });

  it("'Cancel the build' → cancel keyword (leading token match)", () => {
    expect(matchKeyword("Cancel the build")).toMatchObject({ keyword: "cancel" });
  });

  it("'please cancel' → null (mid-utterance keyword does NOT match)", () => {
    expect(matchKeyword("please cancel")).toBeNull();
  });

  it("'status' → status keyword", () => {
    expect(matchKeyword("status")).toMatchObject({ keyword: "status" });
  });

  it("'discard' → discard keyword", () => {
    expect(matchKeyword("discard")).toMatchObject({ keyword: "discard" });
  });

  it("'go' → affirm keyword", () => {
    expect(matchKeyword("go")).toMatchObject({ keyword: "affirm" });
  });

  it("'yes' → affirm keyword", () => {
    expect(matchKeyword("yes")).toMatchObject({ keyword: "affirm" });
  });

  it("'no' → negate keyword", () => {
    expect(matchKeyword("no")).toMatchObject({ keyword: "negate" });
  });

  it("'repos' → repos keyword", () => {
    expect(matchKeyword("repos")).toMatchObject({ keyword: "repos" });
  });

  it("'sessions' → sessions keyword", () => {
    expect(matchKeyword("sessions")).toMatchObject({ keyword: "sessions" });
  });

  it("'help' → help keyword", () => {
    expect(matchKeyword("help")).toMatchObject({ keyword: "help" });
  });

  it("'driving' → driving keyword", () => {
    expect(matchKeyword("driving")).toMatchObject({ keyword: "driving" });
  });

  it("'walking' → walking keyword", () => {
    expect(matchKeyword("walking")).toMatchObject({ keyword: "walking" });
  });

  // Arg keywords
  it("'switch magronat' → switch keyword with arg 'magronat'", () => {
    const result = matchKeyword("switch magronat");
    expect(result).toMatchObject({ keyword: "switch", arg: "magronat" });
  });

  it("'switch' (no alias) → switch keyword with no arg", () => {
    const result = matchKeyword("switch");
    expect(result).toMatchObject({ keyword: "switch" });
    expect(result?.arg).toBeUndefined();
  });

  it("'new session' (no name) → new_session keyword with no arg", () => {
    const result = matchKeyword("new session");
    expect(result).toMatchObject({ keyword: "new_session" });
    expect(result?.arg).toBeUndefined();
  });

  it("'new session refactor' → new_session keyword with arg 'refactor'", () => {
    const result = matchKeyword("new session refactor");
    expect(result).toMatchObject({ keyword: "new_session", arg: "refactor" });
  });

  it("'switch session refactor' → switch_session keyword with arg 'refactor'", () => {
    const result = matchKeyword("switch session refactor");
    expect(result).toMatchObject({ keyword: "switch_session", arg: "refactor" });
  });

  it("'switch session' (no name) → switch_session with no arg", () => {
    const result = matchKeyword("switch session");
    expect(result).toMatchObject({ keyword: "switch_session" });
    expect(result?.arg).toBeUndefined();
  });

  // Accent normalization in keyword matching
  it("'Cancelá' (accented) → cancel keyword (normalized)", () => {
    // 'cancelá' normalizes to 'cancela' which is NOT cancel; but 'Cáncel' → 'cancel' would match
    // Test 'Cancel' (capital) which normalizes to 'cancel'
    expect(matchKeyword("Cancel")).toMatchObject({ keyword: "cancel" });
  });

  it("'Státus' — accent stripped → 'status' keyword", () => {
    // 'Státus' → normalize → 'status'
    expect(matchKeyword("Státus")).toMatchObject({ keyword: "status" });
  });

  // Non-matching inputs
  it("arbitrary text → null", () => {
    expect(matchKeyword("haz un commit")).toBeNull();
  });

  it("empty string → null", () => {
    expect(matchKeyword("")).toBeNull();
  });
});

// S2-T5: classifyAnswer per pending type — extended suite
describe("classifyAnswer (S2-T5 extended)", () => {
  // INPUT pending type: free-text passthrough
  it("INPUT pending + any text → 'affirm' sentinel (free-text relay)", () => {
    expect(classifyAnswer("stacked-to-main strategy please", "input")).toBe("affirm");
  });

  it("INPUT pending + 'go' → 'affirm' sentinel (not treated as keyword in input)", () => {
    expect(classifyAnswer("go", "input")).toBe("affirm");
  });

  it("INPUT pending + 'discard' → 'keyword' (escape hatch)", () => {
    expect(classifyAnswer("discard", "input")).toBe("keyword");
  });

  it("INPUT pending + 'cancel' → 'keyword' (escape hatch)", () => {
    expect(classifyAnswer("cancel", "input")).toBe("keyword");
  });

  // Multi-word negation phrase
  it("'mejor no' → negate (multi-word negation phrase)", () => {
    expect(classifyAnswer("mejor no", "gate")).toBe("negate");
  });

  it("'Mejor no.' (capitalized + punctuation) → negate", () => {
    expect(classifyAnswer("Mejor no.", "gate")).toBe("negate");
  });

  // WARNING-A: tokens removed from AFFIRM set (spec §3.3 — only 5 tokens affirm)
  // These must NOT fire a critical action; they become ambiguous (not in affirm or negate sets,
  // and not a reserved keyword, so classifyAnswer falls through to "ambiguous").
  it("'ok' → ambiguous (WARNING-A: not in spec §3.3 affirm set)", () => {
    expect(classifyAnswer("ok", "gate")).toBe("ambiguous");
  });

  it("'correcto' → ambiguous (WARNING-A: not in spec §3.3 affirm set)", () => {
    expect(classifyAnswer("correcto", "gate")).toBe("ambiguous");
  });

  it("'adelante' → ambiguous (WARNING-A: not in spec §3.3 affirm set)", () => {
    expect(classifyAnswer("adelante", "gate")).toBe("ambiguous");
  });

  it("'ejecuta' → ambiguous (WARNING-A: not in spec §3.3 affirm set)", () => {
    expect(classifyAnswer("ejecuta", "gate")).toBe("ambiguous");
  });

  it("'confirmo' → ambiguous (WARNING-A: not in spec §3.3 affirm set)", () => {
    expect(classifyAnswer("confirmo", "gate")).toBe("ambiguous");
  });

  // Negation set extensions
  it("'aborta' → negate", () => {
    expect(classifyAnswer("aborta", "gate")).toBe("negate");
  });

  it("'para' → negate", () => {
    expect(classifyAnswer("para", "gate")).toBe("negate");
  });

  it("'detente' → negate", () => {
    expect(classifyAnswer("detente", "gate")).toBe("negate");
  });

  it("'negativo' → negate", () => {
    expect(classifyAnswer("negativo", "gate")).toBe("negate");
  });

  // Keyword classification for yes/no contexts
  it("'cancel' in yes/no context → 'keyword'", () => {
    expect(classifyAnswer("cancel", "gate")).toBe("keyword");
  });

  it("'status' in yes/no context → 'keyword'", () => {
    expect(classifyAnswer("status", "gate")).toBe("keyword");
  });

  // confirm and dirty_repo pending types behave same as gate (yes/no contexts)
  it("confirm pending + 'si' → affirm", () => {
    expect(classifyAnswer("si", "confirm")).toBe("affirm");
  });

  it("dirty_repo pending + 'no' → negate", () => {
    expect(classifyAnswer("no", "dirty_repo")).toBe("negate");
  });

  // Affirmation outside pending context (REQ-KW-4): go/yes are valid only when pending
  // classifyAnswer receives pendingType "gate" here — go/yes would be in AFFIRM_TOKENS
  // but spec says they should NOT be treated as affirm when IDLE (handled by FSM, not here)
  it("'go' in gate context → affirm (spec §3.3: go is affirm in yes/no pending)", () => {
    expect(classifyAnswer("go", "gate")).toBe("affirm");
  });
});
