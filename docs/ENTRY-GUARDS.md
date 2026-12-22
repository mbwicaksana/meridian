# Entry filters and observations

Set the following top-level keys in `user-config.json`. Missing keys are off.
`entryRiskGuard`, `weakFeeOrganicGuard`, `repeatLowYieldGuard`, `youngLowMarketCapGuard`
and `youngRepeatExposureCap` accept
`off`, `shadow`, or `live`; only `live` rejects a pool. Other observers accept
`off` or `shadow`. Percentages use percentage points, except that the 10%
increase is relative to the previous entry's turnover. Invalid configuration
blocks new entries through `entryPolicyInvalid` without stopping management.

```json
{
  "entryRiskGuard": {
    "mode": "live",
    "lowFeeHighTvlBundlerGuard": {"maxBaseFeePct":1, "minActiveTvlUsd":20000, "minBundlerPct":25},
    "poolActivityAccelerationGuard": {"enabled":true, "minIncreasePct":10, "previousCloseMaxAgeMinutes":180},
    "poolPriceDeteriorationGuard": {
      "enabled":true, "timeframe":"30m", "maxPriceChangePct":-10,
      "candleResolution":"1m", "candleFetchLimit":60, "requiredClosedCandles":30,
      "requestTimeoutMs":6000, "maxRetries":1, "retryDelayMs":2000, "maxTotalDurationMs":14000,
      "primaryProvider":"geckoterminal", "unavailablePolicy":"defer",
      "meteoraFallbackMode":"shadow", "gmgnComparisonMode":"shadow"
    }
  },
  "weakFeeOrganicGuard": {"mode":"live", "feeActiveTvlRatioBelowPct":0.5, "organicScoreBelow":70},
  "repeatLowYieldGuard": {"mode":"live", "minTokenAgeHours":72, "previousPoolExit":"LOW_YIELD", "previousCloseMaxAgeHours":24, "feeActiveTvlRatioBelowPct":0.5},
  "youngLowMarketCapGuard": {"mode":"live", "firstExposureOnly":true, "marketCapUsdBelow":225000, "tokenAgeHoursBelow":8},
  "youngRepeatExposureCap": {"mode":"live", "tokenAgeHoursBelow":24, "maxConfirmedExposures":10},
  "repeatExposureRiskSizing": {"mode":"shadow", "tokenAgeHoursBelow":24, "baseFeePct":2, "gmgnBotDegenPctMin":45, "sizeMultiplier":0.75},
  "positionDepthRatio": {"mode":"shadow", "depthLevelsPct":[5,10,15]},
  "dailyRealizedLossLimit": {"mode":"shadow", "reduceAtPct":3, "pauseAtPct":5, "sizeMultiplier":0.5, "alerts":true},
  "portfolioRiskBudget": {"mode":"shadow", "stressLossPct":23, "maxRiskPct":15},
  "earlyYieldDetection": {"mode":"shadow", "checkAtMinutes":15, "maxAccumulatedFeePct":0.02, "requirePreviousLowYield":true, "minTokenAgeHours":72},
  "sellPressureDepthRatio": {"mode":"shadow", "depthLevelsPct":[5,10,15], "volumeWindowsMinutes":[5,15]},
  "uniqueTraderParticipation5m": {"mode":"shadow"},
  "poolVolumeConcentration": {"mode":"shadow"}
}
```

## Decisions

* Risk: base fee ≤1%, active TVL ≥$20,000 and GMGN bundler percentage ≥25%
  **and** at least one of the following. (1) Pool volume/active TVL in the
  current 30m window is ≥1.10 times its value **at entry** of the last closed
  position in this pool, closed ≤180 minutes ago. (2) USD pool return ≤−10%
  from first open to last close of 30 contiguous finished 1m GeckoTerminal
  candles. Missing evidence remains unknown. When all three base conditions
  hold and acceleration did not reject, an enabled live price check requires
  the complete window. Missing or invalid prices defer only this pool until
  another screening (`entry_price_unavailable`); they are not a measured drop.
* Weak fee: 30m fee/active TVL <0.50% and rounded-up organic score <70.
* Repeat: same fee floor, token age ≥72h and the most recent confirmed close
  of the same pool was LOW_YIELD within 24h. A rejection never extends the
  window. An improved fee ratio can clear the filter immediately.
* Young mint: reject only when the signing wallet has **zero confirmed
  exposures** to the base mint, mint age is **<8h** and market cap is
  **<$225,000**. Exactly 8h or $225,000 clears this veto. Screening uses
  mint creation time rather than rank/migration age. Final checks use
  reconciled mint age, fresh GMGN price × circulating supply and the wallet's
  exposure ledger across pools. Missing required evidence defers entry.
  Rejections and unconfirmed submissions do not turn a first entry into a repeat.
* Young repeat cap: while verified mint age is strictly below 24h, permit
  at most ten funded entries for the same wallet and base mint across pools.
  Entry one counts. Nine confirmed exposures allow entry ten; ten defer the
  next entry until mint age reaches 24h. Closing, midnight and restarts do not
  reset the count. An attempt with confirmed nonzero liquidity counts once,
  even with partial funding, replacement signatures or reconciliation. A
  rejected, expired-unlanded or empty position does not increment the count.
  Unresolved attempts retain their existing admission locks. The check is
  independent of market cap, price evidence and sizing overrides. Inspect
  `guard_cap_confirmed_before`, `guard_cap_mint_age_hours` and
  `guard_young_repeat_cap_hit` on the signed filter snapshot. The cap applies
  only to new entries; it never requests a close.

