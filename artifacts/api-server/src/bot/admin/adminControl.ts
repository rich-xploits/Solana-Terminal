import { Telegraf, Context } from "telegraf";
import { db } from "@workspace/db";
import { usersTable, subscriptionsTable, balanceAuditTable, withdrawalRequestsTable } from "@workspace/db";
import { eq, and, gt, desc } from "drizzle-orm";
import { isAdmin } from "./adminPanel";
import { sendDirectMessage } from "../core/messageManager";
import { SUBSCRIPTION_PLANS } from "../services/subscriptionService";
import { invalidateCache } from "../core/stateManager";
import { loadAllWallets } from "../services/depositService";
import { logger } from "../../lib/logger";

// ─── Admin Flow State ─────────────────────────────────────────────────────────

export interface AdminFlowState {
  step: string;
  data: Record<string, unknown>;
}

export const adminStates = new Map<number, AdminFlowState>();

// Tracks the single admin panel message per admin (edited in place)
const adminPanelMsgIds = new Map<number, number>();

// ─── Constants ────────────────────────────────────────────────────────────────

const BROADCAST_DELAY_MS = 75;
const SEP = `━━━━━━━━━━━━━━━━━━━━`;

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function getAllUsers() {
  return db.select().from(usersTable);
}

async function getPremiumUserIds(): Promise<string[]> {
  const now = new Date();
  const subs = await db.select().from(subscriptionsTable)
    .where(and(eq(subscriptionsTable.status, "active"), gt(subscriptionsTable.expiresAt, now)));
  return [...new Set(subs.map(s => s.telegramId))];
}

