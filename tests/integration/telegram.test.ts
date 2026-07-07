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
