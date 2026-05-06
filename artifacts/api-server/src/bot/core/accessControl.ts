import { Context } from "telegraf";
import { UserState } from "./stateManager";
import { renderScreen } from "./messageManager";
import { hasActiveSubscription } from "../services/subscriptionService";

export async function checkPremiumAccess(
  ctx: Context,
  state: UserState,
  backAction: string,
): Promise<boolean> {
  if (state.balance <= 0) {
    await renderScreen(ctx, state, {
      text:
        `⚠️ <b>No Active Balance</b>\n\n` +
        `You currently do not have an active balance.\n` +
        `Please fund your wallet to activate premium features.`,
      keyboard: [
        [{ text: "💰 Fund Wallet", callback_data: "view_deposit" }],
        [{ text: "🔙 Back", callback_data: backAction }],
      ],
      parseMode: "HTML",
    });
    return false;
  }

  const active = await hasActiveSubscription(String(state.telegramId));
  if (!active) {
    await renderScreen(ctx, state, {
      text:
        `⚠️ <b>Access Restricted</b>\n\n` +
        `You need an active premium subscription to use this feature.`,
      keyboard: [
        [{ text: "💎 Subscribe", callback_data: "view_subscription" }],
        [{ text: "🔙 Back", callback_data: backAction }],
      ],
      parseMode: "HTML",
    });
    return false;
  }

  return true;
}
