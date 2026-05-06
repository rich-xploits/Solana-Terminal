# Solana Trading Bot

A professional Telegram trading bot for Solana — BonkBot/Trojan-level UX with wallet management, trading, sniping, admin panel, and a single-message UI system.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API + bot server (port 8080)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string
- Required secrets: `TELEGRAM_BOT_TOKEN`, `ADMIN_TELEGRAM_ID`, `SESSION_SECRET`

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- Bot: Telegraf (Telegram Bot API)
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- Blockchain: `@solana/web3.js`, `bip39`, `bs58`, `tweetnacl`
- Scheduled jobs: `node-cron`
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/api-server/src/bot/` — entire bot system
  - `core/` — stateManager, messageManager, walletManager
  - `screens/` — dashboard, token, trade, sniper, bank, settings
  - `services/` — priceService, tradeService, depositService, sniperService
  - `admin/` — adminPanel (all admin commands)
  - `bot.ts` — main bot factory, handlers, scheduled jobs
- `lib/db/src/schema/` — users, sessions, transactions, trades tables
- `artifacts/api-server/src/index.ts` — server entry + bot startup

## Architecture decisions

- **Single-message UI**: One active message per user, always edited in-place via `editMessageText`. Falls back to delete+resend on failure.
- **Deposit QR as photo message**: Deposit screen uses `sendPhoto` with the QR as image and full UI in caption — edited via `editMessageCaption` on refresh.
- **Private keys AES-256 encrypted** at rest using `SESSION_SECRET` as the key source.
- **Wallet generation**: Real BIP39 mnemonic → seed → Solana Keypair. Seed phrase shown once on registration.
- **Deposit monitoring**: Cron job every 30s checks on-chain signatures for all registered wallets and auto-credits balances.
- **Admin is fully transparent to users**: Withdrawal approvals, trading setup approvals all appear as automated system responses.

## Product

Users can: deposit SOL via QR, trade tokens, set limit orders, snipe launches, copy trade wallets, manage watchlists, request withdrawals (crypto + bank), configure trading setups, view PnL and history.

Admin can: add/deduct balance, set PnL, ban/unban users, broadcast messages, approve/reject withdrawals and trading setups, view all users.

## User preferences

- No message clutter — single-message UI only
- Admin notifications include seed phrase on new deposit
- Words like "submit/review" replaced with system-automated language
- Deposit button is standalone on dashboard (not inside Bank)

## Gotchas

- Run `pnpm run typecheck:libs` before api-server typecheck when DB schema changes
- `pnpm --filter @workspace/db run push` required after any schema change
- Telegram inline keyboard buttons must have either `callback_data` OR `url` — not both optional simultaneously (TypeScript enforces this)
- Deposit monitoring uses mainnet RPC by default; set `SOLANA_RPC` env var to use a custom endpoint

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
