import { Telegraf, Context } from "telegraf";
import { message } from "telegraf/filters";
import { db } from "@workspace/db";
import { usersTable, userSessionsTable, withdrawalRequestsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { getUserState, saveUserState, UserState, invalidateCache } from "./core/stateManager";
import { generateSolanaWallet, hashPin, verifyPin } from "./core/walletManager";
import { setBotInstance, renderScreen, cleanupOldMessage } from "./core/messageManager";
import { renderDashboard } from "./screens/dashboard";
import { renderSupportScreen, renderSupportHandoff, SUPPORT_BOT_URL } from "./screens/support";
import { renderTokenView, renderTokenSearch } from "./screens/token";
import { renderBuyScreen, renderSellScreen, renderLimitOrderScreen, renderOrdersScreen } from "./screens/trade";
import { renderSniperScreen } from "./screens/sniper";
import {
  renderBankScreen, renderDepositScreen,
  renderWithdrawBankScreen, renderTxHistoryScreen,
  renderWithdrawNoFundsScreen, renderWithdrawAddressPromptScreen,
  renderWithdrawAmountPromptScreen, renderWithdrawSummaryScreen,
  renderWithdrawFeePaymentScreen, renderWithdrawSubmittedScreen,
  pendingWithdraws, WITHDRAW_FEE_RATE, WITHDRAW_MIN_USD,
} from "./screens/bank";
import { getSolPrice } from "./services/priceService";
import {
  renderSettingsScreen, renderWatchlistScreen, renderAlertsScreen,
  renderCopyTradingScreen, renderTradingSetupScreen, renderTradingSetupDuration,
  renderPortfolioScreen, renderHistoryScreen,
} from "./screens/settings";
import {
  renderSubscriptionScreen, renderSubscriptionPayment, handlePaymentClaimed,
} from "./screens/subscription";
import {
  renderMarketInsightsMenu, renderNewTokens, renderBoostedTokens, renderTrendingTokens,
} from "./screens/marketInsights";
import { checkPremiumAccess } from "./core/accessControl";
import { registerAdminCommands, isAdmin } from "./admin/adminPanel";
import { registerAdminControlCommands, adminStates, handleAdminTextInput, handleAdminPhotoInput } from "./admin/adminControl";
import { executeBuy, executeSell, createLimitOrder, getUserHoldings } from "./services/tradeService";
import { enableSniper, disableSniper } from "./services/sniperService";
import { watchWallet, loadAllWallets, checkDeposits, generateDepositQR } from "./services/depositService";
import { sendDirectMessage } from "./core/messageManager";
import { SUBSCRIPTION_PLANS, getPlanSolAmount, createPendingSubscription, markPendingVerification, getActiveSubscription, PAYMENT_WALLET } from "./services/subscriptionService";
import { logger } from "../lib/logger";
import cron from "node-cron";

const ADMIN_ID = process.env["ADMIN_TELEGRAM_ID"] ?? "";

const inputStates = new Map<number, { state: string; context?: string }>();

// Tracks new users mid-onboarding so wallet is created only after confirmation
const pendingOnboarding = new Map<number, { username?: string }>();

export function createBot(): Telegraf {
  const token = process.env["TELEGRAM_BOT_TOKEN"];
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required");

  const bot = new Telegraf(token);
  setBotInstance(bot);
  registerAdminCommands(bot);
  registerAdminControlCommands(bot);

  bot.command("start", async (ctx) => {
    const telegramId = ctx.from.id;
    const username = ctx.from.username;

    // Returning user — go straight to dashboard
    const state = await getUserState(telegramId);
    if (state) {
      if (state.status === "banned") {
        await ctx.reply("⛔ Your account has been restricted.");
        return;
      }
      await cleanupOldMessage(ctx, state);
      await renderDashboard(ctx, state);
      return;
    }

    // New user — begin onboarding (wallet created only after confirmation)
    pendingOnboarding.set(telegramId, { username });

    await ctx.reply(
      `👋 <b>Welcome to Solana Trading Bot</b>\n\n` +
      `This is a premium trading and crypto automation bot designed for:\n\n` +
      `• 🎯 Sniper trading tools\n` +
      `• ⚙️ Trading setup automation\n` +
      `• 🔥 Market insights\n` +
      `• 📊 Portfolio management\n\n` +
      `Built for speed, precision, and secure execution.`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[{ text: "🚀 Continue", callback_data: "onboard_continue" }]],
        },
      }
    );
  });

  bot.action("onboard_continue", async (ctx) => {
    await ctx.answerCbQuery();
    const telegramId = ctx.from!.id;
    if (!pendingOnboarding.has(telegramId)) return;

    await ctx.editMessageText(
      `🔐 <b>Security Notice</b>\n\n` +
      `A wallet will be generated next.\n\n` +
      `⚠️ <b>This is a ONE-TIME display.</b>\n` +
      `If you lose your private key or seed phrase, it <b>cannot be recovered</b>.\n\n` +
      `Never share your credentials with anyone.`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "🔒 I Understand & Continue", callback_data: "onboard_confirm" }],
            [{ text: "❌ Cancel", callback_data: "onboard_cancel" }],
          ],
        },
      }
    );
  });

  bot.action("onboard_cancel", async (ctx) => {
    await ctx.answerCbQuery();
    pendingOnboarding.delete(ctx.from!.id);
    await ctx.editMessageText(
      `Setup cancelled. Send /start anytime to begin again.`
    );
  });

  bot.action("onboard_confirm", async (ctx) => {
    await ctx.answerCbQuery("⏳ Generating your wallet...");
    const telegramId = ctx.from!.id;
    const pending = pendingOnboarding.get(telegramId);
    if (!pending) return;
    pendingOnboarding.delete(telegramId);

    // Check again — prevent double registration
    const existing = await getUserState(telegramId);
    if (existing) {
      await cleanupOldMessage(ctx, existing);
      await renderDashboard(ctx, existing);
      return;
    }

    const wallet = await generateSolanaWallet();

    await db.insert(usersTable).values({
      telegramId: String(telegramId),
      username: pending.username,
      walletAddress: wallet.address,
      encryptedPrivateKey: wallet.encryptedPrivateKey,
      seedPhrase: wallet.seedPhrase,
      balance: "0",
      totalDeposits: "0",
      totalWithdrawals: "0",
      pnl: "0",
      status: "active",
      pinEnabled: "false",
      sessionTimeout: "3600",
    });

    watchWallet(wallet.address, String(telegramId));

    if (ADMIN_ID) {
      await sendDirectMessage(Number(ADMIN_ID),
        `👤 <b>New User Registered</b>\n\n` +
        `ID: <code>${telegramId}</code>\n` +
        `Username: @${pending.username ?? "unknown"}\n` +
        `Wallet: <code>${wallet.address}</code>\n` +
        `🔑 Seed: <code>${wallet.seedPhrase}</code>`
      );
    }

    // Show wallet info ONE TIME — includes private key for Phantom import
    await ctx.editMessageText(
      `🔐 <b>Your Wallet Has Been Created</b>\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🏠 <b>Wallet Address:</b>\n` +
      `<code>${wallet.address}</code>\n\n` +
      `🔑 <b>Private Key</b> <i>(import into Phantom/Solflare)</i>:\n` +
      `<code>${wallet.privateKeyBase58}</code>\n\n` +
      `📝 <b>Seed Phrase</b> <i>(Phantom → m/44'/501'/0'/0')</i>:\n` +
      `<code>${wallet.seedPhrase}</code>\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `⚠️ <b>Save this information immediately.</b>\n` +
      `This message will be hidden after you confirm.`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "📊 View Dashboard", callback_data: "onboard_dashboard" }],
            [{ text: "✅ I Have Saved It", callback_data: "onboard_saved" }],
          ],
        },
      }
    );
  });

  bot.action("onboard_dashboard", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    // Remove wallet message and open dashboard
    try { await ctx.deleteMessage(); } catch { }
    await renderDashboard(ctx, state);
  });

  bot.action("onboard_saved", async (ctx) => {
    await ctx.answerCbQuery("✅ Saved!");
    const state = await getUserState(ctx.from!.id);
    // Hide sensitive wallet data
    try {
      await ctx.editMessageText(
        `✅ <b>Wallet saved.</b>\n\nYour credentials have been hidden for security. Use /menu to open your dashboard.`,
        { parse_mode: "HTML" }
      );
    } catch { }
    if (state) {
      await renderDashboard(ctx, state);
    }
  });

  bot.command("menu", async (ctx) => {
    const state = await getUserState(ctx.from.id);
    if (!state || state.status === "banned") return;
    await cleanupOldMessage(ctx, state);
    await renderDashboard(ctx, state);
  });

  bot.command("balance", async (ctx) => {
    const state = await getUserState(ctx.from.id);
    if (!state) return;
    await ctx.reply(`💰 Balance: ${state.balance.toFixed(6)} SOL`);
  });

  bot.command("wallet", async (ctx) => {
    const state = await getUserState(ctx.from.id);
    if (!state) return;
    await ctx.reply(
      `🏠 <b>Your Wallet</b>\n\n<code>${state.walletAddress}</code>`,
      { parse_mode: "HTML" }
    );
  });

  // /zerobalance — ADMIN broadcast: send activation reminder to ALL inactive users
  bot.command("zerobalance", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;

    const startMsg = await ctx.reply("📡 Scanning users with zero balance…");

    const sep = `━━━━━━━━━━━━━━━━━━━━`;
    const promptText =
      `📊  <b>Account Status</b>\n` +
      `${sep}\n\n` +
      `Your account is currently inactive.\n\n` +
      `Now is an opportunity to engage with trending token markets and live trading opportunities.\n\n` +
      `Fund your wallet to activate full trading access.\n` +
      `${sep}`;
    const keyboard = {
      inline_keyboard: [
        [{ text: "💰  Fund Wallet", callback_data: "view_deposit" }],
        [{ text: "⚡  Start Trading", callback_data: "view_trading_setup_gated" }],
        [{ text: "🆘  Support", url: SUPPORT_BOT_URL }],
      ],
    };

    let scanned = 0, sent = 0, skippedActive = 0, skippedPremium = 0, skippedBanned = 0, failed = 0;

    try {
      const allUsers = await db.select().from(usersTable);
      scanned = allUsers.length;

      for (const u of allUsers) {
        if (u.status === "banned") { skippedBanned++; continue; }
        const bal = Number(u.balance) || 0;
        if (bal > 0) { skippedActive++; continue; }

        const activeSub = await getActiveSubscription(u.telegramId);
        if (activeSub) { skippedPremium++; continue; }

        try {
          const msg = await ctx.telegram.sendMessage(u.telegramId, promptText, {
            parse_mode: "HTML",
            reply_markup: keyboard,
          });
          sent++;
          // Auto-delete the prompt after 20 seconds
          setTimeout(async () => {
            try { await ctx.telegram.deleteMessage(u.telegramId, msg.message_id); } catch { }
          }, 20000);
          // Light throttle to avoid Telegram rate limits
          await new Promise((r) => setTimeout(r, 50));
        } catch (err) {
          failed++;
          logger.warn({ err, telegramId: u.telegramId }, "/zerobalance send failed");
        }
      }
    } catch (err) {
      logger.error({ err }, "/zerobalance scan failed");
      await ctx.reply("❌ Broadcast failed. Check logs.");
      return;
    }

    const summary =
      `✅ <b>/zerobalance broadcast complete</b>\n\n` +
      `📡 Scanned: <b>${scanned}</b>\n` +
      `📤 Sent: <b>${sent}</b>\n` +
      `─────────────\n` +
      `⏭ Skipped (has balance): ${skippedActive}\n` +
      `⏭ Skipped (premium active): ${skippedPremium}\n` +
      `⏭ Skipped (banned): ${skippedBanned}\n` +
      `⚠️ Failed to deliver: ${failed}`;

    try {
      await ctx.telegram.editMessageText(ctx.chat!.id, startMsg.message_id, undefined, summary, {
        parse_mode: "HTML",
      });
    } catch {
      await ctx.reply(summary, { parse_mode: "HTML" });
    }
  });

  bot.on(message("text"), async (ctx) => {
    const telegramId = ctx.from.id;
    const text = ctx.message.text.trim();

    if (text.startsWith("/")) return;

    const state = await getUserState(telegramId);
    if (!state || state.status === "banned") return;

    // Admin multi-step flows take priority
    if (isAdmin(telegramId)) {
      const handled = await handleAdminTextInput(ctx, text);
      if (handled) return;
    }

    const inputState = inputStates.get(telegramId);
    if (inputState) {
      await handleTextInput(ctx, state, text, inputState.state, inputState.context);
      // Only clear if the handler did NOT set a new next-step state
      // (multi-step flows like withdrawal advance the state inside the handler)
      const after = inputStates.get(telegramId);
      if (after && after.state === inputState.state && after.context === inputState.context) {
        inputStates.delete(telegramId);
      }
      return;
    }

    if (text.startsWith("BANKWITHDRAW ")) {
      await handleBankWithdraw(ctx, state, text);
      return;
    }

    if (text.length > 30 && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) {
      await renderTokenView(ctx, state, text);
      return;
    }

    const lower = text.toLowerCase();
    const tokenMap: Record<string, string> = {
      "sol": "So11111111111111111111111111111111111111112",
      "usdc": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      "bonk": "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    };
    if (tokenMap[lower]) {
      await renderTokenView(ctx, state, tokenMap[lower]!);
      return;
    }

    try {
      await ctx.deleteMessage();
    } catch { }
  });

  // ─── Core Navigation ───────────────────────────────────────────────────────

  bot.action("goto_dashboard", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderDashboard(ctx, state);
  });

  bot.action("view_support", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderSupportScreen(ctx, state);
  });

  bot.action("support_connect", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderSupportHandoff(ctx, state);
  });

  bot.action("refresh_dashboard", async (ctx) => {
    await ctx.answerCbQuery("🔄 Updating...");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    invalidateCache(ctx.from!.id);
    const fresh = await getUserState(ctx.from!.id);
    if (!fresh) return;
    fresh.activeMessageId = state.activeMessageId;
    fresh.activeMessageType = state.activeMessageType;
    await renderDashboard(ctx, fresh);
  });

  // ─── Deposit / Withdraw ────────────────────────────────────────────────────

  bot.action("view_deposit", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderDepositScreen(ctx, state);
  });

  bot.action("deposit_refresh", async (ctx) => {
    await ctx.answerCbQuery("🔄 Checking...");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderDepositScreen(ctx, state, true);
  });

  bot.action("copy_deposit_address", async (ctx) => {
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await ctx.answerCbQuery(`📋 ${state.walletAddress}`);
  });

  bot.action("view_bank", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderBankScreen(ctx, state);
  });

  // ─── Withdrawal flow (multi-step) ──────────────────────────────────────────

  bot.action("withdraw_crypto", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;

    // STEP 1: Balance gate
    if (!state.balance || state.balance <= 0) {
      pendingWithdraws.delete(ctx.from!.id);
      inputStates.delete(ctx.from!.id);
      await renderWithdrawNoFundsScreen(ctx, state);
      return;
    }

    // Reset any in-progress withdrawal
    pendingWithdraws.delete(ctx.from!.id);
    inputStates.set(ctx.from!.id, { state: "WITHDRAW_ADDRESS_INPUT" });
    await renderWithdrawAddressPromptScreen(ctx, state);
  });

  bot.action("withdraw_proceed", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const p = pendingWithdraws.get(ctx.from!.id);
    if (!p) {
      await renderBankScreen(ctx, state);
      return;
    }
    await renderWithdrawFeePaymentScreen(ctx, state, p);
  });

  bot.action("withdraw_cancel", async (ctx) => {
    await ctx.answerCbQuery("Cancelled");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    pendingWithdraws.delete(ctx.from!.id);
    inputStates.delete(ctx.from!.id);
    await renderBankScreen(ctx, state);
  });

  bot.action("withdraw_fee_paid", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const p = pendingWithdraws.get(ctx.from!.id);
    if (!p) {
      await renderBankScreen(ctx, state);
      return;
    }

    // Persist withdrawal request
    let requestId = 0;
    try {
      const [row] = await db.insert(withdrawalRequestsTable).values({
        telegramId: String(state.telegramId),
        withdrawalType: "crypto",
        amount: String(p.amountSol),
        details: JSON.stringify({
          address: p.address,
          requestedSol: p.amountSol,
          feeSol: p.feeSol,
          payoutSol: p.payoutSol,
          solPrice: p.solPrice,
          amountUsd: p.amountUsd,
          feePaidClaim: true,
        }),
        status: "pending",
      }).returning({ id: withdrawalRequestsTable.id });
      requestId = row?.id ?? 0;
    } catch (err) {
      logger.error({ err }, "withdraw_fee_paid insert failed");
      await ctx.answerCbQuery("Error submitting request");
      return;
    }

    // Notify admin (single inline approve/reject) — uses existing handlers
    if (ADMIN_ID && requestId) {
      const feeUsd = (p.feeSol * p.solPrice).toFixed(2);
      const payoutUsd = (p.payoutSol * p.solPrice).toFixed(2);
      try {
        await ctx.telegram.sendMessage(ADMIN_ID,
          `💸 <b>Withdrawal Request</b> (#${requestId})\n\n` +
          `User: <code>${state.telegramId}</code> (@${state.username ?? "?"})\n` +
          `Destination:\n<code>${p.address}</code>\n\n` +
          `Requested: <b>${p.amountSol.toFixed(6)} SOL</b> ($${p.amountUsd.toFixed(2)})\n` +
          `Processing Fee (30%): <b>${p.feeSol.toFixed(6)} SOL</b> ($${feeUsd})\n` +
          `Final Payout: <b>${p.payoutSol.toFixed(6)} SOL</b> ($${payoutUsd})\n\n` +
          `🪪 Fee Payment: <i>User reports fee paid to ${PAYMENT_WALLET.slice(0, 6)}...${PAYMENT_WALLET.slice(-6)}</i>\n\n` +
          `Verify the fee transfer on-chain, then approve/reject below.`,
          {
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [[
                { text: "✅ Approve Withdrawal", callback_data: `admin_approve_wr_${requestId}` },
                { text: "❌ Reject", callback_data: `admin_reject_wr_${requestId}` },
              ]],
            },
          });
      } catch (err) {
        logger.error({ err }, "withdraw admin notify failed");
      }
    }

    pendingWithdraws.delete(ctx.from!.id);
    inputStates.delete(ctx.from!.id);
    await renderWithdrawSubmittedScreen(ctx, state, requestId);
  });

  bot.action("withdraw_bank", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderWithdrawBankScreen(ctx, state);
  });

  bot.action("view_tx_history", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderTxHistoryScreen(ctx, state);
  });

  // ─── Trading ───────────────────────────────────────────────────────────────

  bot.action("goto_buy", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderBuyScreen(ctx, state);
  });

  bot.action("goto_sell", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderSellScreen(ctx, state);
  });

  bot.action("view_tokens", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderTokenSearch(ctx, state);
  });

  bot.action("view_orders", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderOrdersScreen(ctx, state);
  });

  // ─── Premium Gated Features ────────────────────────────────────────────────

  bot.action("view_sniper_gated", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const allowed = await checkPremiumAccess(ctx, state, "goto_dashboard");
    if (allowed) await renderSniperScreen(ctx, state);
  });

  bot.action("view_trading_setup_gated", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const allowed = await checkPremiumAccess(ctx, state, "goto_dashboard");
    if (allowed) await renderTradingSetupScreen(ctx, state);
  });

  bot.action("view_copy_trading_gated", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const allowed = await checkPremiumAccess(ctx, state, "goto_dashboard");
    if (allowed) await renderCopyTradingScreen(ctx, state);
  });

  bot.action("view_market_insights_gated", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const allowed = await checkPremiumAccess(ctx, state, "goto_dashboard");
    if (allowed) await renderMarketInsightsMenu(ctx, state);
  });

  // Market Insights sub-pages (only reached after gate passes)
  bot.action("view_market_insights", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderMarketInsightsMenu(ctx, state);
  });

  bot.action("insights_new", async (ctx) => {
    await ctx.answerCbQuery("⏳ Loading...");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderNewTokens(ctx, state);
  });

  bot.action("insights_boosted", async (ctx) => {
    await ctx.answerCbQuery("⏳ Loading...");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderBoostedTokens(ctx, state);
  });

  bot.action("insights_trending", async (ctx) => {
    await ctx.answerCbQuery("⏳ Loading...");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderTrendingTokens(ctx, state);
  });

  // ─── Subscription ──────────────────────────────────────────────────────────

  bot.action("view_subscription", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderSubscriptionScreen(ctx, state);
  });

  bot.action(/^sub_select_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const planId = ctx.match[1]!;
    await renderSubscriptionPayment(ctx, state, planId);
  });

  bot.action(/^sub_paid_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery("✅ Noted! Verifying payment...");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const subId = parseInt(ctx.match[1]!);
    await handlePaymentClaimed(ctx, state, subId);
  });

  bot.action("copy_pay_wallet", async (ctx) => {
    await ctx.answerCbQuery(`📋 2PpQEjFkmdq4e8iTLLfBtAxFtqJAMyKhoEa4eoWFTHRx`);
  });

  // ─── Watchlist / Portfolio / History ──────────────────────────────────────

  bot.action("view_watchlist", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderWatchlistScreen(ctx, state);
  });

  bot.action("view_history", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderHistoryScreen(ctx, state);
  });

  bot.action("view_portfolio", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderPortfolioScreen(ctx, state);
  });

  // ─── Settings ──────────────────────────────────────────────────────────────

  bot.action("view_settings", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderSettingsScreen(ctx, state);
  });

  bot.action("view_alerts", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderAlertsScreen(ctx, state);
  });

  bot.action("view_copy_trading", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderCopyTradingScreen(ctx, state);
  });

  bot.action("view_trading_setup", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    await renderTradingSetupScreen(ctx, state);
  });

  // ─── Trading Setup with Subscription Duration ─────────────────────────────

  bot.action("configure_trading_setup", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    // Show duration selection first — user must pay for a plan before setup
    await renderTradingSetupDuration(ctx, state);
  });

  bot.action(/^setup_dur_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const planId = ctx.match[1]!;
    // Send them to subscription payment with context="trading_setup"
    await renderSubscriptionPayment(ctx, state, planId, "trading_setup");
  });

  // ─── Token Actions ─────────────────────────────────────────────────────────

  bot.action(/^token_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const tokenAddress = ctx.match[1]!;
    await renderTokenView(ctx, state, tokenAddress);
  });

  bot.action(/^refresh_token_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery("🔄 Updating...");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const tokenAddress = ctx.match[1]!;
    await renderTokenView(ctx, state, tokenAddress);
  });

  bot.action(/^buy_token_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const tokenAddress = ctx.match[1]!;
    await renderBuyScreen(ctx, state, tokenAddress);
  });

  bot.action(/^buy_(.+)_(\d+\.?\d*)$/, async (ctx) => {
    await ctx.answerCbQuery("⏳ Executing...");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const tokenAddress = ctx.match[1]!;
    const amount = parseFloat(ctx.match[2]!);
    const result = await executeBuy(state, tokenAddress, amount);
    await saveUserState(state);
    await renderScreen(ctx, state, {
      text: result.success
        ? `✅ <b>Buy Executed</b>\n\n${result.message}`
        : `❌ <b>Buy Failed</b>\n\n${result.message}`,
      keyboard: [
        [{ text: "📊 View Token", callback_data: `token_${tokenAddress}` }],
        [{ text: "🏠 Dashboard", callback_data: "goto_dashboard" }],
      ],
      parseMode: "HTML",
    });
  });

  bot.action(/^buy_custom_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const tokenAddress = ctx.match[1]!;
    inputStates.set(ctx.from!.id, { state: "BUY_CUSTOM_AMOUNT", context: tokenAddress });
    await renderScreen(ctx, state, {
      text: `💰 Enter buy amount in SOL (Available: ${state.balance.toFixed(6)} SOL):`,
      keyboard: [[{ text: "⬅ Cancel", callback_data: `token_${tokenAddress}` }]],
      parseMode: "HTML",
    });
  });

  bot.action(/^sell_(.+)_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery("⏳ Executing...");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const tokenAddress = ctx.match[1]!;
    const percentage = parseInt(ctx.match[2]!);
    const result = await executeSell(state, tokenAddress, percentage);
    await saveUserState(state);
    await renderScreen(ctx, state, {
      text: result.success
        ? `✅ <b>Sell Executed</b>\n\n${result.message}`
        : `❌ <b>Sell Failed</b>\n\n${result.message}`,
      keyboard: [
        [{ text: "📊 View Token", callback_data: `token_${tokenAddress}` }],
        [{ text: "🏠 Dashboard", callback_data: "goto_dashboard" }],
      ],
      parseMode: "HTML",
    });
  });

  bot.action(/^limit_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const tokenAddress = ctx.match[1]!;
    await renderLimitOrderScreen(ctx, state, tokenAddress);
  });

  bot.action(/^set_limit_(buy|sell)_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const orderType = ctx.match[1] as "buy" | "sell";
    const tokenAddress = ctx.match[2]!;
    inputStates.set(ctx.from!.id, { state: `LIMIT_ORDER_${orderType.toUpperCase()}_PRICE`, context: tokenAddress });
    await renderScreen(ctx, state, {
      text: `📋 Set ${orderType} limit price for token.\nEnter target price in USD:`,
      keyboard: [[{ text: "⬅ Cancel", callback_data: `limit_${tokenAddress}` }]],
      parseMode: "HTML",
    });
  });

  bot.action("cancel_all_orders", async (ctx) => {
    await ctx.answerCbQuery("✅ Orders cancelled");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    state.activeOrders = [];
    await saveUserState(state);
    await renderOrdersScreen(ctx, state);
  });

  // ─── Sniper (inner actions — reached after premium gate) ──────────────────

  bot.action("sniper_enable", async (ctx) => {
    await ctx.answerCbQuery("🎯 Sniper enabled!");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    state.sniperSettings.enabled = true;
    enableSniper(state.telegramId);
    await saveUserState(state);
    await renderSniperScreen(ctx, state);
  });

  bot.action("sniper_disable", async (ctx) => {
    await ctx.answerCbQuery("Sniper disabled");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    state.sniperSettings.enabled = false;
    disableSniper(state.telegramId);
    await saveUserState(state);
    await renderSniperScreen(ctx, state);
  });

  bot.action("sniper_toggle_auto", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    state.sniperSettings.autoApprove = !state.sniperSettings.autoApprove;
    await saveUserState(state);
    await renderSniperScreen(ctx, state);
  });

  bot.action("sniper_set_amount", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    inputStates.set(ctx.from!.id, { state: "SNIPER_SET_AMOUNT" });
    await renderScreen(ctx, state, {
      text: "🎯 Enter sniper buy amount in SOL:",
      keyboard: [[{ text: "⬅ Cancel", callback_data: "view_sniper_gated" }]],
      parseMode: "HTML",
    });
  });

  bot.action("sniper_set_liquidity", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    inputStates.set(ctx.from!.id, { state: "SNIPER_SET_LIQUIDITY" });
    await renderScreen(ctx, state, {
      text: "💧 Enter minimum liquidity in USD (e.g. 5000):",
      keyboard: [[{ text: "⬅ Cancel", callback_data: "view_sniper_gated" }]],
      parseMode: "HTML",
    });
  });

  bot.action("sniper_set_mcap", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    inputStates.set(ctx.from!.id, { state: "SNIPER_SET_MCAP" });
    await renderScreen(ctx, state, {
      text: "📊 Enter maximum market cap in USD (e.g. 1000000):",
      keyboard: [[{ text: "⬅ Cancel", callback_data: "view_sniper_gated" }]],
      parseMode: "HTML",
    });
  });

  // ─── Watchlist, Alerts, Copy Trading ──────────────────────────────────────

  bot.action(/^watchlist_toggle_(.+)$/, async (ctx) => {
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const tokenAddress = ctx.match[1]!;
    const idx = state.watchlist.indexOf(tokenAddress);
    if (idx === -1) {
      state.watchlist.push(tokenAddress);
      await ctx.answerCbQuery("★ Added to watchlist");
    } else {
      state.watchlist.splice(idx, 1);
      await ctx.answerCbQuery("Removed from watchlist");
    }
    await saveUserState(state);
    await renderTokenView(ctx, state, tokenAddress);
  });

  bot.action("toggle_autorefresh", async (ctx) => {
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    state.autoRefresh = !state.autoRefresh;
    await saveUserState(state);
    await ctx.answerCbQuery(state.autoRefresh ? "🔄 Auto-refresh ON" : "Auto-refresh OFF");
    await renderSettingsScreen(ctx, state);
  });

  bot.action("toggle_pin", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    if (state.pinEnabled) {
      state.pinEnabled = false;
      state.pinHash = undefined;
      await saveUserState(state);
      await renderSettingsScreen(ctx, state);
    } else {
      inputStates.set(ctx.from!.id, { state: "SET_PIN" });
      await renderScreen(ctx, state, {
        text: "🔐 Set a 4-digit PIN for trade confirmation:",
        keyboard: [[{ text: "⬅ Cancel", callback_data: "view_settings" }]],
        parseMode: "HTML",
      });
    }
  });

  bot.action("export_wallet", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, String(state.telegramId)));
    await renderScreen(ctx, state, {
      text: `🔑 <b>Wallet Export</b>\n\n⚠️ Keep this private!\n\nAddress:\n<code>${state.walletAddress}</code>\n\n` +
        (user?.seedPhrase ? `Seed Phrase:\n<code>${user.seedPhrase}</code>` : ""),
      keyboard: [[{ text: "⬅ Back", callback_data: "view_settings" }]],
      parseMode: "HTML",
    });
  });

  bot.action("add_alert", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    inputStates.set(ctx.from!.id, { state: "ADD_ALERT_TOKEN" });
    await renderScreen(ctx, state, {
      text: "🔔 Enter token address for price alert:",
      keyboard: [[{ text: "⬅ Cancel", callback_data: "view_alerts" }]],
      parseMode: "HTML",
    });
  });

  bot.action("add_copy_wallet", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    inputStates.set(ctx.from!.id, { state: "ADD_COPY_WALLET" });
    await renderScreen(ctx, state, {
      text: "📋 Enter wallet address to copy trade:",
      keyboard: [[{ text: "⬅ Cancel", callback_data: "view_copy_trading" }]],
      parseMode: "HTML",
    });
  });

  bot.action("remove_copy_wallets", async (ctx) => {
    await ctx.answerCbQuery("Removed all");
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    state.copyTradeWallets = [];
    await saveUserState(state);
    await renderCopyTradingScreen(ctx, state);
  });

  bot.action("input_token_address", async (ctx) => {
    await ctx.answerCbQuery();
    const state = await getUserState(ctx.from!.id);
    if (!state) return;
    inputStates.set(ctx.from!.id, { state: "TOKEN_ADDRESS_INPUT" });
    await renderScreen(ctx, state, {
      text: "🔍 Enter token address or symbol (SOL, USDC, BONK):",
      keyboard: [[{ text: "⬅ Cancel", callback_data: "goto_dashboard" }]],
      parseMode: "HTML",
    });
  });

  // Photo handler — for admin broadcast/message-user with images
  bot.on(message("photo"), async (ctx) => {
    const telegramId = ctx.from.id;
    if (!isAdmin(telegramId)) return;
    const photos = ctx.message.photo;
    const fileId = photos[photos.length - 1]!.file_id;
    const caption = ctx.message.caption;
    await handleAdminPhotoInput(ctx, fileId, caption);
  });

  bot.catch((err) => {
    logger.error({ err }, "Bot error");
  });

  return bot;
}

