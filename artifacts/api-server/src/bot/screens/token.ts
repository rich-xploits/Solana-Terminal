import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, RenderResult } from "../core/messageManager";
import { getTokenInfo, formatPrice, formatChange, formatNumber } from "../services/priceService";
import { getUserHoldings } from "../services/tradeService";
import { getSolPrice } from "../services/priceService";

export async function renderTokenView(ctx: Context, state: UserState, tokenAddress: string): Promise<void> {
  state.currentView = "TOKEN_VIEW";
  state.selectedToken = tokenAddress;

  const info = await getTokenInfo(tokenAddress);
  if (!info) {
    await renderScreen(ctx, state, {
      text: "❌ Token not found. Please check the address.",
      keyboard: [[{ text: "⬅ Back", callback_data: "goto_dashboard" }]],
      parseMode: "HTML",
    });
    return;
  }

  const solPrice = await getSolPrice();
  const holdings = await getUserHoldings(String(state.telegramId));
  const myHolding = holdings.find(h => h.tokenAddress === tokenAddress);
  const holdingValue = myHolding ? myHolding.amount * info.price / solPrice : 0;
  const pnl = myHolding
    ? ((info.price - myHolding.avgBuyPrice) / myHolding.avgBuyPrice) * 100
    : 0;

  const changeIcon = info.priceChange24h >= 0 ? "🟢" : "🔴";
  const pnlIcon = pnl >= 0 ? "🟢" : "🔴";

  const isWatchlisted = state.watchlist.includes(tokenAddress);

  const text =
    `╔══════════════════════╗\n` +
    `║  🪙 <b>${info.symbol}</b> — ${info.name}  ║\n` +
    `╚══════════════════════╝\n\n` +
    `💵 <b>Price:</b> ${formatPrice(info.price)}\n` +
    `${changeIcon} <b>24h Change:</b> ${formatChange(info.priceChange24h)}\n` +
    `📊 <b>Market Cap:</b> ${formatNumber(info.marketCap)}\n` +
    `💧 <b>Liquidity:</b> ${formatNumber(info.liquidity)}\n` +
    `📈 <b>Volume 24h:</b> ${formatNumber(info.volume24h)}\n\n` +
    `━━━━━ MY POSITION ━━━━━\n` +
    (myHolding
      ? `💼 <b>Holdings:</b> ${myHolding.amount.toFixed(4)} ${info.symbol}\n` +
        `💰 <b>Value:</b> ${holdingValue.toFixed(6)} SOL\n` +
        `${pnlIcon} <b>PnL:</b> ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}%\n`
      : `💼 No holdings\n`) +
    `\n<code>${tokenAddress}</code>`;

  const keyboard = [
    [
      { text: "💚 Buy 0.1 SOL", callback_data: `buy_${tokenAddress}_0.1` },
      { text: "💚 Buy 0.5 SOL", callback_data: `buy_${tokenAddress}_0.5` },
      { text: "💚 Buy 1 SOL", callback_data: `buy_${tokenAddress}_1` },
    ],
    [
      { text: "🔴 Sell 25%", callback_data: `sell_${tokenAddress}_25` },
      { text: "🔴 Sell 50%", callback_data: `sell_${tokenAddress}_50` },
      { text: "🔴 Sell 100%", callback_data: `sell_${tokenAddress}_100` },
    ],
    [
      { text: "📋 Limit Order", callback_data: `limit_${tokenAddress}` },
      { text: isWatchlisted ? "★ Watchlisted" : "☆ Watchlist", callback_data: `watchlist_toggle_${tokenAddress}` },
    ],
    [
      { text: "🔔 Price Alert", callback_data: `alert_${tokenAddress}` },
      { text: "🔄 Refresh", callback_data: `refresh_token_${tokenAddress}` },
    ],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderTokenSearch(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "TOKEN_SEARCH_VIEW";

  const text =
    `🔍 <b>Token Search</b>\n\n` +
    `Enter a token address or symbol to look up.\n\n` +
    `<b>Popular Tokens:</b>\n` +
    `• <code>So11111111111111111111111111111111111111112</code> — SOL\n` +
    `• <code>EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v</code> — USDC\n` +
    `• <code>DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263</code> — BONK\n\n` +
    `Type the address or symbol below:`;

  const keyboard = [
    [
      { text: "SOL", callback_data: "token_So11111111111111111111111111111111111111112" },
      { text: "USDC", callback_data: "token_EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
      { text: "BONK", callback_data: "token_DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
    ],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}
