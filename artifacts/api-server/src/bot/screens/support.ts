import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, RenderResult } from "../core/messageManager";

export const SUPPORT_BOT_USERNAME = "memecoin_support_trading_bot";
export const SUPPORT_BOT_URL = `https://t.me/${SUPPORT_BOT_USERNAME}`;

export async function renderSupportScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "SUPPORT_VIEW";

  const sep = `━━━━━━━━━━━━━━━━━━━━`;

  const text =
    `🆘  <b>Support Center</b>\n` +
    `${sep}\n\n` +
    `Need help with your trading bot?\n\n` +
    `Our support team is available to assist you with:\n\n` +
    `• Wallet issues\n` +
    `• Subscription problems\n` +
    `• Trading setup errors\n` +
    `• Premium access support\n` +
    `• Deposit or withdrawal issues\n` +
    `• General inquiries\n\n` +
    `${sep}\n` +
    `For faster assistance, you'll be connected to our dedicated support assistant.`;

  const keyboard = [
    [{ text: "💬  Connect to Support", callback_data: "support_connect" }],
    [{ text: "🔙  Back to Dashboard", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderSupportHandoff(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "SUPPORT_HANDOFF_VIEW";

  const sep = `━━━━━━━━━━━━━━━━━━━━`;

  const text =
    `🔄  <b>Connecting you to support…</b>\n` +
    `${sep}\n\n` +
    `Tap the button below to open our support assistant.\n\n` +
    `Please describe your issue clearly for faster resolution.\n` +
    `${sep}`;

  const keyboard = [
    [{ text: "💬  Open Support Chat", url: SUPPORT_BOT_URL }],
    [{ text: "🔙  Back to Dashboard", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}