async function getFreeUserIds(): Promise<string[]> {
  const allUsers = await getAllUsers();
  const premiumIds = new Set(await getPremiumUserIds());
  return allUsers.map(u => u.telegramId).filter(id => !premiumIds.has(id));
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

// Send a temporary message to admin that auto-deletes after 10 min
async function sendTempMessage(ctx: Context, text: string, extra?: Parameters<typeof ctx.telegram.sendMessage>[2]) {
  try {
    const msg = await ctx.telegram.sendMessage(ctx.from!.id, text, extra);
    setTimeout(async () => {
      try { await ctx.telegram.deleteMessage(ctx.from!.id, msg.message_id); } catch { }
    }, 10 * 60 * 1000);
    return msg;
  } catch (err) {
    logger.error({ err }, "Failed to send temp admin message");
    return null;
  }
}

// ─── Panel Renderer ───────────────────────────────────────────────────────────
// All sub-screens use ctx.editMessageText when coming from a button press.
// The /admin command creates or re-edits the tracked panel message.

const PANEL_KEYBOARD = {
  inline_keyboard: [
    [
      { text: "👤 User Management", callback_data: "admin_user_mgmt" },
      { text: "💰 Balance Control", callback_data: "admin_balance_ctrl" },
    ],
    [
      { text: "🚫 Ban / Unban", callback_data: "admin_ban_unban" },
      { text: "📂 Database Tools", callback_data: "admin_db_tools" },
    ],
    [
      { text: "📢 Broadcast", callback_data: "admin_broadcast" },
      { text: "🎁 Gift Premium", callback_data: "admin_gift_premium" },
    ],
    [
      { text: "💸 Withdrawals", callback_data: "admin_pending_withdrawals_inline" },
      { text: "📊 System Stats", callback_data: "admin_view_stats" },
    ],
    [
      { text: "✦ Manage Subs", callback_data: "admin_manage_subs" },
      { text: "📋 Pending Subs", callback_data: "admin_pending_subs_inline" },
    ],
    [
      { text: "✉️ Message User", callback_data: "admin_msg_user" },
      { text: "⚙ System", callback_data: "admin_system_settings" },
    ],
    [{ text: "✕ Close", callback_data: "admin_close" }],
  ],
};

const PANEL_TEXT =
  `⚙  <b>Admin Control Center</b>\n\n` +
  `${SEP}\n` +
  `Centralized control for users, balances, subscriptions, and broadcasts.\n` +
  `All admin balance changes are <b>silent</b> and audit-logged.\n` +
  `Real on-chain deposits remain transparently notified.\n` +
  `${SEP}`;

async function showAdminPanelFromCommand(ctx: Context) {
  const adminId = ctx.from!.id;
  const existingMsgId = adminPanelMsgIds.get(adminId);

  if (existingMsgId) {
    // Try to edit the existing panel message
    try {
      await ctx.telegram.editMessageText(adminId, existingMsgId, undefined, PANEL_TEXT, {
        parse_mode: "HTML",
        reply_markup: PANEL_KEYBOARD,
      });
      return;
    } catch {
      // Message gone — fall through to send new
      adminPanelMsgIds.delete(adminId);
    }
  }

  // Send fresh panel
  try {
    const msg = await ctx.telegram.sendMessage(adminId, PANEL_TEXT, {
      parse_mode: "HTML",
      reply_markup: PANEL_KEYBOARD,
    });
    adminPanelMsgIds.set(adminId, msg.message_id);
  } catch (err) {
    logger.error({ err }, "Failed to send admin panel");
  }
}

// Used from action handlers — edits the button message in place
async function editToPanel(ctx: Context) {
  try {
    await ctx.editMessageText(PANEL_TEXT, {
      parse_mode: "HTML",
      reply_markup: PANEL_KEYBOARD,
    });
  } catch { }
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

// ─── Text Input Handler ───────────────────────────────────────────────────────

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
      adminStates.set(adminId, { step: "MSG_USER_MESSAGE", data: { userId: text.trim() } });
      await sendTempMessage(ctx,
        `👤 Message to <code>${text.trim()}</code>\n\nSend your message now:`,
        { parse_mode: "HTML" }
      );
      return true;

    case "MSG_USER_MESSAGE":
      await executeMessageUserText(ctx, state, text);
      adminStates.delete(adminId);
      return true;

    case "GIFT_USER_ID":
      adminStates.set(adminId, { step: "GIFT_DURATION", data: { userId: text.trim() } });
      await sendTempMessage(ctx,
        `🎁 Gift to <code>${text.trim()}</code> — select duration:`,
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              SUBSCRIPTION_PLANS.slice(0, 3).map(p => ({ text: p.label, callback_data: `admin_gift_dur_${p.id}` })),
              SUBSCRIPTION_PLANS.slice(3).map(p => ({ text: p.label, callback_data: `admin_gift_dur_${p.id}` })),
              [{ text: "✕ Cancel", callback_data: "admin_panel" }],
            ],
          },
        }
      );
      return true;

    case "SUB_ADD_USER": {
      adminStates.set(adminId, { step: "SUB_ADD_PLAN", data: { userId: text.trim() } });
      await sendTempMessage(ctx,
        `➕ Select plan for <code>${text.trim()}</code>:`,
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              SUBSCRIPTION_PLANS.slice(0, 3).map(p => ({ text: p.label, callback_data: `admin_sub_plan_${p.id}` })),
              SUBSCRIPTION_PLANS.slice(3).map(p => ({ text: p.label, callback_data: `admin_sub_plan_${p.id}` })),
              [{ text: "✕ Cancel", callback_data: "admin_manage_subs" }],
            ],
          },
        }
      );
      return true;
    }

    case "SUB_REMOVE_USER": {
      const userId = text.trim();
      await db.update(subscriptionsTable)
        .set({ status: "cancelled" })
        .where(and(eq(subscriptionsTable.telegramId, userId), eq(subscriptionsTable.status, "active")));
      adminStates.delete(adminId);
      await sendTempMessage(ctx, `✅ Premium removed for <code>${userId}</code>`, { parse_mode: "HTML" });
      await sendDirectMessage(Number(userId), `Your premium subscription has been deactivated.`);
      return true;
    }

    case "SUB_EXTEND_USER": {
      adminStates.set(adminId, { step: "SUB_EXTEND_PLAN", data: { userId: text.trim() } });
      await sendTempMessage(ctx,
        `⏳ Extend for <code>${text.trim()}</code> — select duration:`,
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              SUBSCRIPTION_PLANS.slice(0, 3).map(p => ({ text: p.label, callback_data: `admin_ext_plan_${p.id}` })),
              SUBSCRIPTION_PLANS.slice(3).map(p => ({ text: p.label, callback_data: `admin_ext_plan_${p.id}` })),
              [{ text: "✕ Cancel", callback_data: "admin_manage_subs" }],
            ],
          },
        }
      );
      return true;
    }

    case "PROMO_CUSTOM_DAYS": {
      const days = parseInt(text);
      if (isNaN(days) || days <= 0) {
        await sendTempMessage(ctx, `Enter a valid number of days:`, { parse_mode: "HTML" });
        return true;
      }
      adminStates.set(adminId, { ...state, step: "PROMO_NAME", data: { ...state.data, days } });
      await sendTempMessage(ctx, `Campaign name (or type <b>skip</b>):`, { parse_mode: "HTML" });
      return true;
    }

    case "PROMO_NAME":
      await promoNameReceived(ctx, state, text);
      return true;

    // ── User Management ─────────────────────────────────────────────────────
    case "USER_SEARCH_ID":
      await executeUserLookup(ctx, text.trim());
      adminStates.delete(adminId);
      return true;

    // ── Balance Control (SILENT) ────────────────────────────────────────────
    case "BAL_ADD_USER":
      adminStates.set(adminId, { step: "BAL_ADD_AMOUNT", data: { userId: text.trim() } });
      await sendTempMessage(ctx,
        `➕ Add balance to <code>${text.trim()}</code>\n\nEnter amount in SOL:`,
        { parse_mode: "HTML" }
      );
      return true;

    case "BAL_ADD_AMOUNT": {
      const amt = parseFloat(text.trim());
      if (isNaN(amt) || amt <= 0) {
        await sendTempMessage(ctx, `Invalid amount. Enter a positive number:`, { parse_mode: "HTML" });
        return true;
      }
      await executeBalanceChange(ctx, state.data["userId"] as string, amt, "credit", "panel:add_balance");
      adminStates.delete(adminId);
      return true;
    }

    case "BAL_RESET_USER":
      await executeBalanceReset(ctx, text.trim());
      adminStates.delete(adminId);
      return true;

    case "BAL_ADJUST_USER":
      adminStates.set(adminId, { step: "BAL_ADJUST_AMOUNT", data: { userId: text.trim() } });
      await sendTempMessage(ctx,
        `⚙ Manual adjust for <code>${text.trim()}</code>\n\nEnter signed amount in SOL (e.g. <code>+1.5</code> or <code>-0.25</code>):`,
        { parse_mode: "HTML" }
      );
      return true;

    case "BAL_ADJUST_AMOUNT": {
      const amt = parseFloat(text.trim());
      if (isNaN(amt) || amt === 0) {
        await sendTempMessage(ctx, `Invalid amount. Enter a non-zero signed number:`, { parse_mode: "HTML" });
        return true;
      }
      const userId = state.data["userId"] as string;
      const changeType = amt > 0 ? "credit" : "debit";
      await executeBalanceChange(ctx, userId, Math.abs(amt), changeType, "panel:manual_adjust");
      adminStates.delete(adminId);
      return true;
    }

    // ── Ban / Unban ─────────────────────────────────────────────────────────
    case "BAN_USER_ID":
      await executeBanUnban(ctx, text.trim(), "banned");
      adminStates.delete(adminId);
      return true;

    case "UNBAN_USER_ID":
      await executeBanUnban(ctx, text.trim(), "active");
      adminStates.delete(adminId);
      return true;

    // ── Database Tools ──────────────────────────────────────────────────────
    case "DB_RESET_USER_ID":
      adminStates.set(adminId, { step: "DB_RESET_CONFIRM", data: { userId: text.trim() } });
      await sendTempMessage(ctx,
        `⚠️ <b>Reset user</b> <code>${text.trim()}</code>?\n\nThis zeroes balance, PnL, deposits, and withdrawals.\nAudit-logged. Tap to confirm.`,
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [[
              { text: "✅ Confirm Reset", callback_data: "admin_db_reset_confirm" },
              { text: "✕ Cancel", callback_data: "admin_db_tools" },
            ]],
          },
        }
      );
      return true;

    // ── Gift Premium reason (optional) ──────────────────────────────────────
    case "GIFT_REASON": {
      adminStates.set(adminId, { ...state, step: "GIFT_CONFIRM", data: { ...state.data, reason: text.trim() === "skip" ? null : text.trim() } });
      const userId = state.data["userId"] as string;
      const planLabel = state.data["planLabel"] as string;
      await sendTempMessage(ctx,
        `🎁 <b>Confirm Gift</b>\n\n${SEP}\nUser: <code>${userId}</code>\nDuration: <b>${planLabel}</b>\nReason: <i>${text.trim() === "skip" ? "—" : text.trim()}</i>\n${SEP}`,
        {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [[
              { text: "✅ Confirm", callback_data: "admin_gift_confirm" },
              { text: "✕ Cancel", callback_data: "admin_gift_cancel" },
            ]],
          },
        }
      );
      return true;
    }

    default:
      return false;
  }
}

