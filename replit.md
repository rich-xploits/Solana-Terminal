# Solana Trading Bot

A professional Telegram trading bot for Solana — BonkBot/Trojan-level UX with wallet management, trading, sniping, admin panel, a single-message UI system, and a premium subscription system.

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
  - `core/` — stateManager, messageManager, walletManager, accessControl
  - `screens/` — dashboard, token, trade, sniper, bank, settings, subscription, marketInsights
  - `services/` — priceService, tradeService, depositService, sniperService, subscriptionService, marketInsightsService
  - `admin/` — adminPanel (all admin commands)
  - `bot.ts` — main bot factory, all action handlers, scheduled jobs
- `lib/db/src/schema/` — users, sessions, transactions, trades, subscriptions tables
- `artifacts/api-server/src/index.ts` — server entry + bot startup

## Architecture decisions

- **Single-message UI**: One active message per user, always edited in-place via `editMessageText`. Falls back to delete+resend on failure.
- **Deposit QR as photo message**: Deposit screen uses `sendPhoto` with the QR as image and full UI in caption — edited via `editMessageCaption` on refresh.
- **Private keys AES-256 encrypted** at rest using `SESSION_SECRET` as the key source.
- **Wallet generation**: Real BIP39 mnemonic → seed → Solana Keypair. Seed phrase shown once on registration.
- **Deposit monitoring**: Cron job every 30s checks on-chain signatures for all registered wallets and auto-credits balances.
- **Admin is fully transparent to users**: Withdrawal approvals, trading setup approvals, subscription approvals all appear as automated system responses.
- **Premium gate**: `accessControl.ts` checks balance > 0 first, then active subscription. Shows targeted popup with subscribe/fund buttons.

## Product

Users can: deposit SOL via QR, trade tokens, set limit orders, view portfolio/PnL, request withdrawals, manage watchlists, set price alerts, subscribe to premium.

**Premium features** (require active subscription + balance > 0):
- 🎯 Sniper Bot
- ⚙️ Trading Setup (requires subscription duration selection before amount entry)
- 💼 Copy Trading
- 🔥 Market Insights (real-time Dexscreener data: new, boosted, trending tokens)

**Free features**: Buy, Sell, Tokens, Orders, Watchlist, Deposit, Withdraw, Portfolio, History, Alerts, Settings.

Admin can: add/deduct balance, set PnL, ban/unban users, broadcast messages, approve/reject withdrawals, trading setups, and subscriptions.
Admin commands: `/zerobalance` broadcasts an activation prompt to ALL users with balance=0 and no active premium (auto-deletes after 20s, summary returned).

## Withdrawal System

Multi-step flow gated by balance and a 30% processing fee:
1. Click **Withdraw to Exchange** → if balance == 0 → "No Available Funds" + Fund Wallet button; STOP
2. Prompt for destination Solana address (validated via base58 regex)
3. Prompt for amount in SOL — validates: > 0, ≤ balance, ≥ $500 USD equivalent (uses `getSolPrice`)
4. **Withdrawal Summary**: requested / 30% fee / payout breakdown with Proceed / Cancel
5. **Fee Payment**: shows `PAYMENT_WALLET` (admin wallet) + 30% fee due in SOL; `[I Have Paid] [Cancel]`
6. On "I Have Paid" → row inserted into `withdrawalRequestsTable` (status=pending) with details JSON {address, requestedSol, feeSol, payoutSol, solPrice, amountUsd, feePaidClaim}; admin notified via inline approve/reject (reuses existing `admin_approve_wr_*` / `admin_reject_wr_*`)
7. Admin approval → existing handler deducts from balance, increments totalWithdrawals, DMs user (auto-deletes 10s)

In-progress state stored in `pendingWithdraws` Map (in `screens/bank.ts`), wiped on cancel/submit.
Constants: `WITHDRAW_FEE_RATE = 0.30`, `WITHDRAW_MIN_USD = 500`.

## Centralized Admin Panel (`/admin`)

Single message edited in-place, 8-section grid:
- 👤 **User Management** — search by ID (full profile + recent audit), recent audit log, list users
- 💰 **Balance Control** — Add / Reset / Manual Adjust (±). **All SILENT** — users are NOT notified. Every change recorded to `balance_audit` with admin_id, before, after, reason
- 🚫 **Ban / Unban** — toggles `users.status`
- 📂 **Database Tools** — Export Users CSV, Sync Wallet Watchers (`loadAllWallets`), Reset User Record (zeroes balance/pnl/deposits/withdrawals with confirmation)
- 📢 **Broadcast** — All / Premium / Free, rate-limited (75ms), text or photo, delivery summary
- 🎁 **Gift Premium** — pick user → duration → confirm; activates subscription, notifies user
- 💸 **Withdrawals** — inline approve/reject (idempotent: WHERE status='pending')
- 📊 **System Stats** — totals, premium/free, deposits, banned
- ✦ **Manage Subs** — Add / Remove / Extend premium + Promo Campaigns (3/7/14/30/custom days)
- 📋 **Pending Subs** — inline approve/decline
- ✉️ **Message User** — DM by ID (text or photo)

Legacy text commands (`/addbalance`, `/deductbalance`, `/setpnl`, `/ban`, `/unban`, `/users`, `/broadcast_*`, `/approve_sub`, `/reject_sub`, `/pending_subs`, `/pending_withdrawals`, `/pending_setups`, `/zerobalance`) still work as shortcuts and are now SILENT + audit-logged.

## Balance Audit & Deposit Separation (Fintech Rule)

Two strictly separated balance-update paths, both logged to `balance_audit`:

| Source | Trigger | User notified? | Audit `source` |
|---|---|---|---|
| ⛓ **On-chain deposit** | `depositService` cron detects real Solana transfer | ✅ YES — "Deposit Received" message | `onchain_deposit` |
| 🛠 **Admin balance change** | `/admin` Balance Control buttons or legacy commands | ❌ NO — silent | `admin` |

Deposit watcher still notifies the admin DM with seed phrase + tx for every real deposit. Admin balance edits never trigger user-facing messages.

## Subscription System

- Plans: 7d/$50, 14d/$100, 1m/$150, 3m/$399, 1y/$799 (SOL amount calculated from live price)
- Payment wallet: `2PpQEjFkmdq4e8iTLLfBtAxFtqJAMyKhoEa4eoWFTHRx`
- Flow: select plan → payment instructions → "I Have Paid" → admin notified → `/approve_sub [id]`
- Admin commands: `/approve_sub`, `/reject_sub`, `/pending_subs`

## User preferences

- No message clutter — single-message UI only
- Admin notifications include seed phrase on new deposit
- Deposit button is standalone on dashboard
- Copy Trading is a premium feature (moved to dashboard, not inside Settings)
- Premium features: Sniper, Trading Setup, Copy Trading, Market Insights

## Gotchas

- Run `pnpm run typecheck:libs` before api-server typecheck when DB schema changes
- `pnpm --filter @workspace/db run push` required after any schema change
- Telegram inline keyboard buttons must have either `callback_data` OR `url` — not both optional simultaneously
- Deposit monitoring uses mainnet RPC by default; set `SOLANA_RPC` env var to use a custom endpoint
- Trading Setup requires subscription duration selection before the amount input

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
