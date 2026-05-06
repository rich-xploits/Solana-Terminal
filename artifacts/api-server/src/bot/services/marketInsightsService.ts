import axios from "axios";
import { logger } from "../../lib/logger";

export interface DexToken {
  name: string;
  symbol: string;
  address: string;
  chain: string;
  price: number;
  priceChange24h: number;
  liquidity: number;
  volume24h: number;
  marketCap: number;
  dexUrl: string;
  pairAddress: string;
}

interface CachedData<T> {
  data: T;
  fetchedAt: number;
}

const cache = new Map<string, CachedData<DexToken[]>>();
const CACHE_TTL = 30_000;

function parsePair(pair: Record<string, unknown>): DexToken | null {
  try {
    const baseToken = pair["baseToken"] as Record<string, string> | undefined;
    const liquidity = pair["liquidity"] as Record<string, number> | undefined;
    const volume = pair["volume"] as Record<string, number> | undefined;
    const priceChange = pair["priceChange"] as Record<string, number> | undefined;

    if (!baseToken?.symbol || !baseToken?.address) return null;

    return {
      name: baseToken["name"] ?? baseToken["symbol"],
      symbol: baseToken["symbol"],
      address: baseToken["address"],
      chain: (pair["chainId"] as string) ?? "solana",
      price: parseFloat(String(pair["priceUsd"] ?? "0")),
      priceChange24h: priceChange?.["h24"] ?? 0,
      liquidity: liquidity?.["usd"] ?? 0,
      volume24h: volume?.["h24"] ?? 0,
      marketCap: (pair["marketCap"] as number) ?? 0,
      dexUrl: (pair["url"] as string) ?? `https://dexscreener.com/${pair["chainId"] ?? "solana"}/${pair["pairAddress"]}`,
      pairAddress: (pair["pairAddress"] as string) ?? "",
    };
  } catch {
    return null;
  }
}

export async function getTrendingTokens(): Promise<DexToken[]> {
  const key = "trending";
  const cached = cache.get(key);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) return cached.data;

  try {
    const res = await axios.get("https://api.dexscreener.com/token-boosts/top/v1", { timeout: 8000 });
    const items: DexToken[] = [];

    if (Array.isArray(res.data)) {
      for (const item of res.data.slice(0, 8)) {
        const addr = item["tokenAddress"];
        const chain = item["chainId"] ?? "solana";
        if (!addr) continue;

        const tokenRes = await axios.get(`https://api.dexscreener.com/tokens/v1/${chain}/${addr}`, { timeout: 5000 }).catch(() => null);
        const pairs = tokenRes?.data?.pairs ?? tokenRes?.data;
        if (!Array.isArray(pairs) || pairs.length === 0) continue;

        const parsed = parsePair(pairs[0] as Record<string, unknown>);
        if (parsed) items.push(parsed);
        if (items.length >= 5) break;
      }
    }

    const result = items.length > 0 ? items : getMockTokens("trending");
    cache.set(key, { data: result, fetchedAt: Date.now() });
    return result;
  } catch (err) {
    logger.debug({ err }, "Failed to fetch trending tokens");
    return getMockTokens("trending");
  }
}

export async function getNewTokens(): Promise<DexToken[]> {
  const key = "new";
  const cached = cache.get(key);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) return cached.data;

  try {
    const res = await axios.get(
      "https://api.dexscreener.com/token-profiles/latest/v1",
      { timeout: 8000 }
    );

    const items: DexToken[] = [];

    if (Array.isArray(res.data)) {
      for (const item of res.data.slice(0, 10)) {
        const addr = item["tokenAddress"];
        const chain = item["chainId"] ?? "solana";
        if (!addr || chain !== "solana") continue;

        const tokenRes = await axios.get(`https://api.dexscreener.com/tokens/v1/${chain}/${addr}`, { timeout: 5000 }).catch(() => null);
        const pairs = tokenRes?.data?.pairs ?? tokenRes?.data;
        if (!Array.isArray(pairs) || pairs.length === 0) continue;

        const parsed = parsePair(pairs[0] as Record<string, unknown>);
        if (parsed) items.push(parsed);
        if (items.length >= 5) break;
      }
    }

    const result = items.length > 0 ? items : getMockTokens("new");
    cache.set(key, { data: result, fetchedAt: Date.now() });
    return result;
  } catch (err) {
    logger.debug({ err }, "Failed to fetch new tokens");
    return getMockTokens("new");
  }
}