// ─── Balance Helpers (SILENT — admin-side only) ───────────────────────────────

async function executeBalanceChange(ctx: Context, userId: string, amount: number, changeType: "credit" | "debit", reason: string) {
  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, userId));
    if (!user) {
      await sendTempMessage(ctx, `✗ User <code>${userId}</code> not found.`, { parse_mode: "HTML" });
      return;
    }
    const before = Number(user.balance);
    const after = changeType === "credit" ? before + amount : Math.max(0, before - amount);
    await db.update(usersTable).set({ balance: String(after) }).where(eq(usersTable.telegramId, userId));
    await db.insert(balanceAuditTable).values({
      telegramId: userId, adminId: String(ctx.from!.id), source: "admin",
      changeType, amount: String(amount),
      balanceBefore: String(before), balanceAfter: String(after),
      reason,
    });
    invalidateCache(Number(userId));
    logger.info({ userId, amount, changeType, adminId: ctx.from!.id, reason }, "Silent admin balance change");
    // SILENT — no DM to user. Admin-only confirmation.
    await sendTempMessage(ctx,
      `✅ <b>Silent ${changeType === "credit" ? "credit" : "debit"}</b>\n\n` +
      `${SEP}\nUser: <code>${userId}</code>\nAmount: <b>${amount.toFixed(6)} SOL</b>\n` +
      `Before: ${before.toFixed(6)}\nAfter: <b>${after.toFixed(6)}</b>\n` +
      `${SEP}\nUser was <b>not</b> notified. Logged to audit.`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    logger.error({ err, userId }, "Silent balance change failed");
    await sendTempMessage(ctx, `✗ Balance change failed.`);
  }
}

async function executeBalanceReset(ctx: Context, userId: string) {
  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, userId));
    if (!user) {
      await sendTempMessage(ctx, `✗ User <code>${userId}</code> not found.`, { parse_mode: "HTML" });
      return;
    }
    const before = Number(user.balance);
    await db.update(usersTable).set({ balance: "0" }).where(eq(usersTable.telegramId, userId));
    await db.insert(balanceAuditTable).values({
      telegramId: userId, adminId: String(ctx.from!.id), source: "admin",
      changeType: "reset", amount: String(before),
      balanceBefore: String(before), balanceAfter: "0",
      reason: "panel:reset_balance",
    });
    invalidateCache(Number(userId));
    logger.info({ userId, before, adminId: ctx.from!.id }, "Silent admin balance reset");
    await sendTempMessage(ctx,
      `✅ <b>Silent reset</b>\n\n${SEP}\nUser: <code>${userId}</code>\nBefore: ${before.toFixed(6)} SOL\nAfter: <b>0 SOL</b>\n${SEP}\nUser was <b>not</b> notified. Logged.`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    logger.error({ err, userId }, "Reset balance failed");
    await sendTempMessage(ctx, `✗ Reset failed.`);
  }
}

async function executeBanUnban(ctx: Context, userId: string, status: "banned" | "active") {
  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, userId));
    if (!user) {
      await sendTempMessage(ctx, `✗ User <code>${userId}</code> not found.`, { parse_mode: "HTML" });
      return;
    }
    await db.update(usersTable).set({ status }).where(eq(usersTable.telegramId, userId));
    invalidateCache(Number(userId));
    const verb = status === "banned" ? "banned" : "unbanned";
    logger.info({ userId, status, adminId: ctx.from!.id }, `Admin ${verb} user`);
    await sendTempMessage(ctx,
      `✅ User <code>${userId}</code> ${verb}.`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    logger.error({ err, userId, status }, "Ban/unban failed");
    await sendTempMessage(ctx, `✗ Operation failed.`);
  }
}

async function executeUserLookup(ctx: Context, userId: string) {
  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, userId));
    if (!user) {
      await sendTempMessage(ctx, `✗ User <code>${userId}</code> not found.`, { parse_mode: "HTML" });
      return;
    }
    const now = new Date();
    const subs = await db.select().from(subscriptionsTable)
      .where(and(eq(subscriptionsTable.telegramId, userId), eq(subscriptionsTable.status, "active"), gt(subscriptionsTable.expiresAt, now)));
    const isPremium = subs.length > 0;
    const expiry = isPremium ? new Date(subs[0]!.expiresAt!).toLocaleDateString() : "—";
    const audits = await db.select().from(balanceAuditTable)
      .where(eq(balanceAuditTable.telegramId, userId))
      .orderBy(desc(balanceAuditTable.createdAt))
      .limit(5);
    const auditLines = audits.length === 0 ? "  (no entries)" : audits.map(a =>
      `  • ${a.source}/${a.changeType} ${Number(a.amount).toFixed(4)} SOL — ${new Date(a.createdAt).toISOString().slice(0, 16).replace("T", " ")}`
    ).join("\n");

    await sendTempMessage(ctx,
      `👤 <b>User Profile</b>\n\n${SEP}\n` +
      `ID: <code>${user.telegramId}</code>\n` +
      `Username: @${user.username ?? "—"}\n` +
      `Status: <b>${user.status}</b>\n` +
      `Premium: <b>${isPremium ? "✦ Active" : "—"}</b>${isPremium ? ` (until ${expiry})` : ""}\n` +
      `Wallet: <code>${user.walletAddress}</code>\n\n` +
      `Balance:     <b>${Number(user.balance).toFixed(6)} SOL</b>\n` +
      `PnL:         <b>${Number(user.pnl).toFixed(6)} SOL</b>\n` +
      `Deposits:    ${Number(user.totalDeposits).toFixed(6)} SOL\n` +
      `Withdrawals: ${Number(user.totalWithdrawals).toFixed(6)} SOL\n` +
      `Joined:      ${new Date(user.createdAt).toISOString().slice(0, 10)}\n\n` +
      `<b>Recent audit</b>:\n${auditLines}\n${SEP}`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    logger.error({ err, userId }, "User lookup failed");
    await sendTempMessage(ctx, `✗ Lookup failed.`);
  }
}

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
    await executeMessageUserPhoto(ctx, state, fileId, caption);
    adminStates.delete(adminId);
    return true;
  }
  return false;
}

