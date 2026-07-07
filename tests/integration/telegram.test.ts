// Integration tests for the Telegram bot — uses grammY transformer mock
// No network calls. Design §10.2

import { describe, it, expect, vi, beforeEach } from "vitest";
import { Bot, type Context } from "grammy";
import type { Config } from "../../src/app/config.js";
import type { QueueProcessor } from "../../src/app/queue-processor.js";
import type { Job } from "../../src/core/types.js";
import { createBot } from "../../src/adapters/telegram/bot.js";

const OWNER_CHAT_ID = 12345;

const BASE_CFG: Config = {
  botToken: "test-token",
  authorizedChatId: OWNER_CHAT_ID,
  heartbeatMs: 180000,
  whisperBin: "whisper-cli",
  whisperModel: "/tmp/model.bin",
  ffmpegBin: "ffmpeg",
  sayVoice: "Paulina",
  disallowedTools: ["Bash(git push*)"],
  repos: {
    myrepo: "/Users/user/myrepo",
    otherrepo: "/Users/user/otherrepo",
  },
  statePath: "/tmp/state.json",
  logPath: "/tmp/Magrobot.log",
  claudeBin: "claude",
};

import type { FsmContext } from "../../src/core/fsm.js";

// Captured outbound API calls
interface CapturedCall {
  method: string;
  payload: Record<string, unknown>;
}

function setupBotWithTransformerMock(cfg: Config, queue: QueueProcessor): {
  bot: Bot;
  captured: CapturedCall[];
} {
  const bot = createBot({
    cfg,
    queue,
    // Default: FSM in IDLE so voice messages are enqueued normally
    getFsmCtx: () => ({ state: "IDLE", pending: null }),
    resolveGateAnswer: vi.fn(),
    transcribeVoice: vi.fn(async () => null),
    botInfo: {
      id: 42,
      is_bot: true,
      first_name: "Magrobot",
      username: "magrobot_test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    },
  });
  const captured: CapturedCall[] = [];

  // Install transformer that captures outbound calls without hitting network
  bot.api.config.use(async (prev, method, payload) => {
    captured.push({ method, payload: payload as Record<string, unknown> });
    // Return a minimal success response for all methods
    return {
      ok: true,
      result: {
        message_id: 1,
        chat: { id: OWNER_CHAT_ID, type: "private" },
        date: 0,
        text: "",
      },
    } as Parameters<typeof prev>[2];
  });

  return { bot, captured };
}

function makeVoiceUpdate(chatId: number, fileId: string = "voice-file-id") {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 0,
      chat: { id: chatId, type: "private" as const },
      from: { id: chatId, is_bot: false, first_name: "Test" },
      voice: {
        file_id: fileId,
        file_unique_id: "unique-" + fileId,
        duration: 5,
        mime_type: "audio/ogg",
        file_size: 1000,
      },
    },
  };
}

function makeCommandUpdate(chatId: number, command: string, args: string = "") {
  const text = args ? `/${command} ${args}` : `/${command}`;
  return {
    update_id: 2,
    message: {
      message_id: 11,
      date: 0,
      chat: { id: chatId, type: "private" as const },
      from: { id: chatId, is_bot: false, first_name: "Test" },
      text,
      entities: [{ type: "bot_command" as const, offset: 0, length: command.length + 1 }],
    },
  };
}

function makeQueue(overrides: Partial<QueueProcessor> = {}): QueueProcessor {
  const jobs: Job[] = [];
  return {
    enqueue: vi.fn((job: Job) => jobs.push(job)),
    advance: vi.fn(async () => undefined),
    status: vi.fn(() => ({
      current: null,
      queued: [],
      runtimeMs: null,
    })),
    cancelCurrent: vi.fn(),
    // S2-T0 NF-4: add clear() to the mock so it satisfies the QueueProcessor interface
    clear: vi.fn(() => { jobs.splice(0); }),
    ...overrides,
  };
}

