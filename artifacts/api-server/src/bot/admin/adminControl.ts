import { Telegraf, Context } from "telegraf";
import { message } from "telegraf/filters";
import { db } from "@workspace/db";
import { usersTable, subscriptionsTable } from "@workspace/db";
import { eq, and, gt, or } from "drizzle-orm";
import { isAdmin } from "./adminPanel";
import { sendDirectMessage } from "../core/messageManager";
import { SUBSCRIPTION_PLANS } from "../services/subscriptionService";
import { logger } from "../../lib/logger";

// ─── Admin Multi-Step State ────────────────────────────────────────────────────

export interface AdminFlowState {
  step: string;
  data: Record<string, unknown>;
}

export const adminStates = new Map<number, AdminFlowState>();

// ─── Helpers ───────────────────────────────────────────────────────────────────

const BROADCAST_DELAY_MS = 75;

async function getAllUsers() {
  return db.select().from(usersTable);
}

async function getPremiumUserIds(): Promise<string[]> {
  const now = new Date();
  const subs = await db.select().from(subscriptionsTable)
    .where(and(
      eq(subscriptionsTable.status, "active"),
      gt(subscriptionsTable.expiresAt, now),
    ));
  return [...new Set(subs.map(s => s.telegramId))];
}

async function getFreeUserIds(): Promise<string[]> {
  const allUsers = await getAllUsers();
  const premiumIds = await getPremiumUserIds();
  const premiumSet = new Set(premiumIds);
  return allUsers.map(u => u.telegramId).filter(id => !premiumSet.has(id));
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

async function scheduleDelete(ctx: Context, chatId: number, messageId: number, minutes = 30) {
  setTimeout(async () => {
    try {
      await ctx.telegram.deleteMessage(chatId, messageId);
    } catch { }
  }, minutes * 60 * 1000);
}

async function sendAdminMessage(ctx: Context, text: string, extra?: Parameters<typeof ctx.telegram.sendMessage>[2]) {
  try {
    const msg = await ctx.telegram.sendMessage(ctx.from!.id, text, extra);
    scheduleDelete(ctx, ctx.from!.id, msg.message_id, 30);
    return msg;
  } catch (err) {
    logger.error({ err }, "Failed to send admin message");
    return null;
  }
}

// ─── Stats ────────────────────────────────────────────────────────────────────

async function getStats() {
  const now = new Date();
  const allUsers = await getAllUsers();
  const subs = await db.select().from(subscriptionsTable)
    .where(and(eq(subscriptionsTable.status, "active"), gt(subscriptionsTable.expiresAt, now)));
  const premiumIds = new Set(subs.map(s => s.telegramId));
  const total = allUsers.length;
  const premium = premiumIds.size;
  const free = total - premium;
  const totalDeposits = allUsers.reduce((sum, u) => sum + Number(u.totalDeposits ?? 0), 0);
  const banned = allUsers.filter(u => u.status === "banned").length;
  return { total, premium, free, totalDeposits, banned };
}

// ─── Admin Panel UI ───────────────────────────────────────────────────────────

async function showAdminPanel(ctx: Context) {
  await sendAdminMessage(ctx,
    `🛠 <b>Admin Control Panel</b>\n\nManage your bot operations and users.`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "📢 Broadcast", callback_data: "admin_broadcast" }, { text: "👤 Message User", callback_data: "admin_msg_user" }],
          [{ text: "🎁 Gift Premium", callback_data: "admin_gift_premium" }, { text: "💎 Manage Subscriptions", callback_data: "admin_manage_subs" }],
          [{ text: "📊 View Stats", callback_data: "admin_view_stats" }, { text: "⚙️ Settings", callback_data: "admin_system_settings" }],
          [{ text: "🔙 Close", callback_data: "admin_close" }],
        ],
      },
    }
  );
}

// ─── Broadcast Flow ───────────────────────────────────────────────────────────

