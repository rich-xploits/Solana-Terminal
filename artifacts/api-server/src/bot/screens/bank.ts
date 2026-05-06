import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, renderPhotoScreen, refreshPhotoCaption, RenderResult, InlineButton } from "../core/messageManager";
import { generateDepositQR, getWalletBalance } from "../services/depositService";
import { db } from "@workspace/db";
import { transactionsTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { logger } from "../../lib/logger";

export async function renderBankScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "BANK_VIEW";

  const txs = await db.select().from(transactionsTable)
    .where(eq(transactionsTable.telegramId, String(state.telegramId)));

  const deposits = txs.filter(t => t.type === "deposit").reduce((s, t) => s + Number(t.amount), 0);
  const withdrawals = txs.filter(t => t.type.startsWith("withdraw")).reduce((s, t) => s + Number(t.amount), 0);

  const text =
    `🏦 <b>Bank</b>\n\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `💰 <b>Available:</b> ${state.balance.toFixed(6)} SOL\n` +
    `📥 <b>Total Deposited:</b> ${deposits.toFixed(6)} SOL\n` +
    `📤 <b>Total Withdrawn:</b> ${withdrawals.toFixed(6)} SOL\n` +
    `━━━━━━━━━━━━━━━━━━`;

  const keyboard = [
    [
      { text: "📤 Withdraw Crypto", callback_data: "withdraw_crypto" },
      { text: "🏛 Withdraw Bank", callback_data: "withdraw_bank" },
    ],
    [{ text: "📜 Transaction History", callback_data: "view_tx_history" }],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderDepositScreen(ctx: Context, state: UserState, refresh = false): Promise<void> {
  state.currentView = "DEPOSIT_VIEW";

  const liveBalance = await getWalletBalance(state.walletAddress);
  if (liveBalance > 0 && liveBalance > state.balance) {
    state.balance = liveBalance;
  }

  const caption =
    `📥 <b>Deposit Solana (SOL)</b>\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🌐 Network: <b>Solana (SOL)</b>\n` +
    `🔑 Your Address:\n<code>${state.walletAddress}</code>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `💰 Wallet Balance: <b>${state.balance.toFixed(6)} SOL</b>\n` +
    `🔄 Status: Listening for incoming transfers...\n\n` +
    `⚠️ Send only <b>SOL</b> on the Solana network to this address.`;

  const keyboard: InlineButton[][] = [
    [{ text: "📋 Copy Address", callback_data: "copy_deposit_address" }],
    [
      { text: "🔄 Refresh", callback_data: "deposit_refresh" },
      { text: "⬅ Back", callback_data: "goto_dashboard" },
    ],
  ];

  if (refresh && state.activeMessageId && state.activeMessageType === "photo") {
    await refreshPhotoCaption(ctx, state, caption, keyboard);
    return;
  }

  try {
    const qrBuffer = await generateDepositQR(state.walletAddress);
    await renderPhotoScreen(ctx, state, qrBuffer, caption, keyboard);
  } catch (err) {
    logger.error({ err }, "Failed to generate QR, falling back to text");
    await renderScreen(ctx, state, { text: caption, keyboard, parseMode: "HTML" });
  }
}

export async function renderWithdrawCryptoScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "WITHDRAW_CRYPTO_VIEW";

  const text =
    `📤 <b>Withdraw Crypto</b>\n\n` +
    `Available: <b>${state.balance.toFixed(6)} SOL</b>\n\n` +
    `Please enter your withdrawal details by typing:\n` +
    `<code>WITHDRAW [address] [amount]</code>\n\n` +
    `Example:\n<code>WITHDRAW AbCd...XyZ 0.5</code>\n\n` +
    `⚠️ Minimum withdrawal: 0.01 SOL\n` +
    `⚠️ Processing time: 1–24 hours`;

  const keyboard = [
    [{ text: "⬅ Back", callback_data: "view_bank" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderWithdrawBankScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "WITHDRAW_BANK_VIEW";

  const text =
    `🏛 <b>Bank Withdrawal</b>\n\n` +
    `Available: <b>${state.balance.toFixed(6)} SOL</b>\n\n` +
    `Enter your bank details by typing:\n` +
    `<code>BANKWITHDRAW [Bank Name] | [Account Number] | [Amount SOL]</code>\n\n` +
    `Example:\n<code>BANKWITHDRAW Chase Bank | 1234567890 | 1.5</code>\n\n` +
    `ℹ️ Status updates will be sent to you automatically.\n` +
    `⚠️ Processing time: 1–3 business days`;

  const keyboard = [
    [{ text: "⬅ Back", callback_data: "view_bank" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderTxHistoryScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "TX_HISTORY_VIEW";

  const txs = await db.select().from(transactionsTable)
    .where(eq(transactionsTable.telegramId, String(state.telegramId)));

  const recent = txs.slice(-10).reverse();

  let txText = "";
  if (recent.length === 0) {
    txText = "\n📭 No transactions yet\n";
  } else {
    for (const tx of recent) {
      const icon = tx.type === "deposit" ? "📥" : tx.type.includes("buy") ? "🟢" : tx.type.includes("sell") ? "🔴" : "📤";
      const date = new Date(tx.createdAt!).toLocaleDateString();
      txText += `${icon} ${tx.type.replace("_", " ").toUpperCase()}\n   ${Number(tx.amount).toFixed(4)} ${tx.currency}  —  ${tx.status}  ${date}\n`;
    }
  }

  const text =
    `📜 <b>Transaction History</b>\n` +
    `━━━━━━━━━━━━━━━━━━━\n` +
    txText +
    `━━━━━━━━━━━━━━━━━━━`;

  const keyboard = [[{ text: "⬅ Back", callback_data: "view_bank" }]];
  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}
