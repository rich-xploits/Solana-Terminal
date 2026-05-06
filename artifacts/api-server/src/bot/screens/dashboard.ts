import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, RenderResult } from "../core/messageManager";
import { getTokenInfo, formatPrice, getSolPrice } from "../services/priceService";
import { getUserHoldings } from "../services/tradeService";
import { getActiveSubscription, formatExpiry } from "../services/subscriptionService";

export async function renderDashboard(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "DASHBOARD_VIEW";

  const solPrice = await getSolPrice();
  const holdings = await getUserHoldings(String(state.telegramId));
  const activeSub = await getActiveSubscription(String(state.telegramId));

  let portfolioValue = state.balance;
  let holdingsText = "";

  if (holdings.length > 0) {
    for (const h of holdings.slice(0, 5)) {
      const info = await getTokenInfo(h.tokenAddress);
      if (!info) continue;
      const value = h.amount * info.price;
      const solValue = value / solPrice;
      const change = ((info.price - h.avgBuyPrice) / h.avgBuyPrice) * 100;
      const dir = change >= 0 ? "▲" : "▼";
      holdingsText += `  ${info.symbol}  ${formatPrice(info.price)}  ${dir} ${Math.abs(change).toFixed(1)}%\n  ${h.amount.toFixed(4)} tokens  ≈ ${solValue.toFixed(4)} SOL\n\n`;
      portfolioValue += solValue;
    }
  } else {
    holdingsText = "  No positions open.\n";
  }

  const pnlSign = state.pnl >= 0 ? "+" : "";
  const pnlDir = state.pnl >= 0 ? "▲" : "▼";
  const pnlStr = `${pnlDir} ${pnlSign}${state.pnl.toFixed(4)} SOL`;

  const subStatus = activeSub?.expiresAt
    ? `Active  ·  Expires ${formatExpiry(new Date(activeSub.expiresAt))}`
    : `Inactive`;

  const sep = `━━━━━━━━━━━━━━━━━━━━`;

  const text =
    `⌂  <b>Dashboard</b>\n` +
    `<code>${state.walletAddress.slice(0, 6)}···${state.walletAddress.slice(-6)}</code>\n\n` +
    `${sep}\n` +
    `<b>Balance</b>\n` +
    `${state.balance.toFixed(6)} SOL  ·  ${formatPrice(solPrice)} / SOL\n\n` +
    `<b>Portfolio</b>  ·  <b>PnL</b>\n` +
    `${portfolioValue.toFixed(6)} SOL  ·  ${pnlStr}\n` +
    `${sep}\n\n` +
    `✦  <b>Premium</b>\n` +
    `${subStatus}\n\n` +
    `${sep}\n` +
    `▣  <b>Positions</b>\n` +
    `${holdingsText}${sep}`;

  const keyboard = [
    [
      { text: "↻  Refresh", callback_data: "refresh_dashboard" },
      { text: "▣  Portfolio", callback_data: "view_portfolio" },
    ],
    [
      { text: "Buy", callback_data: "goto_buy" },
      { text: "Sell", callback_data: "goto_sell" },
    ],
    [
      { text: "≋  Tokens", callback_data: "view_tokens" },
      { text: "≡  Orders", callback_data: "view_orders" },
    ],
    [
      { text: "⎔  Deposit", callback_data: "view_deposit" },
      { text: "⎔  Withdraw", callback_data: "view_bank" },
    ],
    [
      { text: "⚡  Sniper  ·  ✦", callback_data: "view_sniper_gated" },
      { text: "⚡  Trading Setup  ·  ✦", callback_data: "view_trading_setup_gated" },
    ],
    [
      { text: "◎  Copy Trading  ·  ✦", callback_data: "view_copy_trading_gated" },
      { text: "≋  Market Insights  ·  ✦", callback_data: "view_market_insights_gated" },
    ],
    [
      { text: "▤  History", callback_data: "view_history" },
      { text: "◉  Watchlist", callback_data: "view_watchlist" },
    ],
    [
      { text: "◎  Alerts", callback_data: "view_alerts" },
      { text: "✦  Subscription", callback_data: "view_subscription" },
    ],
    [
      { text: "⚙  Settings", callback_data: "view_settings" },
    ],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}
