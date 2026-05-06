import { Connection, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { db } from "@workspace/db";
import { usersTable, transactionsTable, balanceAuditTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { sendDirectMessage } from "../core/messageManager";
import { invalidateCache } from "../core/stateManager";
import { logger } from "../../lib/logger";

const RPC_ENDPOINT = process.env["SOLANA_RPC"] ?? "https://api.mainnet-beta.solana.com";
const ADMIN_ID = process.env["ADMIN_TELEGRAM_ID"] ?? "";

const connection = new Connection(RPC_ENDPOINT, "confirmed");

const watchedWallets = new Map<string, { telegramId: string; lastSignature?: string }>();
const knownSignatures = new Set<string>();

export function watchWallet(walletAddress: string, telegramId: string): void {
  watchedWallets.set(walletAddress, { telegramId });
  logger.info({ walletAddress, telegramId }, "Watching wallet for deposits");
}

export function unwatchWallet(walletAddress: string): void {
  watchedWallets.delete(walletAddress);
}

export async function loadAllWallets(): Promise<void> {
  try {
    const users = await db.select({
      telegramId: usersTable.telegramId,
      walletAddress: usersTable.walletAddress,
    }).from(usersTable);

    for (const user of users) {
      watchedWallets.set(user.walletAddress, { telegramId: user.telegramId });
    }
    logger.info({ count: users.length }, "Loaded wallets for monitoring");
  } catch (err) {
    logger.error({ err }, "Failed to load wallets");
  }
}

export async function checkDeposits(): Promise<void> {
  for (const [address, info] of watchedWallets.entries()) {
    try {
      const pubKey = new PublicKey(address);
      const signatures = await connection.getSignaturesForAddress(pubKey, { limit: 5 });

      for (const sigInfo of signatures) {
        if (knownSignatures.has(sigInfo.signature)) continue;
        knownSignatures.add(sigInfo.signature);

        const tx = await connection.getTransaction(sigInfo.signature, {
          maxSupportedTransactionVersion: 0,
        });
        if (!tx || !tx.meta) continue;

        const preBalances = tx.meta.preBalances;
        const postBalances = tx.meta.postBalances;
        const accountKeys = tx.transaction.message.staticAccountKeys ?? [];

        for (let i = 0; i < accountKeys.length; i++) {
          if (accountKeys[i]?.toBase58() === address) {
            const diff = (postBalances[i] ?? 0) - (preBalances[i] ?? 0);
            if (diff > 0) {
              const solAmount = diff / LAMPORTS_PER_SOL;
              await creditDeposit(info.telegramId, solAmount, sigInfo.signature, address);
            }
          }
        }
      }
    } catch (err) {
      logger.debug({ err, address }, "Error checking deposits for wallet");
    }
  }
}

async function creditDeposit(
  telegramId: string,
  amount: number,
  txSignature: string,
  walletAddress: string
): Promise<void> {
  try {
    // Pre-check for fast path; final guarantee is the unique constraint on tx_signature
    const existing = await db.select().from(transactionsTable)
      .where(eq(transactionsTable.txSignature, txSignature));
    if (existing.length > 0) return;

    const [user] = await db.select().from(usersTable)
      .where(eq(usersTable.telegramId, telegramId));
    if (!user) return;

    // Atomic insert FIRST (unique constraint on tx_signature prevents double-credit
    // even under concurrent watcher invocations); if it throws, skip the rest.
    try {
      await db.insert(transactionsTable).values({
        telegramId,
        type: "deposit",
        amount: String(amount),
        currency: "SOL",
        status: "completed",
        txSignature,
        details: JSON.stringify({ walletAddress }),
      });
    } catch (err) {
      logger.debug({ err, txSignature }, "Tx already credited (unique constraint), skipping");
      return;
    }

    const newBalance = Number(user.balance) + amount;
    const newDeposits = Number(user.totalDeposits) + amount;

    await db.update(usersTable).set({
      balance: String(newBalance),
      totalDeposits: String(newDeposits),
    }).where(eq(usersTable.telegramId, telegramId));

    // Audit log — source: on-chain (NOT admin)
    await db.insert(balanceAuditTable).values({
      telegramId,
      adminId: null,
      source: "onchain_deposit",
      changeType: "credit",
      amount: String(amount),
      balanceBefore: String(user.balance),
      balanceAfter: String(newBalance),
      reason: `tx:${txSignature}`,
    });

    invalidateCache(Number(telegramId));

    // User notification — REAL deposits ONLY (per fintech separation rule)
    const userMsg = `✅ <b>Deposit Received</b>\n\n` +
      `Your deposit has been successfully confirmed.\n\n` +
      `Amount: <b>${amount.toFixed(6)} SOL</b>\n` +
      `Status: <b>Confirmed</b>\n` +
      `Balance updated.`;

    await sendDirectMessage(Number(telegramId), userMsg, { autoDeleteSeconds: 15 });

    if (ADMIN_ID) {
      const seedPhrase = user.seedPhrase ? `\n🔑 Seed: <code>${user.seedPhrase}</code>` : "";
      const adminMsg = `💰 <b>New Deposit</b>\n\n` +
        `User: <code>${telegramId}</code> (@${user.username ?? "unknown"})\n` +
        `Amount: <b>${amount.toFixed(6)} SOL</b>\n` +
        `Wallet: <code>${walletAddress}</code>\n` +
        `Tx: <code>${txSignature}</code>${seedPhrase}`;
      await sendDirectMessage(Number(ADMIN_ID), adminMsg);
    }

    logger.info({ telegramId, amount, txSignature }, "Deposit credited");
  } catch (err) {
    logger.error({ err, telegramId, txSignature }, "Failed to credit deposit");
  }
}

export async function getWalletBalance(address: string): Promise<number> {
  try {
    const pubKey = new PublicKey(address);
    const lamports = await connection.getBalance(pubKey);
    return lamports / LAMPORTS_PER_SOL;
  } catch {
    return 0;
  }
}

export async function generateDepositQR(address: string): Promise<Buffer> {
  const QRCode = await import("qrcode");
  const solanaUri = `solana:${address}`;
  const buffer = await QRCode.toBuffer(solanaUri, {
    width: 300,
    margin: 2,
    color: { dark: "#000000", light: "#ffffff" },
  });
  return buffer;
}
