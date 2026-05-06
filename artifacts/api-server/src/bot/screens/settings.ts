import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, RenderResult } from "../core/messageManager";
import { SUBSCRIPTION_PLANS } from "../services/subscriptionService";

export async function renderSettingsScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "SETTINGS_VIEW";

  const text =
    `⚙️ <b>Settings</b>\n\n` +
    `━━━━━━ ACCOUNT ━━━━━━\n` +
    `👤 User: @${state.username ?? "unknown"}\n` +
    `🔐 PIN: ${state.pinEnabled ? "✅ Enabled" : "❌ Disabled"}\n` +
    `⏱ Session Timeout: ${state.sessionTimeout / 60} min\n\n` +
    `━━━━━ TRADING ━━━━━━\n` +
    `🔄 Auto-Refresh: ${state.autoRefresh ? "✅ ON" : "❌ OFF"}\n` +
    `📋 Copy Trading: ${state.copyTradeWallets.length} wallet(s)\n\n` +
    `━━━━━ WALLET ━━━━━━━\n` +
    `<code>${state.walletAddress}</code>`;

  const keyboard = [
    [
      {
        text: state.autoRefresh ? "🔄 Auto-Refresh: ON" : "🔄 Auto-Refresh: OFF",
        callback_data: "toggle_autorefresh",
      },
    ],
    [
      {
        text: state.pinEnabled ? "🔐 Disable PIN" : "🔐 Enable PIN",
        callback_data: "toggle_pin",
      },
    ],
    [
      { text: "💼 Copy Trading", callback_data: "view_copy_trading" },
      { text: "🔔 Alerts", callback_data: "view_alerts" },
    ],
    [{ text: "🔑 Export Wallet", callback_data: "export_wallet" }],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderWatchlistScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "WATCHLIST_VIEW";

  let watchText = "";
  if (state.watchlist.length === 0) {
    watchText = "\n📭 No tokens in watchlist.\nVisit a token and tap ☆ Watchlist to add.\n";
  } else {
    for (const addr of state.watchlist) {
      watchText += `\n• <code>${addr.slice(0, 16)}...${addr.slice(-8)}</code>`;
    }
  }

  const text =
    `👁 <b>Watchlist</b>\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    watchText;

  const tokenButtons = state.watchlist.slice(0, 6).map(addr => ({
    text: `${addr.slice(0, 6)}...`,
    callback_data: `token_${addr}`,
  }));

  const rows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < tokenButtons.length; i += 2) {
    rows.push(tokenButtons.slice(i, i + 2));
  }

  const keyboard = [
    ...rows,
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderAlertsScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "ALERTS_VIEW";

  let alertsText = "";
  if (state.priceAlerts.length === 0) {
    alertsText = "\n📭 No active alerts.\n";
  } else {
    for (const alert of state.priceAlerts) {
      const icon = alert.direction === "above" ? "🔼" : "🔽";
      alertsText += `\n${icon} ${alert.token.slice(0, 8)}... ${alert.direction} $${alert.targetPrice}\n`;
    }
  }

  const text =
    `🔔 <b>Price Alerts</b>\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    alertsText +
    `\nTotal: ${state.priceAlerts.length} alert(s)`;

  const keyboard = [
    [{ text: "➕ Add Alert", callback_data: "add_alert" }],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderCopyTradingScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "COPY_TRADING_VIEW";

  let walletsText = "";
  if (state.copyTradeWallets.length === 0) {
    walletsText = "\n📭 No wallets being tracked.\n";
  } else {
    for (const addr of state.copyTradeWallets) {
      walletsText += `\n• <code>${addr.slice(0, 16)}...${addr.slice(-8)}</code>`;
    }
  }

  const text =
    `📋 <b>Copy Trading</b>\n\n` +
    `Mirror trades from any Solana wallet automatically.\n\n` +
    `<b>Tracked Wallets:</b>${walletsText}\n\n` +
    `Type a wallet address to start tracking:`;

  const keyboard = [
    [{ text: "➕ Add Wallet", callback_data: "add_copy_wallet" }],
    state.copyTradeWallets.length > 0 ? [{ text: "🗑 Remove All", callback_data: "remove_copy_wallets" }] : [],
    [{ text: "⬅ Back", callback_data: "view_settings" }],
  ].filter(row => row.length > 0);

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderTradingSetupScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "TRADING_SETUP_VIEW";

  const setupStatus = state.tradingSetup
    ? state.tradingSetup.status === "approved"
      ? "✅ Active"
      : state.tradingSetup.status === "rejected"
        ? "❌ Declined"
        : "⏳ Processing..."
    : "Not configured";

  const text =
    `⚙️ <b>Trading Setup</b>\n\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `Status: <b>${setupStatus}</b>\n\n` +
    (state.tradingSetup
      ? `Amount: ${state.tradingSetup.amount} SOL\n` +
        `Submitted: ${new Date(state.tradingSetup.submittedAt).toLocaleDateString()}\n\n`
      : "") +
    `Configure your automated trading parameters.\n\n` +
    `<b>Step 1:</b> Select a subscription duration\n` +
    `<b>Step 2:</b> Complete payment\n` +
    `<b>Step 3:</b> Enter setup amount\n` +
    `<b>Step 4:</b> Configuration activates automatically`;

  const keyboard = [
    [{ text: "🚀 Configure Setup", callback_data: "configure_trading_setup" }],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderTradingSetupDuration(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "TRADING_SETUP_DURATION_VIEW";

  const solPrice = await import("../services/priceService").then(m => m.getSolPrice());

  let plansText = "";
  for (const plan of SUBSCRIPTION_PLANS) {
    const sol = (plan.priceUsd / solPrice).toFixed(4);
    plansText += `\n• <b>${plan.label}</b> — $${plan.priceUsd} (~${sol} SOL)`;
  }

  const text =
    `⏱ <b>Select Trading Duration</b>\n\n` +
    `This determines how long your trading configuration will remain active.\n\n` +
    `━━━━━━ PLANS ━━━━━━` +
    plansText;

  const keyboard = [
    SUBSCRIPTION_PLANS.slice(0, 3).map(p => ({
      text: `${p.label} · $${p.priceUsd}`,
      callback_data: `setup_dur_${p.id}`,
    })),
    SUBSCRIPTION_PLANS.slice(3).map(p => ({
      text: `${p.label} · $${p.priceUsd}`,
      callback_data: `setup_dur_${p.id}`,
    })),
    [{ text: "🔙 Back to Dashboard", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderPortfolioScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "PORTFOLIO_VIEW";

  const pnlIcon = state.pnl >= 0 ? "🟢" : "🔴";
  const pnlSign = state.pnl >= 0 ? "+" : "";

  const text =
    `📊 <b>Portfolio Analytics</b>\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `💰 Balance: <b>${state.balance.toFixed(6)} SOL</b>\n` +
    `${pnlIcon} Total PnL: <b>${pnlSign}${state.pnl.toFixed(4)} SOL</b>\n` +
    `📥 Total Deposited: ${state.totalDeposits.toFixed(4)} SOL\n` +
    `📤 Total Withdrawn: ${state.totalWithdrawals.toFixed(4)} SOL\n\n` +
    `━━━━━ PERFORMANCE ━━━━━\n` +
    `📈 ROI: ${state.totalDeposits > 0 ? ((state.pnl / state.totalDeposits) * 100).toFixed(2) : "0.00"}%\n` +
    `━━━━━━━━━━━━━━━━━━━━`;

  const keyboard = [
    [{ text: "📜 Trade History", callback_data: "view_history" }],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderHistoryScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "HISTORY_VIEW";

  const text =
    `📜 <b>Trade History</b>\n\n` +
    `ℹ️ Full history available in Transaction History.\n\n` +
    `${state.pnl >= 0 ? "🟢" : "🔴"} Net PnL: <b>${state.pnl >= 0 ? "+" : ""}${state.pnl.toFixed(4)} SOL</b>`;

  const keyboard = [
    [{ text: "📜 All Transactions", callback_data: "view_tx_history" }],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}
