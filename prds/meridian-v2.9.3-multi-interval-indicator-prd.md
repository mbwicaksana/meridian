# Meridian v2.9.3 Multi-Interval Indicator Filter PRD

## Status

- Owner: Meridian (operator-directed)
- Target version: 2.9.3
- Created: 2026-09-20
- Status: approved for implementation
- Scope: relax the screening-layer indicator confirmation filter by adding
  a 15-minute interval alongside the existing 5-minute interval, so tokens
  that are bullish on the higher timeframe can pass even when the 5-minute
  supertrend is bearish.

## SemVer Decision

This is a SemVer PATCH release, advancing from `2.9.2`.

It is PATCH because it only changes a config default value (`intervals`
array in `chartIndicators`). No code changes are required — the existing
`confirmIndicatorPreset` function already supports multiple intervals and
the `requireAllIntervals: false` flag already implements OR logic
("confirmed on any one interval is enough").

## Background: The Indicator Bottleneck

### Two-Layer Indicator Filtering

The screening pipeline has two independent indicator (supertrend) filter
layers that run sequentially:

| Layer | Location | Interval | Config Source | Active Rule |
|-------|----------|----------|----------------|-------------|
| Layer 1 | GMGN Stage4 (`checkBounceSetup` in `tools/gmgn.js`) | 15-minute | `gmgn-config.json` `indicatorRules` | `requireBullishSupertrend: true` |
| Layer 2 | Screening (`confirmIndicatorPreset` in `tools/chart-indicators.js`) | 5-minute | `user-config.json` `chartIndicators` | `entryPreset: "supertrend_break"` |

### The Problem

Layer 2 checks supertrend on the 5-minute timeframe only. A token that is
bullish on the 15-minute timeframe (and thus passes Layer 1) can be
rejected by Layer 2 because its 5-minute supertrend is bearish — a
short-term pullback within an otherwise bullish trend.

On 2026-09-20, this caused **99 indicator rejections** across 4 tokens:

| Token | Rejections | Reason |
|-------|------------|--------|
| TIPPED-SOL | 61 | 5-min bearish, but 15-min bullish (passed Layer 1) |
| fomopay-SOL | 26 | 5-min bearish |
| Aiden-SOL | 11 | 5-min bearish |
| JEANPHIL-SOL | 1 | 5-min bearish |

These tokens repeatedly passed GMGN Stage4 (15-min bullish) but were
rejected at the screening indicator confirmation step (5-min bearish). The
candidate pipeline output 3-7 candidates per run, but the same tokens were
blocked every cycle.

### Why This Is Safe to Relax

The `confirmIndicatorPreset` function (`tools/chart-indicators.js` L247-319)
already supports multiple intervals:

```javascript
// L302-305
const requireAll = !!config.indicators.requireAllIntervals;
const confirmed = requireAll
    ? successful.every((entry) => entry.confirmed)
    : successful.some((entry) => entry.confirmed);
```

With `requireAllIntervals: false` (current default), the logic is:
- **confirmed on ANY interval → pass**
- **confirmed on NONE → reject**

Adding `15_MINUTE` to the intervals array means a token that is bearish
on 5-minute but bullish on 15-minute will **pass** Layer 2 — because it is
confirmed on the 15-minute interval. This is a valid "buy the dip in an
uptrend" signal.

### Remaining Safety Nets

Even after this change, the following filters remain active:

1. **Layer 1 (GMGN Stage4)**: `requireBullishSupertrend: true` on 15-min —
   tokens bearish on 15-min are rejected before reaching Layer 2.
2. **Layer 1 `rejectAlreadyAtBottom`**: RSI < 35 + price below lower BB →
   "dump done" tokens rejected.
3. **All fundamental filters**: TVL, fee/TVL ratio (min and max), mcap,
   holders, volume, bundler rate, age, blacklist, PVP, wash trading, ATH.
4. **Stop loss (-20%)**: last-resort exit if the position turns bad.
5. **Trailing TP**: locks profit once triggered.
6. **Stagnation exit**: exits positions that stall.

