# Meridian v2.9.4 Disable Daily Profit Cap Gate PRD

## Status

- Owner: Meridian (operator-directed)
- Target version: 2.9.4
- Created: 2026-09-20
- Status: approved for implementation
- Scope: add a config flag `dailyProfitCapEnabled` that, when set to `false`,
  bypasses all daily realized profit cap gate checks — including both the
  cap-reached block and the accounting-invalid (pending close) block — so
  screening and deploys are never blocked by daily profit policy.

## SemVer Decision

This is a SemVer PATCH release, advancing from `2.9.3`.

It is PATCH because it adds a new optional config flag with a safe default
(`true` = existing behavior). When the flag is absent or `true`, all
existing behavior is unchanged. Only when the operator explicitly sets
`dailyProfitCapEnabled: false` does the gate bypass activate.

## Background: The Daily Profit Cap Gate Problem

### Two Block Codes

The daily realized profit cap policy (`daily-realized-profit-cap.js`)
enforces two distinct blocking conditions:

| Block Code | Trigger | Effect |
|---|---|---|
| `daily_realized_profit_cap_reached` | Daily realized net profit ≥ $1000 | Screening skip until midnight Jakarta reset |
| `daily_profit_accounting_invalid` | `performance_pending` array in `lessons.json` has entries (`pending_count > 0`) | Screening blocked until pending marker clears |

### The Accounting-Invalid Problem

The `daily_profit_accounting_invalid` block is triggered whenever a close
attempt has not fully settled in the accounting ledger. This happens when:

1. **Close tx fails** (e.g. blockhash expired, RPC latency) — the pending
   marker stays in `lessons.json` because `recordPerformance()` never runs.
2. **Reconciliation only scans, doesn't retry** — `reconcilePendingCloseAccounting`
   checks if the position account still exists on-chain. If it does, it
   reports `outcome: "still_open", retryable: true` and defers. It does not
   retry the close transaction itself.
3. **Manual intervention required** — the operator must manually close the
   position, then the next reconciliation cycle detects the account is gone,
   clears the pending marker, and screening unblocks.

On 2026-09-20, position `GWLcpqf8` (baton-SOL) failed to close at 18:54 UTC
(Step 2 "Blockhash not found"). Screening was blocked for **3+ hours** until
the operator manually closed the position. During this window, the bot
could not deploy any new positions.

### The Cap-Reached Problem

The $1000 daily profit cap is a conservative guardrail. In practice, daily
realized profit rarely approaches $1000 (typical daily PnL is $0-$20). When
it does reach the cap, screening stops for the rest of the Jakarta day —
potentially missing opportunities in the remaining hours.

### Operator Decision

The operator has decided to disable **both** daily profit gate conditions.
The bot should be able to screen and deploy regardless of:
- How much profit has been realized today
- Whether there are unsettled pending close markers

Reconciliation will continue to run (it still scans for pending closes and
logs telemetry), but it will no longer block screening.

## Change: Add `dailyProfitCapEnabled` Config Flag

### Current Config (`user-config.json`)

```json
{
  "dailyRealizedProfitCapUsd": 1000
}
```

### Proposed Config (`user-config.json`)

```json
{
  "dailyRealizedProfitCapUsd": 1000,
  "dailyProfitCapEnabled": false
}
```

### Behavior Matrix

| `dailyProfitCapEnabled` | Pending markers | Cap exceeded | Screening | Deploy |
|---|---|---|---|---|
| `true` (or absent) | yes | no | ❌ blocked (accounting) | ❌ blocked |
| `true` (or absent) | no | yes | ❌ blocked (cap reached) | ❌ blocked |
| `true` (or absent) | no | no | ✅ allowed | ✅ allowed |
| `false` | yes/any | yes/any | ✅ allowed | ✅ allowed |

When `false`, `authorizeDailyCap()` returns `allow_entry: true` with
`block_code: null`, `accounting_status: "valid"`, `pending_count: 0`
immediately after reading config — it does not even read the ledger.

### Gate Points Affected

All 7 call sites that invoke `authorizeDailyCap()` are affected:

| # | File | Line | Context |
|---|---|---|---|
| 1 | `index.js` | L1776 | `checkDailyCapEntry("screening_cycle")` — screening gate |
| 2 | `index.js` | L763 | `checkDailyCapEntry("opportunity_poller")` — opportunity gate |
| 3 | `index.js` | L2603 | `checkDailyCapEntry(caller)` — post-reconciliation telemetry |
| 4 | `tools/executor.js` | L1288 | `authorizeDailyCap()` — deploy tool dispatch gate |
| 5 | `tools/dlmm.js` | L2432 | `authorizeDailyCap()` — outer deploy gate |
| 6 | `tools/dlmm.js` | L2633 | `authorizeDailyCap()` — inner deploy gate |
| 7 | `tools/dlmm.js` | L3028 | `authorizeDailyCap()` — submit-time pre-sign gate |