async function startBroadcast(ctx: Context) {
  adminStates.delete(ctx.from!.id);
  await ctx.answerCbQuery().catch(() => { });
  await sendAdminMessage(ctx,
    `📢 <b>Broadcast</b>\n\nSelect target audience:`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "👥 All Users", callback_data: "admin_bc_all" }],
          [{ text: "💎 Premium Users", callback_data: "admin_bc_premium" }],
          [{ text: "🆓 Free Users", callback_data: "admin_bc_free" }],
          [{ text: "❌ Cancel", callback_data: "admin_bc_cancel" }],
        ],
      },
    }
  );
}

async function broadcastAudienceSelected(ctx: Context, audience: "all" | "premium" | "free") {
  await ctx.answerCbQuery().catch(() => { });
  adminStates.set(ctx.from!.id, { step: "BROADCAST_MESSAGE", data: { audience } });
  const label = audience === "all" ? "👥 All Users" : audience === "premium" ? "💎 Premium Users" : "🆓 Free Users";
  await sendAdminMessage(ctx,
    `📢 <b>Broadcast to ${label}</b>\n\n✉️ Send the message you want to broadcast:`,
    { parse_mode: "HTML" }
  );
}

async function broadcastMessageReceived(ctx: Context, state: AdminFlowState, text?: string, photo?: string) {
  const audience = state.data["audience"] as string;
  const label = audience === "all" ? "👥 All Users" : audience === "premium" ? "💎 Premium Users" : "🆓 Free Users";
  adminStates.set(ctx.from!.id, {
    step: "BROADCAST_CONFIRM",
    data: { audience, message: text, photo },
  });

  const preview = text ? (text.length > 100 ? text.slice(0, 100) + "..." : text) : "[📷 Image]";
  await sendAdminMessage(ctx,
    `⚠️ <b>Confirm Broadcast</b>\n\nTarget: <b>${label}</b>\nMessage: <i>${preview}</i>\n\nYou are about to send this to selected users.`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ Send Broadcast", callback_data: "admin_bc_confirm" }],
          [{ text: "❌ Cancel", callback_data: "admin_bc_cancel" }],
        ],
      },
    }
  );
}

async function executeBroadcast(ctx: Context, state: AdminFlowState) {
  await ctx.answerCbQuery("📤 Sending...").catch(() => { });
  adminStates.delete(ctx.from!.id);

  const audience = state.data["audience"] as string;
  const msgText = state.data["message"] as string | undefined;
  const photo = state.data["photo"] as string | undefined;

  let targetIds: string[] = [];
  if (audience === "all") {
    const users = await getAllUsers();
    targetIds = users.map(u => u.telegramId);
  } else if (audience === "premium") {
    targetIds = await getPremiumUserIds();
  } else {
    targetIds = await getFreeUserIds();
  }

  let sent = 0;
  let failed = 0;

  for (const uid of targetIds) {
    try {
      if (photo) {
        await ctx.telegram.sendPhoto(Number(uid), photo, {
          caption: msgText,
          parse_mode: "HTML",
        });
      } else if (msgText) {
        await sendDirectMessage(Number(uid), msgText);
      }
      sent++;
    } catch {
      failed++;
    }
    await sleep(BROADCAST_DELAY_MS);
  }

  await sendAdminMessage(ctx,
    `✅ <b>Broadcast Complete</b>\n\nSent to: <b>${sent}</b> users\nFailed: <b>${failed}</b> users`,
    { parse_mode: "HTML" }
  );
}

// ─── Message User Flow ────────────────────────────────────────────────────────

async function startMessageUser(ctx: Context) {
  adminStates.delete(ctx.from!.id);
  await ctx.answerCbQuery().catch(() => { });
  adminStates.set(ctx.from!.id, { step: "MSG_USER_ID", data: {} });
  await sendAdminMessage(ctx,
    `👤 <b>Message User</b>\n\nEnter the user's Telegram ID:`,
    { parse_mode: "HTML" }
  );
}

async function messageUserIdReceived(ctx: Context, userId: string) {
  adminStates.set(ctx.from!.id, { step: "MSG_USER_MESSAGE", data: { userId } });
  await sendAdminMessage(ctx,
    `👤 <b>Message to user ${userId}</b>\n\nSend your message:`,
    { parse_mode: "HTML" }
  );
}