## Change: Add 15-minute interval to `chartIndicators.intervals`

### Current Config (`user-config.json`)

```json
"chartIndicators": {
    "enabled": true,
    "entryPreset": "supertrend_break",
    "exitPreset": "supertrend_break",
    "rsiLength": 2,
    "intervals": ["5_MINUTE"],
    "candles": 298,
    "rsiOversold": 30,
    "rsiOverbought": 80,
    "requireAllIntervals": false
}
```

### Proposed Config

```json
"chartIndicators": {
    "enabled": true,
    "entryPreset": "supertrend_break",
    "exitPreset": "supertrend_break",
    "rsiLength": 2,
    "intervals": ["5_MINUTE", "15_MINUTE"],
    "candles": 298,
    "rsiOversold": 30,
    "rsiOverbought": 80,
    "requireAllIntervals": false
}
```

Only one value changes: `intervals` array goes from `["5_MINUTE"]` to
`["5_MINUTE", "15_MINUTE"]`.

### How the Logic Works After Change

`confirmIndicatorPreset` will fetch indicator data for both intervals:

1. Fetch 5-minute indicators → evaluate `supertrend_break` preset
2. Fetch 15-minute indicators → evaluate `supertrend_break` preset
3. `requireAllIntervals: false` → confirmed if **either** interval passes

| 5-min | 15-min | Result | Before (5-min only) |
|-------|--------|--------|---------------------|
| bullish | bullish | ✅ pass | ✅ pass |
| bullish | bearish | ✅ pass | ✅ pass |
| bearish | bullish | ✅ pass (NEW) | ❌ reject |
| bearish | bearish | ❌ reject | ❌ reject |

The only new case: **bearish on 5-min but bullish on 15-min → now passes**.
This is a short-term pullback within a higher-timeframe uptrend.

### Log Format After Change

The rejection log (when both intervals fail) will include both:

```
[SCREENING] Indicator rejected TIPPED-SOL (66RWZy7x): 5_MINUTE: close X < required supertrend Y (direction bearish, required bullish); 15_MINUTE: close X < required supertrend Y (direction bearish, required bullish)
```

The pass log will note which interval confirmed:

```
supertrend_break confirmed on 15_MINUTE
```

## Files Changed

| File | Change |
|------|--------|
| `user-config.json` | `chartIndicators.intervals`: `["5_MINUTE"]` → `["5_MINUTE", "15_MINUTE"]` |

No code changes required. The existing `confirmIndicatorPreset` function,
`normalizeIntervals` helper, and `evaluatePreset` logic already support
multiple intervals with OR semantics.

## Verification

### Pre-deployment

1. Confirm `normalizeIntervals` accepts `15_MINUTE` (L21: already filtered
   for `5_MINUTE || 15_MINUTE`).
2. Confirm `requireAllIntervals: false` is set in current config.
3. Confirm `confirmIndicatorPreset` fetches per-interval and aggregates
   with `some()` (OR logic).

### Post-deployment

1. Restart PM2, verify startup log shows both intervals.
2. Wait for next screening cycle (~5 min), verify screening log shows
   both 5_MINUTE and 15_MINUTE in confirmation results.
3. Verify that tokens previously rejected (TIPPED-SOL, fomopay-SOL) now
   pass Layer 2 when 15-min is bullish.
4. Verify tokens bearish on both intervals are still rejected.

## Rollback

Revert `user-config.json` `chartIndicators.intervals` back to
`["5_MINUTE"]` and restart PM2. No state migration needed.

## Non-Goals

- Does not change Layer 1 (GMGN Stage4) indicator rules.
- Does not change `entryPreset` (stays `supertrend_break`).
- Does not change `exitPreset` (stays `supertrend_break`).
- Does not change `requireAllIntervals` (stays `false`).
- Does not disable indicator filtering (stays `enabled: true`).
- Does not change RSI thresholds or candle count.
