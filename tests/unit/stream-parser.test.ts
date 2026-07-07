import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import { parseStream } from "../../src/adapters/claude/stream-parser.js";

function ndjsonStream(lines: unknown[]): Readable {
  const content = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  return Readable.from([content]);
}

function chunkedStream(chunks: string[]): Readable {
  return Readable.from(chunks);
}

async function collectEvents(readable: Readable) {
  const events = [];
  for await (const ev of parseStream(readable)) {
    events.push(ev);
  }
  return events;
}

const INIT_LINE = {
  type: "system",
  subtype: "init",
  session_id: "c3321d82-fd22-42fb-9e52-c6361226e7ef",
};

const RESULT_SUCCESS = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Task completed. <voice_summary>Todo bien.</voice_summary>",
  session_id: "c3321d82-fd22-42fb-9e52-c6361226e7ef",
  permission_denials: [],
};

const RESULT_ERROR = {
  type: "result",
  subtype: "error",
  is_error: true,
  result: "Something went wrong",
  session_id: "c3321d82-fd22-42fb-9e52-c6361226e7ef",
  permission_denials: [],
};

describe("parseStream", () => {
  it("captures session_id from init line", async () => {
    const stream = ndjsonStream([INIT_LINE]);
    const events = await collectEvents(stream);
    const init = events.find((e) => e.type === "init");
    expect(init).toBeDefined();
    if (init?.type === "init") {
      expect(init.sessionId).toBe("c3321d82-fd22-42fb-9e52-c6361226e7ef");
    }
  });

  it("accumulates multi-chunk text buffer", async () => {
    const chunk1 = JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "text", text: "Hello " }],
      },
    });
    const chunk2 = JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "text", text: "world" }],
      },
    });
    const stream = ndjsonStream([INIT_LINE]);
    // Add text events directly
    const events = await collectEvents(ndjsonStream([
      INIT_LINE,
      { type: "assistant", message: { content: [{ type: "text", text: "Hello " }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "world" }] } },
    ]));

    const textEvents = events.filter((e) => e.type === "assistant_text");
    expect(textEvents.length).toBe(2);
    if (textEvents[0]?.type === "assistant_text") {
      expect(textEvents[0].text).toBe("Hello ");
    }
    if (textEvents[1]?.type === "assistant_text") {
      expect(textEvents[1].text).toBe("world");
    }
  });

  it("emits tool_use event", async () => {
    const events = await collectEvents(ndjsonStream([
      INIT_LINE,
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", name: "Bash", input: { command: "ls" }, id: "tu-1" }],
        },
      },
    ]));
    const toolUse = events.find((e) => e.type === "tool_use");
    expect(toolUse).toBeDefined();
    if (toolUse?.type === "tool_use") {
      expect(toolUse.name).toBe("Bash");
    }
  });

  it("emits result success event with correct fields", async () => {
    const events = await collectEvents(ndjsonStream([INIT_LINE, RESULT_SUCCESS]));
    const result = events.find((e) => e.type === "result");
    expect(result).toBeDefined();
    if (result?.type === "result") {
      expect(result.subtype).toBe("success");
      expect(result.isError).toBe(false);
      expect(result.result).toContain("Task completed");
      expect(result.sessionId).toBe("c3321d82-fd22-42fb-9e52-c6361226e7ef");
    }
  });

  it("emits result error event when is_error:true", async () => {
    const events = await collectEvents(ndjsonStream([INIT_LINE, RESULT_ERROR]));
    const result = events.find((e) => e.type === "result");
    expect(result).toBeDefined();
    if (result?.type === "result") {
      expect(result.isError).toBe(true);
      expect(result.subtype).toBe("error");
    }
  });

  it("emits parse_failure for truncated/partial last line", async () => {
    const partialContent =
      JSON.stringify(INIT_LINE) + "\n" + "{ partial json without closing";
    const stream = Readable.from([partialContent]);
    const events = await collectEvents(stream);
    const failure = events.find((e) => e.type === "parse_failure");
    expect(failure).toBeDefined();
  });

  it("handles split-tag across two text chunks", async () => {
    // Simulate <needs_confirmation> split across two text chunks in the stream
    const events = await collectEvents(ndjsonStream([
      INIT_LINE,
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "I need to run <needs_confirm" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "ation>git push origin dev</needs_confirmation>" }] },
      },
    ]));

    const textEvents = events.filter((e) => e.type === "assistant_text");
    expect(textEvents.length).toBe(2);

    // Simulate accumulation (as runner would do)
    const accumulated = textEvents
      .filter((e) => e.type === "assistant_text")
      .map((e) => (e.type === "assistant_text" ? e.text : ""))
      .join("");

    expect(accumulated).toContain("<needs_confirmation>git push origin dev</needs_confirmation>");
  });
});