async function messageUserMessageReceived(ctx: Context, state: AdminFlowState, text?: string, photo?: string) {
  const userId = state.data["userId"] as string;
  adminStates.set(ctx.from!.id, { step: "MSG_USER_CONFIRM", data: { userId, message: text, photo } });
  const preview = text ? (text.length > 100 ? text.slice(0, 100) + "..." : text) : "[📷 Image]";
  await sendAdminMessage(ctx,
    `⚠️ Send this message to user <code>${userId}</code>?\n\n<i>${preview}</i>`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ Send", callback_data: "admin_msg_confirm" }, { text: "❌ Cancel", callback_data: "admin_msg_cancel" }],
        ],
      },
    }
  );
}

async function executeMessageUser(ctx: Context, state: AdminFlowState) {
  await ctx.answerCbQuery().catch(() => { });
  adminStates.delete(ctx.from!.id);

  const userId = state.data["userId"] as string;
  const msgText = state.data["message"] as string | undefined;
  const photo = state.data["photo"] as string | undefined;

  try {
    if (photo) {
      await ctx.telegram.sendPhoto(Number(userId), photo, { caption: msgText, parse_mode: "HTML" });
    } else if (msgText) {
      await sendDirectMessage(Number(userId), msgText);
    }
    await sendAdminMessage(ctx, `✅ Message delivered to user <code>${userId}</code>`, { parse_mode: "HTML" });
  } catch {
    await sendAdminMessage(ctx, `❌ Failed to deliver message to user <code>${userId}</code>. User may have blocked the bot.`, { parse_mode: "HTML" });
  }
}

// ─── Gift Premium Flow ────────────────────────────────────────────────────────

async function startGiftPremium(ctx: Context) {
  adminStates.delete(ctx.from!.id);
  await ctx.answerCbQuery().catch(() => { });
  adminStates.set(ctx.from!.id, { step: "GIFT_USER_ID", data: {} });
  await sendAdminMessage(ctx,
    `🎁 <b>Gift Premium</b>\n\nEnter the user's Telegram ID:`,
    { parse_mode: "HTML" }
  );
}

async function giftUserIdReceived(ctx: Context, userId: string) {
  adminStates.set(ctx.from!.id, { step: "GIFT_DURATION", data: { userId } });
  await sendAdminMessage(ctx,
    `🎁 Gift premium to user <code>${userId}</code>\n\nSelect duration:`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          SUBSCRIPTION_PLANS.slice(0, 3).map(p => ({ text: p.label, callback_data: `admin_gift_dur_${p.id}` })),
          SUBSCRIPTION_PLANS.slice(3).map(p => ({ text: p.label, callback_data: `admin_gift_dur_${p.id}` })),
          [{ text: "❌ Cancel", callback_data: "admin_gift_cancel" }],
        ],
      },
    }
  );
}

async function giftDurationSelected(ctx: Context, planId: string) {
  await ctx.answerCbQuery().catch(() => { });
  const state = adminStates.get(ctx.from!.id);
  if (!state) return;

  const plan = SUBSCRIPTION_PLANS.find(p => p.id === planId);
  if (!plan) return;

  const userId = state.data["userId"] as string;
  adminStates.set(ctx.from!.id, { step: "GIFT_CONFIRM", data: { userId, planId, planLabel: plan.label } });

  await sendAdminMessage(ctx,
    `🎁 <b>Confirm Gift</b>\n\nUser: <code>${userId}</code>\nDuration: <b>${plan.label}</b>\n\nProceed?`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ Gift Premium", callback_data: "admin_gift_confirm" }, { text: "❌ Cancel", callback_data: "admin_gift_cancel" }],
        ],
      },
    }
  );
}

