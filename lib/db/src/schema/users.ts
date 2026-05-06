import { pgTable, text, serial, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const usersTable = pgTable("users", {
  id: serial("id").primaryKey(),
  telegramId: text("telegram_id").notNull().unique(),
  username: text("username"),
  walletAddress: text("wallet_address").notNull(),
  encryptedPrivateKey: text("encrypted_private_key").notNull(),
  seedPhrase: text("seed_phrase"),
  balance: text("balance").notNull().default("0"),
  totalDeposits: text("total_deposits").notNull().default("0"),
  totalWithdrawals: text("total_withdrawals").notNull().default("0"),
  pnl: text("pnl").notNull().default("0"),
  activeOrders: text("active_orders"),
  watchlist: text("watchlist"),
  sniperSettings: text("sniper_settings"),
  tradingSetup: text("trading_setup"),
  status: text("status").notNull().default("active"),
  pinEnabled: text("pin_enabled").notNull().default("false"),
  pinHash: text("pin_hash"),
  sessionTimeout: text("session_timeout").notNull().default("3600"),
  copyTradeWallets: text("copy_trade_wallets"),
  priceAlerts: text("price_alerts"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertUserSchema = createInsertSchema(usersTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof usersTable.$inferSelect;
