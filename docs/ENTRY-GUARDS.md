# Entry filters and observations

Set the following top-level keys in `user-config.json`. Missing keys are off.
`entryRiskGuard`, `weakFeeOrganicGuard` and `repeatLowYieldGuard` accept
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
    "poolPriceDeteriorationGuard": {"enabled":true, "timeframe":"30m", "maxPriceChangePct":-10}
  },
  "weakFeeOrganicGuard": {"mode":"live", "feeActiveTvlRatioBelowPct":0.5, "organicScoreBelow":70},
  "repeatLowYieldGuard": {"mode":"live", "minTokenAgeHours":72, "previousPoolExit":"LOW_YIELD", "previousCloseMaxAgeHours":24, "feeActiveTvlRatioBelowPct":0.5},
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
  candles. Missing evidence is unknown and cannot trigger that branch. The
  other branch still applies. Never replace missing pool data with token rank.
* Weak fee: 30m fee/active TVL <0.50% and rounded-up organic score <70.
* Repeat: same fee floor, token age ≥72h and the most recent confirmed close
  of the same pool was LOW_YIELD within 24h. A rejection never extends the
  window. An improved fee ratio can clear the filter immediately.

Every veto is checked during selection and at deploy, including pre-sign
refreshes and replacements. Keep `entryRiskGuard` as a single composite veto;
the base conditions alone never reject. A started multi-leg funding sequence
uses the existing continuation policy. `ENTRY_GUARD` logs include the pool,
stage, decision, measurements, previous lifecycle and individual flags. The
signed filter snapshot retains the pre-sign evidence. `null` means unknown.

## Observations

Daily `logs/snapshots-YYYY-MM-DD.jsonl` contains:

* `entry_guard_authorization`: position, attempt, signature, measurements.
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