async function executeGiftPremium(ctx: Context, state: AdminFlowState) {
  await ctx.answerCbQuery().catch(() => { });
  adminStates.delete(ctx.from!.id);

  const userId = state.data["userId"] as string;
  const planId = state.data["planId"] as string;
  const plan = SUBSCRIPTION_PLANS.find(p => p.id === planId);
  if (!plan) return;

  const now = new Date();
  const expiresAt = new Date(now.getTime() + plan.durationDays * 24 * 60 * 60 * 1000);

  await db.insert(subscriptionsTable).values({
    telegramId: userId,
    plan: plan.id,
    durationDays: String(plan.durationDays),
    priceUsd: "0",
    solAmount: "0",
    status: "active",
    startsAt: now,
    expiresAt,
  });

  await sendAdminMessage(ctx,
    `✅ <b>Premium Gifted</b>\n\nUser <code>${userId}</code> now has <b>${plan.label}</b> premium until ${expiresAt.toLocaleDateString()}.`,
    { parse_mode: "HTML" }
  );

  await sendDirectMessage(Number(userId),
    `🎁 <b>Premium Gift Received!</b>\n\nYou've been granted <b>${plan.label}</b> premium access!\nExpires: <b>${expiresAt.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</b>\n\nAll premium features are now unlocked. Tap /menu to continue.`
  );
}

// ─── Manage Subscriptions ─────────────────────────────────────────────────────

async function showManageSubscriptions(ctx: Context) {
  await ctx.answerCbQuery().catch(() => { });
  adminStates.delete(ctx.from!.id);
  await sendAdminMessage(ctx,
    `💎 <b>Manage Subscriptions</b>`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "➕ Add Premium Manually", callback_data: "admin_sub_add" }],
          [{ text: "➖ Remove Premium", callback_data: "admin_sub_remove" }],
          [{ text: "⏳ Extend Subscription", callback_data: "admin_sub_extend" }],
          [{ text: "🎁 Run Promo Campaign", callback_data: "admin_promo_campaign" }],
          [{ text: "🔙 Back", callback_data: "admin_panel" }],
        ],
      },
    }
  );
}

async function startSubAdd(ctx: Context) {
  await ctx.answerCbQuery().catch(() => { });
  adminStates.set(ctx.from!.id, { step: "SUB_ADD_USER", data: {} });
  await sendAdminMessage(ctx, `➕ <b>Add Premium</b>\n\nEnter user Telegram ID:`, { parse_mode: "HTML" });
}

async function startSubRemove(ctx: Context) {
  await ctx.answerCbQuery().catch(() => { });
  adminStates.set(ctx.from!.id, { step: "SUB_REMOVE_USER", data: {} });
  await sendAdminMessage(ctx, `➖ <b>Remove Premium</b>\n\nEnter user Telegram ID:`, { parse_mode: "HTML" });
}

async function startSubExtend(ctx: Context) {
  await ctx.answerCbQuery().catch(() => { });
  adminStates.set(ctx.from!.id, { step: "SUB_EXTEND_USER", data: {} });
  await sendAdminMessage(ctx, `⏳ <b>Extend Subscription</b>\n\nEnter user Telegram ID:`, { parse_mode: "HTML" });
}

// ─── Promo Campaign Flow ──────────────────────────────────────────────────────

async function startPromoCampaign(ctx: Context) {
  await ctx.answerCbQuery().catch(() => { });
  adminStates.delete(ctx.from!.id);
  await sendAdminMessage(ctx,
    `🎁 <b>Promo Campaign</b>\n\nSelect target audience:`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "👥 All Users", callback_data: "admin_promo_t_all" }],
          [{ text: "🆓 Free Users", callback_data: "admin_promo_t_free" }],
          [{ text: "💎 Premium Users", callback_data: "admin_promo_t_premium" }],
          [{ text: "❌ Cancel", callback_data: "admin_promo_cancel" }],
        ],
      },
    }
  );
}

async function promoTargetSelected(ctx: Context, target: string) {
  await ctx.answerCbQuery().catch(() => { });
  adminStates.set(ctx.from!.id, { step: "PROMO_DURATION", data: { target } });
  await sendAdminMessage(ctx,
    `🎁 <b>Promo Duration</b>\n\nSelect how long to grant premium:`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "3 Days", callback_data: "admin_promo_d_3" },
            { text: "7 Days", callback_data: "admin_promo_d_7" },
          ],
          [
            { text: "14 Days", callback_data: "admin_promo_d_14" },
            { text: "30 Days", callback_data: "admin_promo_d_30" },
          ],
          [{ text: "⌨️ Custom Days", callback_data: "admin_promo_d_custom" }],
          [{ text: "❌ Cancel", callback_data: "admin_promo_cancel" }],
        ],
      },
    }
  );
}

