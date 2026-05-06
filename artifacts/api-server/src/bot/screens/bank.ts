import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, renderPhotoScreen, refreshPhotoCaption, RenderResult, InlineButton } from "../core/messageManager";
import { generateDepositQR, getWalletBalance } from "../services/depositService";
import { getSolPrice } from "../services/priceService";
import { PAYMENT_WALLET } from "../services/subscriptionService";
import { db } from "@workspace/db";
import { transactionsTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { logger } from "../../lib/logger";

// Withdrawal config
export const WITHDRAW_FEE_RATE = 0.30;       // 30% processing fee
export const WITHDRAW_MIN_USD = 500;          // Minimum $500 USD equivalent

// In-progress withdrawal state (per user) — wiped after submission/cancel
export interface PendingWithdraw {
  address: string;
  amountSol: number;
  feeSol: number;
  payoutSol: number;
  solPrice: number;
  amountUsd: number;
}
export const pendingWithdraws = new Map<number, PendingWithdraw>();

export async function renderBankScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "BANK_VIEW";

  const txs = await db.select().from(transactionsTable)
    .where(eq(transactionsTable.telegramId, String(state.telegramId)));

  const deposits = txs.filter(t => t.type === "deposit").reduce((s, t) => s + Number(t.amount), 0);
  const withdrawals = txs.filter(t => t.type.startsWith("withdraw")).reduce((s, t) => s + Number(t.amount), 0);

  const text =
    `💸 <b>Withdraw</b>\n\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `💰 <b>Available:</b> ${state.balance.toFixed(6)} SOL\n` +
    `📥 <b>Total Deposited:</b> ${deposits.toFixed(6)} SOL\n` +
    `📤 <b>Total Withdrawn:</b> ${withdrawals.toFixed(6)} SOL\n` +
    `━━━━━━━━━━━━━━━━━━`;

  const keyboard = [
    [{ text: "📤 Withdraw to Exchange", callback_data: "withdraw_crypto" }],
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

// ─── New Withdrawal Flow ──────────────────────────────────────────────────────

const SEP = `━━━━━━━━━━━━━━━━━━━━`;

/** STEP 1 — Entry: balance check. Returns true if eligible (caller should then prompt for address). */
export async function renderWithdrawNoFundsScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "WITHDRAW_NO_FUNDS";
  const text =
    `⚠️  <b>No Available Funds</b>\n` +
    `${SEP}\n\n` +
    `You currently have no active balance available for withdrawal.\n\n` +
    `Please fund your account to begin trading and earning.\n` +
    `${SEP}`;
  const keyboard: InlineButton[][] = [
    [{ text: "💰 Fund Wallet", callback_data: "view_deposit" }],
    [{ text: "🔙 Back", callback_data: "view_bank" }],
  ];
  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
}

/** STEP 2 — Ask for destination address */
export async function renderWithdrawAddressPromptScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "WITHDRAW_ADDRESS_INPUT";
  const text =
    `📤  <b>Withdraw to Exchange</b>\n` +
    `${SEP}\n\n` +
    `Available: <b>${state.balance.toFixed(6)} SOL</b>\n\n` +
    `Enter your <b>destination Solana wallet address</b>:\n` +
    `<i>(paste a valid SOL address)</i>\n\n` +
    `${SEP}`;
  const keyboard: InlineButton[][] = [[{ text: "❌ Cancel", callback_data: "withdraw_cancel" }]];
  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
}

/** STEP 3 — Ask for amount in SOL (after address validated) */
export async function renderWithdrawAmountPromptScreen(ctx: Context, state: UserState, address: string, errorMsg?: string): Promise<void> {
  state.currentView = "WITHDRAW_AMOUNT_INPUT";
  const solPrice = await getSolPrice().catch(() => 0);
  const minSol = solPrice > 0 ? (WITHDRAW_MIN_USD / solPrice) : 0;
  const balanceUsd = solPrice > 0 ? state.balance * solPrice : 0;

  const errBlock = errorMsg ? `❌ <b>${errorMsg}</b>\n\n` : "";

  const text =
    `💸  <b>Enter Withdrawal Amount</b>\n` +
    `${SEP}\n\n` +
    errBlock +
    `Destination:\n<code>${address}</code>\n\n` +
    `Available: <b>${state.balance.toFixed(6)} SOL</b>  ` +
    `(≈ $${balanceUsd.toFixed(2)})\n` +
    `Minimum: <b>$${WITHDRAW_MIN_USD}</b>` +
    (minSol > 0 ? `  (≈ ${minSol.toFixed(4)} SOL)` : "") +
    `\n\n` +
    `Type the amount in <b>SOL</b> (e.g. <code>${minSol > 0 ? minSol.toFixed(4) : "1.5"}</code>)\n` +
    `${SEP}`;
  const keyboard: InlineButton[][] = [[{ text: "❌ Cancel", callback_data: "withdraw_cancel" }]];
  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
}

/** STEP 4 — Fee disclosure summary with Proceed/Cancel */
export async function renderWithdrawSummaryScreen(ctx: Context, state: UserState, p: PendingWithdraw): Promise<void> {
  state.currentView = "WITHDRAW_SUMMARY";
  const feeUsd = p.feeSol * p.solPrice;
  const payoutUsd = p.payoutSol * p.solPrice;
  const text =
    `📊  <b>Withdrawal Summary</b>\n` +
    `${SEP}\n\n` +
    `Destination:\n<code>${p.address}</code>\n\n` +
    `Requested Amount: <b>${p.amountSol.toFixed(6)} SOL</b>  (≈ $${p.amountUsd.toFixed(2)})\n` +
    `Processing Fee (30%): <b>${p.feeSol.toFixed(6)} SOL</b>  (≈ $${feeUsd.toFixed(2)})\n` +
    `Network Fee: <i>Included</i>\n` +
    `─────────────\n` +
    `<b>Final Payout: ${p.payoutSol.toFixed(6)} SOL</b>  (≈ $${payoutUsd.toFixed(2)})\n\n` +
    `⚠️ <i>This fee covers transaction processing, network execution, and platform services.</i>\n` +
    `${SEP}`;
  const keyboard: InlineButton[][] = [
    [{ text: "✅ Proceed to Payment", callback_data: "withdraw_proceed" }],
    [{ text: "❌ Cancel", callback_data: "withdraw_cancel" }],
  ];
  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
}

/** STEP 5 — Show fee payment instructions */
export async function renderWithdrawFeePaymentScreen(ctx: Context, state: UserState, p: PendingWithdraw): Promise<void> {
  state.currentView = "WITHDRAW_FEE_PAYMENT";
  const feeUsd = p.feeSol * p.solPrice;
  const text =
    `💳  <b>Payment Required to Process Withdrawal</b>\n` +
    `${SEP}\n\n` +
    `To continue, pay the processing fee of <b>30%</b> to activate withdrawal execution.\n\n` +
    `Amount Due:\n<b>${p.feeSol.toFixed(6)} SOL</b>  (≈ $${feeUsd.toFixed(2)})\n\n` +
    `Send to this address:\n<code>${PAYMENT_WALLET}</code>\n\n` +
    `🌐 Network: <b>Solana (SOL)</b>\n\n` +
    `Once your payment is sent, tap <b>I Have Paid</b> to notify our processing team.\n` +
    `${SEP}`;
  const keyboard: InlineButton[][] = [
    [{ text: "📋 I Have Paid", callback_data: "withdraw_fee_paid" }],
    [{ text: "🔙 Cancel", callback_data: "withdraw_cancel" }],
  ];
  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
}

/** STEP 6 — Submitted; awaiting admin approval */
export async function renderWithdrawSubmittedScreen(ctx: Context, state: UserState, requestId: number): Promise<void> {
  state.currentView = "WITHDRAW_SUBMITTED";
  const text =
    `🔍  <b>Payment Verification Pending</b>\n` +
    `${SEP}\n\n` +
    `Your fee payment is being verified by our processing team.\n\n` +
    `Request ID: <b>#${requestId}</b>\n\n` +
    `You will be notified the moment your withdrawal is approved and funds are dispatched.\n` +
    `${SEP}`;
  const keyboard: InlineButton[][] = [[{ text: "🏠 Dashboard", callback_data: "goto_dashboard" }]];
  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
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
