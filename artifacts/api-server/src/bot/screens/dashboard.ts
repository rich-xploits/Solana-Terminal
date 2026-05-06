import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, RenderResult } from "../core/messageManager";
import { getTokenInfo, formatPrice, formatChange, formatNumber, getSolPrice } from "../services/priceService";
import { getUserHoldings } from "../services/tradeService";

export async function renderDashboard(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "DASHBOARD_VIEW";

  const solPrice = await getSolPrice();
  const holdings = await getUserHoldings(String(state.telegramId));

  let portfolioValue = state.balance;
  let holdingsText = "";

  if (holdings.length > 0) {
    for (const h of holdings.slice(0, 5)) {
      const info = await getTokenInfo(h.tokenAddress);
      if (!info) continue;
      const value = h.amount * info.price;
      const solValue = value / solPrice;
      const change = ((info.price - h.avgBuyPrice) / h.avgBuyPrice) * 100;
      const changeStr = change >= 0 ? `🟢 +${change.toFixed(1)}%` : `🔴 ${change.toFixed(1)}%`;
      holdingsText += `\n│ <b>${info.symbol}</b>  ${formatPrice(info.price)}  ${changeStr}\n│ Holdings: ${h.amount.toFixed(4)} ≈ ${solValue.toFixed(4)} SOL\n`;
      portfolioValue += solValue;
    }
  } else {
    holdingsText = "\n│ No holdings yet\n";
  }

  const pnlSign = state.pnl >= 0 ? "+" : "";
  const pnlStr = `${pnlSign}${state.pnl.toFixed(4)} SOL`;
  const pnlIcon = state.pnl >= 0 ? "🟢" : "🔴";

  const text =
    `╔════════════════════════╗\n` +
    `║  ⚡ <b>SOLANA TRADING BOT</b>  ║\n` +
    `╚════════════════════════╝\n\n` +
    `👤 <b>Wallet</b>\n` +
    `<code>${state.walletAddress.slice(0, 16)}...${state.walletAddress.slice(-8)}</code>\n\n` +
    `💰 <b>Balance:</b> ${state.balance.toFixed(6)} SOL\n` +
    `📊 <b>Portfolio:</b> ${portfolioValue.toFixed(6)} SOL\n` +
    `${pnlIcon} <b>PnL:</b> ${pnlStr}\n` +
    `💵 <b>SOL Price:</b> ${formatPrice(solPrice)}\n\n` +
    `━━━━━━ 📈 HOLDINGS ━━━━━━${holdingsText}\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `${state.autoRefresh ? "🟢 Auto-refresh ON" : "⚪ Auto-refresh OFF"}`;

  const keyboard = [
    [
      { text: "🔄 Refresh", callback_data: "refresh_dashboard" },
      { text: "📊 Portfolio", callback_data: "view_portfolio" },
    ],
    [
      { text: "🟢 Buy", callback_data: "goto_buy" },
      { text: "🔴 Sell", callback_data: "goto_sell" },
    ],
    [
      { text: "🪙 Tokens", callback_data: "view_tokens" },
      { text: "🎯 Sniper", callback_data: "view_sniper" },
    ],
    [
      { text: "📋 Orders", callback_data: "view_orders" },
      { text: "👁 Watchlist", callback_data: "view_watchlist" },
    ],
    [
      { text: "💳 Deposit Solana", callback_data: "view_deposit" },
      { text: "💸 Withdraw", callback_data: "view_bank" },
    ],
    [
      { text: "⚙️ Trading Setup", callback_data: "view_trading_setup" },
      { text: "📜 History", callback_data: "view_history" },
    ],
    [
      { text: "🔔 Alerts", callback_data: "view_alerts" },
      { text: "⚙️ Settings", callback_data: "view_settings" },
    ],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}
