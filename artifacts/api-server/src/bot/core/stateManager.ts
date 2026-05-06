import { db } from "@workspace/db";
import { usersTable, userSessionsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "../../lib/logger";

export interface UserState {
  telegramId: number;
  username?: string;
  walletAddress: string;
  encryptedPrivateKey: string;
  seedPhrase?: string;
  balance: number;
  totalDeposits: number;
  totalWithdrawals: number;
  pnl: number;
  activeOrders: LimitOrder[];
  watchlist: string[];
  sniperSettings: SniperSettings;
  tradingSetup?: TradingSetup;
  status: "active" | "banned";
  activeMessageId?: number;
  activeMessageType?: "text" | "photo";
  currentView: string;
  selectedToken?: string;
  autoRefresh: boolean;
  pinEnabled: boolean;
  pinHash?: string;
  sessionTimeout: number;
  copyTradeWallets: string[];
  priceAlerts: PriceAlert[];
}

export interface LimitOrder {
  id: string;
  token: string;
  type: "buy" | "sell";
  targetPrice: number;
  amount: number;
  createdAt: Date;
  status: "pending" | "executed" | "cancelled";
}

export interface SniperSettings {
  enabled: boolean;
  buyAmount: number;
  minLiquidity: number;
  maxMarketCap: number;
  autoApprove: boolean;
}

export interface TradingSetup {
  amount: number;
  configFile?: string;
  status: "pending" | "approved" | "rejected";
  submittedAt: Date;
}

export interface PriceAlert {
  id: string;
  token: string;
  targetPrice: number;
  direction: "above" | "below";
  triggered: boolean;
}

const stateCache = new Map<number, UserState>();

export async function getUserState(telegramId: number): Promise<UserState | null> {
  if (stateCache.has(telegramId)) {
    return stateCache.get(telegramId)!;
  }

  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.telegramId, String(telegramId)));
    if (!user) return null;

    const [session] = await db.select().from(userSessionsTable).where(eq(userSessionsTable.telegramId, String(telegramId)));

    const state: UserState = {
      telegramId,
      username: user.username ?? undefined,
      walletAddress: user.walletAddress,
      encryptedPrivateKey: user.encryptedPrivateKey,
      balance: Number(user.balance),
      totalDeposits: Number(user.totalDeposits),
      totalWithdrawals: Number(user.totalWithdrawals),
      pnl: Number(user.pnl),
      activeOrders: user.activeOrders ? JSON.parse(user.activeOrders) : [],
      watchlist: user.watchlist ? JSON.parse(user.watchlist) : [],
      sniperSettings: user.sniperSettings ? JSON.parse(user.sniperSettings) : {
        enabled: false,
        buyAmount: 0.1,
        minLiquidity: 5000,
        maxMarketCap: 1000000,
        autoApprove: false,
      },
      tradingSetup: user.tradingSetup ? JSON.parse(user.tradingSetup) : undefined,
      status: user.status as "active" | "banned",
      activeMessageId: session?.activeMessageId ? Number(session.activeMessageId) : undefined,
      activeMessageType: (session?.activeMessageType as "text" | "photo") ?? "text",
      currentView: session?.currentView ?? "DASHBOARD_VIEW",
      selectedToken: session?.selectedToken ?? undefined,
      autoRefresh: session?.autoRefresh === "true",
      pinEnabled: user.pinEnabled === "true",
      pinHash: user.pinHash ?? undefined,
      sessionTimeout: Number(user.sessionTimeout ?? 3600),
      copyTradeWallets: user.copyTradeWallets ? JSON.parse(user.copyTradeWallets) : [],
      priceAlerts: user.priceAlerts ? JSON.parse(user.priceAlerts) : [],
    };

    stateCache.set(telegramId, state);
    return state;
  } catch (err) {
    logger.error({ err, telegramId }, "Failed to get user state");
    return null;
  }
}

export async function saveUserState(state: UserState): Promise<void> {
  stateCache.set(state.telegramId, state);

  try {
    await db.update(usersTable).set({
      username: state.username,
      balance: String(state.balance),
      totalDeposits: String(state.totalDeposits),
      totalWithdrawals: String(state.totalWithdrawals),
      pnl: String(state.pnl),
      activeOrders: JSON.stringify(state.activeOrders),
      watchlist: JSON.stringify(state.watchlist),
      sniperSettings: JSON.stringify(state.sniperSettings),
      tradingSetup: state.tradingSetup ? JSON.stringify(state.tradingSetup) : null,
      status: state.status,
      pinEnabled: state.pinEnabled ? "true" : "false",
      pinHash: state.pinHash,
      sessionTimeout: String(state.sessionTimeout),
      copyTradeWallets: JSON.stringify(state.copyTradeWallets),
      priceAlerts: JSON.stringify(state.priceAlerts),
    }).where(eq(usersTable.telegramId, String(state.telegramId)));

    await db.insert(userSessionsTable).values({
      telegramId: String(state.telegramId),
      activeMessageId: state.activeMessageId ? String(state.activeMessageId) : null,
      activeMessageType: state.activeMessageType ?? "text",
      currentView: state.currentView,
      selectedToken: state.selectedToken ?? null,
      autoRefresh: state.autoRefresh ? "true" : "false",
    }).onConflictDoUpdate({
      target: userSessionsTable.telegramId,
      set: {
        activeMessageId: state.activeMessageId ? String(state.activeMessageId) : null,
        activeMessageType: state.activeMessageType ?? "text",
        currentView: state.currentView,
        selectedToken: state.selectedToken ?? null,
        autoRefresh: state.autoRefresh ? "true" : "false",
        updatedAt: new Date(),
      },
    });
  } catch (err) {
    logger.error({ err, telegramId: state.telegramId }, "Failed to save user state");
  }
}

export function invalidateCache(telegramId: number): void {
  stateCache.delete(telegramId);
}

export async function getAllUsers(): Promise<string[]> {
  const users = await db.select({ telegramId: usersTable.telegramId }).from(usersTable);
  return users.map(u => u.telegramId);
}
