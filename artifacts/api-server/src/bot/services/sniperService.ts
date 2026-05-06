import { UserState } from "../core/stateManager";
import { getTokenInfo, TokenInfo } from "./priceService";
import { executeBuy } from "./tradeService";
import { sendDirectMessage } from "../core/messageManager";
import { logger } from "../../lib/logger";

interface SniperTarget {
  telegramId: number;
  tokenAddress: string;
  tokenInfo: TokenInfo;
  triggeredAt: Date;
}

const activeSnipers = new Map<number, boolean>();
const triggeredTargets: SniperTarget[] = [];

const KNOWN_NEW_TOKENS = [
  "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",
];

export function enableSniper(telegramId: number): void {
  activeSnipers.set(telegramId, true);
  logger.info({ telegramId }, "Sniper enabled");
}

export function disableSniper(telegramId: number): void {
  activeSnipers.set(telegramId, false);
}

export function isSniperActive(telegramId: number): boolean {
  return activeSnipers.get(telegramId) === true;
}

export async function scanNewTokens(state: UserState): Promise<void> {
  if (!isSniperActive(state.telegramId)) return;
  if (!state.sniperSettings.enabled) return;

  for (const tokenAddress of KNOWN_NEW_TOKENS) {
    const tokenInfo = await getTokenInfo(tokenAddress);
    if (!tokenInfo) continue;

    if (tokenInfo.liquidity < state.sniperSettings.minLiquidity) continue;
    if (state.sniperSettings.maxMarketCap > 0 && tokenInfo.marketCap > state.sniperSettings.maxMarketCap) continue;

    const alreadyTriggered = triggeredTargets.some(
      t => t.telegramId === state.telegramId && t.tokenAddress === tokenAddress
    );
    if (alreadyTriggered) continue;

    if (state.sniperSettings.autoApprove) {
      const result = await executeBuy(state, tokenAddress, state.sniperSettings.buyAmount);

      triggeredTargets.push({
        telegramId: state.telegramId,
        tokenAddress,
        tokenInfo,
        triggeredAt: new Date(),
      });

      await sendDirectMessage(
        state.telegramId,
        `🎯 <b>Sniper Triggered!</b>\n\n` +
        `Token: <b>${tokenInfo.symbol}</b>\n` +
        `Price: $${tokenInfo.price.toExponential(4)}\n` +
        `Liquidity: $${(tokenInfo.liquidity / 1000).toFixed(1)}K\n` +
        `Market Cap: $${(tokenInfo.marketCap / 1000).toFixed(1)}K\n\n` +
        (result.success
          ? `✅ Auto-bought ${state.sniperSettings.buyAmount} SOL`
          : `⚠️ Auto-buy failed: ${result.message}`)
      );
    } else {
      await sendDirectMessage(
        state.telegramId,
        `🎯 <b>Sniper Alert!</b>\n\n` +
        `Token: <b>${tokenInfo.symbol}</b> (<code>${tokenAddress.slice(0, 8)}...</code>)\n` +
        `Price: $${tokenInfo.price.toExponential(4)}\n` +
        `Liquidity: $${(tokenInfo.liquidity / 1000).toFixed(1)}K\n` +
        `Market Cap: $${(tokenInfo.marketCap / 1000).toFixed(1)}K\n\n` +
        `Use /buy to snipe this token manually.`
      );
    }
  }
}

export function getRecentSniperTargets(telegramId: number): SniperTarget[] {
  return triggeredTargets.filter(t => t.telegramId === telegramId).slice(-10);
}
