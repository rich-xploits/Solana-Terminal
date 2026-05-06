import { Context, Telegraf } from "telegraf";
import { db } from "@workspace/db";
import { usersTable, transactionsTable, withdrawalRequestsTable, subscriptionsTable, balanceAuditTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { invalidateCache, getAllUsers } from "../core/stateManager";
import { sendDirectMessage } from "../core/messageManager";
import { activateSubscription, getPendingSubscriptions } from "../services/subscriptionService";
import { logger } from "../../lib/logger";

const ADMIN_ID = process.env["ADMIN_TELEGRAM_ID"] ?? "";

export function isAdmin(telegramId: number | string): boolean {
  return String(telegramId) === String(ADMIN_ID);
}

// Track pending decline-with-reason flows: admin message id → sub id
const pendingDeclineReason = new Map<number, number>();

// Safe subscription ID parse — Postgres serial is int4 (max 2,147,483,647)
function parseSubId(raw: string): number | null {
  const n = parseInt(raw, 10);
  if (isNaN(n) || n <= 0 || n > 2_147_483_647) return null;
  return n;
}

const PLAN_LABELS: Record<string, string> = {
  "7d": "7 Days", "14d": "14 Days", "1m": "1 Month", "3m": "3 Months", "1y": "1 Year",
};

export function registerAdminCommands(bot: Telegraf): void {

  // ─── Balance commands ────────────────────────────────────────────────────────

  bot.command("addbalance", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 3) { await ctx.reply("Usage: /addbalance [user_id] [amount]"); return; }
    const userId = parts[1]!;
    const amount = parseFloat(parts[2]!);
    if (isNaN(amount)) { await ctx.reply("Invalid amount"); return; }
    try {
      const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, userId));
      if (!user) { await ctx.reply("User not found"); return; }
      const newBalance = Number(user.balance) + amount;
      await db.update(usersTable).set({ balance: String(newBalance) }).where(eq(usersTable.telegramId, userId));
      await db.insert(balanceAuditTable).values({
        telegramId: userId, adminId: String(ctx.from.id), source: "admin",
        changeType: "credit", amount: String(amount),
        balanceBefore: String(user.balance), balanceAfter: String(newBalance),
        reason: "cli:/addbalance",
      });
      invalidateCache(Number(userId));
      // SILENT — no user notification. Admin gets internal confirmation only.
      await ctx.reply(`✅ Silently added ${amount} SOL to ${userId}\nNew balance: ${newBalance.toFixed(6)} SOL\nLogged to audit.`);
    } catch (err) {
      logger.error({ err }, "addbalance failed");
      await ctx.reply("Error updating balance");
    }
  });

  bot.command("deductbalance", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 3) { await ctx.reply("Usage: /deductbalance [user_id] [amount]"); return; }
    const userId = parts[1]!;
    const amount = parseFloat(parts[2]!);
    if (isNaN(amount)) { await ctx.reply("Invalid amount"); return; }
    try {
      const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, userId));
      if (!user) { await ctx.reply("User not found"); return; }
      const newBalance = Math.max(0, Number(user.balance) - amount);
      await db.update(usersTable).set({ balance: String(newBalance) }).where(eq(usersTable.telegramId, userId));
      await db.insert(balanceAuditTable).values({
        telegramId: userId, adminId: String(ctx.from.id), source: "admin",
        changeType: "debit", amount: String(amount),
        balanceBefore: String(user.balance), balanceAfter: String(newBalance),
        reason: "cli:/deductbalance",
      });
      invalidateCache(Number(userId));
      await ctx.reply(`✅ Silently deducted ${amount} SOL from ${userId}\nNew balance: ${newBalance.toFixed(6)} SOL\nLogged to audit.`);
    } catch (err) {
      logger.error({ err }, "deductbalance failed");
      await ctx.reply("Error updating balance");
    }
  });

  bot.command("setpnl", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 3) { await ctx.reply("Usage: /setpnl [user_id] [amount]"); return; }
    const userId = parts[1]!;
    const amount = parseFloat(parts[2]!);
    if (isNaN(amount)) { await ctx.reply("Invalid amount"); return; }
    try {
      await db.update(usersTable).set({ pnl: String(amount) }).where(eq(usersTable.telegramId, userId));
      invalidateCache(Number(userId));
      await ctx.reply(`✅ PnL set to ${amount} SOL for user ${userId}`);
    } catch (err) {
      logger.error({ err }, "setpnl failed");
      await ctx.reply("Error setting PnL");
    }
  });

  // ─── User management ──────────────────────────────────────────────────────────

  bot.command("ban", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 2) { await ctx.reply("Usage: /ban [user_id]"); return; }
    const userId = parts[1]!;
    await db.update(usersTable).set({ status: "banned" }).where(eq(usersTable.telegramId, userId));
    invalidateCache(Number(userId));
    await ctx.reply(`✅ User ${userId} banned`);
  });

  bot.command("unban", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 2) { await ctx.reply("Usage: /unban [user_id]"); return; }
    const userId = parts[1]!;
    await db.update(usersTable).set({ status: "active" }).where(eq(usersTable.telegramId, userId));
    invalidateCache(Number(userId));
    await ctx.reply(`✅ User ${userId} unbanned`);
  });

  bot.command("users", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const users = await db.select().from(usersTable);
    const text = `<b>Total Users: ${users.length}</b>\n\n` +
      users.slice(0, 20).map(u =>
        `· ${u.telegramId} (@${u.username ?? "?"}) — ${Number(u.balance).toFixed(4)} SOL — ${u.status}`
      ).join("\n");
    await ctx.reply(text, { parse_mode: "HTML" });
  });

  // ─── Broadcast ───────────────────────────────────────────────────────────────

  bot.command("broadcast_public", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const text = ctx.message.text.replace("/broadcast_public", "").trim();
    if (!text) { await ctx.reply("Usage: /broadcast_public [message]"); return; }
    const userIds = await getAllUsers();
    let sent = 0;
    for (const uid of userIds) {
      try {
        await sendDirectMessage(Number(uid), `<b>Announcement</b>\n\n${text}`);
        sent++;
      } catch { }
    }
    await ctx.reply(`✅ Broadcast sent to ${sent}/${userIds.length} users`);
  });

  bot.command("broadcast_private", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 3) { await ctx.reply("Usage: /broadcast_private [user_id] [message]"); return; }
    const userId = parts[1]!;
    const text = parts.slice(2).join(" ");
    await sendDirectMessage(Number(userId), text);
    await ctx.reply(`✅ Message sent to user ${userId}`);
  });

  // ─── Subscription approvals ───────────────────────────────────────────────────

  bot.command("approve_sub", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 2) {
      await ctx.reply("Usage: /approve_sub [subscription_id]\n\nNote: use the Sub ID from the notification, not the user's Telegram ID.");
      return;
    }
    const subId = parseSubId(parts[1]!);
    if (!subId) {
      await ctx.reply(
        "⚠️ Invalid subscription ID.\n\n" +
        "Make sure you're using the Sub ID from the payment notification, not the user's Telegram ID.\n" +
        "Example: /approve_sub 3"
      );
      return;
    }
    try {
      const [sub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
      if (!sub) { await ctx.reply(`Subscription #${subId} not found. Check /pending_subs for active IDs.`); return; }
      await activateSubscription(subId);
      await ctx.reply(`✅ Subscription #${subId} activated for user ${sub.telegramId}`);

      const [updatedSub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
      const expiry = updatedSub?.expiresAt
        ? new Date(updatedSub.expiresAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })
        : "unknown";

      await sendDirectMessage(
        Number(sub.telegramId),
        `<b>Subscription Activated</b>\n\n` +
        `Plan: <b>${PLAN_LABELS[sub.plan] ?? sub.plan}</b>\n` +
        `Valid until: <b>${expiry}</b>\n\n` +
        `Premium features are now unlocked. Tap /menu to continue.`,
        { autoDeleteSeconds: 10 }
      );
    } catch (err) {
      logger.error({ err }, "approve_sub failed");
      await ctx.reply("Error activating subscription. Check the logs.");
    }
  });

  // /decline_sub [id] [optional reason]
  bot.command("decline_sub", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 2) {
      await ctx.reply("Usage: /decline_sub [subscription_id] [optional reason]");
      return;
    }
    const subId = parseSubId(parts[1]!);
    if (!subId) {
      await ctx.reply("⚠️ Invalid subscription ID. Use the Sub ID from the payment notification.");
      return;
    }
    const reason = parts.slice(2).join(" ").trim() || null;
    await performDeclineSub(ctx, subId, reason);
  });

  // Keep /reject_sub as an alias for backwards compatibility
  bot.command("reject_sub", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 2) { await ctx.reply("Usage: /reject_sub [subscription_id] [optional reason]"); return; }
    const subId = parseSubId(parts[1]!);
    if (!subId) { await ctx.reply("⚠️ Invalid subscription ID."); return; }
    const reason = parts.slice(2).join(" ").trim() || null;
    await performDeclineSub(ctx, subId, reason);
  });

  bot.command("pending_subs", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const pending = await getPendingSubscriptions();
    if (pending.length === 0) { await ctx.reply("No pending subscription verifications."); return; }
    for (const sub of pending) {
      const text =
        `✦ <b>Subscription #${sub.id}</b>\n\n` +
        `User: <code>${sub.telegramId}</code>\n` +
        `Plan: <b>${PLAN_LABELS[sub.plan] ?? sub.plan}</b>  ($${sub.priceUsd})\n` +
        `SOL: <code>${Number(sub.solAmount).toFixed(6)}</code>\n` +
        `Context: ${sub.context ?? "direct"}\n` +
        `Submitted: ${new Date(sub.createdAt).toLocaleString()}`;
      await ctx.telegram.sendMessage(ctx.chat.id, text, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "✅ Approve", callback_data: `admin_approve_sub_${sub.id}` },
            { text: "✗ Decline", callback_data: `admin_decline_sub_prompt_${sub.id}` },
          ]],
        },
      });
    }
  });

  // ─── Inline subscription actions ─────────────────────────────────────────────

  bot.action(/^admin_approve_sub_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) { await ctx.answerCbQuery(); return; }
    const subId = parseInt(ctx.match[1]!);
    try {
      const [sub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
      if (!sub) { await ctx.answerCbQuery("Subscription not found"); return; }
      await activateSubscription(subId);
      const [updatedSub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
      const expiry = updatedSub?.expiresAt ? new Date(updatedSub.expiresAt).toLocaleDateString() : "?";
      await sendDirectMessage(
        Number(sub.telegramId),
        `<b>Subscription Activated</b>\n\n` +
        `Plan: <b>${PLAN_LABELS[sub.plan] ?? sub.plan}</b>\n` +
        `Valid until: <b>${expiry}</b>\n\n` +
        `Premium features are now unlocked. Tap /menu to continue.`,
        { autoDeleteSeconds: 10 }
      );
      await ctx.answerCbQuery("✅ Activated");
      await ctx.editMessageText(`✅ Subscription #${subId} activated for user ${sub.telegramId}`);
    } catch (err) {
      logger.error({ err }, "inline approve_sub failed");
      await ctx.answerCbQuery("Error — check logs");
    }
  });

  // Decline prompt — edits the message to ask admin for a reason via /decline_sub
  bot.action(/^admin_decline_sub_prompt_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) { await ctx.answerCbQuery(); return; }
    const subId = parseInt(ctx.match[1]!);
    await ctx.answerCbQuery();
    await ctx.editMessageReplyMarkup({
      inline_keyboard: [[
        { text: "✅ Approve", callback_data: `admin_approve_sub_${subId}` },
        { text: "✗ Decline (no reason)", callback_data: `admin_decline_sub_${subId}_` },
      ]],
    });
    await ctx.reply(
      `To decline with a custom reason, send:\n<code>/decline_sub ${subId} your reason here</code>\n\nOr tap <b>✗ Decline (no reason)</b> above.`,
      { parse_mode: "HTML" }
    );
  });

  bot.action(/^admin_decline_sub_(\d+)_(.*)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) { await ctx.answerCbQuery(); return; }
    const subId = parseInt(ctx.match[1]!);
    const reason = ctx.match[2] ? decodeURIComponent(ctx.match[2]) : null;
    try {
      const [sub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
      if (!sub) { await ctx.answerCbQuery("Not found"); return; }
      await db.update(subscriptionsTable).set({ status: "rejected" }).where(eq(subscriptionsTable.id, subId));
      const userMsg = reason
        ? `<b>Subscription Declined</b>\n\nYour payment for <b>${PLAN_LABELS[sub.plan] ?? sub.plan}</b> could not be verified.\n\nReason: ${reason}\n\nPlease contact support if you believe this is an error.`
        : `<b>Subscription Declined</b>\n\nYour payment could not be verified. Please contact support or try again.`;
      await sendDirectMessage(Number(sub.telegramId), userMsg);
      await ctx.answerCbQuery("Declined");
      await ctx.editMessageText(`✗ Subscription #${subId} declined` + (reason ? ` — ${reason}` : ""));
    } catch (err) {
      logger.error({ err }, "inline decline_sub failed");
      await ctx.answerCbQuery("Error");
    }
  });

  // ─── Withdrawal approvals ─────────────────────────────────────────────────────

  bot.command("pending_withdrawals", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const pending = await db.select().from(withdrawalRequestsTable).where(eq(withdrawalRequestsTable.status, "pending"));
    if (pending.length === 0) { await ctx.reply("No pending withdrawals."); return; }
    for (const wr of pending.slice(0, 10)) {
      const text =
        `⎔ <b>Withdrawal #${wr.id}</b>\n\n` +
        `User: <code>${wr.telegramId}</code>\n` +
        `Type: ${wr.withdrawalType}\n` +
        `Amount: <b>${wr.amount} SOL</b>\n` +
        `Details: <code>${wr.details}</code>\n` +
        `Status: ${wr.status}`;
      await ctx.telegram.sendMessage(ctx.chat.id, text, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "✅ Approve", callback_data: `admin_approve_wr_${wr.id}` },
            { text: "✗ Reject", callback_data: `admin_reject_wr_${wr.id}` },
          ]],
        },
      });
    }
  });

  // ─── Trading setup approvals ──────────────────────────────────────────────────

  bot.command("pending_setups", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const users = await db.select().from(usersTable);
    const pendingSetups = users.filter(u => {
      if (!u.tradingSetup) return false;
      try { return JSON.parse(u.tradingSetup).status === "pending"; } catch { return false; }
    });
    if (pendingSetups.length === 0) { await ctx.reply("No pending trading setups."); return; }
    for (const user of pendingSetups) {
      const setup = JSON.parse(user.tradingSetup!);
      const text =
        `⚡ <b>Trading Setup</b>\n\n` +
        `User: <code>${user.telegramId}</code> (@${user.username ?? "?"})\n` +
        `Amount: <b>${setup.amount} SOL</b>\n` +
        `Submitted: ${new Date(setup.submittedAt).toLocaleDateString()}`;
      await ctx.telegram.sendMessage(ctx.chat.id, text, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "✅ Approve", callback_data: `admin_approve_setup_${user.telegramId}` },
            { text: "✗ Reject", callback_data: `admin_reject_setup_${user.telegramId}` },
          ]],
        },
      });
    }
  });

  // ─── Inline action handlers ────────────────────────────────────────────────────

  bot.action(/^admin_approve_wr_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    await handleWithdrawalApproval(ctx, parseInt(ctx.match[1]!), "approved");
  });

  bot.action(/^admin_reject_wr_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    await handleWithdrawalApproval(ctx, parseInt(ctx.match[1]!), "rejected");
  });

  bot.action(/^admin_approve_setup_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    await handleTradingSetupApproval(ctx, ctx.match[1]!, "approved");
  });

  bot.action(/^admin_reject_setup_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    await handleTradingSetupApproval(ctx, ctx.match[1]!, "rejected");
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function performDeclineSub(ctx: Context, subId: number, reason: string | null): Promise<void> {
  try {
    const [sub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
    if (!sub) {
      await ctx.reply(`Subscription #${subId} not found. Check /pending_subs for active IDs.`);
      return;
    }
    await db.update(subscriptionsTable).set({ status: "rejected" }).where(eq(subscriptionsTable.id, subId));
    await ctx.reply(`✗ Subscription #${subId} declined` + (reason ? ` — reason sent to user.` : "."));
    const userMsg = reason
      ? `<b>Subscription Declined</b>\n\nYour payment for <b>${PLAN_LABELS[sub.plan] ?? sub.plan}</b> could not be verified.\n\nReason: ${reason}\n\nPlease contact support if you believe this is an error.`
      : `<b>Subscription Declined</b>\n\nYour payment could not be verified. Please contact support or try again.`;
    await sendDirectMessage(Number(sub.telegramId), userMsg);
  } catch (err) {
    logger.error({ err }, "decline_sub failed");
    await ctx.reply("Error declining subscription. Check the logs.");
  }
}

async function handleWithdrawalApproval(ctx: Context, id: number, status: "approved" | "rejected"): Promise<void> {
  try {
    const [wr] = await db.select().from(withdrawalRequestsTable).where(eq(withdrawalRequestsTable.id, id));
    if (!wr) { await ctx.answerCbQuery("Request not found"); return; }
    if (wr.status !== "pending") {
      await ctx.answerCbQuery(`Already ${wr.status}`);
      return;
    }
    // Idempotent guard: only flip from pending → status; if 0 rows changed, abort
    const updated = await db
      .update(withdrawalRequestsTable)
      .set({ status, processedAt: new Date() })
      .where(and(eq(withdrawalRequestsTable.id, id), eq(withdrawalRequestsTable.status, "pending")))
      .returning({ id: withdrawalRequestsTable.id });
    if (updated.length === 0) {
      await ctx.answerCbQuery("Already processed");
      return;
    }
    if (status === "approved") {
      const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, wr.telegramId));
      if (user) {
        const newBalance = Math.max(0, Number(user.balance) - Number(wr.amount));
        const newWithdrawals = Number(user.totalWithdrawals) + Number(wr.amount);
        await db.update(usersTable).set({ balance: String(newBalance), totalWithdrawals: String(newWithdrawals) }).where(eq(usersTable.telegramId, wr.telegramId));
        invalidateCache(Number(wr.telegramId));
      }
      await sendDirectMessage(Number(wr.telegramId), `<b>Withdrawal Processed</b>\n\nAmount: <b>${wr.amount} SOL</b>\nYour funds have been sent successfully.`, { autoDeleteSeconds: 10 });
    } else {
      await sendDirectMessage(Number(wr.telegramId), `<b>Withdrawal Update</b>\n\nYour withdrawal of <b>${wr.amount} SOL</b> could not be processed. Your balance has not been affected.`, { autoDeleteSeconds: 10 });
    }
    await ctx.answerCbQuery(`Withdrawal ${status}`);
    await ctx.editMessageText(`${status === "approved" ? "✅" : "✗"} Withdrawal #${id} ${status}`);
  } catch (err) {
    logger.error({ err }, "Withdrawal approval failed");
    await ctx.answerCbQuery("Error");
  }
}

async function handleTradingSetupApproval(ctx: Context, userId: string, status: "approved" | "rejected"): Promise<void> {
  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, userId));
    if (!user || !user.tradingSetup) { await ctx.answerCbQuery("Setup not found"); return; }
    const setup = JSON.parse(user.tradingSetup);
    setup.status = status;
    await db.update(usersTable).set({ tradingSetup: JSON.stringify(setup) }).where(eq(usersTable.telegramId, userId));
    invalidateCache(Number(userId));
    if (status === "approved") {
      await sendDirectMessage(Number(userId), `<b>Trading Setup Activated</b>\n\nYour trading configuration has been verified and is now active.`, { autoDeleteSeconds: 10 });
    } else {
      await sendDirectMessage(Number(userId), `<b>Trading Setup Update</b>\n\nYour configuration requires adjustment. Please reconfigure and resubmit.`, { autoDeleteSeconds: 10 });
    }
    await ctx.answerCbQuery(`Setup ${status}`);
    await ctx.editMessageText(`${status === "approved" ? "✅" : "✗"} Trading setup for ${userId} ${status}`);
  } catch (err) {
    logger.error({ err }, "Trading setup approval failed");
    await ctx.answerCbQuery("Error");
  }
}
