# Meridian v2.0.7 Plan

## Title

Expose configured limits in numeric screening rejection reasons.

## Status

Reviewed PRD. Ready for implementation, but not implemented.

## Background

Meridian's screening report often shows the rejected value without showing the
configured boundary that caused the rejection.

Current output:

```text
S2 info:
  • Jimothy: dev team 8.09%, bot degen 56.03%
  • Meowpin: bot degen 65.2%
  • HBULL: dev team 11.42%
  • MENSA: insider 35%
  • BOBAOPPA: dev team 9.01%
  • sAGENT: holders 294 < 300
```

Expected output with the active config:

```text
S2 info:
  • Jimothy: dev team 8.09% > max 5%, bot degen 56.03% > max 50%
  • Meowpin: bot degen 65.2% > max 50%
  • HBULL: dev team 11.42% > max 5%
  • MENSA: insider 35% > max 20%
  • BOBAOPPA: dev team 9.01% > max 5%
  • sAGENT: holders 294 < min 300
```

Rejection strings originate in `tools/gmgn.js`, `tools/screening.js`,
`tools/chart-indicators.js`, and deploy safety checks in `tools/executor.js`.
`buildGmgnFunnelReport()` only groups and renders them. Limits must therefore
be added at the source comparison, not appended by Telegram post-processing.

## Review Findings

1. S1 is intentionally hidden by current `fromStage: 2` call sites. Its reason
   strings can be standardized, but v2.0.7 must not expose S1 in normal reports.
2. Boolean and categorical failures have no numeric limit. Honeypot, wash
   trading, blacklist, duplicate position, cooldown, and blocked deployer must
   remain descriptive without fabricated numbers.
3. `analyzeSecurity()` is dormant in the active GMGN pipeline. The holder
   sniper analysis is calculated but its `passed` value is not enforced. This
   reporting update must not activate either path.
4. Ratios are stored as fractions but displayed as percentages. Actual and
   limit values must use the same unit without double multiplication.
5. Missing upstream values must not become misleading zeroes.
6. S8 can currently return a generic aggregate failure while its per-interval
   evaluation contains a success-oriented sentence. Rejected indicator text
   must describe the failed state and available actual/required values.
7. Stage 3 means no pool met the floor; it may not have one reliable actual TVL.
   The report must show the configured minimum without inventing an actual.

## Problem Statement

Screening reports are not self-contained. Operators must open config files to
understand why percentage filters rejected a token. This slows tuning and can
show the wrong mental model where similarly named user and GMGN settings have
different effective values.

## Goals

1. Include actual value, operator, limit type, and effective configured limit
   in every active numeric rejection reason.
2. Use the exact config namespace used by the comparison.
3. Make source logs, filtered examples, decision logs, and Telegram reports
   carry the same self-contained reason.
4. Preserve all screening decisions, stage counts, ordering, and visibility.
5. Improve active indicator failure details when signal values are available.

## Non-Goals

1. Changing any config value or comparison operator.
2. Enabling, disabling, or adding filters.
3. Activating dormant security or sniper checks.
4. Changing fail-open API behavior.
5. Showing S1 in normal Telegram output.
6. Persisting new trade-history metrics.
7. Redesigning rejection reasons as structured objects.
8. Changing candidate scoring, ranking, or LLM decisions.

## Version

`v2.0.7`. This is a backward-compatible observability patch.

## Canonical Formats

Minimum:

```text
<metric> <actual><unit> < min <limit><unit>
```

Maximum:

```text
<metric> <actual><unit> > max <limit><unit>
```

Required categorical state:

```text
<metric> <actual> != required <required>
```

Examples:

```text
holders 294 < min 300
total fee 5.25 SOL < min 8 SOL
dev team 8.09% > max 5%
mcap $8,100,000 > max $7,500,000
BB position below != required inside
```

Boolean reasons remain concise:

```text
honeypot
wash trading
mint not renounced
no bounce support: bearish supertrend (required bullish)
```

## Formatting Rules

1. Percentage actuals and limits both display as percentages.
2. SOL values append `SOL`; hours append `h`; USD values prepend `$`.
3. Counts have no unit.
4. Percentages retain at most two decimal places and trim trailing zeroes.
5. Age and volatility retain at most two decimal places.
6. Formatting must not change the value used by the comparison.
7. Limits are read from runtime `config`; no reason may hardcode a threshold.
8. Unknown values remain `unknown` only where active behavior already rejects
   missing data; missing data must not silently become zero.
9. Equality remains passing for existing `< min` and `> max` checks.
10. New categorical output uses ASCII `!=`.

