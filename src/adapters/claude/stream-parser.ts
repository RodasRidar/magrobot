// NDJSON stream parser for claude --output-format stream-json
// Emits typed events per design §2.2

import type { Readable } from "node:stream";

// Raw event shapes from the stream
export type StreamEvent =
  | { type: "init"; sessionId: string }
  | { type: "assistant_text"; text: string }
  | { type: "tool_use"; name: string; input: unknown; id: string }
  | { type: "tool_result"; toolUseId: string; content: unknown }
  | {
      type: "result";
      subtype: "success" | "error";
      isError: boolean;
      result: string;
      sessionId: string;
      permissionDenials: unknown[];
    }
  | { type: "parse_failure"; raw: string };

/**
 * Consume a Readable stream of NDJSON lines and yield typed StreamEvents.
 * Retains a partial trailing line between chunks.
 */
export async function* parseStream(
  readable: Readable
): AsyncIterable<StreamEvent> {
  let buffer = "";
  const parseFailures: string[] = [];

  for await (const chunk of readable) {
    buffer += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf-8");

    const lines = buffer.split("\n");
    // The last element may be a partial line — keep it in the buffer
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parseFailures.push(trimmed);
        yield { type: "parse_failure", raw: trimmed };
        continue;
      }

      const event = mapEvent(parsed);
      if (event) yield event;
    }
  }

  // Process any remaining content in the buffer (partial last line)
  if (buffer.trim()) {
    try {
      const parsed = JSON.parse(buffer.trim());
      const event = mapEvent(parsed);
      if (event) yield event;
    } catch {
      yield { type: "parse_failure", raw: buffer.trim() };
    }
  }
}

function mapEvent(parsed: unknown): StreamEvent | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;

  // System init line
  if (obj["type"] === "system" && obj["subtype"] === "init") {
    return {
      type: "init",
      sessionId: String(obj["session_id"] ?? ""),
    };
  }

  // Assistant message with content array
  if (obj["type"] === "assistant" && typeof obj["message"] === "object") {
    const msg = obj["message"] as Record<string, unknown>;
    const content = msg["content"];
    if (Array.isArray(content)) {
      // Return first matching event from content array
      for (const item of content as Record<string, unknown>[]) {
        if (item["type"] === "text") {
          return { type: "assistant_text", text: String(item["text"] ?? "") };
        }
        if (item["type"] === "tool_use") {
          return {
            type: "tool_use",
            name: String(item["name"] ?? ""),
            input: item["input"],
            id: String(item["id"] ?? ""),
          };
        }
      }
    }
    return null;
  }

  // User message (tool_result)
  if (obj["type"] === "user" && typeof obj["message"] === "object") {
    const msg = obj["message"] as Record<string, unknown>;
    const content = msg["content"];
    if (Array.isArray(content)) {
      for (const item of content as Record<string, unknown>[]) {
        if (item["type"] === "tool_result") {
          return {
            type: "tool_result",
            toolUseId: String(item["tool_use_id"] ?? ""),
            content: item["content"],
          };
        }
      }
    }
    return null;
  }

  // Result line
  if (obj["type"] === "result") {
    return {
      type: "result",
      subtype: obj["subtype"] === "error" ? "error" : "success",
      isError: Boolean(obj["is_error"]),
      result: String(obj["result"] ?? ""),
      sessionId: String(obj["session_id"] ?? ""),
      permissionDenials: Array.isArray(obj["permission_denials"])
        ? obj["permission_denials"]
        : [],
    };
  }

  return null;
}