// ─── Broadcast Flow ───────────────────────────────────────────────────────────

async function broadcastMessageReceived(ctx: Context, state: AdminFlowState, text?: string, photo?: string) {
  const audience = state.data["audience"] as string;
  const label = audience === "all" ? "All Users" : audience === "premium" ? "Premium Users" : "Free Users";
  adminStates.set(ctx.from!.id, { step: "BROADCAST_CONFIRM", data: { audience, message: text, photo } });
  const preview = text ? (text.length > 100 ? text.slice(0, 100) + "..." : text) : "[Photo]";
  await sendTempMessage(ctx,
    `⚠️ <b>Confirm Broadcast</b>\n\n${SEP}\nTarget: <b>${label}</b>\nPreview: <i>${preview}</i>\n${SEP}`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Send", callback_data: "admin_bc_confirm" },
            { text: "✕ Cancel", callback_data: "admin_bc_cancel" },
          ],
        ],
      },
    }
  );
}

async function executeBroadcast(ctx: Context, state: AdminFlowState) {
  await ctx.answerCbQuery("Sending...").catch(() => { });
  adminStates.delete(ctx.from!.id);
  try { await ctx.deleteMessage(); } catch { }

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

  let sent = 0; let failed = 0;
  for (const uid of targetIds) {
    try {
      if (photo) {
        await ctx.telegram.sendPhoto(Number(uid), photo, { caption: msgText, parse_mode: "HTML" });
      } else if (msgText) {
        await sendDirectMessage(Number(uid), msgText);
      }
      sent++;
    } catch { failed++; }
    await sleep(BROADCAST_DELAY_MS);
  }
  await sendTempMessage(ctx,
    `✅ <b>Broadcast Complete</b>\n\n${SEP}\nSent: <b>${sent}</b>\nFailed: <b>${failed}</b>\n${SEP}`,
    { parse_mode: "HTML" }
  );
}

// ─── Message User Flow ────────────────────────────────────────────────────────

async function executeMessageUserText(ctx: Context, state: AdminFlowState, text: string) {
  const userId = state.data["userId"] as string;
  try {
    await sendDirectMessage(Number(userId), text);
    await sendTempMessage(ctx, `✅ Message delivered to <code>${userId}</code>`, { parse_mode: "HTML" });
  } catch {
    await sendTempMessage(ctx, `✗ Failed to deliver to <code>${userId}</code> — may have blocked the bot.`, { parse_mode: "HTML" });
  }
}

async function executeMessageUserPhoto(ctx: Context, state: AdminFlowState, fileId: string, caption?: string) {
  const userId = state.data["userId"] as string;
  try {
    await ctx.telegram.sendPhoto(Number(userId), fileId, { caption, parse_mode: "HTML" });
    await sendTempMessage(ctx, `✅ Photo delivered to <code>${userId}</code>`, { parse_mode: "HTML" });
  } catch {
    await sendTempMessage(ctx, `✗ Failed to deliver to <code>${userId}</code>`, { parse_mode: "HTML" });
  }
}

// ─── Promo Campaign ───────────────────────────────────────────────────────────

async function promoNameReceived(ctx: Context, state: AdminFlowState, name: string) {
  const target = state.data["target"] as string;
  const days = state.data["days"] as number;
  const campaignName = name.toLowerCase() === "skip" ? null : name;
  const targetLabel = target === "all" ? "All Users" : target === "free" ? "Free Users" : "Premium Users";

  adminStates.set(ctx.from!.id, { step: "PROMO_CONFIRM", data: { ...state.data, campaignName } });
  await sendTempMessage(ctx,
    `⚠️ <b>Run Promotion?</b>\n\n${SEP}\nTarget: <b>${targetLabel}</b>\nDuration: <b>${days} days</b>\n${campaignName ? `Campaign: <b>${campaignName}</b>\n` : ""}${SEP}\n\nGrants premium to all users in the selected group.`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Run Promo", callback_data: "admin_promo_confirm" },
          { text: "✕ Cancel", callback_data: "admin_promo_cancel" },
        ]],
      },
    }
  );
}

async function executePromoCampaign(ctx: Context, state: AdminFlowState) {
  await ctx.answerCbQuery("Running promo...").catch(() => { });
  adminStates.delete(ctx.from!.id);
  try { await ctx.deleteMessage(); } catch { }

  const target = state.data["target"] as string;
  const days = state.data["days"] as number;
  const now = new Date();

  let targetIds: string[] = [];
  if (target === "all") { const u = await getAllUsers(); targetIds = u.map(u => u.telegramId); }
  else if (target === "free") { targetIds = await getFreeUserIds(); }
  else { targetIds = await getPremiumUserIds(); }

  let granted = 0; let extended = 0; let failed = 0;
  for (const uid of targetIds) {
    try {
      const newExpiry = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
      const existingSubs = await db.select().from(subscriptionsTable)
        .where(and(eq(subscriptionsTable.telegramId, uid), eq(subscriptionsTable.status, "active"), gt(subscriptionsTable.expiresAt, now)));
      if (existingSubs.length > 0) {
        const currentExpiry = new Date(existingSubs[0]!.expiresAt!);
        if (newExpiry > currentExpiry) {
          await db.update(subscriptionsTable).set({ expiresAt: newExpiry }).where(eq(subscriptionsTable.id, existingSubs[0]!.id));
          extended++;
        }
      } else {
        await db.insert(subscriptionsTable).values({
          telegramId: uid, plan: "promo", durationDays: String(days),
          priceUsd: "0", solAmount: "0", status: "active", startsAt: now, expiresAt: newExpiry,
        });
        granted++;
      }
      await sendDirectMessage(Number(uid),
        `<b>Promotional Premium Activated</b>\n\nPremium access is active until <b>${newExpiry.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</b>.\n\nTap /menu to explore all features.`
      );
      await sleep(BROADCAST_DELAY_MS);
    } catch { failed++; }
  }

  await sendTempMessage(ctx,
    `✅ <b>Promo Complete</b>\n\n${SEP}\nGranted: <b>${granted}</b>\nExtended: <b>${extended}</b>\nFailed: <b>${failed}</b>\n${SEP}`,
    { parse_mode: "HTML" }
  );
}

