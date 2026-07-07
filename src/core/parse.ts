// Text parsing utilities for Magrobot voice agent

/**
 * Extract the inner text of a named XML-like tag from a string.
 * Strips markdown fences (```xml ... ```) before matching.
 * Returns null if the tag is absent, malformed, or has empty inner text.
 */
export function extractBlock(text: string, tag: string): string | null {
  // Strip markdown code fences that may wrap the block
  const stripped = text.replace(/```[a-z]*\n?/g, "").replace(/```/g, "");

  const pattern = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
  const match = stripped.match(pattern);
  if (!match) return null;

  const inner = match[1].trim();
  return inner.length > 0 ? inner : null;
}

// Truncation marker appended when text is cut short
const TRUNCATION_MARKER = "… (recortado)";

/**
 * Truncate text to max characters on a word boundary.
 * Appends "… (recortado)" when truncation occurs.
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;

  // Find last space before the max position
  let cutAt = max;
  while (cutAt > 0 && text[cutAt] !== " ") {
    cutAt--;
  }

  // If no space found fall back to hard cut
  if (cutAt === 0) cutAt = max;

  return text.slice(0, cutAt).trimEnd() + TRUNCATION_MARKER;
}
