import { Context } from "telegraf";
import { UserState } from "../core/stateManager";
import { renderScreen, RenderResult } from "../core/messageManager";
import { getTokenInfo, formatPrice } from "../services/priceService";

export async function renderBuyScreen(ctx: Context, state: UserState, tokenAddress?: string): Promise<void> {
  state.currentView = "BUY_VIEW";

  const token = tokenAddress ?? state.selectedToken;

  if (!token) {
    await renderScreen(ctx, state, {
      text: `🟢 <b>Quick Buy</b>\n\nSelect a token first or enter a contract address:`,
      keyboard: [
        [
          { text: "SOL", callback_data: "buy_token_So11111111111111111111111111111111111111112" },
          { text: "BONK", callback_data: "buy_token_DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
        ],
        [{ text: "📝 Enter Address", callback_data: "input_token_address" }],
        [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
      ],
      parseMode: "HTML",
    });
    return;
  }

  const info = await getTokenInfo(token);
  const tokenDisplay = info ? `${info.symbol} — ${formatPrice(info.price)}` : token.slice(0, 12) + "...";

  const text =
    `🟢 <b>Buy ${info?.symbol ?? "Token"}</b>\n\n` +
    `📍 Token: ${tokenDisplay}\n` +
    `💰 Balance: ${state.balance.toFixed(6)} SOL\n\n` +
    `Select buy amount:`;

  const keyboard = [
    [
      { text: "0.05 SOL", callback_data: `buy_${token}_0.05` },
      { text: "0.1 SOL", callback_data: `buy_${token}_0.1` },
      { text: "0.25 SOL", callback_data: `buy_${token}_0.25` },
    ],
    [
      { text: "0.5 SOL", callback_data: `buy_${token}_0.5` },
      { text: "1 SOL", callback_data: `buy_${token}_1` },
      { text: "2 SOL", callback_data: `buy_${token}_2` },
    ],
    [{ text: "✏️ Custom Amount", callback_data: `buy_custom_${token}` }],
    [{ text: "⬅ Back", callback_data: token ? `token_${token}` : "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderSellScreen(ctx: Context, state: UserState, tokenAddress?: string): Promise<void> {
  state.currentView = "SELL_VIEW";

  const token = tokenAddress ?? state.selectedToken;

  if (!token) {
    await renderScreen(ctx, state, {
      text: `🔴 <b>Quick Sell</b>\n\nSelect a token to sell:`,
      keyboard: [
        [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
      ],
      parseMode: "HTML",
    });
    return;
  }

  const info = await getTokenInfo(token);
  const tokenDisplay = info ? `${info.symbol} — ${formatPrice(info.price)}` : token.slice(0, 12) + "...";

  const text =
    `🔴 <b>Sell ${info?.symbol ?? "Token"}</b>\n\n` +
    `📍 Token: ${tokenDisplay}\n` +
    `💰 Balance: ${state.balance.toFixed(6)} SOL\n\n` +
    `Select sell percentage:`;

  const keyboard = [
    [
      { text: "10%", callback_data: `sell_${token}_10` },
      { text: "25%", callback_data: `sell_${token}_25` },
      { text: "50%", callback_data: `sell_${token}_50` },
    ],
    [
      { text: "75%", callback_data: `sell_${token}_75` },
      { text: "100%", callback_data: `sell_${token}_100` },
    ],
    [{ text: "⬅ Back", callback_data: token ? `token_${token}` : "goto_dashboard" }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderLimitOrderScreen(ctx: Context, state: UserState, tokenAddress: string): Promise<void> {
  state.currentView = "LIMIT_ORDER_VIEW";
  state.selectedToken = tokenAddress;

  const info = await getTokenInfo(tokenAddress);
  const price = info?.price ?? 0;

  const text =
    `📋 <b>Limit Order</b>\n\n` +
    `Token: <b>${info?.symbol ?? "Unknown"}</b>\n` +
    `Current Price: ${formatPrice(price)}\n\n` +
    `<b>Active Orders:</b> ${state.activeOrders.filter(o => o.token === tokenAddress).length}\n\n` +
    `Set a price target to auto-execute your trade:`;

  const keyboard = [
    [
      { text: "📥 Buy Limit", callback_data: `set_limit_buy_${tokenAddress}` },
      { text: "📤 Sell Limit", callback_data: `set_limit_sell_${tokenAddress}` },
    ],
    [{ text: "📋 View Orders", callback_data: "view_orders" }],
    [{ text: "⬅ Back", callback_data: `token_${tokenAddress}` }],
  ];

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}

export async function renderOrdersScreen(ctx: Context, state: UserState): Promise<void> {
  state.currentView = "ORDERS_VIEW";

  const pending = state.activeOrders.filter(o => o.status === "pending");

  let ordersText = "";
  if (pending.length === 0) {
    ordersText = "\n📭 No active orders\n";
  } else {
    for (const order of pending) {
      ordersText += `\n• ${order.type.toUpperCase()} ${order.token.slice(0, 8)}... @ $${order.targetPrice}\n  Amount: ${order.amount} SOL  [${order.status}]\n`;
    }
  }

  const text =
    `📋 <b>Limit Orders</b>\n` +
    `━━━━━━━━━━━━━━━━\n` +
    ordersText +
    `\nTotal active: ${pending.length}`;

  const keyboard = [
    pending.length > 0 ? [{ text: "❌ Cancel All", callback_data: "cancel_all_orders" }] : [],
    [{ text: "⬅ Back", callback_data: "goto_dashboard" }],
  ].filter(row => row.length > 0);

  const result: RenderResult = { text, keyboard, parseMode: "HTML" };
  await renderScreen(ctx, state, result);
}
