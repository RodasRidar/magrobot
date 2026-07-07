// Telegram transport adapter — wraps bot.api for sendVoice/sendText/heartbeat/downloadVoice
// Design §1.3, §8

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { InputFile, InlineKeyboard, type Bot } from "grammy";

export interface Transport {
  sendVoice(chatId: number, oggPath: string): Promise<void>;
  sendText(chatId: number, text: string): Promise<void>;
  sendHeartbeat(chatId: number, text: string): Promise<void>; // disable_notification
  downloadVoice(fileId: string): Promise<string>;             // 1 retry, returns oga temp path
  sendGateButtons(chatId: number, transcription: string): Promise<void>; // GATE inline keyboard
}

export function createTransport(bot: Bot): Transport {
  return {
    async sendVoice(chatId: number, oggPath: string): Promise<void> {
      await bot.api.sendVoice(chatId, new InputFile(oggPath));
    },

    async sendText(chatId: number, text: string): Promise<void> {
      await bot.api.sendMessage(chatId, text);
    },

    async sendHeartbeat(chatId: number, text: string): Promise<void> {
      await bot.api.sendMessage(chatId, text, {
        disable_notification: true,
      });
    },

    async sendGateButtons(chatId: number, transcription: string): Promise<void> {
      const keyboard = new InlineKeyboard()
        .text("Ejecutar", "execute")
        .text("Descartar", "discard");
      await bot.api.sendMessage(chatId, transcription, {
        reply_markup: keyboard,
      });
    },

    async downloadVoice(fileId: string): Promise<string> {
      const tmpDir = path.join(os.tmpdir(), "magrobot", "dl-" + Date.now());
      await fs.mkdir(tmpDir, { recursive: true });
      const ogaPath = path.join(tmpDir, "input.oga");

      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const file = await bot.api.getFile(fileId);
          const filePath = file.file_path;
          if (!filePath) throw new Error("No file_path returned from Telegram");

          // Download via fetch (Node 22+ built-in)
          const token = bot.token;
          const url = `https://api.telegram.org/file/bot${token}/${filePath}`;
          const response = await fetch(url);
          if (!response.ok) {
            throw new Error(`Telegram file download failed: ${response.status} ${response.statusText}`);
          }
          const arrayBuffer = await response.arrayBuffer();
          await fs.writeFile(ogaPath, Buffer.from(arrayBuffer));
          return ogaPath;
        } catch (err) {
          lastError = err;
          if (attempt < 1) {
            // Brief delay before retry
            await new Promise((r) => setTimeout(r, 1000));
          }
        }
      }

      throw lastError;
    },
  };
}
