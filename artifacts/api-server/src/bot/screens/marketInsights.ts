import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen } from "../core/messageManager";
import {
  getTrendingTokens, getNewTokens, getBoostedTokens, formatDexToken, DexToken,
} from "../services/marketInsightsService";

export async function renderMarketInsightsMenu(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "MARKET_INSIGHTS_VIEW";

  const text =
    `🔥 <b>Market Insights</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `Real-time Solana token data powered by Dexscreener.\n\n` +
    `Select a category:`;

  const keyboard = [
    [{ text: "🚀 Newly Launched", callback_data: "insights_new" }],
    [{ text: "⚡ Boosted Tokens", callback_data: "insights_boosted" }],
    [{ text: "🔥 Trending Now", callback_data: "insights_trending" }],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ];

  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
}

export async function renderNewTokens(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "MARKET_NEW_VIEW";

  await renderScreen(ctx, state, {
    text: `🚀 <b>Newly Launched</b>\n\n⏳ Fetching latest launches...`,
    keyboard: [],
    parseMode: "HTML",
  });

  const tokens = await getNewTokens();
  await renderTokenList(ctx, state, "🚀 Newly Launched", tokens, "insights_new");
}

export async function renderBoostedTokens(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "MARKET_BOOSTED_VIEW";

  await renderScreen(ctx, state, {
    text: `⚡ <b>Boosted Tokens</b>\n\n⏳ Fetching boosted tokens...`,
    keyboard: [],
    parseMode: "HTML",
  });

  const tokens = await getBoostedTokens();
  await renderTokenList(ctx, state, "⚡ Boosted Tokens", tokens, "insights_boosted");
}

export async function renderTrendingTokens(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "MARKET_TRENDING_VIEW";

  await renderScreen(ctx, state, {
    text: `🔥 <b>Trending Now</b>\n\n⏳ Fetching trending tokens...`,
    keyboard: [],
    parseMode: "HTML",
  });

  const tokens = await getTrendingTokens();
  await renderTokenList(ctx, state, "🔥 Trending Now", tokens, "insights_trending");
}

async function renderTokenList(
  ctx: Context,
  state: UserState,
  title: string,
  tokens: DexToken[],
  backAction: string,
): Promise<void> {
  if (tokens.length === 0) {
    await renderScreen(ctx, state, {
      text: `${title}\n\n📭 No tokens found right now. Try again shortly.`,
      keyboard: [
        [{ text: "🔄 Refresh", callback_data: backAction }],
        [{ text: "⬅ Back", callback_data: "view_market_insights" }],
      ],
      parseMode: "HTML",
    });
    return;
  }

  const lines = tokens.map((t, i) => formatDexToken(t, i + 1)).join("\n\n");

  const text =
    `${title}\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    lines +
    `\n\n<i>Data via Dexscreener · updates every 30s</i>`;

  const chartButtons = tokens.map(t => ({
    text: `📊 ${t.symbol}`,
    url: t.dexUrl,
  }));

  const chartRows: { text: string; url: string }[][] = [];
  for (let i = 0; i < chartButtons.length; i += 2) {
    chartRows.push(chartButtons.slice(i, i + 2));
  }

  const keyboard = [
    ...chartRows,
    [{ text: "🔄 Refresh", callback_data: backAction }],
    [{ text: "⬅ Back", callback_data: "view_market_insights" }],
  ];

  await renderScreen(ctx, state, { text, keyboard, parseMode: "HTML" });
}
