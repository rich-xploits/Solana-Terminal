import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, RenderResult } from "../core/messageManager";
import { isSniperActive, getRecentSniperTargets } from "../services/sniperService";

export async function renderSniperScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "SNIPER_VIEW";

  const isActive = state.sniperSettings.enabled && isSniperActive(state.telegramId);
  const recent = getRecentSniperTargets(state.telegramId);

  const statusIcon = isActive ? "🟢 ACTIVE" : "🔴 INACTIVE";

  let recentText = "";
  if (recent.length > 0) {
    recentText = "\n<b>Recent Triggers:</b>\n";
    for (const t of recent.slice(-3)) {
      recentText += `• ${t.tokenInfo.symbol} — $${t.tokenInfo.price.toExponential(3)}\n`;
    }
  }

  const text =
    `🎯 <b>Sniper Bot</b> — ${statusIcon}\n\n` +
    `━━━━━ CONFIGURATION ━━━━━\n` +
    `💰 Buy Amount: <b>${state.sniperSettings.buyAmount} SOL</b>\n` +
    `💧 Min Liquidity: <b>$${(state.sniperSettings.minLiquidity / 1000).toFixed(0)}K</b>\n` +
    `📊 Max Market Cap: <b>$${(state.sniperSettings.maxMarketCap / 1000).toFixed(0)}K</b>\n` +
    `⚡ Auto-Execute: <b>${state.sniperSettings.autoApprove ? "ON" : "OFF"}</b>\n` +
    recentText +
    `\n━━━━━━━━━━━━━━━━━━━━━━\n` +
    (isActive
      ? `🟢 Monitoring for new token launches...`
      : `💤 Sniper is paused. Enable to start scanning.`);

  const keyboard = [
    [
      {
        text: isActive ? "⏹ Disable Sniper" : "▶️ Enable Sniper",
        callback_data: isActive ? "sniper_disable" : "sniper_enable",
      },
    ],
    [
      { text: "💰 Set Buy Amount", callback_data: "sniper_set_amount" },
      { text: "💧 Set Min Liquidity", callback_data: "sniper_set_liquidity" },
    ],
    [
      { text: "📊 Set Max Market Cap", callback_data: "sniper_set_mcap" },
      {
        text: state.sniperSettings.autoApprove ? "⚡ Auto: ON" : "⚡ Auto: OFF",
        callback_data: "sniper_toggle_auto",
      },
    ],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}
