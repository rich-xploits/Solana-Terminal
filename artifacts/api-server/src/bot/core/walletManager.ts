import * as bip39 from "bip39";
import { derivePath } from "ed25519-hd-key";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import * as crypto from "crypto";
import { logger } from "../../lib/logger";

// ─── Encryption ────────────────────────────────────────────────────────────────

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
  const iv = Buffer.from(ivHex!, "hex");
  const key = getKey();
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  let decrypted = decipher.update(encryptedData!, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

// ─── Wallet Generation ─────────────────────────────────────────────────────────
//
// Derivation path: m/44'/501'/0'/0'  (Phantom / Solflare standard)
// Secret key stored = full 64-byte keypair encoded as Base58
// Users can import into Phantom via: "Import Wallet" → "Private Key" → paste Base58 key

export interface GeneratedWallet {
  address: string;
  encryptedPrivateKey: string;
  privateKeyBase58: string;   // shown ONCE at creation, never stored in plaintext
  seedPhrase: string;
}

export async function generateSolanaWallet(): Promise<GeneratedWallet> {
  // 1. BIP39 mnemonic → 64-byte seed
  const mnemonic = bip39.generateMnemonic(128);
  const seed = await bip39.mnemonicToSeed(mnemonic);

  // 2. BIP44 derivation at m/44'/501'/0'/0' — same path Phantom uses
  const { key: derivedKey } = derivePath("m/44'/501'/0'/0'", seed.toString("hex"));

  // 3. Build Solana keypair from the 32-byte derived seed
  const keypair = Keypair.fromSeed(derivedKey);

  // 4. Encode the FULL 64-byte secret key as Base58 (what Phantom imports)
  const privateKeyBase58 = bs58.encode(keypair.secretKey);

  // 5. Self-check: reconstruct from stored key and confirm address matches
  const reconstructed = Keypair.fromSecretKey(bs58.decode(privateKeyBase58));
  if (reconstructed.publicKey.toBase58() !== keypair.publicKey.toBase58()) {
    throw new Error("Wallet mismatch detected — keypair reconstruction failed");
  }

  // 6. Encrypt for storage
  const encryptedPrivateKey = encryptPrivateKey(privateKeyBase58);

  logger.info({ address: keypair.publicKey.toBase58() }, "Generated new Solana wallet (BIP44 m/44'/501'/0'/0')");

  return {
    address: keypair.publicKey.toBase58(),
    encryptedPrivateKey,
    privateKeyBase58,   // returned once for display, caller must NOT persist this
    seedPhrase: mnemonic,
  };
}

export function getKeypairFromEncrypted(encryptedPrivateKey: string): Keypair {
  const privateKeyBase58 = decryptPrivateKey(encryptedPrivateKey);
  const secretKey = bs58.decode(privateKeyBase58);
  const keypair = Keypair.fromSecretKey(secretKey);
  return keypair;
}

export function hashPin(pin: string): string {
  return crypto.createHash("sha256").update(pin + ENCRYPTION_KEY).digest("hex");
}

export function verifyPin(pin: string, hash: string): boolean {
  return hashPin(pin) === hash;
}