## Requirements By Stage

### R1. S1 Rank Filter

Standardize active `passBasicRankFilter()` reasons:

| Metric | Output |
|---|---|
| MCap floor | `mcap $actual < min $limit` |
| MCap ceiling | `mcap $actual > max $limit` |
| Bundler rate | `bundler actual% > max limit%` |
| Minimum age | `age actualh < min limith` |
| Maximum age | `age actualh > max limith` |
| Volume floor | `volume $actual < min $limit` |

Existing funnel calls remain `fromStage: 2`.

### R2. S2 Token Info

Standardize all active `analyzeTokenInfo()` reasons:

| Metric | Output |
|---|---|
| Price versus ATH | `price actual% of ATH > max limit%` |
| Holders | `holders actual < min limit` |
| Total fee | `total fee actual SOL < min limit SOL` |
| Top 10 | `top10 actual% > max limit%` |
| Dev team | `dev team actual% > max limit%` |
| Bot degen | `bot degen actual% > max limit%` |
| Fresh wallets | `fresh wallets actual% > max limit%` |
| Bundler | `bundler actual% > max limit%` |
| Insider | `insider actual% > max limit%` |

The expected Background output is an acceptance fixture.

### R3. S3 Pool Availability

Replace:

```text
no SOL DLMM pool above tvl>3000
```

with:

```text
no SOL DLMM pool with TVL >= min $3,000
```

If the best observed TVL is already available without another request, it may
be shown as `best SOL DLMM pool TVL $actual < min $limit`. Do not add a network
request solely for formatting.

### R4. S4 GMGN Indicators

Active reasons must include boundaries where available:

| Rule | Output |
|---|---|
| Bullish Supertrend | `no bounce support: actual supertrend (required bullish)` |
| Already at bottom | `RSI actual < oversold limit and close actual < lower BB limit` |
| Above Supertrend | `close actual < required supertrend value limit` |
| Minimum RSI | `RSI actual < min limit` |
| Maximum RSI | `RSI actual > max limit` |
| BB position | `BB position actual != required value` |

Existing indicator API failure behavior remains unchanged.

### R5. S5 Mapping

`pool selection failed` and `incomplete pool mapping` remain unchanged because
they have no numeric threshold.

### R6. S6 Eligibility

Normalize active `tools/screening.js` reasons:

| Metric | Output |
|---|---|
| TVL floor | `TVL $actual < min $limit` |
| TVL ceiling | `TVL $actual > max $limit` |
| Fee/active-TVL floor | `fee/active-TVL actual% < min limit%` |
| Fee/active-TVL ceiling | `fee/active-TVL actual% > max limit% (over-pumped)` |
| Volatility floor | `volatility actual < min limit (dead pool)` |
| Bin-step floor | `bin_step actual < min limit` |
| Bin-step ceiling | `bin_step actual > max limit` |

Unusable volatility becomes:

```text
volatility unknown/unusable (required finite value > 0)
```

Blacklist, duplicate position/token, blocked deployer, cooldown, and PVP
reasons remain descriptive.

### R7. S7 Risk And ATH

Active ATH rejection uses:

```text
price actual% of ATH > max limit%
```

Wash-trading and blocked-deployer reasons remain unchanged.

### R8. S8 Indicator Confirmation

Rejected presets must describe failure, not a success-oriented condition.

Active Supertrend examples:

```text
indicator reject: supertrend_break not confirmed on 5_MINUTE: direction bearish (required bullish)
indicator reject: supertrend_break not confirmed on 5_MINUTE: close 0.0012 < required supertrend 0.0013
```

RSI and Bollinger presets include actual and boundary values. Existing
multi-interval and `requireAllIntervals` semantics remain unchanged.

### R9. Fresh Deploy Safety

Normalize numeric reasons in `validateDeployPoolThresholds()` to the same
format as S6. Fresh deploy verification remains fail-closed, and no safety
behavior changes.

### R10. Dormant Checks

Do not activate:

1. Dormant `analyzeSecurity()` checks.
2. Non-enforced holder/trader sniper results.
3. Ignored config keys.

Their strings may remain unchanged. If standardized, tests must prove pass/fail
behavior remains identical.

### R11. Funnel Renderer

`buildGmgnFunnelReport()` remains a renderer:

1. No parsing of reason strings.
2. No config lookup or inferred limits.
3. No stage-order or empty-message changes.
4. No `fromStage` changes.
5. No duplicate threshold text.

### R12. Effective Config Source

