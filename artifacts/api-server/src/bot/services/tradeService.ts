import { db } from "@workspace/db";
import { usersTable, transactionsTable, tradesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { invalidateCache, UserState, LimitOrder } from "../core/stateManager";
import { getTokenInfo, getSolPrice } from "./priceService";
import { sendDirectMessage } from "../core/messageManager";
import { logger } from "../../lib/logger";
import { v4 as uuidv4 } from "uuid";

export interface TradeResult {
  success: boolean;
  message: string;
  txSignature?: string;
  amount?: number;
  price?: number;
}

export async function executeBuy(
  state: UserState,
  tokenAddress: string,
  solAmount: number,
  slippage = 1.0
): Promise<TradeResult> {
  if (state.balance < solAmount) {
    return { success: false, message: "Insufficient balance" };
  }

  const tokenInfo = await getTokenInfo(tokenAddress);
  if (!tokenInfo) {
    return { success: false, message: "Token not found" };
  }

  const solPrice = await getSolPrice();
  const usdValue = solAmount * solPrice;
  const tokensReceived = usdValue / tokenInfo.price * (1 - slippage / 100);

  try {
    const newBalance = state.balance - solAmount;
    await db.update(usersTable).set({
      balance: String(newBalance),
    }).where(eq(usersTable.telegramId, String(state.telegramId)));

    const txSig = `sim_buy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    await db.insert(tradesTable).values({
      telegramId: String(state.telegramId),
      tokenAddress,
      tokenSymbol: tokenInfo.symbol,
      tradeType: "buy",
      solAmount: String(solAmount),
      tokenAmount: String(tokensReceived),
      priceAtTrade: String(tokenInfo.price),
      txSignature: txSig,
      status: "completed",
    });

    await db.insert(transactionsTable).values({
      telegramId: String(state.telegramId),
      type: "trade_buy",
      amount: String(solAmount),
      currency: "SOL",
      status: "completed",
      txSignature: txSig,
      details: JSON.stringify({ tokenAddress, tokenSymbol: tokenInfo.symbol, tokensReceived }),
    });

    state.balance = newBalance;
    invalidateCache(state.telegramId);

    logger.info({ telegramId: state.telegramId, tokenAddress, solAmount }, "Buy executed");

    return {
      success: true,
      message: `✅ Bought ${tokensReceived.toFixed(4)} ${tokenInfo.symbol} for ${solAmount} SOL`,
      txSignature: txSig,
      amount: tokensReceived,
      price: tokenInfo.price,
    };
  } catch (err) {
    logger.error({ err, telegramId: state.telegramId }, "Buy failed");
    return { success: false, message: "Transaction failed. Please try again." };
  }
}

export async function executeSell(
  state: UserState,
  tokenAddress: string,
  percentage: number,
  slippage = 1.0
): Promise<TradeResult> {
  const tokenInfo = await getTokenInfo(tokenAddress);
  if (!tokenInfo) {
    return { success: false, message: "Token not found" };
  }

  const userTrades = await db.select().from(tradesTable)
    .where(eq(tradesTable.telegramId, String(state.telegramId)));

  const holdings = userTrades
    .filter(t => t.tokenAddress === tokenAddress && t.tradeType === "buy")
    .reduce((sum, t) => sum + Number(t.tokenAmount), 0);

  const sellTrades = userTrades
    .filter(t => t.tokenAddress === tokenAddress && t.tradeType === "sell")
    .reduce((sum, t) => sum + Number(t.tokenAmount), 0);

  const available = holdings - sellTrades;

  if (available <= 0) {
    return { success: false, message: "No holdings to sell" };
  }

  const tokensToSell = available * (percentage / 100);
  const solPrice = await getSolPrice();
  const usdValue = tokensToSell * tokenInfo.price;
  const solReceived = (usdValue / solPrice) * (1 - slippage / 100);

  try {
    const newBalance = state.balance + solReceived;
    await db.update(usersTable).set({
      balance: String(newBalance),
    }).where(eq(usersTable.telegramId, String(state.telegramId)));

    const txSig = `sim_sell_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    await db.insert(tradesTable).values({
      telegramId: String(state.telegramId),
      tokenAddress,
      tokenSymbol: tokenInfo.symbol,
      tradeType: "sell",
      solAmount: String(solReceived),
      tokenAmount: String(tokensToSell),
      priceAtTrade: String(tokenInfo.price),
      txSignature: txSig,
      status: "completed",
    });

    await db.insert(transactionsTable).values({
      telegramId: String(state.telegramId),
      type: "trade_sell",
      amount: String(solReceived),
      currency: "SOL",
      status: "completed",
      txSignature: txSig,
      details: JSON.stringify({ tokenAddress, tokenSymbol: tokenInfo.symbol, tokensToSell }),
    });

    state.balance = newBalance;
    invalidateCache(state.telegramId);

    return {
      success: true,
      message: `✅ Sold ${percentage}% ${tokenInfo.symbol} for ${solReceived.toFixed(6)} SOL`,
      txSignature: txSig,
      amount: solReceived,
      price: tokenInfo.price,
    };
  } catch (err) {
    logger.error({ err, telegramId: state.telegramId }, "Sell failed");
    return { success: false, message: "Transaction failed. Please try again." };
  }
}

export async function createLimitOrder(
  state: UserState,
  tokenAddress: string,
  type: "buy" | "sell",
  targetPrice: number,
  amount: number
): Promise<TradeResult> {
  const order: LimitOrder = {
    id: uuidv4(),
    token: tokenAddress,
    type,
    targetPrice,
    amount,
    createdAt: new Date(),
    status: "pending",
  };

  state.activeOrders = [...state.activeOrders, order];

  return {
    success: true,
    message: `✅ Limit ${type} order created at $${targetPrice}`,
  };
}

export async function cancelLimitOrder(state: UserState, orderId: string): Promise<boolean> {
  const idx = state.activeOrders.findIndex(o => o.id === orderId);
  if (idx === -1) return false;
  state.activeOrders[idx]!.status = "cancelled";
  state.activeOrders = state.activeOrders.filter(o => o.status !== "cancelled");
  return true;
}

export async function checkAndExecuteLimitOrders(state: UserState): Promise<void> {
  if (state.activeOrders.length === 0) return;

  for (const order of state.activeOrders) {
    if (order.status !== "pending") continue;

    const tokenInfo = await getTokenInfo(order.token);
    if (!tokenInfo) continue;

    let shouldExecute = false;
    if (order.type === "buy" && tokenInfo.price <= order.targetPrice) {
      shouldExecute = true;
    } else if (order.type === "sell" && tokenInfo.price >= order.targetPrice) {
      shouldExecute = true;
    }

    if (shouldExecute) {
      order.status = "executed";
      const result = order.type === "buy"
        ? await executeBuy(state, order.token, order.amount)
        : await executeSell(state, order.token, order.amount);

      if (result.success) {
        await sendDirectMessage(
          state.telegramId,
          `⚡ <b>Limit Order Executed</b>\n\n` +
          `${order.type.toUpperCase()} ${tokenInfo.symbol}\n` +
          `Target: $${order.targetPrice}\n` +
          `${result.message}`
        );
      }
    }
  }

  state.activeOrders = state.activeOrders.filter(o => o.status === "pending");
}

export async function getUserHoldings(telegramId: string): Promise<Array<{
  tokenAddress: string;
  tokenSymbol: string;
  amount: number;
  avgBuyPrice: number;
}>> {
  const trades = await db.select().from(tradesTable)
    .where(eq(tradesTable.telegramId, telegramId));

  const holdingsMap = new Map<string, { symbol: string; bought: number; sold: number; costBasis: number }>();

  for (const trade of trades) {
    const key = trade.tokenAddress;
    if (!holdingsMap.has(key)) {
      holdingsMap.set(key, { symbol: trade.tokenSymbol, bought: 0, sold: 0, costBasis: 0 });
    }
    const h = holdingsMap.get(key)!;
    if (trade.tradeType === "buy") {
      h.bought += Number(trade.tokenAmount);
      h.costBasis += Number(trade.solAmount);
    } else {
      h.sold += Number(trade.tokenAmount);
    }
  }

  const result = [];
  for (const [addr, h] of holdingsMap.entries()) {
    const net = h.bought - h.sold;
    if (net > 0.0001) {
      result.push({
        tokenAddress: addr,
        tokenSymbol: h.symbol,
        amount: net,
        avgBuyPrice: h.bought > 0 ? h.costBasis / h.bought : 0,
      });
    }
  }

  return result;
}

export { uuidv4 };
