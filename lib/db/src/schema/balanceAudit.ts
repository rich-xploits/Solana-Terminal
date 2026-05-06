import { pgTable, text, serial, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const balanceAuditTable = pgTable("balance_audit", {
  id: serial("id").primaryKey(),
  telegramId: text("telegram_id").notNull(),
  adminId: text("admin_id"),
  source: text("source").notNull(),
  changeType: text("change_type").notNull(),
  amount: text("amount").notNull(),
  balanceBefore: text("balance_before").notNull(),
  balanceAfter: text("balance_after").notNull(),
  reason: text("reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertBalanceAuditSchema = createInsertSchema(balanceAuditTable).omit({ id: true, createdAt: true });
export type InsertBalanceAudit = z.infer<typeof insertBalanceAuditSchema>;
export type BalanceAudit = typeof balanceAuditTable.$inferSelect;
