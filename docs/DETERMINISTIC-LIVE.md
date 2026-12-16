# Deterministic live runtime

Main index now imports deterministic-runtime instead of agent.js. No OpenAI client
is initialized by this runtime. Scheduled screening ranks the existing passing
shortlist and executes through the existing toolExecutionContext, executor and
tool-finish hooks. All generation, opportunity, lock and preflight guards remain.
Canonical sizing is used; no explicit amount is supplied. One attempt per cycle
is the conservative limit: blocked/pending/ambiguous results do not trigger a
fallback order. This intentionally defers the PRD's optional three-attempt fallback.

## Adaptive Bollinger bands for 15-minute entries

Merge these keys into the existing `chartIndicators` object in `user-config.json`:

```json
{
  "adaptiveBollingerEnabled": true,
  "minIndicatorCandles": 16,
  "bollingerPeriod": 20
}
```

The switch defaults to `false`. When enabled, GMGN Stage 4 and the 15-minute
entry confirmation (except Fibonacci presets) use closed OHLC from Meridian.
Stage 4 can also use GeckoTerminal or GMGN, one provider at a time. Each
series must end at the last closed 15-minute bucket. A gap cuts the usable
history short; a forming candle never counts. The minimum must be an integer
from 10 (ATR warmup) through the configured period, which is capped at 298.
RSI also requires `rsiLength + 1` candles. With the settings above and RSI 2,
Stage 4 defers below 16 bars across all sources, uses BB16–19 on short
histories and BB20 from 20 bars onward. `candles` still sets the requested
history length. Inspect `count`, `lastCandle`, `bollingerPeriod` and `decision`
in the GMGN screening log. Restart the runtime after editing these settings.

## Optional pool entry policy

Set these booleans in the server's local `user-config.json` to enable the
rules independently. Omitted switches default to `false`.

```json
{
  "matureTokenRiskGuardEnabled": true,
  "matureTokenRiskMinAgeHours": 168,
  "highBaseFeeGuardEnabled": true,
  "highBaseFeeMinPct": 5,
  "poolVolumeActiveTvlBoundaryPct": 50,
  "feeActiveTvlPriorityEnabled": true,
  "feeActiveTvlPriorityMinPct": 1,
  "feeActiveTvlPriorityMaxPct": 2,
  "firstExposureSizing": { "enabled": true, "tokenAgeHoursBelow": 24, "sizeMultiplier": 0.5 },
  "minFeeActiveTvlRatio": 0.4,
  "maxFeeActiveTvlRatio": 8
}
```

With either guard on, the ratio is **30-minute Meteora pool volume / active
TVL × 100**. Do not substitute token volume or total TVL. Use unrounded inputs.

* **R** rejects tokens at least 168 hours old when the ratio is **≥50%**.
* **B** rejects pools with base fee **≥5%** when the ratio is **<50%**.

The GMGN shortlist uses rank token age. The executor checks the fresh pool;
the deploy path checks the reconciled age and refreshed pool before signing,
including replacement entries. Missing required evidence defers entry. The
checks do not interrupt remaining chunks after the first confirmed liquidity leg.

Among eligible pools, give **1% ≤ fee/active TVL < 2%** first priority during
same-mint selection, before shortlist truncation, and during final ranking.
The existing min/max are inclusive and independent of priority. If the band
is empty, use the usual ranking. Exact opportunity requests stay bound to
their pool and mint and cannot override a rejection. Inspect `[SCREENING]`
for `mature_token_risk`, `high_base_fee` and `POOL_ENTRY_SELECTION`.

The numeric values above are the defaults for R/B, priority and first exposure.
R includes the shared boundary, B excludes it. The priority band excludes its
upper endpoint. First exposure applies only to implicit amounts for a mint with
no earlier confirmed exposure and age strictly below the cutoff. Specify a
multiplier from 0.01 through 1 with at most two decimals. The resulting amount
is floored to cents; an amount below minimum does not qualify.

## Volume ratio policy (GMGN)

In `user-config.json`, each metric can be `off`, `shadow` or `live`:

```json
{
  "volumeRatioPolicy": {
    "tokenVolumeMcap5m": { "mode": "shadow", "minPct": null, "maxPct": null },
    "tokenVolumeMcap30m": { "mode": "shadow", "minPct": null, "maxPct": null },
    "poolTokenVolumeShare30m": { "mode": "shadow", "minPct": null, "maxPct": null }
  }
}
```

Missing rules are off. If the entire object is omitted, the legacy
`volumeRatioShadowEnabled: true` enables all three in observation-only mode.
`minPct` and `maxPct` are inclusive, nonnegative numbers in percentage points.
Null means no bound; with both null, `*_would_reject` is null, not a pass.
Shadow never rejects. Live requires at least one bound; pool share endpoints
must be ≤100. Invalid settings block new entries, not position management.
The settings are loaded at startup and on management/screening config refresh.

Live checks run after the initial eligibility checks and before shortlist
truncation. The deployment path verifies current GMGN token info, pool identity
and 30m evidence again before signing, including replacements. Missing or stale
required data defers the candidate. Live 5m uses fresh `price.volume_5m` and
current price × circulating supply for market cap at preflight. Closed candles
can be reused within the same deploy only for the same mint, minute and provider
epoch. The live recheck values are stored separately as `live_*` fields.

Under `deploy.filter_snapshot.observed`, `token_volume_5m_usd` is the GMGN
rank value for 5m only. Other rank intervals use the explicit 5m token-info
field or null. Neither the rank interval nor chart indicators are changed.
The two `token_volume_mcap_pct_5m` and `token_volume_mcap_pct_30m`
fields use the snapshot market cap. `pool_token_volume_share_pct_30m` compares
Meteora pool volume with the GMGN 30-minute token volume. These are percentage
points. Existing `signal_snapshot.volume` remains pool volume.

If 30m rules are shadow-only, after a confirmed entry one asynchronous GMGN
kline request can run when the shared gate is idle (5s budget, no transport retries).
If either 30m rule is live, both use the same pre-entry window. With both 30m
rules off there is no volume kline request. `token_volume_30m_usd` sums 30
unique completed 1-minute candles ending at the minute boundary at or before
pool observation. The rolling pool observation and minute boundary can differ
by <60s, and provider coverage can differ. Timestamps and candle count are
retained. Missing inputs remain null; `volume_shadow_status` records coverage.
Shares over 100% are flagged and excluded from share statistics, never clipped.

Optional `user-config.json` setting (off when omitted):

```json
{"volumeShadowRetry":{"enabled":true,"maxRetries":2,"retryDelaysSec":[5,15]}}
```

Only `provider_busy` schedules another background admission attempt. Delays are
offsets from the first attempt (not cumulative), increasing whole seconds from
1 to 60, with at most two retries. Invalid schedules disable retries. Each attempt
uses the original pre-entry window and yields to queued traffic and recovery.
Retries stop on close, position replacement, missing evidence, rate limits and
other errors. `volume_shadow_retries` counts retries actually attempted. Timers
are in memory and do not survive a restart.

Run `node scripts/volume-shadow-report.js` (optional `--json`) to group new
authoritative closes by ratio, LOW_YIELD, stop loss, settled PnL %, profit
factor, actual fee/TVL 24h and duration. Each metric has its own valid sample
count. Historical entries without a shadow observation are excluded. Profit
factor uses per-position percentage returns, not wallet balances; no losses
means it is undefined. Bands are reporting groups only. Hypothetical passes
and rejections are reported separately per captured shadow threshold pair.

Legacy free-text tool calls (Telegram chat, TTY numeric/auto via agent and learn)
now return a disabled/help response, without inference or writes. Structured
commands continue their existing handlers. Scheduled screening remains automatic.
Legacy position text instructions are explicitly unsupported; standard exit
guards remain active. Health performs a fresh position scan and logs its status.
Old model fields and prompt construction remain compatibility scaffolding and
do not select a provider. The old agent module remains on disk for rollback/tests.

Verification: runtime imports/tests with LLM environment keys removed, injected
executor single-attempt behavior, pending results, guard failure, natural-language
disable response, selector tests and five actual entry callback/preflight tests
passed. This is not a full-process credential-free startup test or evidence of a
completed live deployment cycle. No profitability improvement is claimed.

Rollback requires reverting this release and restarting only after reconciliation
of any pending transaction. Preserve all exposure and transaction ledgers.