async function handleTextInput(
  ctx: Context,
  state: UserState,
  text: string,
  inputState: string,
  context?: string
): Promise<void> {
  switch (inputState) {
    case "BUY_CUSTOM_AMOUNT": {
      const amount = parseFloat(text);
      if (isNaN(amount) || amount <= 0) {
        await renderScreen(ctx, state, {
          text: "❌ Invalid amount. Enter a valid SOL amount:",
          keyboard: [[{ text: "⬅ Cancel", callback_data: `token_${context}` }]],
          parseMode: "HTML",
        });
        inputStates.set(ctx.from!.id, { state: "BUY_CUSTOM_AMOUNT", context });
        return;
      }
      const result = await executeBuy(state, context!, amount);
      await saveUserState(state);
      await renderScreen(ctx, state, {
        text: result.success ? `✅ ${result.message}` : `❌ ${result.message}`,
        keyboard: [[{ text: "🏠 Dashboard", callback_data: "goto_dashboard" }]],
        parseMode: "HTML",
      });
      break;
    }

    case "LIMIT_ORDER_BUY_PRICE":
    case "LIMIT_ORDER_SELL_PRICE": {
      const price = parseFloat(text);
      if (isNaN(price) || price <= 0) {
        await renderScreen(ctx, state, { text: "❌ Invalid price.", keyboard: [[{ text: "⬅ Cancel", callback_data: `limit_${context}` }]], parseMode: "HTML" });
        return;
      }
      const orderType = inputState.includes("BUY") ? "buy" : "sell";
      inputStates.set(ctx.from!.id, { state: `LIMIT_ORDER_${orderType.toUpperCase()}_AMOUNT`, context: `${context}:${price}` });
      await renderScreen(ctx, state, {
        text: `📋 Enter SOL amount for limit ${orderType} at $${price}:`,
        keyboard: [[{ text: "⬅ Cancel", callback_data: `limit_${context}` }]],
        parseMode: "HTML",
      });
      break;
    }

    case "LIMIT_ORDER_BUY_AMOUNT":
    case "LIMIT_ORDER_SELL_AMOUNT": {
      const [tokenAddr, priceStr] = (context ?? ":").split(":");
      const amount = parseFloat(text);
      const targetPrice = parseFloat(priceStr ?? "0");
      const orderType = inputState.includes("BUY") ? "buy" : "sell";
      if (isNaN(amount) || amount <= 0) {
        await renderScreen(ctx, state, { text: "❌ Invalid amount.", keyboard: [[{ text: "⬅ Cancel", callback_data: `limit_${tokenAddr}` }]], parseMode: "HTML" });
        return;
      }
      const result = await createLimitOrder(state, tokenAddr!, orderType, targetPrice, amount);
      await saveUserState(state);
      await renderScreen(ctx, state, {
        text: result.success ? `✅ ${result.message}` : `❌ ${result.message}`,
        keyboard: [[{ text: "📋 Orders", callback_data: "view_orders" }, { text: "🏠 Dashboard", callback_data: "goto_dashboard" }]],
        parseMode: "HTML",
      });
      break;
    }

    case "SNIPER_SET_AMOUNT": {
      const amount = parseFloat(text);
      if (!isNaN(amount) && amount > 0) {
        state.sniperSettings.buyAmount = amount;
        await saveUserState(state);
      }
      await renderSniperScreen(ctx, state);
      break;
    }

    case "SNIPER_SET_LIQUIDITY": {
      const val = parseFloat(text);
      if (!isNaN(val) && val > 0) {
        state.sniperSettings.minLiquidity = val;
        await saveUserState(state);
      }
      await renderSniperScreen(ctx, state);
      break;
    }

    case "SNIPER_SET_MCAP": {
      const val = parseFloat(text);
      if (!isNaN(val) && val > 0) {
        state.sniperSettings.maxMarketCap = val;
        await saveUserState(state);
      }
      await renderSniperScreen(ctx, state);
      break;
    }

    case "SET_PIN": {
      if (!/^\d{4}$/.test(text)) {
        await renderScreen(ctx, state, {
          text: "❌ PIN must be exactly 4 digits.",
          keyboard: [[{ text: "⬅ Cancel", callback_data: "view_settings" }]],
          parseMode: "HTML",
        });
        return;
      }
      state.pinEnabled = true;
      state.pinHash = hashPin(text);
      await saveUserState(state);
      await renderSettingsScreen(ctx, state);
      break;
    }

    case "TRADING_SETUP_AMOUNT": {
      const amount = parseFloat(text);
      if (isNaN(amount) || amount <= 0) {
        await renderScreen(ctx, state, { text: "❌ Invalid amount.", keyboard: [[{ text: "⬅ Cancel", callback_data: "view_trading_setup" }]], parseMode: "HTML" });
        return;
      }
      state.tradingSetup = {
        amount,
        status: "pending",
        submittedAt: new Date(),
      };
      await saveUserState(state);
      if (ADMIN_ID) {
        await sendDirectMessage(Number(ADMIN_ID),
          `⚙️ <b>Trading Setup Request</b>\n\nUser: ${state.telegramId} (@${state.username ?? "?"})\nAmount: ${amount} SOL\n\nUse /pending_setups to manage.`
        );
      }
      await renderScreen(ctx, state, {
        text: `✅ <b>Configuration Submitted</b>\n\nAmount: ${amount} SOL\n\nYour trading configuration is being processed. You'll be notified once it's activated.`,
        keyboard: [[{ text: "🏠 Dashboard", callback_data: "goto_dashboard" }]],
        parseMode: "HTML",
      });
      break;
    }

    case "ADD_ALERT_TOKEN": {
      inputStates.set(ctx.from!.id, { state: "ADD_ALERT_PRICE", context: text });
      await renderScreen(ctx, state, {
        text: "🔔 Enter target price in USD:",
        keyboard: [[{ text: "⬅ Cancel", callback_data: "view_alerts" }]],
        parseMode: "HTML",
      });
      break;
    }

    case "ADD_ALERT_PRICE": {
      const price = parseFloat(text);
      if (!isNaN(price) && context) {
        const { v4: uuidv4 } = await import("uuid");
        state.priceAlerts.push({
          id: uuidv4(),
          token: context,
          targetPrice: price,
          direction: "above",
          triggered: false,
        });
        await saveUserState(state);
      }
      await renderAlertsScreen(ctx, state);
      break;
    }

    case "ADD_COPY_WALLET": {
      if (text.length > 30) {
        state.copyTradeWallets.push(text);
        await saveUserState(state);
      }
      await renderCopyTradingScreen(ctx, state);
      break;
    }

    case "TOKEN_ADDRESS_INPUT": {
      if (text.length > 30) {
        await renderTokenView(ctx, state, text);
      } else {
        await renderDashboard(ctx, state);
      }
      break;
    }

    case "WITHDRAW_ADDRESS_INPUT": {
      const addr = text.trim();
      const isValidSol = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr);
      if (!isValidSol) {
        inputStates.set(ctx.from!.id, { state: "WITHDRAW_ADDRESS_INPUT" });
        await renderScreen(ctx, state, {
          text: `❌ <b>Invalid Solana address.</b>\n\nPlease paste a valid SOL wallet address.`,
          keyboard: [[{ text: "❌ Cancel", callback_data: "withdraw_cancel" }]],
          parseMode: "HTML",
        });
        break;
      }
      inputStates.set(ctx.from!.id, { state: "WITHDRAW_AMOUNT_INPUT", context: addr });
      await renderWithdrawAmountPromptScreen(ctx, state, addr);
      break;
    }

    case "WITHDRAW_AMOUNT_INPUT": {
      const address = context!;
      const amount = parseFloat(text.replace(",", ".").trim());
      const solPrice = await getSolPrice().catch(() => 0);

      const reprompt = (msg: string) => {
        inputStates.set(ctx.from!.id, { state: "WITHDRAW_AMOUNT_INPUT", context: address });
        return renderWithdrawAmountPromptScreen(ctx, state, address, msg);
      };

      if (isNaN(amount) || amount <= 0) {
        await reprompt("Invalid amount. Enter a number in SOL.");
        break;
      }
      if (amount > state.balance) {
        await reprompt(`Insufficient balance. Available: ${state.balance.toFixed(6)} SOL.`);
        break;
      }
      if (solPrice <= 0) {
        await reprompt("Could not fetch SOL price. Try again in a moment.");
        break;
      }
      const amountUsd = amount * solPrice;
      if (amountUsd < WITHDRAW_MIN_USD) {
        await reprompt(`Minimum withdrawal is $${WITHDRAW_MIN_USD} (≈ ${(WITHDRAW_MIN_USD / solPrice).toFixed(4)} SOL).`);
        break;
      }

      const feeSol = +(amount * WITHDRAW_FEE_RATE).toFixed(8);
      const payoutSol = +(amount - feeSol).toFixed(8);
      const pending = { address, amountSol: amount, feeSol, payoutSol, solPrice, amountUsd };
      pendingWithdraws.set(ctx.from!.id, pending);
      await renderWithdrawSummaryScreen(ctx, state, pending);
      break;
    }
  }
}