When `dailyProfitCapEnabled: false`, all 7 gates return `allow_entry: true`
→ `toDailyCapBlockResult()` returns `null` → no block applied.

### What Still Runs After Disabling

| Mechanism | Still Active? | Notes |
|---|---|---|
| Pending close reconciliation | ✅ Yes | `runPendingCloseRecovery` still runs every 5 min, scans on-chain |
| Pending close telemetry | ✅ Yes | `PENDING_CLOSE_RECONCILIATION_*` logs still emitted |
| Daily profit telemetry | ✅ Yes | `DAILY_PROFIT_DAY_RESET` still logged at midnight Jakarta |
| Exposure admission | ✅ Yes | `authorizeDailyCapExposureAdmission` is separate, unaffected |
| Screening blackout | ✅ Yes | `checkScreeningBlackout` is separate, unaffected |
| All other safety checks | ✅ Yes | SL -20%, trailing TP, stagnation, OOR, bin_step, etc. |

## Files Changed

| File | Change |
|---|---|
| `user-config.json` | Add `"dailyProfitCapEnabled": false` after `dailyRealizedProfitCapUsd` |
| `daily-realized-profit-cap.js` | Add early-return in `authorizeDailyCap()` when `config.dailyProfitCapEnabled === false` — returns `allow_entry: true` without reading ledger |
| `test/test-daily-realized-profit-cap.js` | Add test: "dailyProfitCapEnabled false allows entry regardless of pending or cap" |
| `test/test-executor-safety.js` | Add `dailyProfitCapEnabled: true` to isolated test config (existing tests expect cap gate active) |
| `package.json` | Version bump 2.9.3 → 2.9.4 |
| `CHANGES.md` | Batch 11 entry |
| `docs/CHANGELOG.md` | 2.9.4 section |

### Code Change Detail

In `daily-realized-profit-cap.js`, `authorizeDailyCap()` (L304-330):

```javascript
// After config parse, before existing cap/ledger checks:
if (config?.dailyProfitCapEnabled === false) {
  let interval = null;
  try { interval = getZonedDayInterval(now, DAILY_PROFIT_TIMEZONE); } catch {}
  return {
    ...baseResult(interval, DAILY_PROFIT_CAP_USD, DAILY_PROFIT_CAP_CENTS),
    allow_entry: true,
    accounting_status: "valid",
    pending_count: 0,
    block_code: null,
  };
}
```

The `toDailyCapBlockResult()` function (L347-348) already returns `null`
(no block) when `allow_entry === true`, so no changes needed at any call
site — they all call `toDailyCapBlockResult(authorizeDailyCap())` and check
if the result is truthy.

## Verification

### Pre-deployment

1. Run `node --test test/test-daily-realized-profit-cap.js` — all tests pass
   (25 tests including new disabled-flag test).
2. Run `node --test test/test-executor-safety.js` — all tests pass (50
   tests, isolated config has `dailyProfitCapEnabled: true`).
3. Run `node --test test/test-screening-blackout.js` — passes.
4. Run `node --test test/test-v214-enforcement-gaps.js` — passes.
5. Run `node --test test/test-v220-final-deploy-integration.js` — passes.

### Post-deployment

1. Restart PM2 (`pm2 restart meridian`).
2. Verify startup log does NOT show `DAILY_PROFIT_ACCOUNTING_BLOCKED`.
3. Wait for next screening cycle (~5 min), verify screening runs without
   `daily_profit_accounting_invalid` block.
4. Verify reconciliation still runs (`PENDING_CLOSE_RECONCILIATION_*`
   logs still appear every 5 min).
5. Verify `DAILY_PROFIT_DAY_RESET` still logs at midnight Jakarta.

## Rollback

Set `dailyProfitCapEnabled: true` in `user-config.json` (or remove the key
entirely) and restart PM2. All cap gate behavior resumes immediately. No
state migration needed.

## Non-Goals

- Does not remove the daily profit cap code or telemetry.
- Does not stop pending close reconciliation.
- Does not change `dailyRealizedProfitCapUsd` value (stays 1000).
- Does not change exposure admission logic.
- Does not change screening blackout logic.
- Does not remove the `performance_pending` ledger system.
