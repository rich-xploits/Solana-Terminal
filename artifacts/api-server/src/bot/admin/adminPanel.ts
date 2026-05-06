import { Context, Telegraf } from "telegraf";
import { db } from "@workspace/db";
import { usersTable, transactionsTable, withdrawalRequestsTable, subscriptionsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { invalidateCache, getAllUsers } from "../core/stateManager";
import { sendDirectMessage } from "../core/messageManager";
import { activateSubscription, getPendingSubscriptions } from "../services/subscriptionService";
import { logger } from "../../lib/logger";

const ADMIN_ID = process.env["ADMIN_TELEGRAM_ID"] ?? "";

export function isAdmin(telegramId: number | string): boolean {
  return String(telegramId) === String(ADMIN_ID);
}

export function registerAdminCommands(bot: Telegraf): void {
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
      invalidateCache(Number(userId));
      await ctx.reply(`✅ Added ${amount} SOL to user ${userId}\nNew balance: ${newBalance.toFixed(6)} SOL`);
      await sendDirectMessage(Number(userId), `💰 <b>${amount} SOL</b> has been credited to your account.\nNew balance: <b>${newBalance.toFixed(6)} SOL</b>`);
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
      invalidateCache(Number(userId));
      await ctx.reply(`✅ Deducted ${amount} SOL from user ${userId}\nNew balance: ${newBalance.toFixed(6)} SOL`);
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

  bot.command("broadcast_public", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const text = ctx.message.text.replace("/broadcast_public", "").trim();
    if (!text) { await ctx.reply("Usage: /broadcast_public [message]"); return; }
    const userIds = await getAllUsers();
    let sent = 0;
    for (const uid of userIds) {
      try {
        await sendDirectMessage(Number(uid), `📢 <b>Announcement</b>\n\n${text}`);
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

  bot.command("users", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const users = await db.select().from(usersTable);
    const text = `👥 <b>Total Users: ${users.length}</b>\n\n` +
      users.slice(0, 20).map(u =>
        `• ${u.telegramId} (@${u.username ?? "?"}) — ${Number(u.balance).toFixed(4)} SOL — ${u.status}`
      ).join("\n");
    await ctx.reply(text, { parse_mode: "HTML" });
  });

  bot.command("approve_sub", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 2) { await ctx.reply("Usage: /approve_sub [subscription_id]"); return; }
    const subId = parseInt(parts[1]!);
    if (isNaN(subId)) { await ctx.reply("Invalid subscription ID"); return; }
    try {
      const [sub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
      if (!sub) { await ctx.reply("Subscription not found"); return; }
      await activateSubscription(subId);
      await ctx.reply(`✅ Subscription #${subId} activated for user ${sub.telegramId}`);

      const [updatedSub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
      const expiry = updatedSub?.expiresAt ? new Date(updatedSub.expiresAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }) : "unknown";

      const planLabels: Record<string, string> = {
        "7d": "7 Days", "14d": "14 Days", "1m": "1 Month", "3m": "3 Months", "1y": "1 Year",
      };

      await sendDirectMessage(
        Number(sub.telegramId),
        `✅ <b>Subscription Activated!</b>\n\n` +
        `Plan: <b>${planLabels[sub.plan] ?? sub.plan}</b>\n` +
        `Valid until: <b>${expiry}</b>\n\n` +
        `Premium features are now unlocked. Tap /menu to continue.`
      );

      if (sub.context === "trading_setup") {
        await sendDirectMessage(
          Number(sub.telegramId),
          `⚙️ Your trading setup subscription is active. Please return to Trading Setup to complete your configuration.`
        );
      }
    } catch (err) {
      logger.error({ err }, "approve_sub failed");
      await ctx.reply("Error activating subscription");
    }
  });

  bot.command("reject_sub", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const parts = ctx.message.text.split(" ");
    if (parts.length < 2) { await ctx.reply("Usage: /reject_sub [subscription_id]"); return; }
    const subId = parseInt(parts[1]!);
    if (isNaN(subId)) { await ctx.reply("Invalid subscription ID"); return; }
    try {
      const [sub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
      if (!sub) { await ctx.reply("Subscription not found"); return; }
      await db.update(subscriptionsTable).set({ status: "rejected" }).where(eq(subscriptionsTable.id, subId));
      await ctx.reply(`✅ Subscription #${subId} rejected`);
      await sendDirectMessage(
        Number(sub.telegramId),
        `ℹ️ <b>Subscription Update</b>\n\nYour subscription payment could not be verified. Please contact support or try again.`
      );
    } catch (err) {
      logger.error({ err }, "reject_sub failed");
      await ctx.reply("Error rejecting subscription");
    }
  });

  bot.command("pending_subs", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const pending = await getPendingSubscriptions();
    if (pending.length === 0) { await ctx.reply("No pending subscription verifications"); return; }
    for (const sub of pending) {
      const planLabels: Record<string, string> = {
        "7d": "7 Days", "14d": "14 Days", "1m": "1 Month", "3m": "3 Months", "1y": "1 Year",
      };
      const text =
        `💎 <b>Subscription #${sub.id}</b>\n` +
        `User: ${sub.telegramId}\n` +
        `Plan: ${planLabels[sub.plan] ?? sub.plan} ($${sub.priceUsd})\n` +
        `SOL: ${Number(sub.solAmount).toFixed(6)}\n` +
        `Context: ${sub.context ?? "direct"}`;
      await ctx.telegram.sendMessage(ctx.chat.id, text, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "✅ Approve", callback_data: `admin_approve_sub_${sub.id}` },
            { text: "❌ Reject", callback_data: `admin_reject_sub_${sub.id}` },
          ]],
        },
      });
    }
  });

  bot.command("pending_withdrawals", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const pending = await db.select().from(withdrawalRequestsTable).where(eq(withdrawalRequestsTable.status, "pending"));
    if (pending.length === 0) { await ctx.reply("No pending withdrawals"); return; }
    for (const wr of pending.slice(0, 10)) {
      const text =
        `💸 <b>Withdrawal Request #${wr.id}</b>\n` +
        `User: ${wr.telegramId}\n` +
        `Type: ${wr.withdrawalType}\n` +
        `Amount: ${wr.amount} SOL\n` +
        `Details: ${wr.details}\n` +
        `Status: ${wr.status}`;
      await ctx.telegram.sendMessage(ctx.chat.id, text, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "✅ Approve", callback_data: `admin_approve_wr_${wr.id}` },
            { text: "❌ Reject", callback_data: `admin_reject_wr_${wr.id}` },
          ]],
        },
      });
    }
  });

  bot.command("pending_setups", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const users = await db.select().from(usersTable);
    const pendingSetups = users.filter(u => {
      if (!u.tradingSetup) return false;
      try { return JSON.parse(u.tradingSetup).status === "pending"; } catch { return false; }
    });
    if (pendingSetups.length === 0) { await ctx.reply("No pending trading setups"); return; }
    for (const user of pendingSetups) {
      const setup = JSON.parse(user.tradingSetup!);
      const text =
        `⚙️ <b>Trading Setup</b>\n` +
        `User: ${user.telegramId} (@${user.username ?? "?"})\n` +
        `Amount: ${setup.amount} SOL\n` +
        `Submitted: ${new Date(setup.submittedAt).toLocaleDateString()}`;
      await ctx.telegram.sendMessage(ctx.chat.id, text, {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "✅ Approve", callback_data: `admin_approve_setup_${user.telegramId}` },
            { text: "❌ Reject", callback_data: `admin_reject_setup_${user.telegramId}` },
          ]],
        },
      });
    }
  });

  bot.action(/^admin_approve_sub_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    const subId = parseInt(ctx.match[1]!);
    await activateSubscription(subId);
    const [sub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
    if (sub) {
      const expiry = sub.expiresAt ? new Date(sub.expiresAt).toLocaleDateString() : "?";
      await sendDirectMessage(Number(sub.telegramId),
        `✅ <b>Subscription Activated!</b>\n\nYour premium subscription is now active until <b>${expiry}</b>.\nPremium features are unlocked. Tap /menu to continue.`
      );
    }
    await ctx.answerCbQuery("✅ Approved");
    await ctx.editMessageText(`✅ Subscription #${subId} activated`);
  });

  bot.action(/^admin_reject_sub_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    const subId = parseInt(ctx.match[1]!);
    const [sub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId));
    await db.update(subscriptionsTable).set({ status: "rejected" }).where(eq(subscriptionsTable.id, subId));
    if (sub) {
      await sendDirectMessage(Number(sub.telegramId),
        `ℹ️ <b>Subscription Update</b>\n\nYour payment could not be verified. Please try again or contact support.`
      );
    }
    await ctx.answerCbQuery("Rejected");
    await ctx.editMessageText(`❌ Subscription #${subId} rejected`);
  });

  bot.action(/^admin_approve_wr_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    const id = parseInt(ctx.match[1]!);
    await handleWithdrawalApproval(ctx, id, "approved");
  });

  bot.action(/^admin_reject_wr_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    const id = parseInt(ctx.match[1]!);
    await handleWithdrawalApproval(ctx, id, "rejected");
  });

  bot.action(/^admin_approve_setup_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    const userId = ctx.match[1]!;
    await handleTradingSetupApproval(ctx, userId, "approved");
  });

  bot.action(/^admin_reject_setup_(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from!.id)) return;
    const userId = ctx.match[1]!;
    await handleTradingSetupApproval(ctx, userId, "rejected");
  });
}

