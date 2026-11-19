# Meridian v2.1.13 Opportunity Score Calibration PRD

## Status

- Owner: Meridian
- Target version: 2.1.13
- Created: 2026-08-04
- Status: approved for implementation
- Scope: correct Opportunity Poller scoring units and evidence handling, then deploy the revised score in shadow mode

## Problem

The v2.1.12 Opportunity Poller compares a decimal volume/active-TVL ratio with
`opportunityTargetVolRatio=20`, which is operated like percentage points. A
ratio of `0.726` (72.6%) is therefore divided by `20` and treated as only 3.6%
of target. Missing metrics are also converted to zero, and the geometric mean
then collapses the complete score to zero.

The follow-up mapper fix preserves GMGN timeframe and LP activity fields. This
release completes the correction without adding a database, report generator,
analytics pipeline, dependency, service, or direct deployment path.

## Goals

1. Normalize opportunity activity to a 30-minute reference window.
2. Express volume/active-TVL in percentage points.
3. Distinguish unavailable evidence from an authoritative observed zero.
4. Use one LP metric without double-counting overlapping fields.
5. Keep the four-component geometric mean and a bounded 0-100 score.
6. Emit one bounded, reproducible telemetry event per scored candidate.
7. Run the revised formula in shadow mode until separately activated by the
   operator.
8. Preserve all existing screening, daily-cap, position, wallet, sizing,
   executor, and on-chain safety boundaries.

## Non-Goals

1. Automatically selecting production thresholds from observations.
2. Building a calibration report generator or settled-PnL attribution system.
3. Enforcing a minimum observation count or calendar duration in runtime code.
4. Changing scheduled screening, deploy sizing, maximum positions, stop-loss,
   take-profit, trailing, OOR, low-yield, or daily-cap behavior.
5. Allowing the score to bypass normal screening or deploy checks.
6. Changing the legacy numeric `degenScore()` used by lone-candidate screening.
7. Mutating production config automatically.

## Input Contract

The structured opportunity scorer consumes existing candidate fields:

```text
timeframe:             supported timeframe string
active_tvl:            finite number > 0
volume_window:         finite number >= 0
fee_active_tvl_ratio:  finite percentage points >= 0
unique_lps:            preferred finite integer >= 0
positions_created:     first LP fallback
active_positions:      second LP fallback
```

Mappers may parse upstream numeric strings. The scorer itself accepts only
normalized JavaScript numbers. Missing, invalid, negative, boolean, string,
`NaN`, or infinite required evidence makes the score unavailable. A valid zero
remains available and produces a zero component.

The scorer must not infer a missing timeframe. GMGN and Meteora candidates must
preserve the timeframe actually used for volume, fee, and LP activity.

## Normalization

```text
timeframeScale = 30 / timeframeMinutes
volumeActiveTvlPct30m = (volumeWindow / activeTvl) * timeframeScale * 100
feeActiveTvlPct30m = feeActiveTvlRatio * timeframeScale
lpActivity30m = selectedLpActivity * timeframeScale
```

LP activity selection is exactly:

```text
unique_lps
else positions_created
else active_positions
else unavailable
```

Valid `unique_lps=0` is authoritative and must not fall through. LP fields are
never added together.

## Configuration

New unit-qualified flat keys:

```text
opportunityScoreMode                       shadow | active
opportunityTargetVolumeActiveTvlPct        200
opportunityTargetLpCount30m                40
opportunityTargetFeeActiveTvlPct30m        0.3
opportunityTargetActiveLiquidityUsd        20000
opportunityMinScore                        65
opportunitySmartWalletScoreBonus           5
```

The proposed shadow targets mean 200% volume/active-TVL, 40 LPs, 0.3%
fee/active-TVL, and $20,000 active liquidity over the 30-minute reference
window. They are calibration hypotheses, not automatic authorization to enable
the trigger.

All targets must be finite numbers greater than zero. Minimum score must be in
`[0,100]`; smart-wallet bonus must be finite and non-negative.