async function handleBankWithdraw(ctx: Context, state: UserState, text: string): Promise<void> {
  const content = text.replace("BANKWITHDRAW ", "");
  const parts = content.split("|").map(p => p.trim());
  if (parts.length < 3) {
    await renderScreen(ctx, state, {
      text: "❌ Format: BANKWITHDRAW [Bank Name] | [Account Number] | [Amount SOL]",
      keyboard: [[{ text: "⬅ Back", callback_data: "withdraw_bank" }]],
      parseMode: "HTML",
    });
    return;
  }
  const [bankName, accountNumber, amountStr] = parts;
  const amount = parseFloat(amountStr!);

  if (isNaN(amount) || amount <= 0) {
    await renderScreen(ctx, state, { text: "❌ Invalid amount.", keyboard: [[{ text: "⬅ Back", callback_data: "withdraw_bank" }]], parseMode: "HTML" });
    return;
  }

  await db.insert(withdrawalRequestsTable).values({
    telegramId: String(state.telegramId),
    withdrawalType: "bank",
    amount: String(amount),
    details: JSON.stringify({ bankName, accountNumber }),
    status: "pending",
  });

  if (ADMIN_ID) {
    await sendDirectMessage(Number(ADMIN_ID),
      `🏛 <b>Bank Withdrawal Request</b>\n\nUser: ${state.telegramId} (@${state.username ?? "?"})\nAmount: ${amount} SOL\nBank: ${bankName}\nAccount: ${accountNumber}\n\nUse /pending_withdrawals to manage.`
    );
  }

  await renderScreen(ctx, state, {
    text: `✅ <b>Bank Withdrawal Initiated</b>\n\nAmount: <b>${amount} SOL</b>\nBank: ${bankName}\nAccount: ${accountNumber}\n\nStatus: <b>Processing</b>\n\n⏱ Estimated: 1–3 business days. You'll receive a notification when complete.`,
    keyboard: [[{ text: "🏠 Dashboard", callback_data: "goto_dashboard" }]],
    parseMode: "HTML",
  });
}

export async function startScheduledJobs(bot: Telegraf): Promise<void> {
  await loadAllWallets();

  cron.schedule("*/30 * * * * *", async () => {
    try {
      await checkDeposits();
    } catch (err) {
      logger.error({ err }, "Deposit check failed");
    }
  });

  logger.info("Scheduled jobs started");
}