1. S1-S4 GMGN limits use `config.gmgn.*`.
2. S6-S7 shared limits use the same `config.screening.*` values as their
   comparisons.
3. S4 oversold uses `config.indicators.rsiOversold`, matching current code.
4. Deploy safety reasons use fresh-validation limits.

## Current Threshold Matrix

These values document review-time examples only and must not be hardcoded:

| Metric | Effective limit | Source |
|---|---:|---|
| MCap | min $100,000 / max $7,500,000 | GMGN config |
| Volume | min $500 | GMGN config |
| Holders | min 300 | GMGN config |
| Token age | min 6h / max 720h | GMGN config |
| Total fee | min 8 SOL | GMGN config |
| Top 10 | max 60% | GMGN config |
| Dev team | max 5% | GMGN config |
| Bot degen | max 50% | GMGN config |
| Fresh wallets | max 30% | GMGN config |
| Bundler | max 30% | GMGN config |
| Insider | max 20% | GMGN config |
| TVL | min $3,000 / max $150,000 | User config |
| Fee/active-TVL | min 0.3% / max 5% | User config |
| Volatility | min 1.5 / deploy max 10 | User config |
| Bin step | min 50 / max 100 | User config |
| ATH | max 90% of ATH | User config |

## Technical Design

1. Add small pure formatting helpers local to `tools/gmgn.js` for decimal
   trimming, ratio-to-percent, USD values, and min/max reason composition.
2. Keep equivalent helpers local to `tools/screening.js` or a neutral utility
   only if reuse justifies it; do not couple screening to GMGN internals.
3. Do not add a dependency.
4. Update reason producers, not the Telegram renderer.
5. Preserve the current string rejection contract. A structured schema is a
   possible future improvement but out of scope.

## Test Plan

Add one focused runnable test:

```text
test/test-gmgn-filter-reasons.js
```

Required coverage:

1. S2 holders, total fee, top10, dev team, bot degen, fresh wallets, bundler,
   and insider include actual and effective limits.
2. S1 mcap, volume, bundler, and age include actual and limits.
3. S3 exposes the TVL floor without fabricating actual TVL.
4. S6 TVL, fee/TVL, volatility, and bin-step reasons are canonical.
5. S7 ATH reason is canonical.
6. Fraction `0.05` displays as `5%`, not `0.05%` or `500%`.
7. Trailing zeroes are trimmed without losing useful precision.
8. Equality at a limit continues to pass.
9. Boolean reasons do not receive fabricated limits.
10. S8 rejected Supertrend output describes an actual failed state.
11. Funnel rendering preserves source reasons and stage grouping.
12. Existing call sites remain `fromStage: 2`.
13. Candidate pass/fail counts are unchanged for identical fixtures.
14. `node --check` passes for touched JavaScript files.
15. Existing `npm test` has no new failures.

## Acceptance Criteria

1. Every active numeric rejection visible in S2-S8 includes actual value and
   effective configured boundary, or explicitly states a required state where
   no scalar limit exists.
2. The sample report in Background matches runtime output with current config.
3. Boolean/categorical reasons remain concise.
4. No threshold, candidate decision, stage count, ranking, or visibility
   changes.
5. S1 remains hidden from normal Telegram reports.
6. Dormant filters remain dormant.
7. Logs, filtered examples, decision logs, and Telegram use the same source
   reason.

## Risks And Mitigations

### Report length

Reasons become longer. Keep formatting flat and concise; do not repeat config
key names when `min` or `max` plus a unit is sufficient.

### Unit conversion errors

Centralize ratio-to-percent formatting and test representative fractional,
integer, and decimal values.

### Wrong config namespace

Read the limit beside the comparison from the same config object; do not append
limits later in the renderer.

### Behavioral regression

Keep comparisons untouched and add fixture tests proving identical pass/fail
counts before and after formatting changes.

### Missing upstream data

Do not introduce new rejection behavior. Only display `unknown` where existing
active logic already rejects the missing value.

## Rollout

1. Implement reason formatting and focused tests.
2. Run syntax checks and the full existing test suite.
3. Restart Meridian.
4. Verify one live screening cycle contains limit-aware S2/S6 output.
5. Confirm funnel counts match pre-update behavior for the same discovery data.

## Files Expected To Change

1. `tools/gmgn.js`
2. `tools/screening.js`
3. `tools/chart-indicators.js` if S8 detail is implemented there
4. `tools/executor.js` for deploy-safety text consistency
5. `test/test-gmgn-filter-reasons.js`
6. `package.json`, `CHANGELOG.md`, and docs during implementation

No implementation file is changed by this PRD-only update.