Legacy keys are not reinterpreted or automatically rewritten. Shadow mode may
use the provisional values above for telemetry. Active mode requires all four
new target keys to be explicitly present and valid; otherwise it fails closed
as shadow and emits a bounded diagnostic.

Score mode and target keys are operator-owned and must not be exposed through
the LLM `update_config` tool in v2.1.13.

## Score Contract

```text
trading = clamp(volumeActiveTvlPct30m / targetVolumeActiveTvlPct, 0, 1)
lp = clamp(lpActivity30m / targetLpCount30m, 0, 1)
fee = clamp(feeActiveTvlPct30m / targetFeeActiveTvlPct30m, 0, 1)
liquidity = clamp(activeTvl / targetActiveLiquidityUsd, 0, 1)

baseScore = round(100 * fourthRoot(trading * lp * fee * liquidity))
boostedScore = min(100, baseScore + smartWalletBonusWhenPresent)
```

Available results contain `baseScore`, timeframe, component values, normalized
observations, selected LP metric, targets, and an empty missing list.
Unavailable results contain `baseScore=null` and stable missing codes. A bonus
cannot make an unavailable score available.

## Poller Behavior

1. Keep existing enabled, overlap, busy, and daily-cap checks.
2. Score only candidates returned by `getTopCandidates()` after its existing
   hard gates.
3. Emit one bounded single-line `OPPORTUNITY_SCORE` JSON event per candidate.
4. Ignore unavailable candidates when selecting the best candidate.
5. Report all-unavailable separately from a genuine score of zero.
6. Below-threshold results do not trigger screening.
7. Shadow threshold hits are logged and do not trigger screening.
8. Active threshold hits may call only `runScreeningCycle({ silent: true })`.
9. The poller must never call `deploy_position` directly.
10. Normal screening and executor checks remain authoritative after any active
    trigger.

Telemetry is allowlisted and bounded. It must not include credentials, RPC URLs,
raw holder addresses, complete candidate objects, or upstream response bodies.

## Tests

Deterministic offline coverage must verify:

1. HORSE-like 30m data produces approximately 72.62 percentage points for
   volume/active-TVL.
2. Equivalent supported timeframes normalize consistently.
3. LP preference and both fallbacks work without addition.
4. Valid zero activity remains available with score zero.
5. Missing, malformed, unsupported-timeframe, and invalid-target evidence is
   unavailable.
6. Components and scores remain bounded.
7. GMGN and Meteora mappers preserve the scoring fields and activity timeframe.
8. Cached discovery preserves complete candidate fields.
9. Smart-wallet bonus is separate, unavailable-safe, and capped at 100.
10. Shadow and unavailable scores cannot trigger screening.
11. An active threshold hit can invoke normal screening exactly once and never
    deploy directly.
12. Legacy target keys are absent from LLM runtime mutation authority.
13. Syntax, focused, mapper, safety, full Meridian, dashboard test, typecheck,
    and production build checks pass.

## Rollout

1. Release v2.1.13 with revised scoring in shadow mode.
2. Do not automatically modify `user-config.json`.
3. Verify bounded score telemetry and both service health checks.
4. Review a representative sample from each enabled discovery source.
5. Activate only through a separate operator config change after threshold
   review; active mode is not part of this rollout.

## Acceptance Criteria

1. Mapper omission cannot appear as authoritative score zero.
2. Percentage-point units are explicit in code, config, telemetry, and docs.
3. Missing evidence is visibly unavailable and fail-closed.
4. LP activity is not double-counted.
5. Every available score is reproducible from logged observations and targets.
6. Shadow mode cannot trigger screening.
7. A score cannot bypass any existing screening or deployment guard.
8. No dependency, service, storage subsystem, LLM authority, or direct deploy
   path is added.
9. Required tests pass and Meridian/dashboard remain healthy after restart.

## Rollback

If scoring causes errors, load, or unexpected behavior, disable
`opportunityEnabled` or retain `opportunityScoreMode=shadow`, restart through the
normal service path, preserve logs for diagnosis, and leave scheduled screening
and all position management active.