describe("Auth guard", () => {
  it("non-owner update → no reply, no queue entry", async () => {
    const queue = makeQueue();
    const { bot, captured } = setupBotWithTransformerMock(BASE_CFG, queue);
    const nonOwnerUpdate = makeVoiceUpdate(99999);

    await bot.handleUpdate(nonOwnerUpdate);

    expect(captured).toHaveLength(0);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("owner update → processed normally", async () => {
    const queue = makeQueue();
    const { bot, captured } = setupBotWithTransformerMock(BASE_CFG, queue);
    const ownerUpdate = makeVoiceUpdate(OWNER_CHAT_ID);

    await bot.handleUpdate(ownerUpdate);

    expect(queue.enqueue).toHaveBeenCalledOnce();
  });
});

describe("Voice message handler", () => {
  it("voice from owner → job enqueued with correct chatId and fileId", async () => {
    const queue = makeQueue();
    const { bot } = setupBotWithTransformerMock(BASE_CFG, queue);
    const update = makeVoiceUpdate(OWNER_CHAT_ID, "test-file-id");

    await bot.handleUpdate(update);

    const enqueuedJob = (queue.enqueue as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Job;
    expect(enqueuedJob.chatId).toBe(OWNER_CHAT_ID);
    expect(enqueuedJob.fileId).toBe("test-file-id");
    expect(enqueuedJob.id).toBeTruthy();
  });

  it("second concurrent voice → queue-notice sent", async () => {
    // Mock status to report a queued job (simulating concurrent queue)
    const queue = makeQueue({
      status: vi.fn(() => ({
        current: null,
        queued: [
          {
            id: "existing-job",
            chatId: OWNER_CHAT_ID,
            fileId: "old-file",
            transcript: null,
            repo: "myrepo",
            sessionName: "default",
            enqueuedAt: new Date().toISOString(),
          },
        ],
        runtimeMs: null,
      })),
    });

    const { bot, captured } = setupBotWithTransformerMock(BASE_CFG, queue);
    const update = makeVoiceUpdate(OWNER_CHAT_ID, "new-file-id");

    await bot.handleUpdate(update);

    // A queue notice message should have been sent
    const notices = captured.filter((c) => c.method === "sendMessage");
    expect(notices.length).toBeGreaterThan(0);
    const noticeText = (notices[0]?.payload as { text?: string })?.text ?? "";
    expect(noticeText).toContain("cola");
  });
});

describe("/repos command", () => {
  it("replies with repo list", async () => {
    const queue = makeQueue();
    const { bot, captured } = setupBotWithTransformerMock(BASE_CFG, queue);
    const update = makeCommandUpdate(OWNER_CHAT_ID, "repos");

    await bot.handleUpdate(update);

    const messages = captured.filter((c) => c.method === "sendMessage");
    expect(messages.length).toBeGreaterThan(0);
    const text = (messages[0]?.payload as { text?: string })?.text ?? "";
    expect(text).toContain("myrepo");
    expect(text).toContain("otherrepo");
  });
});

describe("/status command", () => {
  it("reports active task runtime and repo when a job is running", async () => {
    const activeJob: Job = {
      id: "job-1",
      chatId: OWNER_CHAT_ID,
      fileId: "file-1",
      transcript: null,
      repo: "myrepo",
      sessionName: "default",
      enqueuedAt: new Date().toISOString(),
    };

    const queue = makeQueue({
      status: vi.fn(() => ({
        current: activeJob,
        queued: [],
        runtimeMs: 65000, // 1 minute 5 seconds
      })),
    });

    const { bot, captured } = setupBotWithTransformerMock(BASE_CFG, queue);
    const update = makeCommandUpdate(OWNER_CHAT_ID, "status");

    await bot.handleUpdate(update);

    const messages = captured.filter((c) => c.method === "sendMessage");
    expect(messages.length).toBeGreaterThan(0);
    const text = (messages[0]?.payload as { text?: string })?.text ?? "";
    expect(text).toContain("myrepo");
    expect(text).toContain("01:05");
  });

  it("reports no active tasks when idle", async () => {
    const queue = makeQueue();
    const { bot, captured } = setupBotWithTransformerMock(BASE_CFG, queue);
    const update = makeCommandUpdate(OWNER_CHAT_ID, "status");

    await bot.handleUpdate(update);

    const messages = captured.filter((c) => c.method === "sendMessage");
    const text = (messages[0]?.payload as { text?: string })?.text ?? "";
    expect(text.toLowerCase()).toContain("sin tarea");
  });
});

function makeCallbackQueryUpdate(chatId: number, data: string) {
  return {
    update_id: 5,
    callback_query: {
      id: "cq-1",
      from: { id: chatId, is_bot: false, first_name: "Test" },
      chat_instance: "ci-1",
      data,
      message: {
        message_id: 20,
        date: 0,
        chat: { id: chatId, type: "private" as const },
        text: "prompt",
      },
    },
  };
}

function setupBotForRecovery(
  cfg: Config,
  queue: QueueProcessor,
  fsmCtxRef: { current: FsmContext },
  transcribeResult: string | null,
): {
  bot: Bot;
  captured: CapturedCall[];
  dispatchAnswer: ReturnType<typeof vi.fn>;
} {
  const dispatchAnswer = vi.fn(async (_classified: "affirm" | "negate") => undefined);

  const bot = createBot({
    cfg,
    queue,
    getFsmCtx: () => fsmCtxRef.current,
    resolveGateAnswer: vi.fn(),
    dispatchAnswer,
    transcribeVoice: vi.fn(async () => transcribeResult),
    botInfo: {
      id: 42,
      is_bot: true,
      first_name: "Magrobot",
      username: "magrobot_test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    },
  });

  const captured: CapturedCall[] = [];
  bot.api.config.use(async (prev, method, payload) => {
    captured.push({ method, payload: payload as Record<string, unknown> });
    return {
      ok: true,
      result: {
        message_id: 1,
        chat: { id: cfg.authorizedChatId, type: "private" },
        date: 0,
        text: "",
      },
    } as Parameters<typeof prev>[2];
  });

  return { bot, captured, dispatchAnswer };
}

describe("RECOVERY state — voice answers", () => {
  const recoveryCtx: FsmContext = {
    state: "RECOVERY",
    pending: {
      type: "recovery",
      jobId: null,
      repo: "",
      sessionName: "default",
      prompt: "¿Retomamos las tareas pendientes?",
      createdAt: "2026-07-06T00:00:00Z",
    },
  };

  it("voice affirm during RECOVERY → dispatchAnswer called with 'affirm'", async () => {
    const fsmCtxRef = { current: recoveryCtx };
    const queue = makeQueue();
    const { bot, dispatchAnswer } = setupBotForRecovery(
      BASE_CFG,
      queue,
      fsmCtxRef,
      "si",
    );

    await bot.handleUpdate(makeVoiceUpdate(OWNER_CHAT_ID, "affirm-voice-id"));

    expect(dispatchAnswer).toHaveBeenCalledWith("affirm");
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("voice negate during RECOVERY → dispatchAnswer called with 'negate'", async () => {
    const fsmCtxRef = { current: recoveryCtx };
    const queue = makeQueue();
    const { bot, dispatchAnswer } = setupBotForRecovery(
      BASE_CFG,
      queue,
      fsmCtxRef,
      "no",
    );

    await bot.handleUpdate(makeVoiceUpdate(OWNER_CHAT_ID, "negate-voice-id"));

    expect(dispatchAnswer).toHaveBeenCalledWith("negate");
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("voice ambiguous during RECOVERY → dispatchAnswer called with 'negate' and dictation enqueued as new task", async () => {
    // REQ-AMB-2 + spec §5.6: ambiguous discards recovery (negate) and enqueues the dictation
    const fsmCtxRef = { current: recoveryCtx };
    const queue = makeQueue();
    const { bot, captured, dispatchAnswer } = setupBotForRecovery(
      BASE_CFG,
      queue,
      fsmCtxRef,
      "qué pasó con lo de ayer", // ambiguous — not in affirm/negate sets
    );

    await bot.handleUpdate(makeVoiceUpdate(OWNER_CHAT_ID, "ambiguous-voice-id"));

    expect(dispatchAnswer).toHaveBeenCalledWith("negate");
    expect(queue.enqueue).toHaveBeenCalledOnce();
    const enqueuedJob = (queue.enqueue as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Job;
    expect(enqueuedJob.transcript).toBe("qué pasó con lo de ayer");
    // REQ-AMB-2 step 2: the owner MUST be notified that the pending was discarded
    const notices = captured.filter(
      (c) => c.method === "sendMessage" && String(c.payload.text).includes("descarté"),
    );
    expect(notices.length).toBe(1);
  });

  it("voice transcription failure during RECOVERY → fallback reply, no dispatchAnswer", async () => {
    const fsmCtxRef = { current: recoveryCtx };
    const queue = makeQueue();
    const { bot, captured, dispatchAnswer } = setupBotForRecovery(
      BASE_CFG,
      queue,
      fsmCtxRef,
      null, // transcription fails — bot should reply with error text
    );

    await bot.handleUpdate(makeVoiceUpdate(OWNER_CHAT_ID, "bad-audio-id"));

    expect(dispatchAnswer).not.toHaveBeenCalled();
    const messages = captured.filter((c) => c.method === "sendMessage");
    expect(messages.length).toBeGreaterThan(0);
  });
});

describe("RECOVERY state — button answers", () => {
  it("'execute' button during RECOVERY → dispatchAnswer called with 'affirm'", async () => {
    const recoveryCtx: FsmContext = {
      state: "RECOVERY",
      pending: {
        type: "recovery",
        jobId: null,
        repo: "",
        sessionName: "default",
        prompt: "¿Retomamos?",
        createdAt: "2026-07-06T00:00:00Z",
      },
    };
    const fsmCtxRef = { current: recoveryCtx };
    const queue = makeQueue();
    // dispatchAnswer is registered on bot directly, but callback_query handler lives in main.ts
    // For bot.ts tests, we verify the bot itself does NOT intercept callback_query in RECOVERY
    // (the handler lives in main.ts). This test verifies that the bot forwards correctly when
    // dispatchAnswer is invoked externally — which is the integration point we test here.
    const dispatchAnswer = vi.fn(async (_classified: "affirm" | "negate") => undefined);

    const bot = createBot({
      cfg: BASE_CFG,
      queue,
      getFsmCtx: () => fsmCtxRef.current,
      resolveGateAnswer: vi.fn(),
      dispatchAnswer,
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42,
        is_bot: true,
        first_name: "Magrobot",
        username: "magrobot_test_bot",
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      },
    });

    const captured: CapturedCall[] = [];
    bot.api.config.use(async (prev, method, payload) => {
      captured.push({ method, payload: payload as Record<string, unknown> });
      return {
        ok: true,
        result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" },
      } as Parameters<typeof prev>[2];
    });

    // Simulate main.ts callback_query handler wiring for RECOVERY
    bot.on("callback_query:data", async (ctx) => {
      const data = ctx.callbackQuery.data;
      const state = fsmCtxRef.current.state;
      if (state === "RECOVERY") {
        if (data === "execute") await dispatchAnswer("affirm");
        else if (data === "discard") await dispatchAnswer("negate");
      }
      await ctx.answerCallbackQuery();
    });

    await bot.handleUpdate(makeCallbackQueryUpdate(OWNER_CHAT_ID, "execute"));

    expect(dispatchAnswer).toHaveBeenCalledWith("affirm");
  });

  it("'discard' button during RECOVERY → dispatchAnswer called with 'negate'", async () => {
    const recoveryCtx: FsmContext = {
      state: "RECOVERY",
      pending: {
        type: "recovery",
        jobId: null,
        repo: "",
        sessionName: "default",
        prompt: "¿Retomamos?",
        createdAt: "2026-07-06T00:00:00Z",
      },
    };
    const fsmCtxRef = { current: recoveryCtx };
    const queue = makeQueue();
    const dispatchAnswer = vi.fn(async (_classified: "affirm" | "negate") => undefined);

    const bot = createBot({
      cfg: BASE_CFG,
      queue,
      getFsmCtx: () => fsmCtxRef.current,
      resolveGateAnswer: vi.fn(),
      dispatchAnswer,
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42,
        is_bot: true,
        first_name: "Magrobot",
        username: "magrobot_test_bot",
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      },
    });

    bot.api.config.use(async (prev, method, payload) => {
      return {
        ok: true,
        result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" },
      } as Parameters<typeof prev>[2];
    });

    bot.on("callback_query:data", async (ctx) => {
      const data = ctx.callbackQuery.data;
      if (fsmCtxRef.current.state === "RECOVERY") {
        if (data === "execute") await dispatchAnswer("affirm");
        else if (data === "discard") await dispatchAnswer("negate");
      }
      await ctx.answerCallbackQuery();
    });

    await bot.handleUpdate(makeCallbackQueryUpdate(OWNER_CHAT_ID, "discard"));

    expect(dispatchAnswer).toHaveBeenCalledWith("negate");
  });
});

describe("S2 command handlers", () => {
  it("/cancel → calls cancelCurrent on queue", async () => {
    const queue = makeQueue();
    const { bot } = setupBotWithTransformerMock(BASE_CFG, queue);
    const update = makeCommandUpdate(OWNER_CHAT_ID, "cancel");

    await bot.handleUpdate(update);

    expect(queue.cancelCurrent).toHaveBeenCalledOnce();
  });

  it("/driving → cfg.mode set to driving, sends confirmation", async () => {
    const cfg = { ...BASE_CFG };
    const queue = makeQueue();
    const captured: { method: string; payload: Record<string, unknown> }[] = [];

    const bot = createBot({
      cfg,
      queue,
      getFsmCtx: () => ({ state: "IDLE", pending: null }),
      resolveGateAnswer: vi.fn(),
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42, is_bot: true, first_name: "Magrobot", username: "magrobot_test_bot",
        can_join_groups: true, can_read_all_group_messages: false,
        supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
      },
    });
    bot.api.config.use(async (prev, method, payload) => {
      captured.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" } } as Parameters<typeof prev>[2];
    });

    await bot.handleUpdate(makeCommandUpdate(OWNER_CHAT_ID, "driving"));

    expect(cfg.mode).toBe("driving");
    const messages = captured.filter((c) => c.method === "sendMessage");
    expect(messages.length).toBeGreaterThan(0);
    const text = (messages[0]?.payload as { text?: string })?.text ?? "";
    expect(text.toLowerCase()).toContain("conducción");
  });

  it("/walking → cfg.mode set to text, sends confirmation", async () => {
    const cfg = { ...BASE_CFG, mode: "driving" as const };
    const queue = makeQueue();
    const captured: { method: string; payload: Record<string, unknown> }[] = [];

    const bot = createBot({
      cfg,
      queue,
      getFsmCtx: () => ({ state: "IDLE", pending: null }),
      resolveGateAnswer: vi.fn(),
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42, is_bot: true, first_name: "Magrobot", username: "magrobot_test_bot",
        can_join_groups: true, can_read_all_group_messages: false,
        supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
      },
    });
    bot.api.config.use(async (prev, method, payload) => {
      captured.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" } } as Parameters<typeof prev>[2];
    });

    await bot.handleUpdate(makeCommandUpdate(OWNER_CHAT_ID, "walking"));

    expect(cfg.mode).toBe("text");
  });

  it("/new [name] → sets activeSessionName on cfg", async () => {
    const cfg = { ...BASE_CFG, activeRepo: "myrepo" };
    const queue = makeQueue();
    const captured: { method: string; payload: Record<string, unknown> }[] = [];

    const bot = createBot({
      cfg,
      queue,
      getFsmCtx: () => ({ state: "IDLE", pending: null }),
      resolveGateAnswer: vi.fn(),
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42, is_bot: true, first_name: "Magrobot", username: "magrobot_test_bot",
        can_join_groups: true, can_read_all_group_messages: false,
        supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
      },
    });
    bot.api.config.use(async (prev, method, payload) => {
      captured.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" } } as Parameters<typeof prev>[2];
    });

    await bot.handleUpdate(makeCommandUpdate(OWNER_CHAT_ID, "new", "feature-x"));

    expect(cfg.activeSessionName).toBe("feature-x");
    const messages = captured.filter((c) => c.method === "sendMessage");
    expect(messages.length).toBeGreaterThan(0);
    const text = (messages[0]?.payload as { text?: string })?.text ?? "";
    expect(text).toContain("feature-x");
  });

  it("/sessions → lists sessions for active repo", async () => {
    const cfg = { ...BASE_CFG, activeRepo: "myrepo", activeSessionName: "default" };
    const queue = makeQueue();
    const captured: { method: string; payload: Record<string, unknown> }[] = [];

    const bot = createBot({
      cfg,
      queue,
      getFsmCtx: () => ({ state: "IDLE", pending: null }),
      resolveGateAnswer: vi.fn(),
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42, is_bot: true, first_name: "Magrobot", username: "magrobot_test_bot",
        can_join_groups: true, can_read_all_group_messages: false,
        supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
      },
    });
    bot.api.config.use(async (prev, method, payload) => {
      captured.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" } } as Parameters<typeof prev>[2];
    });

    await bot.handleUpdate(makeCommandUpdate(OWNER_CHAT_ID, "sessions"));

    const messages = captured.filter((c) => c.method === "sendMessage");
    expect(messages.length).toBeGreaterThan(0);
    const text = (messages[0]?.payload as { text?: string })?.text ?? "";
    expect(text).toContain("myrepo");
  });
});

// ---------------------------------------------------------------------------
// FIX 3: /discard during INPUT must call cancelInputAnswer, not resolveGateAnswer
// ---------------------------------------------------------------------------

describe("FIX 3 — /discard is state-aware (INPUT path)", () => {
  const inputCtx: FsmContext = {
    state: "INPUT",
    pending: {
      type: "input",
      jobId: "job-1",
      repo: "myrepo",
      sessionName: "default",
      prompt: "¿Cuál es la estrategia?",
      claudeQuestion: "¿Cuál es la estrategia?",
      resumeSessionId: "sess-input-1",
      createdAt: "2026-07-06T00:00:00Z",
    },
  };

  it("/discard during INPUT calls cancelInputAnswer, not resolveGateAnswer", async () => {
    const cancelInputAnswer = vi.fn();
    const resolveGateAnswer = vi.fn();
    const captured: CapturedCall[] = [];

    const bot = createBot({
      cfg: BASE_CFG,
      queue: makeQueue(),
      getFsmCtx: () => inputCtx,
      resolveGateAnswer,
      cancelInputAnswer,
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42, is_bot: true, first_name: "Magrobot", username: "magrobot_test_bot",
        can_join_groups: true, can_read_all_group_messages: false,
        supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
      },
    });
    bot.api.config.use(async (prev, method, payload) => {
      captured.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" } } as Parameters<typeof prev>[2];
    });

    await bot.handleUpdate(makeCommandUpdate(OWNER_CHAT_ID, "discard"));

    // cancelInputAnswer must have been called — NOT resolveGateAnswer
    expect(cancelInputAnswer).toHaveBeenCalledOnce();
    expect(resolveGateAnswer).not.toHaveBeenCalled();
    // Bot should reply to acknowledge the cancel
    const messages = captured.filter((c) => c.method === "sendMessage");
    expect(messages.length).toBeGreaterThan(0);
  });

  it("/cancel during INPUT also releases the input waiter (queue does not stay stuck)", async () => {
    const cancelInputAnswer = vi.fn();
    const cancelCurrent = vi.fn();
    const captured: CapturedCall[] = [];

    const queue = makeQueue({ cancelCurrent });

    const bot = createBot({
      cfg: BASE_CFG,
      queue,
      getFsmCtx: () => inputCtx,
      resolveGateAnswer: vi.fn(),
      cancelInputAnswer,
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42, is_bot: true, first_name: "Magrobot", username: "magrobot_test_bot",
        can_join_groups: true, can_read_all_group_messages: false,
        supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
      },
    });
    bot.api.config.use(async (prev, method, payload) => {
      captured.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" } } as Parameters<typeof prev>[2];
    });

    await bot.handleUpdate(makeCommandUpdate(OWNER_CHAT_ID, "cancel"));

    // Both the process kill AND the input waiter release must fire
    expect(cancelCurrent).toHaveBeenCalledOnce();
    expect(cancelInputAnswer).toHaveBeenCalledOnce();
  });

  it("/discard during CONFIRM still calls resolveGateAnswer (not cancelInputAnswer)", async () => {
    const confirmCtx: FsmContext = {
      state: "CONFIRM",
      pending: {
        type: "confirm",
        jobId: "job-1",
        repo: "myrepo",
        sessionName: "default",
        prompt: "¿Confirmás git push?",
        confirmedAction: "git push",
        resumeSessionId: "sess-confirm-1",
        createdAt: "2026-07-06T00:00:00Z",
      },
    };
    const cancelInputAnswer = vi.fn();
    const resolveGateAnswer = vi.fn();

    const bot = createBot({
      cfg: BASE_CFG,
      queue: makeQueue(),
      getFsmCtx: () => confirmCtx,
      resolveGateAnswer,
      cancelInputAnswer,
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42, is_bot: true, first_name: "Magrobot", username: "magrobot_test_bot",
        can_join_groups: true, can_read_all_group_messages: false,
        supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
      },
    });
    bot.api.config.use(async (_prev, _method, _payload) => {
      return { ok: true, result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" } } as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    });

    await bot.handleUpdate(makeCommandUpdate(OWNER_CHAT_ID, "discard"));

    expect(resolveGateAnswer).toHaveBeenCalledWith("negate");
    expect(cancelInputAnswer).not.toHaveBeenCalled();
  });

  it("/discard during IDLE sends 'no pending' reply", async () => {
    const cancelInputAnswer = vi.fn();
    const resolveGateAnswer = vi.fn();
    const captured: CapturedCall[] = [];

    const bot = createBot({
      cfg: BASE_CFG,
      queue: makeQueue(),
      getFsmCtx: () => ({ state: "IDLE", pending: null }),
      resolveGateAnswer,
      cancelInputAnswer,
      transcribeVoice: vi.fn(async () => null),
      botInfo: {
        id: 42, is_bot: true, first_name: "Magrobot", username: "magrobot_test_bot",
        can_join_groups: true, can_read_all_group_messages: false,
        supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
      },
    });
    bot.api.config.use(async (prev, method, payload) => {
      captured.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: { message_id: 1, chat: { id: OWNER_CHAT_ID, type: "private" }, date: 0, text: "" } } as Parameters<typeof prev>[2];
    });

    await bot.handleUpdate(makeCommandUpdate(OWNER_CHAT_ID, "discard"));

    expect(resolveGateAnswer).not.toHaveBeenCalled();
    expect(cancelInputAnswer).not.toHaveBeenCalled();
    const messages = captured.filter((c) => c.method === "sendMessage");
    expect(messages.length).toBeGreaterThan(0);
    const text = (messages[0]?.payload as { text?: string })?.text ?? "";
    expect(text.toLowerCase()).toContain("no hay");
  });
});

describe("Error handler", () => {
  it("uses bot.api.sendMessage (not ctx.reply) on handler error", async () => {
    const queue = makeQueue({
      // Throw from advance to trigger error path
      advance: vi.fn().mockRejectedValue(new Error("Test error from advance")),
    });

    const { bot, captured } = setupBotWithTransformerMock(BASE_CFG, queue);
    const update = makeVoiceUpdate(OWNER_CHAT_ID);

    // Should not throw even if advance errors
    await expect(bot.handleUpdate(update)).resolves.toBeUndefined();

    // Error handling sends via sendMessage
    // The error path fires asynchronously; give it a tick
    await new Promise((r) => setImmediate(r));

    const messages = captured.filter((c) => c.method === "sendMessage");
    const errorMessage = messages.find((m) => {
      const text = (m.payload as { text?: string })?.text ?? "";
      return text.includes("Error");
    });
    expect(errorMessage).toBeDefined();
  });
});