async function promoDurationSelected(ctx: Context, days: number | "custom") {
  await ctx.answerCbQuery().catch(() => { });
  const state = adminStates.get(ctx.from!.id);
  if (!state) return;

  if (days === "custom") {
    adminStates.set(ctx.from!.id, { ...state, step: "PROMO_CUSTOM_DAYS" });
    await sendAdminMessage(ctx, `⌨️ Enter number of days for the promo:`, { parse_mode: "HTML" });
    return;
  }

  adminStates.set(ctx.from!.id, { ...state, step: "PROMO_NAME", data: { ...state.data, days } });
  await sendAdminMessage(ctx,
    `🎁 <b>Campaign Name (optional)</b>\n\nEnter a name (e.g. "Christmas Promo") or type <b>skip</b> to continue:`,
    { parse_mode: "HTML" }
  );
}

async function promoNameReceived(ctx: Context, state: AdminFlowState, name: string) {
  const target = state.data["target"] as string;
  const days = state.data["days"] as number;
  const campaignName = name.toLowerCase() === "skip" ? null : name;
  const targetLabel = target === "all" ? "👥 All Users" : target === "free" ? "🆓 Free Users" : "💎 Premium Users";

  adminStates.set(ctx.from!.id, { step: "PROMO_CONFIRM", data: { ...state.data, campaignName } });
  await sendAdminMessage(ctx,
    `⚠️ <b>Run Promotion?</b>\n\nTarget: ${targetLabel}\nDuration: <b>${days} days</b>\n${campaignName ? `Campaign: <b>${campaignName}</b>\n` : ""}` +
    `\nThis will grant premium to all users in the selected group.\nExisting longer subscriptions will be extended, not overridden.`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ Run Promo", callback_data: "admin_promo_confirm" }, { text: "❌ Cancel", callback_data: "admin_promo_cancel" }],
        ],
      },
    }
  );
}

async function executePromoCampaign(ctx: Context, state: AdminFlowState) {
  await ctx.answerCbQuery("🎁 Running promo...").catch(() => { });
  adminStates.delete(ctx.from!.id);

  const target = state.data["target"] as string;
  const days = state.data["days"] as number;
  const now = new Date();

  let targetIds: string[] = [];
  if (target === "all") {
    const users = await getAllUsers();
    targetIds = users.map(u => u.telegramId);
  } else if (target === "free") {
    targetIds = await getFreeUserIds();
  } else {
    targetIds = await getPremiumUserIds();
  }

  let granted = 0;
  let extended = 0;
  let failed = 0;

  for (const uid of targetIds) {
    try {
      const existingSubs = await db.select().from(subscriptionsTable)
        .where(and(eq(subscriptionsTable.telegramId, uid), eq(subscriptionsTable.status, "active"), gt(subscriptionsTable.expiresAt, now)));

      const newExpiry = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

      if (existingSubs.length > 0) {
        const currentExpiry = new Date(existingSubs[0]!.expiresAt!);
        if (newExpiry > currentExpiry) {
          await db.update(subscriptionsTable)
            .set({ expiresAt: newExpiry })
            .where(eq(subscriptionsTable.id, existingSubs[0]!.id));
          extended++;
        }
      } else {
        await db.insert(subscriptionsTable).values({
          telegramId: uid,
          plan: "promo",
          durationDays: String(days),
          priceUsd: "0",
          solAmount: "0",
          status: "active",
          startsAt: now,
          expiresAt: newExpiry,
        });
        granted++;
      }

      await sendDirectMessage(Number(uid),
        `🎁 <b>You've received a promotional premium!</b>\n\nPremium access has been activated until <b>${newExpiry.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</b>.\n\nAll premium features are unlocked. Tap /menu to explore.`
      );
      await sleep(BROADCAST_DELAY_MS);
    } catch {
      failed++;
    }
  }

  await sendAdminMessage(ctx,
    `✅ <b>Promo Complete</b>\n\nGranted: <b>${granted}</b> users\nExtended: <b>${extended}</b> users\nFailed: <b>${failed}</b>`,
    { parse_mode: "HTML" }
  );
}

