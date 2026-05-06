import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, RenderResult } from "../core/messageManager";
import {
  SUBSCRIPTION_PLANS, PAYMENT_WALLET, getPlanSolAmount,
  getActiveSubscription, createPendingSubscription, markPendingVerification,
  formatExpiry, SubscriptionPlan,
} from "../services/subscriptionService";

export async function renderSubscriptionScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "SUBSCRIPTION_VIEW";

  const activeSub = await getActiveSubscription(String(state.telegramId));
  const solPrice = await import("../services/priceService").then(m => m.getSolPrice());

  let statusLine = "";
  if (activeSub?.expiresAt) {
    statusLine = `\n✅ <b>Active until:</b> ${formatExpiry(new Date(activeSub.expiresAt))}\n`;
  } else {
    statusLine = `\n⚪ No active subscription\n`;
  }

  let plansText = "";
  for (const plan of SUBSCRIPTION_PLANS) {
    const sol = (plan.priceUsd / solPrice).toFixed(4);
    plansText += `\n💎 <b>${plan.label}</b> — $${plan.priceUsd}  (~${sol} SOL)`;
  }

  const text =
    `💎 <b>Premium Subscription</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    statusLine +
    `\n<b>Unlock Premium Features:</b>\n` +
    `• 🎯 Sniper Bot\n` +
    `• ⚙️ Trading Setup\n` +
    `• 🔥 Market Insights\n` +
    `• Priority support\n\n` +
    `━━━━━━ PLANS ━━━━━━` +
    plansText +
    `\n\n<i>Payment in SOL only. Prices update with market.</i>`;

  const keyboard = [
    SUBSCRIPTION_PLANS.slice(0, 3).map(p => ({
      text: `${p.id.toUpperCase()} · $${p.priceUsd}`,
      callback_data: `sub_select_${p.id}`,
    })),
    SUBSCRIPTION_PLANS.slice(3).map(p => ({
      text: `${p.id.toUpperCase()} · $${p.priceUsd}`,
      callback_data: `sub_select_${p.id}`,
    })),
    [{ text: "⬅ Back to Dashboard", callback_data: "goto_dashboard" }],
  ];

  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
}

export async function renderSubscriptionPayment(
  ctx: Context,
  state: UserState,
  planId: string,
  context?: string,
): Promise<void> {
  state.currentView = "SUBSCRIPTION_PAYMENT_VIEW";

  const plan = SUBSCRIPTION_PLANS.find(p => p.id === planId);
  if (!plan) {
    await renderScreen(ctx, state, {
      text: "❌ Invalid plan selected.",
      keyboard: [[{ text: "⬅ Back", callback_data: "view_subscription" }]],
      parseMode: "HTML",
    });
    return;
  }

  const solAmount = await getPlanSolAmount(plan.priceUsd);
  const subId = await createPendingSubscription(String(state.telegramId), plan, solAmount, context);

  const text =
    `💎 <b>Subscribe — ${plan.label}</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📋 <b>Payment Instructions</b>\n\n` +
    `Send <b>exactly</b> this amount:\n` +
    `<code>${solAmount.toFixed(6)} SOL</code>\n\n` +
    `To this wallet:\n` +
    `<code>${PAYMENT_WALLET}</code>\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `⏱ Plan: <b>${plan.label}</b>\n` +
    `💵 Price: <b>$${plan.priceUsd}</b>\n\n` +
    `⚠️ Send only SOL on the Solana network.\n` +
    `After sending, tap <b>✅ I Have Paid</b>.`;

  const keyboard = [
    [{ text: "📋 Copy Wallet", callback_data: `copy_pay_wallet` }],
    [{ text: "✅ I Have Paid", callback_data: `sub_paid_${subId}` }],
    [{ text: "⬅ Back", callback_data: "view_subscription" }],
  ];

  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
}

export async function handlePaymentClaimed(
  ctx: Context,
  state: UserState,
  subscriptionId: number,
): Promise<void> {
  await markPendingVerification(subscriptionId);

  const adminId = process.env["ADMIN_TELEGRAM_ID"];
  if (adminId) {
    const { getBotInstance } = await import("../core/messageManager");
    const bot = getBotInstance();
    if (bot) {
      await bot.telegram.sendMessage(
        Number(adminId),
        `✦ <b>Subscription Payment Claimed</b>\n\n` +
        `User: <code>${state.telegramId}</code> (@${state.username ?? "?"})\n` +
        `Sub ID: <b>${subscriptionId}</b>\n` +
        `Plan: <b>${SUBSCRIPTION_PLANS.find(p => p.id === state.currentView)?.label ?? "selected plan"}</b>\n\n` +
        `Tap to action or use:\n` +
        `/approve_sub ${subscriptionId}\n` +
        `/decline_sub ${subscriptionId} [reason]`,
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [[
              { text: "✅ Approve", callback_data: `admin_approve_sub_${subscriptionId}` },
              { text: "✗ Decline", callback_data: `admin_decline_sub_prompt_${subscriptionId}` },
            ]],
          },
        },
      );
    }
  }

  await renderScreen(ctx, state, {
    text:
      `⏳ <b>Payment Verification</b>\n\n` +
      `Your payment is being verified. Once confirmed, your subscription will be activated automatically.\n\n` +
      `You'll receive a notification when it's live.`,
    keyboard: [
      [{ text: "🔙 Back to Dashboard", callback_data: "goto_dashboard" }],
    ],
    parseMode: "HTML",
  });
}