export async function getBoostedTokens(): Promise<DexToken[]> {
  const key = "boosted";
  const cached = cache.get(key);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) return cached.data;

  try {
    const res = await axios.get("https://api.dexscreener.com/token-boosts/latest/v1", { timeout: 8000 });
    const items: DexToken[] = [];

    if (Array.isArray(res.data)) {
      for (const item of res.data.slice(0, 10)) {
        const addr = item["tokenAddress"];
        const chain = item["chainId"] ?? "solana";
        if (!addr || chain !== "solana") continue;

        const tokenRes = await axios.get(`https://api.dexscreener.com/tokens/v1/${chain}/${addr}`, { timeout: 5000 }).catch(() => null);
        const pairs = tokenRes?.data?.pairs ?? tokenRes?.data;
        if (!Array.isArray(pairs) || pairs.length === 0) continue;

        const parsed = parsePair(pairs[0] as Record<string, unknown>);
        if (parsed) items.push(parsed);
        if (items.length >= 5) break;
      }
    }

    const result = items.length > 0 ? items : getMockTokens("boosted");
    cache.set(key, { data: result, fetchedAt: Date.now() });
    return result;
  } catch (err) {
    logger.debug({ err }, "Failed to fetch boosted tokens");
    return getMockTokens("boosted");
  }
}

function getMockTokens(type: string): DexToken[] {
  const base: DexToken[] = [
    {
      name: "Bonk", symbol: "BONK", address: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
      chain: "solana", price: 0.0000342, priceChange24h: 12.4, liquidity: 8_000_000,
      volume24h: 450_000_000, marketCap: 2_300_000_000,
      dexUrl: "https://dexscreener.com/solana/DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
      pairAddress: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    },
    {
      name: "dogwifhat", symbol: "WIF", address: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
      chain: "solana", price: 2.87, priceChange24h: -3.2, liquidity: 12_000_000,
      volume24h: 320_000_000, marketCap: 2_870_000_000,
      dexUrl: "https://dexscreener.com/solana/EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
      pairAddress: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
    },
    {
      name: "Popcat", symbol: "POPCAT", address: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr",
      chain: "solana", price: 0.58, priceChange24h: 8.7, liquidity: 5_000_000,
      volume24h: 95_000_000, marketCap: 580_000_000,
      dexUrl: "https://dexscreener.com/solana/7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr",
      pairAddress: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr",
    },
  ];
  return base;
}

export function formatDexToken(token: DexToken, index: number): string {
  const changeIcon = token.priceChange24h >= 0 ? "🟢" : "🔴";
  const changeStr = `${token.priceChange24h >= 0 ? "+" : ""}${token.priceChange24h.toFixed(1)}%`;
  const liq = token.liquidity >= 1_000_000
    ? `$${(token.liquidity / 1_000_000).toFixed(2)}M`
    : `$${(token.liquidity / 1_000).toFixed(1)}K`;
  const vol = token.volume24h >= 1_000_000
    ? `$${(token.volume24h / 1_000_000).toFixed(2)}M`
    : `$${(token.volume24h / 1_000).toFixed(1)}K`;
  const price = token.price >= 1
    ? `$${token.price.toFixed(4)}`
    : token.price >= 0.001
      ? `$${token.price.toFixed(6)}`
      : `$${token.price.toExponential(3)}`;

  return (
    `${index}. <b>${token.symbol}</b> — ${token.name}\n` +
    `   💵 ${price}  ${changeIcon} ${changeStr}\n` +
    `   💧 Liq: ${liq}  📈 Vol: ${vol}\n` +
    `   🌐 ${token.chain.toUpperCase()}`
  );
}
