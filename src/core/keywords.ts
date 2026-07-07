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

/**
 * S1 stub — full implementation in S2.
 * Classifies a normalized answer text in the context of an active pending state.
 */
export function classifyAnswer(
  _text: string,
  _pendingType: PendingType
): AnswerClass {
  return "affirm";
}