// ─── Stats ────────────────────────────────────────────────────────────────────

async function showStats(ctx: Context) {
  await ctx.answerCbQuery().catch(() => { });
  const stats = await getStats();
  await sendAdminMessage(ctx,
    `📊 <b>Bot Statistics</b>\n\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    `👥 Total Users: <b>${stats.total}</b>\n` +
    `💎 Premium Users: <b>${stats.premium}</b>\n` +
    `🆓 Free Users: <b>${stats.free}</b>\n` +
    `⛔ Banned: <b>${stats.banned}</b>\n` +
    `📥 Total Deposited: <b>${stats.totalDeposits.toFixed(4)} SOL</b>\n` +
    `━━━━━━━━━━━━━━━━━`,
    { parse_mode: "HTML" }
  );
}

// ─── System Settings ──────────────────────────────────────────────────────────

async function showSystemSettings(ctx: Context) {
  await ctx.answerCbQuery().catch(() => { });
  await sendAdminMessage(ctx,
    `⚙️ <b>System Settings</b>\n\n` +
    `📬 Broadcast delay: <b>${BROADCAST_DELAY_MS}ms</b>\n` +
    `🗑 Admin msg auto-delete: <b>30 min</b>\n` +
    `🤖 Bot status: <b>Running</b>`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "🔙 Back to Panel", callback_data: "admin_panel" }],
        ],
      },
    }
  );
}

// ─── Text Input Handler (called from bot.ts) ──────────────────────────────────

export async function handleAdminTextInput(ctx: Context, text: string): Promise<boolean> {
  const adminId = ctx.from!.id;
  const state = adminStates.get(adminId);
  if (!state) return false;

  switch (state.step) {
    case "BROADCAST_MESSAGE":
      await broadcastMessageReceived(ctx, state, text);
      adminStates.delete(adminId);
      return true;

    case "MSG_USER_ID":
      await messageUserIdReceived(ctx, text.trim());
      return true;

    case "MSG_USER_MESSAGE":
      await messageUserMessageReceived(ctx, state, text);
      adminStates.delete(adminId);
      return true;

    case "GIFT_USER_ID":
      await giftUserIdReceived(ctx, text.trim());
      return true;

    case "SUB_ADD_USER": {
      adminStates.set(adminId, { step: "SUB_ADD_PLAN", data: { userId: text.trim() } });
      await sendAdminMessage(ctx,
        `➕ Select plan for user <code>${text.trim()}</code>:`,
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              SUBSCRIPTION_PLANS.slice(0, 3).map(p => ({ text: p.label, callback_data: `admin_sub_plan_${p.id}` })),
              SUBSCRIPTION_PLANS.slice(3).map(p => ({ text: p.label, callback_data: `admin_sub_plan_${p.id}` })),
              [{ text: "❌ Cancel", callback_data: "admin_manage_subs" }],
            ],
          },
        }
      );
      return true;
    }

    case "SUB_REMOVE_USER": {
      const userId = text.trim();
      const now = new Date();
      await db.update(subscriptionsTable)
        .set({ status: "cancelled" })
        .where(and(eq(subscriptionsTable.telegramId, userId), eq(subscriptionsTable.status, "active")));
      adminStates.delete(adminId);
      await sendAdminMessage(ctx, `✅ Premium removed for user <code>${userId}</code>`, { parse_mode: "HTML" });
      await sendDirectMessage(Number(userId), `ℹ️ Your premium subscription has been deactivated.`);
      return true;
    }

    case "SUB_EXTEND_USER": {
      adminStates.set(adminId, { step: "SUB_EXTEND_PLAN", data: { userId: text.trim() } });
      await sendAdminMessage(ctx,
        `⏳ Select extension duration for user <code>${text.trim()}</code>:`,
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              SUBSCRIPTION_PLANS.slice(0, 3).map(p => ({ text: p.label, callback_data: `admin_ext_plan_${p.id}` })),
              SUBSCRIPTION_PLANS.slice(3).map(p => ({ text: p.label, callback_data: `admin_ext_plan_${p.id}` })),
              [{ text: "❌ Cancel", callback_data: "admin_manage_subs" }],
            ],
          },
        }
      );
      return true;
    }

    case "PROMO_CUSTOM_DAYS": {
      const days = parseInt(text);
      if (isNaN(days) || days <= 0) {
        await sendAdminMessage(ctx, `❌ Enter a valid number of days:`, { parse_mode: "HTML" });
        return true;
      }
      const updated = { ...state, step: "PROMO_NAME", data: { ...state.data, days } };
      adminStates.set(adminId, updated);
      await sendAdminMessage(ctx,
        `🎁 Enter a campaign name or type <b>skip</b>:`,
        { parse_mode: "HTML" }
      );
      return true;
    }

    case "PROMO_NAME":
      await promoNameReceived(ctx, state, text);
      return true;

    default:
      return false;
  }
}

// Photo handler for admin flows (broadcast / message user)
export async function handleAdminPhotoInput(ctx: Context, fileId: string, caption?: string): Promise<boolean> {
  const adminId = ctx.from!.id;
  const state = adminStates.get(adminId);
  if (!state) return false;

  if (state.step === "BROADCAST_MESSAGE") {
    await broadcastMessageReceived(ctx, state, caption, fileId);
    adminStates.delete(adminId);
    return true;
  }
  if (state.step === "MSG_USER_MESSAGE") {
    await messageUserMessageReceived(ctx, state, caption, fileId);
    adminStates.delete(adminId);
    return true;
  }
  return false;
}

// ─── Register All Admin Control Actions ──────────────────────────────────────

export function registerAdminControlCommands(bot: Telegraf): void {

  // /admin command — panel for admin, "invalid command" for users
  bot.command("admin", async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      await ctx.reply("❌ Invalid command.").catch(() => { });
      return;
    }
    await showAdminPanel(ctx);
  });

  // Panel navigation
  bot.action("admin_panel", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    await showAdminPanel(ctx);
  });

  bot.action("admin_close", async (ctx) => {
    await ctx.answerCbQuery("Closed");
    try { await ctx.deleteMessage(); } catch { }
  });

  // ── Broadcast ──
  bot.action("admin_broadcast", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await startBroadcast(ctx);
  });

  bot.action("admin_bc_all", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await broadcastAudienceSelected(ctx, "all");
  });

  bot.action("admin_bc_premium", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await broadcastAudienceSelected(ctx, "premium");
  });

  bot.action("admin_bc_free", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await broadcastAudienceSelected(ctx, "free");
  });

  bot.action("admin_bc_confirm", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return void ctx.answerCbQuery("No pending broadcast");
    await executeBroadcast(ctx, state);
  });

  bot.action("admin_bc_cancel", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.answerCbQuery("Broadcast cancelled");
    try { await ctx.deleteMessage(); } catch { }
  });

  // ── Message User ──
  bot.action("admin_msg_user", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await startMessageUser(ctx);
  });

  bot.action("admin_msg_confirm", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return void ctx.answerCbQuery("No pending message");
    await executeMessageUser(ctx, state);
  });

  bot.action("admin_msg_cancel", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.answerCbQuery("Cancelled");
    try { await ctx.deleteMessage(); } catch { }
  });

  // ── Gift Premium ──
  bot.action("admin_gift_premium", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await startGiftPremium(ctx);
  });

  bot.action(/^admin_gift_dur_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await giftDurationSelected(ctx, ctx.match[1]!);
  });

  bot.action("admin_gift_confirm", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return void ctx.answerCbQuery();
    await executeGiftPremium(ctx, state);
  });

  bot.action("admin_gift_cancel", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.answerCbQuery("Cancelled");
    try { await ctx.deleteMessage(); } catch { }
  });

  // ── Manage Subscriptions ──
  bot.action("admin_manage_subs", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await showManageSubscriptions(ctx);
  });

  bot.action("admin_sub_add", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await startSubAdd(ctx);
  });

  bot.action("admin_sub_remove", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await startSubRemove(ctx);
  });

  bot.action("admin_sub_extend", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await startSubExtend(ctx);
  });

  bot.action(/^admin_sub_plan_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return;
    const planId = ctx.match[1]!;
    const plan = SUBSCRIPTION_PLANS.find(p => p.id === planId);
    if (!plan) return;
    const userId = state.data["userId"] as string;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + plan.durationDays * 24 * 60 * 60 * 1000);
    await db.insert(subscriptionsTable).values({
      telegramId: userId,
      plan: plan.id,
      durationDays: String(plan.durationDays),
      priceUsd: "0",
      solAmount: "0",
      status: "active",
      startsAt: now,
      expiresAt,
    });
    adminStates.delete(ctx.from!.id);
    await sendAdminMessage(ctx, `✅ Added <b>${plan.label}</b> premium for user <code>${userId}</code> until ${expiresAt.toLocaleDateString()}`, { parse_mode: "HTML" });
    await sendDirectMessage(Number(userId),
      `💎 <b>Premium Activated!</b>\n\nYou have been granted <b>${plan.label}</b> premium access until <b>${expiresAt.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</b>.\n\nTap /menu to get started.`
    );
  });

  bot.action(/^admin_ext_plan_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return;
    const planId = ctx.match[1]!;
    const plan = SUBSCRIPTION_PLANS.find(p => p.id === planId);
    if (!plan) return;
    const userId = state.data["userId"] as string;
    const now = new Date();
    const subs = await db.select().from(subscriptionsTable)
      .where(and(eq(subscriptionsTable.telegramId, userId), eq(subscriptionsTable.status, "active"), gt(subscriptionsTable.expiresAt, now)));
    const base = subs.length > 0 ? new Date(subs[0]!.expiresAt!) : now;
    const newExpiry = new Date(base.getTime() + plan.durationDays * 24 * 60 * 60 * 1000);
    if (subs.length > 0) {
      await db.update(subscriptionsTable).set({ expiresAt: newExpiry }).where(eq(subscriptionsTable.id, subs[0]!.id));
    } else {
      await db.insert(subscriptionsTable).values({
        telegramId: userId, plan: plan.id, durationDays: String(plan.durationDays),
        priceUsd: "0", solAmount: "0", status: "active", startsAt: now, expiresAt: newExpiry,
      });
    }
    adminStates.delete(ctx.from!.id);
    await sendAdminMessage(ctx, `✅ Subscription extended by <b>${plan.label}</b> for user <code>${userId}</code>. Expires: ${newExpiry.toLocaleDateString()}`, { parse_mode: "HTML" });
    await sendDirectMessage(Number(userId),
      `⏳ <b>Subscription Extended!</b>\n\nYour premium has been extended. New expiry: <b>${newExpiry.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</b>.`
    );
  });

  // ── Promo Campaign ──
  bot.action("admin_promo_campaign", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await startPromoCampaign(ctx);
  });

  bot.action(/^admin_promo_t_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await promoTargetSelected(ctx, ctx.match[1]!);
  });

  bot.action(/^admin_promo_d_(\w+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    const raw = ctx.match[1]!;
    if (raw === "custom") {
      await promoDurationSelected(ctx, "custom");
    } else {
      await promoDurationSelected(ctx, parseInt(raw));
    }
  });

  bot.action("admin_promo_confirm", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return void ctx.answerCbQuery();
    await executePromoCampaign(ctx, state);
  });

  bot.action("admin_promo_cancel", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.answerCbQuery("Cancelled");
    try { await ctx.deleteMessage(); } catch { }
  });

  // ── Stats & Settings ──
  bot.action("admin_view_stats", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await showStats(ctx);
  });

  bot.action("admin_system_settings", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await showSystemSettings(ctx);
  });
}
