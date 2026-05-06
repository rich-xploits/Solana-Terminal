import { db } from "@workspace/db";
import { subscriptionsTable } from "@workspace/db";
import { eq, and, desc } from "drizzle-orm";
import { getSolPrice } from "./priceService";
import { logger } from "../../lib/logger";

export const PAYMENT_WALLET = "2PpQEjFkmdq4e8iTLLfBtAxFtqJAMyKhoEa4eoWFTHRx";

export interface SubscriptionPlan {
  id: string;
  label: string;
  durationDays: number;
  priceUsd: number;
}

export const SUBSCRIPTION_PLANS: SubscriptionPlan[] = [
  { id: "7d",  label: "7 Days",   durationDays: 7,   priceUsd: 50  },
  { id: "14d", label: "14 Days",  durationDays: 14,  priceUsd: 100 },
  { id: "1m",  label: "1 Month",  durationDays: 30,  priceUsd: 150 },
  { id: "3m",  label: "3 Months", durationDays: 90,  priceUsd: 399 },
  { id: "1y",  label: "1 Year",   durationDays: 365, priceUsd: 799 },
];

export async function getPlanSolAmount(priceUsd: number): Promise<number> {
  const solPrice = await getSolPrice();
  return priceUsd / solPrice;
}

export async function hasActiveSubscription(telegramId: string): Promise<boolean> {
  const sub = await getActiveSubscription(telegramId);
  return sub !== null;
}

export async function getActiveSubscription(telegramId: string) {
  try {
    const subs = await db.select().from(subscriptionsTable)
      .where(and(
        eq(subscriptionsTable.telegramId, telegramId),
        eq(subscriptionsTable.status, "active"),
      ))
      .orderBy(desc(subscriptionsTable.expiresAt));

    const now = new Date();
    for (const sub of subs) {
      if (sub.expiresAt && new Date(sub.expiresAt) > now) {
        return sub;
      }
    }
    return null;
  } catch (err) {
    logger.error({ err, telegramId }, "Failed to check subscription");
    return null;
  }
}

export async function createPendingSubscription(
  telegramId: string,
  plan: SubscriptionPlan,
  solAmount: number,
  context?: string,
): Promise<number> {
  const [row] = await db.insert(subscriptionsTable).values({
    telegramId,
    plan: plan.id,
    durationDays: String(plan.durationDays),
    priceUsd: String(plan.priceUsd),
    solAmount: String(solAmount.toFixed(6)),
    status: "pending_payment",
    context: context ?? null,
  }).returning({ id: subscriptionsTable.id });
  return row!.id;
}

export async function activateSubscription(subscriptionId: number): Promise<void> {
  const [sub] = await db.select().from(subscriptionsTable)
    .where(eq(subscriptionsTable.id, subscriptionId));
  if (!sub) return;

  const now = new Date();
  const expiresAt = new Date(now.getTime() + Number(sub.durationDays) * 24 * 60 * 60 * 1000);

  await db.update(subscriptionsTable).set({
    status: "active",
    startsAt: now,
    expiresAt,
  }).where(eq(subscriptionsTable.id, subscriptionId));
}

export async function getPendingSubscriptions(): Promise<typeof subscriptionsTable.$inferSelect[]> {
  return db.select().from(subscriptionsTable)
    .where(eq(subscriptionsTable.status, "pending_verification"));
}

export async function markPendingVerification(subscriptionId: number): Promise<void> {
  await db.update(subscriptionsTable).set({ status: "pending_verification" })
    .where(eq(subscriptionsTable.id, subscriptionId));
}

export function formatExpiry(expiresAt: Date): string {
  return expiresAt.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}
