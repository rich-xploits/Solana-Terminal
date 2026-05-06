import * as bip39 from "bip39";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import * as crypto from "crypto";
import { logger } from "../../lib/logger";

const ENCRYPTION_KEY = process.env["SESSION_SECRET"] ?? "default-secret-key-32-chars-long!!";

function getKey(): Buffer {
  return crypto.createHash("sha256").update(ENCRYPTION_KEY).digest();
}

export function encryptPrivateKey(privateKeyBase58: string): string {
  const iv = crypto.randomBytes(16);
  const key = getKey();
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  let encrypted = cipher.update(privateKeyBase58, "utf8", "hex");
  encrypted += cipher.final("hex");
  return iv.toString("hex") + ":" + encrypted;
}

export function decryptPrivateKey(encrypted: string): string {
  const [ivHex, encryptedData] = encrypted.split(":");
  const iv = Buffer.from(ivHex, "hex");
  const key = getKey();
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  let decrypted = decipher.update(encryptedData, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

export interface GeneratedWallet {
  address: string;
  encryptedPrivateKey: string;
  seedPhrase: string;
}

export async function generateSolanaWallet(): Promise<GeneratedWallet> {
  const mnemonic = bip39.generateMnemonic(128);
  const seed = await bip39.mnemonicToSeed(mnemonic);
  const keypair = Keypair.fromSeed(seed.slice(0, 32));
  const privateKeyBase58 = bs58.encode(keypair.secretKey);
  const encryptedPrivateKey = encryptPrivateKey(privateKeyBase58);

  logger.info({ address: keypair.publicKey.toBase58() }, "Generated new Solana wallet");

  return {
    address: keypair.publicKey.toBase58(),
    encryptedPrivateKey,
    seedPhrase: mnemonic,
  };
}

export function getKeypairFromEncrypted(encryptedPrivateKey: string): Keypair {
  const privateKeyBase58 = decryptPrivateKey(encryptedPrivateKey);
  const secretKey = bs58.decode(privateKeyBase58);
  return Keypair.fromSecretKey(secretKey);
}

export function hashPin(pin: string): string {
  return crypto.createHash("sha256").update(pin + ENCRYPTION_KEY).digest("hex");
}

export function verifyPin(pin: string, hash: string): boolean {
  return hashPin(pin) === hash;
}
