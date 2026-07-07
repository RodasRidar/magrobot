// Keyword normalization, matching, and answer classification for Magrobot voice agent
// S2: full implementation replacing S1 stubs.
// Design §6.1, §6.2, §6.3

import type { PendingType } from "./types.js";

export type Keyword =
  | "cancel"
  | "status"
  | "discard"
  | "affirm"    // go / yes
  | "negate"    // no
  | "repos"
  | "switch"
  | "new_session"
  | "switch_session"
  | "sessions"
  | "help"
  | "driving"
  | "walking";

export interface KeywordMatch {
  keyword: Keyword;
  arg?: string;
}

export type AnswerClass = "affirm" | "negate" | "keyword" | "ambiguous";

/**
 * Normalize a raw utterance for keyword comparison.
 * Steps (design §6.1):
 *   1. Lowercase
 *   2. NFD decompose → strip combining accent characters
 *   3. Strip punctuation (¿?¡!.,;:'"')
 *   4. Trim
 *   5. Collapse whitespace
 */
export function normalize(raw: string): string {
  return raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // strip combining diacritics
    .replace(/[¿?¡!.,;:'"]/g, "")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Match a reserved keyword at the START of the normalized utterance (prefix/anchored match).
 * Returns KeywordMatch with optional arg, or null if no keyword matches.
 *
 * Keyword table (design §6.2, spec §3.1):
 *   cancel, status, discard, go, yes, no, repos,
 *   switch <alias>, new session [name], switch session <name>, sessions, help, driving, walking
 */
export function matchKeyword(utteranceStart: string): KeywordMatch | null {
  const text = normalize(utteranceStart);

  // Zero-argument keywords — anchored prefix match (leading token)
  // Order matters: check multi-word prefixes before single-word ones
  if (text === "switch session" || text.startsWith("switch session ")) {
    const arg = text.slice("switch session".length).trim();
    return { keyword: "switch_session", arg: arg || undefined };
  }

  if (text === "new session" || text.startsWith("new session ")) {
    const arg = text.slice("new session".length).trim();
    return { keyword: "new_session", arg: arg || undefined };
  }

  if (text === "switch" || text.startsWith("switch ")) {
    const arg = text.slice("switch".length).trim();
    return { keyword: "switch", arg: arg || undefined };
  }

  // Single-token keywords — must be the leading token
  const firstToken = text.split(" ")[0] ?? "";

  switch (firstToken) {
    case "cancel":
      return { keyword: "cancel" };
    case "status":
      return { keyword: "status" };
    case "discard":
      return { keyword: "discard" };
    case "go":
      return { keyword: "affirm" };
    case "yes":
      return { keyword: "affirm" };
    case "no":
      return { keyword: "negate" };
    case "repos":
      return { keyword: "repos" };
    case "sessions":
      return { keyword: "sessions" };
    case "help":
      return { keyword: "help" };
    case "driving":
      return { keyword: "driving" };
    case "walking":
      return { keyword: "walking" };
    default:
      return null;
  }
}

// Exact normalized tokens that count as affirmation (design §6.2, decision 9, spec §3.3).
// ONLY the six tokens listed in spec §3.3 may affirm a critical action.
// Tokens removed (WARNING-A): ok, correcto, adelante, ejecuta, confirmo —
// a single casual utterance must not fire a critical action unintentionally.
const AFFIRM_TOKENS = new Set([
  "si",
  "dale",
  "procede",
  "go",
  "yes",
]);

// Exact normalized tokens that count as negation (design §6.2)
const NEGATE_TOKENS = new Set([
  "no",
  "cancela",
  "aborta",
  "para",
  "detente",
  "negativo",
  "descarta",
  "discard",
]);

// Multi-word negation phrases matched as a whole (before declaring ambiguous)
const NEGATE_PHRASES = ["mejor no"];

/**
 * Conservative answer classifier per design §6.3.
 *
 * - INPUT pending type → free-text passthrough (returns "affirm" sentinel meaning "use as literal answer")
 * - Yes/no context → test leading token against affirmation/negation sets;
 *   multi-word negation check; then keyword; then "ambiguous"
 */
export function classifyAnswer(
  text: string,
  pendingType: PendingType
): AnswerClass {
  const normalized = normalize(text);

  // INPUT: free-text relay — any text is the answer (design §6.3, REQ-INPUT-3)
  if (pendingType === "input") {
    // Only the /text keyword escape-hatch is special
    const kw = matchKeyword(normalized);
    if (kw && (kw.keyword === "discard" || kw.keyword === "cancel")) {
      return "keyword";
    }
    return "affirm"; // sentinel: "use as literal answer"
  }

  // Yes/no context: gate, confirm, dirty_repo, recovery.
  // Conservative grammar (spec §3.3): an answer counts as affirmative/negative
  // ONLY when EVERY token belongs to the same set. A mixed or off-set utterance
  // ("si no", "no se que hacer") is ambiguous — this prevents a fuzzy "yes" from
  // ever firing a critical action.
  const tokens = normalized.split(" ").filter((t) => t.length > 0);

  // Multi-word negation phrases matched as a whole (e.g. "mejor no").
  for (const phrase of NEGATE_PHRASES) {
    if (normalized === phrase) return "negate";
  }

  if (tokens.length > 0) {
    if (tokens.every((t) => AFFIRM_TOKENS.has(t))) return "affirm";
    if (tokens.every((t) => NEGATE_TOKENS.has(t))) return "negate";
  }

  // Reserved COMMAND keyword (cancel/status/repos/…) at the utterance start.
  // Answer tokens (affirm/negate) are handled above by the conservative sets,
  // so they must not be re-classified as "keyword" here.
  const kw = matchKeyword(normalized);
  if (kw && kw.keyword !== "affirm" && kw.keyword !== "negate") return "keyword";

  // Everything else is ambiguous (decision 20 / spec §3.3)
  return "ambiguous";
}
