import { Context, Telegraf } from "telegraf";
import { InputFile, InlineKeyboardButton } from "telegraf/types";
import { UserState, saveUserState } from "./stateManager";
import { logger } from "../../lib/logger";

export interface RenderResult {
  text: string;
  keyboard: InlineButton[][];
  parseMode?: "HTML" | "Markdown" | "MarkdownV2";
}

export interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}

function buildInlineKeyboard(rows: InlineButton[][]): { inline_keyboard: InlineKeyboardButton[][] } {
  return {
    inline_keyboard: rows.map(row =>
      row.map((btn): InlineKeyboardButton => {
        if (btn.url) {
          return { text: btn.text, url: btn.url };
        }
        return { text: btn.text, callback_data: btn.callback_data ?? "noop" };
      })
    ),
  };
}

let botInstance: Telegraf | null = null;

export function setBotInstance(bot: Telegraf): void {
  botInstance = bot;
}

export function getBotInstance(): Telegraf | null {
  return botInstance;
}

export async function renderScreen(
  ctx: Context,
  state: UserState,
  result: RenderResult
): Promise<void> {
  const keyboard = buildInlineKeyboard(result.keyboard);
  const chatId = state.telegramId;
  const parseMode = result.parseMode ?? "HTML";

  if (state.activeMessageId) {
    if (state.activeMessageType === "photo") {
      try {
        await ctx.telegram.deleteMessage(chatId, state.activeMessageId);
        state.activeMessageId = undefined;
        state.activeMessageType = "text";
      } catch {
        state.activeMessageId = undefined;
      }
    }
  }

  if (state.activeMessageId) {
    try {
      await ctx.telegram.editMessageText(
        chatId,
        state.activeMessageId,
        undefined,
        result.text,
        {
          parse_mode: parseMode,
          reply_markup: keyboard,
        }
      );
      await saveUserState(state);
      return;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!errMsg.includes("message is not modified")) {
        logger.warn({ err: errMsg, telegramId: chatId }, "Edit failed, resending");
        try {
          await ctx.telegram.deleteMessage(chatId, state.activeMessageId);
        } catch { }
        state.activeMessageId = undefined;
      } else {
        return;
      }
    }
  }

  try {
    const sent = await ctx.telegram.sendMessage(chatId, result.text, {
      parse_mode: parseMode,
      reply_markup: keyboard,
    });
    state.activeMessageId = sent.message_id;
    state.activeMessageType = "text";
    await saveUserState(state);
  } catch (err) {
    logger.error({ err, telegramId: chatId }, "Failed to send message");
  }
}

export async function renderPhotoScreen(
  ctx: Context,
  state: UserState,
  photoUrl: string | Buffer,
  caption: string,
  keyboard: InlineButton[][]
): Promise<void> {
  const chatId = state.telegramId;
  const replyMarkup = buildInlineKeyboard(keyboard);

  if (state.activeMessageId) {
    try {
      await ctx.telegram.deleteMessage(chatId, state.activeMessageId);
    } catch { }
    state.activeMessageId = undefined;
  }

  try {
    const source: InputFile = typeof photoUrl === "string"
      ? { url: photoUrl }
      : { source: photoUrl };

    const sent = await ctx.telegram.sendPhoto(chatId, source, {
      caption,
      parse_mode: "HTML",
      reply_markup: replyMarkup,
    });
    state.activeMessageId = sent.message_id;
    state.activeMessageType = "photo";
    await saveUserState(state);
  } catch (err) {
    logger.error({ err, telegramId: chatId }, "Failed to send photo");
    await renderScreen(ctx, state, { text: caption, keyboard, parseMode: "HTML" });
  }
}

export async function refreshPhotoCaption(
  ctx: Context,
  state: UserState,
  caption: string,
  keyboard: InlineButton[][]
): Promise<void> {
  if (!state.activeMessageId || state.activeMessageType !== "photo") return;

  const replyMarkup = buildInlineKeyboard(keyboard);

  try {
    await ctx.telegram.editMessageCaption(
      state.telegramId,
      state.activeMessageId,
      undefined,
      caption,
      {
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      }
    );
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (!errMsg.includes("message is not modified")) {
      logger.warn({ err: errMsg }, "Caption edit failed, resending photo");
      state.activeMessageId = undefined;
    }
  }
}

export async function sendDirectMessage(
  telegramId: number,
  text: string,
  options?: { autoDeleteSeconds?: number }
): Promise<void> {
  if (!botInstance) return;
  try {
    const msg = await botInstance.telegram.sendMessage(telegramId, text, { parse_mode: "HTML" });
    if (options?.autoDeleteSeconds && options.autoDeleteSeconds > 0) {
      const bot = botInstance;
      setTimeout(async () => {
        try { await bot.telegram.deleteMessage(telegramId, msg.message_id); } catch { }
      }, options.autoDeleteSeconds * 1000);
    }
  } catch (err) {
    logger.error({ err, telegramId }, "Failed to send direct message");
  }
}

export async function cleanupOldMessage(ctx: Context, state: UserState): Promise<void> {
  if (state.activeMessageId) {
    try {
      await ctx.telegram.deleteMessage(state.telegramId, state.activeMessageId);
    } catch { }
    state.activeMessageId = undefined;
    state.activeMessageType = "text";
  }
}