Every veto is checked during selection and at deploy, including pre-sign
refreshes and replacements. Keep `entryRiskGuard` as a single composite veto;
the base conditions alone never reject. A started multi-leg funding sequence
uses the existing continuation policy. `ENTRY_GUARD` logs include the pool,
stage, decision, measurements, previous lifecycle and individual flags. The
signed filter snapshot retains the pre-sign evidence. `null` means unknown.

## Candle availability and coverage

Basic pool thresholds and R/B run before the weak-fee, repeat and composite
vetoes. A live rejection or confirmed acceleration needs no candle request.
Multiple pools for one mint are checked in priority order until one passes;
deferred pools cannot fill a shortlist slot in the same scan. Deferral does
not start a cooldown or change the previous-close reference.

GeckoTerminal is the only live price provider. Request the pool's base/USD
series, matching both mint and SOL quote. The extra rows are a buffer, not a
relaxed window. Require one valid candle per minute in `[end−30m, end)`, with
`end` the UTC minute boundary at the start of the check. Provider-reported
zero volume is valid. Never synthesize, forward-fill or shift a window. Only
complete results are cached, by pool, mint and cutoff. A minute change before
signing requires current evidence or a deferral (`entry_price_stale`).

Retry a missing interval, timeout, network error, 408, 425 or 5xx once after
2s at the **same** cutoff. Each request (including body) has 6s; the whole
read has 14s including backoff. HTTP 429 sets a shared price-reader cooldown
of at least 60s respecting Retry-After. Wrong identity and corrupt candles
do not trigger retries. A confirmed stop cancels pending entry price reads
and backoff. `candleFetchLimit` accepts 30–500; retries are 0 or 1; the total
budget cannot exceed 14s. Window, resolution, provider and defer policy are
fixed. Comparison modes accept only `off` (default) and `shadow`.

`ENTRY_PRICE_SHADOW` compares each required read with unrounded Meteora
`pool_price_change_pct` from the same pool's 30m discovery response and GMGN
token-wide 1m klines at the same cutoff. The Meteora field is raw: the time
alignment, units and meaning of zero still need validation. GMGN is idle-only,
with no queued work or retries. Neither comparison can authorize or reject.
`delta_pp` is comparison minus GeckoTerminal; `agrees` is null without a pair.

Run `node scripts/entry-price-report.js` for the two latest UTC agent logs,
or pass explicit log paths. The report skips legacy rows. Per mode and stage,
`evaluations` counts calls after the upstream pool gates, `price_required`
counts those needing a price, and `coverage_pct` is complete/required. First
success and retry recovery use actual requests, excluding cache hits and
cooldown skips. `null` means no sample. `guard_candle_attempts` records each
request's duration, gaps and lag in `ENTRY_GUARD`. Compare distinct pool
windows separately from repeated decisions; none of these counts is a trade
count or a measure of avoided losses.

## Observations

Daily `logs/snapshots-YYYY-MM-DD.jsonl` contains:

* `entry_guard_authorization`: position, attempt, signature, measurements.
* `repeat_sizing_shadow`: for repeat entries under 24h with exactly 2% base
  fee and fresh GMGN bot degen ≥45%, simulate 75% of the base size, bounded by
  actual deploy size. Unknown evidence is not a positive match.
* `position_depth_shadow`: at each 5/10/15% downside level, sum only the SDK
  BidAsk SOL allocations strictly below the active bin inside that level.
  Compare against the pre-funding book in those same bins: ratio = own / existing,
  share = own / (own + existing), both in percent. Missing or mismatched book
  evidence is unavailable. No additional price or trades endpoint is needed.
* `portfolio_risk_shadow`: stress the sum of active principal, reserved SOL and
  the new signed size by 23%, against 15% of the calendar balance. Incomplete
  identity or principal data leaves `would_exceed` unknown.
* `daily_loss_shadow`: net verified native LP settlements by actual close time
  since midnight WIB, divided by the latest calendar balance as of midnight.
  Simulate half size at 3% loss and a pause at 5%. Optional Telegram alerts
  are deduplicated by day, wallet and severity. Missing dashboard SOL records,
  incomplete closes or mismatched immutable evidence yield no action or alert.
  This is not the wallet delta or the independent realized-profit entry cap.
  No shadow action changes a transaction, interrupts entry or triggers an exit.
* `trader_participation_shadow`: Jupiter 5m trader count / entry holders.
* `pool_concentration_shadow`: last 5m / 30m volume from the same closed bars.
* `sell_pressure_shadow`: positive net SOL outflow from base sells less buys
  over 5m and 15m divided by SOL liquidity strictly below the active bin at
  each downside level. The book is read at one confirmed slot before funding.
  Missing/truncated trade coverage or absent depth yields null ratios.
* `early_yield_shadow`: once at the checkpoint per observed lifecycle. For
  prior LOW_YIELD pools and age ≥72h, flag unclaimed fee / initial deposit
  <0.02%. Require continuous reliable ticks from entry, no claimed fees,
  ≥10 samples/minute, no gap >30s and last sample within 15s. This is not the
  24h fee rate. A restart or incomplete observations can make it unavailable.

Join pre-submission measurements by position and attempt to **confirmed**
entries and settlements. A journal event by itself is not evidence of landing.
