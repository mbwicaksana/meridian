# Meridian v2.1.9 Daily Wallet Report PRD

## Status

- Owner: Meridian
- Target version: 2.1.9
- Created: 2026-07-29
- Scope: daily wallet-level portfolio valuation and change reporting

## Problem

The existing morning briefing reports trading activity and accounting outcomes,
but it does not show the operator's complete wallet value. A direct SOL balance
query also understates the portfolio whenever capital is deployed in Meteora LP
positions. The operator needs a daily report that combines free wallet assets,
capital currently used by open positions, and unclaimed LP fees, then compares
that value with the preceding successful report for the same wallet.

## Goals

1. Send a separate Daily Wallet Report every day at 23:55 GMT+7.
2. Value all free wallet holdings in USD using the existing wallet balance path.
3. Include every open position owned by the active wallet using fresh,
   definitive position data.
4. Show free value, position value, unclaimed fees, used value, and estimated
   total portfolio value in both USD and SOL-equivalent terms.
5. Compare the current total with the preceding successful snapshot for the
   same wallet.
6. Separate total USD change, SOL-equivalent change, and SOL price change so a
   USD increase caused by SOL appreciation is visible.
7. Persist snapshots atomically and keep wallet histories isolated across wallet
   rotation.
8. Fail closed on incomplete or unpriced portfolio data.
9. Advance the comparison snapshot only after Telegram confirms delivery.

## Non-Goals

1. Classify external deposits and withdrawals.
2. Claim that wallet-level change is trading-only realized profit.
3. Replace authoritative realized PnL in `lessons.json`.
4. Add transaction-history indexing or cash-flow accounting.
5. Change deploy, close, screening, risk, or morning briefing behavior.
6. Backfill historical snapshots.

## Definitions

- **Free value**: USD value of native SOL and positive SPL-token balances held
  directly by the active wallet.
- **Position value**: current token balance value in definitive open LP
  positions, using `total_value_true_usd`.
- **Unclaimed fees**: current claimable LP fees using
  `unclaimed_fees_true_usd`.
- **Used value**: position value plus unclaimed fees.
- **Estimated total**: free value plus used value.
- **SOL-equivalent**: a USD value divided by the current SOL/USD price; it is not
  a claim that every asset is currently SOL.
- **Portfolio change**: current estimated total minus the preceding delivered
  snapshot. Transfers and market-price changes are included.

## Schedule

The task must use node-cron with:

```text
expression: 55 23 * * *
timezone:   Asia/Jakarta
```

The task must be registered in `_cronTasks` so runtime cron restarts and graceful
shutdown stop the old task. This release does not add a catch-up watchdog; a
missed run is compared at the next successful scheduled run and the report must
show the actual elapsed period.

## Snapshot Schema

Snapshots are stored by wallet address in `state.json`:

```json
{
  "schema_version": 1,
  "wallet": "...",
  "captured_at": "2026-07-29T16:55:00.000Z",
  "sol_price_usd": 73.75,
  "free_sol": 4.29,
  "free_wallet_usd": 316.44,
  "position_value_usd": 51.57,
  "unclaimed_fees_usd": 0.25,
  "used_value_usd": 51.82,
  "total_value_usd": 368.26,
  "free_sol_equivalent": 4.29,
  "used_sol_equivalent": 0.70,
  "total_sol_equivalent": 4.99,
  "open_positions": 1
}
```

Rules:

1. Every numeric value must be finite and non-negative.
2. Snapshot wallet identity must match both the active wallet balance and the
   definitive position scan.
3. The SOL/USD price must be positive.
4. Every positive free-wallet token holding must have a finite USD value.
5. Every open position must have finite non-negative
   `total_value_true_usd` and `unclaimed_fees_true_usd` values, explicit complete
   valuation evidence, and a unique non-empty position identity.
6. Unclaimed fees are added exactly once; position balance value and fees remain
   separately visible.
7. State persistence must use the existing atomic state save path.
8. A wallet may only read and replace its own previous snapshot.
9. Persisted snapshots must satisfy their free, used, total, fee, and
   SOL-equivalent arithmetic invariants before they can be used as a baseline.

## Delta Calculation

For a current value `C` and previous value `P`:

```text
absolute change = C - P
percent change  = P > 0 ? ((C - P) / P) * 100 : unavailable
```

The report must calculate this independently for:

1. estimated total USD;
2. estimated total SOL-equivalent; and
3. SOL/USD price.

The first successful run for a wallet establishes a baseline and explicitly
states that no previous comparison is available. It must not compare against a
different wallet.

## Delivery Semantics

1. Build the current snapshot from fresh wallet balances and
   `getMyPositions({ force: true, silent: true })`.
2. Reject incomplete, partial, malformed, errored, or wallet-mismatched scans.
3. Reject missing prices rather than publishing a knowingly understated total.
4. Format the report as Telegram-safe HTML.
5. If Telegram is not configured or returns no successful response, log the
   failure and retain the preceding snapshot.
6. Persist the current snapshot only after Telegram returns `ok: true`.
7. A failed run must not become the baseline for the next comparison.

## Report Content

The message must include:

- wallet address in bounded form;
- capture time in GMT+7;
- free wallet value in USD and SOL-equivalent;
- native liquid SOL balance;
- position balance value;
- unclaimed fees;
- used value in USD and SOL-equivalent;
- estimated total in USD and SOL-equivalent;
- open-position count;
- USD, SOL-equivalent, and SOL-price changes from the prior snapshot;
- actual elapsed comparison period; and
- a note that wallet transfers are included in portfolio change.

## Acceptance Criteria

1. `55 23 * * *` runs under `Asia/Jakarta` and is lifecycle-managed with all
   other cron tasks.
2. Free wallet value uses `getWalletBalances().total_usd` and reports native
   liquid SOL separately.
3. Used value equals the sum of definitive open-position balances and unclaimed
   fees, without double counting.
4. Total equals free plus used in both USD and SOL-equivalent displays.
5. Delta math is correct for positive, negative, zero, and first-run cases.
6. SOL price movement is displayed separately from portfolio movement.
7. Snapshot lookup and persistence are wallet-scoped and atomic.
8. Incomplete scans, wallet mismatch, missing token prices, invalid position
   values, and failed Telegram delivery do not advance state.
9. Focused tests, full `npm test`, syntax validation, and `git diff --check`
   pass.
10. Release metadata and changelog identify version 2.1.9.
11. After deployment, Meridian runs as one process chain and logs the registered
    Daily Wallet Report schedule.

## Rollback

Stop the v2.1.9 runtime and restart v2.1.8. The additional state snapshot map is
ignored by older readers and does not affect position or accounting state. No
on-chain rollback is required.
