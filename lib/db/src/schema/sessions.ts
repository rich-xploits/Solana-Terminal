import { pgTable, text, serial, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const userSessionsTable = pgTable("user_sessions", {
  id: serial("id").primaryKey(),
  telegramId: text("telegram_id").notNull().unique(),
  activeMessageId: text("active_message_id"),
  activeMessageType: text("active_message_type").notNull().default("text"),
  currentView: text("current_view").notNull().default("DASHBOARD_VIEW"),
  selectedToken: text("selected_token"),
  autoRefresh: text("auto_refresh").notNull().default("false"),
  inputState: text("input_state"),
  inputContext: text("input_context"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertSessionSchema = createInsertSchema(userSessionsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertSession = z.infer<typeof insertSessionSchema>;
export type UserSession = typeof userSessionsTable.$inferSelect;
