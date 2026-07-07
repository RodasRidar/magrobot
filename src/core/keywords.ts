// Keyword normalization, matching, and answer classification for Magrobot voice agent
// S1: normalize + stubs; full implementation is S2.

import type { PendingType } from "./types.js";

export type Keyword =
  | "cancel"
  | "status"
  | "discard"
  | "affirm"
  | "negate"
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
 * S1 stub — full implementation in S2.
 * Matches a reserved keyword at the start of the normalized utterance.
 */
export function matchKeyword(_utteranceStart: string): KeywordMatch | null {
  return null;
}

// Exact normalized tokens that count as affirmation
const AFFIRM_TOKENS = new Set(["si", "dale", "procede", "go", "yes", "confirmo", "ejecuta"]);

// Exact normalized tokens that count as negation
const NEGATE_TOKENS = new Set(["no", "descarta", "discard", "cancela"]);

/**
 * Conservative answer classifier.
 * Affirms ONLY for exact accent-normalized tokens in the affirm set.
 * Negates for exact tokens in the negate set.
 * Everything else → "ambiguous".
 *
 * Accepts the full normalized utterance; classifies by matching any single token.
 */
export function classifyAnswer(
  text: string,
  _pendingType: PendingType
): AnswerClass {
  const normalized = normalize(text);
  const tokens = normalized.split(" ").filter((t) => t.length > 0);

  // Single-token exact match takes priority
  if (tokens.length === 1) {
    if (AFFIRM_TOKENS.has(tokens[0]!)) return "affirm";
    if (NEGATE_TOKENS.has(tokens[0]!)) return "negate";
    return "ambiguous";
  }

  // Multi-token: conservative — ALL tokens must belong to the same set
  // ("si procede" → affirm; "no se que hacer" → ambiguous, not negate)
  if (tokens.length > 0 && tokens.every((t) => AFFIRM_TOKENS.has(t))) return "affirm";
  if (tokens.length > 0 && tokens.every((t) => NEGATE_TOKENS.has(t))) return "negate";
  return "ambiguous";
}