async function handleWithdrawalApproval(ctx: Context, id: number, status: "approved" | "rejected"): Promise<void> {
  try {
    const [wr] = await db.select().from(withdrawalRequestsTable).where(eq(withdrawalRequestsTable.id, id));
    if (!wr) { await ctx.answerCbQuery("Request not found"); return; }
    await db.update(withdrawalRequestsTable).set({ status }).where(eq(withdrawalRequestsTable.id, id));
    if (status === "approved") {
      const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, wr.telegramId));
      if (user) {
        const newBalance = Math.max(0, Number(user.balance) - Number(wr.amount));
        const newWithdrawals = Number(user.totalWithdrawals) + Number(wr.amount);
        await db.update(usersTable).set({ balance: String(newBalance), totalWithdrawals: String(newWithdrawals) }).where(eq(usersTable.telegramId, wr.telegramId));
        invalidateCache(Number(wr.telegramId));
      }
      await sendDirectMessage(Number(wr.telegramId), `✅ <b>Withdrawal Processed</b>\n\nAmount: <b>${wr.amount} SOL</b>\nYour funds have been sent successfully.`);
    } else {
      await sendDirectMessage(Number(wr.telegramId), `ℹ️ <b>Withdrawal Update</b>\n\nYour withdrawal of <b>${wr.amount} SOL</b> could not be processed. Your balance has not been affected.`);
    }
    await ctx.answerCbQuery(`Withdrawal ${status}`);
    await ctx.editMessageText(`✅ Withdrawal #${id} ${status}`);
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
      await sendDirectMessage(Number(userId), `✅ <b>Trading Setup Activated</b>\n\nYour trading configuration has been verified and is now active.`);
    } else {
      await sendDirectMessage(Number(userId), `ℹ️ <b>Trading Setup Update</b>\n\nYour configuration requires adjustment. Please reconfigure and resubmit.`);
    }
    await ctx.answerCbQuery(`Setup ${status}`);
    await ctx.editMessageText(`✅ Trading setup for ${userId} ${status}`);
  } catch (err) {
    logger.error({ err }, "Trading setup approval failed");
    await ctx.answerCbQuery("Error");
  }
}
