import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseStream } from "../../src/adapters/claude/stream-parser.js";
import { extractBlock } from "../../src/core/parse.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

// S2-T4: Split-tag fixture tests — design §2.3, §10.2
describe("parseStream + running-buffer split-tag detection (S2-T4)", () => {
  it("split <needs_confirmation> tag across two chunks — running buffer detects full tag", async () => {
    // Reproduce the exact split from the fixture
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
      RESULT_SUCCESS,
    ]));

    const textEvents = events.filter((e) => e.type === "assistant_text");
    // Build running buffer as runner does
    let runningBuffer = "";
    for (const ev of textEvents) {
      if (ev.type === "assistant_text") runningBuffer += ev.text;
    }

    // extractBlock must find the full tag in the accumulated buffer
    const action = extractBlock(runningBuffer, "needs_confirmation");
    expect(action).toBe("git push origin dev");
  });

  it("split <needs_input> tag across two chunks — running buffer detects full tag", async () => {
    const events = await collectEvents(ndjsonStream([
      INIT_LINE,
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "I have a question. <needs_in" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "put>¿Cuál es la estrategia de entrega?</needs_input>" }] },
      },
      RESULT_SUCCESS,
    ]));

    const textEvents = events.filter((e) => e.type === "assistant_text");
    let runningBuffer = "";
    for (const ev of textEvents) {
      if (ev.type === "assistant_text") runningBuffer += ev.text;
    }

    const question = extractBlock(runningBuffer, "needs_input");
    expect(question).toBe("¿Cuál es la estrategia de entrega?");
  });

  it("reads split-tag-stream.ndjson fixture — accumulated text contains full needs_confirmation block", async () => {
    const fixturePath = path.join(__dirname, "../fixtures/split-tag-stream.ndjson");
    const content = fs.readFileSync(fixturePath, "utf-8");
    const stream = Readable.from([content]);
    const events = await collectEvents(stream);

    const textEvents = events.filter((e) => e.type === "assistant_text");
    let runningBuffer = "";
    for (const ev of textEvents) {
      if (ev.type === "assistant_text") runningBuffer += ev.text;
    }

    const action = extractBlock(runningBuffer, "needs_confirmation");
    expect(action).toBe("git push origin dev");
  });

  it("reads split-needs-input-stream.ndjson fixture — accumulated text contains full needs_input block", async () => {
    const fixturePath = path.join(__dirname, "../fixtures/split-needs-input-stream.ndjson");
    const content = fs.readFileSync(fixturePath, "utf-8");
    const stream = Readable.from([content]);
    const events = await collectEvents(stream);

    const textEvents = events.filter((e) => e.type === "assistant_text");
    let runningBuffer = "";
    for (const ev of textEvents) {
      if (ev.type === "assistant_text") runningBuffer += ev.text;
    }

    const question = extractBlock(runningBuffer, "needs_input");
    expect(question).not.toBeNull();
    expect(question).toContain("estrategia");
  });

  it("tag NOT split — single chunk still detected correctly", async () => {
    const events = await collectEvents(ndjsonStream([
      INIT_LINE,
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "Run <needs_confirmation>git status</needs_confirmation> now." }] },
      },
      RESULT_SUCCESS,
    ]));

    const textEvents = events.filter((e) => e.type === "assistant_text");
    let runningBuffer = "";
    for (const ev of textEvents) {
      if (ev.type === "assistant_text") runningBuffer += ev.text;
    }

    const action = extractBlock(runningBuffer, "needs_confirmation");
    expect(action).toBe("git status");
  });

  it("partial tag (closing tag never arrives) — extractBlock returns null", async () => {
    const events = await collectEvents(ndjsonStream([
      INIT_LINE,
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "I need <needs_confirmation>git push" }] },
      },
      RESULT_SUCCESS,
    ]));

    const textEvents = events.filter((e) => e.type === "assistant_text");
    let runningBuffer = "";
    for (const ev of textEvents) {
      if (ev.type === "assistant_text") runningBuffer += ev.text;
    }

    // Tag is not closed — should not match
    const action = extractBlock(runningBuffer, "needs_confirmation");
    expect(action).toBeNull();
  });
});