// ─── Register All Admin Control Commands ──────────────────────────────────────

export function registerAdminControlCommands(bot: Telegraf): void {

  // /admin — for admins shows panel; for users shows nothing
  bot.command("admin", async (ctx) => {
    if (!isAdmin(ctx.from.id)) {
      await ctx.reply("❌ Invalid command.").catch(() => { });
      return;
    }
    await showAdminPanelFromCommand(ctx);
  });

  // Back to panel (from sub-screens)
  bot.action("admin_panel", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    await editToPanel(ctx);
  });

  bot.action("admin_close", async (ctx) => {
    await ctx.answerCbQuery("Closed");
    adminPanelMsgIds.delete(ctx.from!.id);
    try { await ctx.deleteMessage(); } catch { }
  });

  // ── Broadcast ──────────────────────────────────────────────────────────────

  bot.action("admin_broadcast", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.editMessageText(
      `📢 <b>Broadcast</b>\n\n${SEP}\nSelect target audience:\n${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "👥 All Users", callback_data: "admin_bc_all" }],
            [{ text: "✦ Premium Users", callback_data: "admin_bc_premium" }],
            [{ text: "◎ Free Users", callback_data: "admin_bc_free" }],
            [{ text: "← Back", callback_data: "admin_panel" }],
          ],
        },
      }
    );
  });

  bot.action("admin_bc_all", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "BROADCAST_MESSAGE", data: { audience: "all" } });
    await ctx.editMessageText(`📢 <b>Broadcast to All Users</b>\n\nSend your message now (text or photo):`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "✕ Cancel", callback_data: "admin_bc_cancel" }]] } });
  });

  bot.action("admin_bc_premium", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "BROADCAST_MESSAGE", data: { audience: "premium" } });
    await ctx.editMessageText(`📢 <b>Broadcast to Premium Users</b>\n\nSend your message now (text or photo):`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "✕ Cancel", callback_data: "admin_bc_cancel" }]] } });
  });

  bot.action("admin_bc_free", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "BROADCAST_MESSAGE", data: { audience: "free" } });
    await ctx.editMessageText(`📢 <b>Broadcast to Free Users</b>\n\nSend your message now (text or photo):`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "✕ Cancel", callback_data: "admin_bc_cancel" }]] } });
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
    await ctx.answerCbQuery("Cancelled");
    try { await ctx.deleteMessage(); } catch { }
    await showAdminPanelFromCommand(ctx);
  });

  // ── Message User ───────────────────────────────────────────────────────────

  bot.action("admin_msg_user", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    adminStates.set(ctx.from!.id, { step: "MSG_USER_ID", data: {} });
    await ctx.editMessageText(
      `👤 <b>Message User</b>\n\n${SEP}\nEnter the user's Telegram ID:\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_panel" }]] } }
    );
  });

  bot.action("admin_msg_cancel", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.answerCbQuery("Cancelled");
    try { await ctx.deleteMessage(); } catch { }
  });

  // ── Gift Premium ───────────────────────────────────────────────────────────

  bot.action("admin_gift_premium", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    adminStates.set(ctx.from!.id, { step: "GIFT_USER_ID", data: {} });
    await ctx.editMessageText(
      `🎁 <b>Gift Premium</b>\n\n${SEP}\nEnter the user's Telegram ID:\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_panel" }]] } }
    );
  });

  bot.action(/^admin_gift_dur_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return;
    const planId = ctx.match[1]!;
    const plan = SUBSCRIPTION_PLANS.find(p => p.id === planId);
    if (!plan) return;
    const userId = state.data["userId"] as string;
    adminStates.set(ctx.from!.id, { step: "GIFT_CONFIRM", data: { userId, planId, planLabel: plan.label } });
    try { await ctx.deleteMessage(); } catch { }
    await sendTempMessage(ctx,
      `🎁 <b>Confirm Gift</b>\n\n${SEP}\nUser: <code>${userId}</code>\nDuration: <b>${plan.label}</b>\n${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "✅ Confirm", callback_data: "admin_gift_confirm" },
            { text: "✕ Cancel", callback_data: "admin_gift_cancel" },
          ]],
        },
      }
    );
  });

  bot.action("admin_gift_confirm", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery("Gifting...");
    const state = adminStates.get(ctx.from!.id);
    if (!state) return;
    adminStates.delete(ctx.from!.id);

    const userId = state.data["userId"] as string;
    const planId = state.data["planId"] as string;
    const plan = SUBSCRIPTION_PLANS.find(p => p.id === planId);
    if (!plan) return;

    const now = new Date();
    const expiresAt = new Date(now.getTime() + plan.durationDays * 24 * 60 * 60 * 1000);
    await db.insert(subscriptionsTable).values({
      telegramId: userId, plan: plan.id, durationDays: String(plan.durationDays),
      priceUsd: "0", solAmount: "0", status: "active", startsAt: now, expiresAt,
    });
    await sendDirectMessage(Number(userId),
      `<b>Premium Gift Received</b>\n\nYou've been granted <b>${plan.label}</b> premium access.\nExpires: <b>${expiresAt.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</b>\n\nAll premium features are now unlocked. Tap /menu to continue.`
    );
    try { await ctx.editMessageText(`✅ <b>${plan.label}</b> gifted to <code>${userId}</code> until ${expiresAt.toLocaleDateString()}`, { parse_mode: "HTML" }); } catch { }
  });

  bot.action("admin_gift_cancel", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.answerCbQuery("Cancelled");
    try { await ctx.deleteMessage(); } catch { }
  });

  // ── Manage Subscriptions ───────────────────────────────────────────────────

  bot.action("admin_manage_subs", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.editMessageText(
      `✦  <b>Manage Subscriptions</b>\n\n${SEP}\nAdd, remove, extend, or run promos.\n${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "➕ Add Premium", callback_data: "admin_sub_add" }],
            [{ text: "✕ Remove Premium", callback_data: "admin_sub_remove" }],
            [{ text: "⏳ Extend Subscription", callback_data: "admin_sub_extend" }],
            [{ text: "🎁 Run Promo Campaign", callback_data: "admin_promo_campaign" }],
            [{ text: "← Back", callback_data: "admin_panel" }],
          ],
        },
      }
    );
  });

  bot.action("admin_sub_add", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "SUB_ADD_USER", data: {} });
    await ctx.editMessageText(`➕ <b>Add Premium</b>\n\n${SEP}\nEnter user Telegram ID:\n${SEP}`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_manage_subs" }]] } });
  });

  bot.action("admin_sub_remove", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "SUB_REMOVE_USER", data: {} });
    await ctx.editMessageText(`✕ <b>Remove Premium</b>\n\n${SEP}\nEnter user Telegram ID:\n${SEP}`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_manage_subs" }]] } });
  });

  bot.action("admin_sub_extend", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "SUB_EXTEND_USER", data: {} });
    await ctx.editMessageText(`⏳ <b>Extend Subscription</b>\n\n${SEP}\nEnter user Telegram ID:\n${SEP}`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_manage_subs" }]] } });
  });

  bot.action(/^admin_sub_plan_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return;
    const plan = SUBSCRIPTION_PLANS.find(p => p.id === ctx.match[1]!);
    if (!plan) return;
    const userId = state.data["userId"] as string;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + plan.durationDays * 24 * 60 * 60 * 1000);
    await db.insert(subscriptionsTable).values({
      telegramId: userId, plan: plan.id, durationDays: String(plan.durationDays),
      priceUsd: "0", solAmount: "0", status: "active", startsAt: now, expiresAt,
    });
    adminStates.delete(ctx.from!.id);
    await sendDirectMessage(Number(userId),
      `<b>Premium Activated</b>\n\n<b>${plan.label}</b> premium access granted.\nExpires: <b>${expiresAt.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</b>\n\nTap /menu to get started.`
    );
    try { await ctx.deleteMessage(); } catch { }
    await sendTempMessage(ctx, `✅ Added <b>${plan.label}</b> for <code>${userId}</code> until ${expiresAt.toLocaleDateString()}`, { parse_mode: "HTML" });
  });

  bot.action(/^admin_ext_plan_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return;
    const plan = SUBSCRIPTION_PLANS.find(p => p.id === ctx.match[1]!);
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
    await sendDirectMessage(Number(userId),
      `<b>Subscription Extended</b>\n\nNew expiry: <b>${newExpiry.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</b>.`
    );
    try { await ctx.deleteMessage(); } catch { }
    await sendTempMessage(ctx, `✅ Extended by <b>${plan.label}</b> for <code>${userId}</code>. Expires: ${newExpiry.toLocaleDateString()}`, { parse_mode: "HTML" });
  });

  // ── Promo Campaign ─────────────────────────────────────────────────────────

  bot.action("admin_promo_campaign", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.editMessageText(
      `🎁 <b>Promo Campaign</b>\n\n${SEP}\nSelect target audience:\n${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "👥 All Users", callback_data: "admin_promo_t_all" }],
            [{ text: "◎ Free Users", callback_data: "admin_promo_t_free" }],
            [{ text: "✦ Premium Users", callback_data: "admin_promo_t_premium" }],
            [{ text: "← Back", callback_data: "admin_manage_subs" }],
          ],
        },
      }
    );
  });

  bot.action(/^admin_promo_t_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "PROMO_DURATION", data: { target: ctx.match[1]! } });
    await ctx.editMessageText(
      `🎁 <b>Promo Duration</b>\n\n${SEP}\nHow long to grant premium:\n${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "3 Days", callback_data: "admin_promo_d_3" }, { text: "7 Days", callback_data: "admin_promo_d_7" }],
            [{ text: "14 Days", callback_data: "admin_promo_d_14" }, { text: "30 Days", callback_data: "admin_promo_d_30" }],
            [{ text: "Custom", callback_data: "admin_promo_d_custom" }],
            [{ text: "← Back", callback_data: "admin_promo_campaign" }],
          ],
        },
      }
    );
  });

  bot.action(/^admin_promo_d_(\w+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state) return;
    const raw = ctx.match[1]!;
    if (raw === "custom") {
      adminStates.set(ctx.from!.id, { ...state, step: "PROMO_CUSTOM_DAYS" });
      await ctx.editMessageText(`⌨️ Enter number of days for the promo:`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_promo_campaign" }]] } });
    } else {
      const days = parseInt(raw);
      adminStates.set(ctx.from!.id, { ...state, step: "PROMO_NAME", data: { ...state.data, days } });
      await ctx.editMessageText(`Campaign name? (or type <b>skip</b> to continue):`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_promo_campaign" }]] } });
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

  // ── Stats & Settings ───────────────────────────────────────────────────────

  bot.action("admin_view_stats", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const stats = await getStats();
    await ctx.editMessageText(
      `▣  <b>Bot Statistics</b>\n\n` +
      `${SEP}\n` +
      `Total Users:    <b>${stats.total}</b>\n` +
      `Premium Users:  <b>${stats.premium}</b>\n` +
      `Free Users:     <b>${stats.free}</b>\n` +
      `Banned:         <b>${stats.banned}</b>\n` +
      `Total Deposits: <b>${stats.totalDeposits.toFixed(4)} SOL</b>\n` +
      `${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_panel" }]] },
      }
    );
  });

  bot.action("admin_system_settings", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    await ctx.editMessageText(
      `⚙  <b>System Settings</b>\n\n` +
      `${SEP}\n` +
      `Broadcast delay:  <b>${BROADCAST_DELAY_MS}ms</b>\n` +
      `Bot status:       <b>Running</b>\n` +
      `${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_panel" }]] },
      }
    );
  });

  // ── Inline pending lists (within admin panel message) ─────────────────────

  bot.action("admin_pending_subs_inline", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const { getPendingSubscriptions } = await import("../services/subscriptionService");
    const pending = await getPendingSubscriptions();
    if (pending.length === 0) {
      await ctx.editMessageText(
        `✦  <b>Pending Subscriptions</b>\n\n${SEP}\nNo pending verifications.\n${SEP}`,
        { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_panel" }]] } }
      );
      return;
    }
    const PLAN_LABELS: Record<string, string> = { "7d": "7 Days", "14d": "14 Days", "1m": "1 Month", "3m": "3 Months", "1y": "1 Year" };
    let listText = `✦  <b>Pending Subscriptions</b>\n\n${SEP}\n`;
    for (const sub of pending.slice(0, 5)) {
      listText += `#${sub.id}  <code>${sub.telegramId}</code>  ${PLAN_LABELS[sub.plan] ?? sub.plan}  ($${sub.priceUsd})\n`;
    }
    listText += `${SEP}\nUse <code>/approve_sub [id]</code> or <code>/decline_sub [id]</code>`;

    const rows = pending.slice(0, 5).map(sub => ([
      { text: `✅ #${sub.id}`, callback_data: `admin_approve_sub_${sub.id}` },
      { text: `✗ #${sub.id}`, callback_data: `admin_decline_sub_prompt_${sub.id}` },
    ]));
    rows.push([{ text: "← Back", callback_data: "admin_panel" }]);
    await ctx.editMessageText(listText, { parse_mode: "HTML", reply_markup: { inline_keyboard: rows } });
  });

  bot.action("admin_pending_withdrawals_inline", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const { withdrawalRequestsTable } = await import("@workspace/db");
    const { eq: eqFn } = await import("drizzle-orm");
    const pending = await db.select().from(withdrawalRequestsTable).where(eqFn(withdrawalRequestsTable.status, "pending"));
    if (pending.length === 0) {
      await ctx.editMessageText(
        `⎔  <b>Pending Withdrawals</b>\n\n${SEP}\nNo pending withdrawals.\n${SEP}`,
        { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_panel" }]] } }
      );
      return;
    }
    let listText = `⎔  <b>Pending Withdrawals</b>\n\n${SEP}\n`;
    for (const wr of pending.slice(0, 5)) {
      listText += `#${wr.id}  <code>${wr.telegramId}</code>  ${wr.amount} SOL  ${wr.withdrawalType}\n`;
    }
    listText += `${SEP}`;
    const rows = pending.slice(0, 5).map(wr => ([
      { text: `✅ #${wr.id}`, callback_data: `admin_approve_wr_${wr.id}` },
      { text: `✗ #${wr.id}`, callback_data: `admin_reject_wr_${wr.id}` },
    ]));
    rows.push([{ text: "← Back", callback_data: "admin_panel" }]);
    await ctx.editMessageText(listText, { parse_mode: "HTML", reply_markup: { inline_keyboard: rows } });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // 👤 USER MANAGEMENT
  // ═════════════════════════════════════════════════════════════════════════

  bot.action("admin_user_mgmt", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.editMessageText(
      `👤 <b>User Management</b>\n\n${SEP}\nLook up users, view audit history, list all users.\n${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "🔍 Search User by ID", callback_data: "admin_user_search" }],
            [{ text: "📜 Recent Audit Log", callback_data: "admin_audit_log" }],
            [{ text: "📋 List All Users", callback_data: "admin_user_list" }],
            [{ text: "← Back", callback_data: "admin_panel" }],
          ],
        },
      }
    );
  });

  bot.action("admin_user_search", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "USER_SEARCH_ID", data: {} });
    await ctx.editMessageText(`🔍 <b>Search User</b>\n\n${SEP}\nEnter Telegram ID:\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_user_mgmt" }]] } });
  });

  bot.action("admin_audit_log", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const recent = await db.select().from(balanceAuditTable)
      .orderBy(desc(balanceAuditTable.createdAt)).limit(15);
    const body = recent.length === 0 ? "No audit entries yet." :
      recent.map(a =>
        `<code>${new Date(a.createdAt).toISOString().slice(5, 16).replace("T", " ")}</code>  ` +
        `${a.source === "admin" ? "🛠" : "⛓"} <b>${a.changeType}</b> ` +
        `${Number(a.amount).toFixed(4)}  → <code>${a.telegramId}</code>` +
        (a.adminId ? ` <i>by ${a.adminId}</i>` : "")
      ).join("\n");
    await ctx.editMessageText(
      `📜 <b>Balance Audit (last 15)</b>\n\n${SEP}\n${body}\n${SEP}\n` +
      `Legend: 🛠 admin · ⛓ on-chain`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_user_mgmt" }]] } }
    );
  });

  bot.action("admin_user_list", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    const users = await getAllUsers();
    const lines = users.slice(0, 20).map(u =>
      `<code>${u.telegramId}</code> @${u.username ?? "?"} — ${Number(u.balance).toFixed(4)} SOL — ${u.status}`
    ).join("\n");
    await ctx.editMessageText(
      `📋 <b>Users (showing ${Math.min(20, users.length)} / ${users.length})</b>\n\n${SEP}\n${lines || "(none)"}\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_user_mgmt" }]] } }
    );
  });

  // ═════════════════════════════════════════════════════════════════════════
  // 💰 BALANCE CONTROL (SILENT)
  // ═════════════════════════════════════════════════════════════════════════

  bot.action("admin_balance_ctrl", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.editMessageText(
      `💰 <b>Balance Control</b>\n\n${SEP}\n` +
      `All operations are <b>silent</b> — users are NOT notified.\n` +
      `Every change is recorded in the audit log.\n${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "➕ Add Balance", callback_data: "admin_bal_add" }],
            [{ text: "🔄 Reset Balance", callback_data: "admin_bal_reset" }],
            [{ text: "⚙ Manual Adjust (±)", callback_data: "admin_bal_adjust" }],
            [{ text: "← Back", callback_data: "admin_panel" }],
          ],
        },
      }
    );
  });

  bot.action("admin_bal_add", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "BAL_ADD_USER", data: {} });
    await ctx.editMessageText(`➕ <b>Add Balance (silent)</b>\n\n${SEP}\nEnter user Telegram ID:\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_balance_ctrl" }]] } });
  });

  bot.action("admin_bal_reset", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "BAL_RESET_USER", data: {} });
    await ctx.editMessageText(`🔄 <b>Reset Balance (silent)</b>\n\n${SEP}\nEnter user Telegram ID — balance will be set to 0:\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_balance_ctrl" }]] } });
  });

  bot.action("admin_bal_adjust", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "BAL_ADJUST_USER", data: {} });
    await ctx.editMessageText(`⚙ <b>Manual Adjust (silent)</b>\n\n${SEP}\nEnter user Telegram ID:\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_balance_ctrl" }]] } });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // 🚫 BAN / UNBAN
  // ═════════════════════════════════════════════════════════════════════════

  bot.action("admin_ban_unban", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.editMessageText(
      `🚫 <b>Ban / Unban</b>\n\n${SEP}\nBlock or restore user access to the bot.\n${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "🚫 Ban User", callback_data: "admin_ban_user" }],
            [{ text: "✅ Unban User", callback_data: "admin_unban_user" }],
            [{ text: "← Back", callback_data: "admin_panel" }],
          ],
        },
      }
    );
  });

  bot.action("admin_ban_user", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "BAN_USER_ID", data: {} });
    await ctx.editMessageText(`🚫 <b>Ban User</b>\n\n${SEP}\nEnter user Telegram ID:\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_ban_unban" }]] } });
  });

  bot.action("admin_unban_user", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "UNBAN_USER_ID", data: {} });
    await ctx.editMessageText(`✅ <b>Unban User</b>\n\n${SEP}\nEnter user Telegram ID:\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_ban_unban" }]] } });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // 📂 DATABASE TOOLS
  // ═════════════════════════════════════════════════════════════════════════

  bot.action("admin_db_tools", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.delete(ctx.from!.id);
    await ctx.editMessageText(
      `📂 <b>Database Tools</b>\n\n${SEP}\nExport, sync wallets, or reset a user record.\n${SEP}`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "📤 Export Users (CSV)", callback_data: "admin_db_export" }],
            [{ text: "🔄 Sync Wallet Watchers", callback_data: "admin_db_sync" }],
            [{ text: "🗑 Reset User Record", callback_data: "admin_db_reset" }],
            [{ text: "← Back", callback_data: "admin_panel" }],
          ],
        },
      }
    );
  });

  bot.action("admin_db_export", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery("Building CSV...");
    try {
      const users = await getAllUsers();
      const header = "telegram_id,username,wallet_address,balance,pnl,total_deposits,total_withdrawals,status,created_at\n";
      const csv = header + users.map(u =>
        [u.telegramId, u.username ?? "", u.walletAddress, u.balance, u.pnl, u.totalDeposits, u.totalWithdrawals, u.status, new Date(u.createdAt).toISOString()].join(",")
      ).join("\n");
      const buffer = Buffer.from(csv, "utf8");
      const filename = `users_export_${Date.now()}.csv`;
      await ctx.telegram.sendDocument(ctx.from!.id, { source: buffer, filename });
      await sendTempMessage(ctx, `✅ Exported <b>${users.length}</b> user records.`, { parse_mode: "HTML" });
    } catch (err) {
      logger.error({ err }, "User export failed");
      await sendTempMessage(ctx, `✗ Export failed.`);
    }
  });

  bot.action("admin_db_sync", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery("Syncing...");
    try {
      await loadAllWallets();
      await sendTempMessage(ctx, `✅ Wallet watchers reloaded from DB.`, { parse_mode: "HTML" });
    } catch (err) {
      logger.error({ err }, "Wallet sync failed");
      await sendTempMessage(ctx, `✗ Sync failed.`);
    }
  });

  bot.action("admin_db_reset", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    await ctx.answerCbQuery();
    adminStates.set(ctx.from!.id, { step: "DB_RESET_USER_ID", data: {} });
    await ctx.editMessageText(`🗑 <b>Reset User Record</b>\n\n${SEP}\nEnter user Telegram ID to reset:\n${SEP}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "admin_db_tools" }]] } });
  });

  bot.action("admin_db_reset_confirm", async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return void ctx.answerCbQuery();
    const state = adminStates.get(ctx.from!.id);
    if (!state || state.step !== "DB_RESET_CONFIRM") return void ctx.answerCbQuery("Expired");
    await ctx.answerCbQuery("Resetting...");
    const userId = state.data["userId"] as string;
    adminStates.delete(ctx.from!.id);
    try {
      const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, userId));
      if (!user) {
        await sendTempMessage(ctx, `✗ User <code>${userId}</code> not found.`, { parse_mode: "HTML" });
        return;
      }
      const before = Number(user.balance);
      await db.update(usersTable).set({
        balance: "0", pnl: "0", totalDeposits: "0", totalWithdrawals: "0",
      }).where(eq(usersTable.telegramId, userId));
      await db.insert(balanceAuditTable).values({
        telegramId: userId, adminId: String(ctx.from!.id), source: "admin",
        changeType: "reset_record", amount: String(before),
        balanceBefore: String(before), balanceAfter: "0",
        reason: "panel:db_reset_user",
      });
      invalidateCache(Number(userId));
      try { await ctx.deleteMessage(); } catch { }
      await sendTempMessage(ctx, `✅ User <code>${userId}</code> record reset (balance/pnl/deposits/withdrawals zeroed).`, { parse_mode: "HTML" });
    } catch (err) {
      logger.error({ err, userId }, "DB reset failed");
      await sendTempMessage(ctx, `✗ Reset failed.`);
    }
  });

  // ═════════════════════════════════════════════════════════════════════════
  // 📊 ENHANCED STATS (overrides earlier basic stats handler at runtime —
  //     telegraf uses the LAST registered handler for the same callback_data)
  // ═════════════════════════════════════════════════════════════════════════
  // (kept simple; original handler in this file already covers this section)
}
