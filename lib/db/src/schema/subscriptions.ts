import { pgTable, text, serial, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const subscriptionsTable = pgTable("subscriptions", {
  id: serial("id").primaryKey(),
  telegramId: text("telegram_id").notNull(),
  plan: text("plan").notNull(),
  durationDays: text("duration_days").notNull(),
  priceUsd: text("price_usd").notNull(),
  solAmount: text("sol_amount").notNull(),
  status: text("status").notNull().default("pending"),
  paymentTxSignature: text("payment_tx_signature"),
  context: text("context"),
  startsAt: timestamp("starts_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertSubscriptionSchema = createInsertSchema(subscriptionsTable).omit({ id: true, createdAt: true });
export type InsertSubscription = z.infer<typeof insertSubscriptionSchema>;
export type Subscription = typeof subscriptionsTable.$inferSelect;
