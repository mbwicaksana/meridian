# Meridian v2.3.6 Stagnation Stored-Peak Amendment PRD

## Status

- Owner: Meridian
- Target version: 2.3.6
- Created: 2026-09-09
- Status: approved for implementation
- Parent contract: `prds/meridian-v2.2.7-stagnation-exit-prd.md`

## Problem

The v2.2.7 stagnation rule requires `peak_authority_version` before its normal
path may close a position. That authority is produced by the positive-exit
confirmation pipeline, which only confirms positive, structurally eligible,
cross-source-comparable observations. A position that remains at or below zero,
or whose sub-threshold peak cannot pass that positive-exit gate, can therefore
survive well past `stagnationMinAgeMinutes` even though its stored peak remains
below `stagnationPeakPct`.

Two production incidents demonstrate the delay:

| Stored peak | Required age | Actual trigger age | Trigger behavior |
|---:|---:|---:|---|
| 0.33% | 105m | 553m | Fired immediately after peak authority was first confirmed |
| 0.52% | 105m | 201m | Fired immediately after peak authority was first confirmed |

Peak authority protects precision-sensitive positive exits. Stagnation only
needs the lifecycle's stored peak to determine whether the position ever
reached the configured threshold.

## Decision

Use one stagnation policy:

```text
if position age >= 105 minutes
   and stored peak PnL < 1%
   and trailing is not active
then close as STAGNATION
```

- Remove `peak_authority_version` as a stagnation condition in `index.js` and
  `state.js`.
- Use the finite stored `peak_pnl_pct` regardless of authority version.
- Treat a missing or non-finite stored peak as `0` for stagnation evaluation.
- Keep the comparison strict: a peak exactly equal to 1% does not close.
- Keep `stagnationMaxAgeMinutes: null`; no second age trigger is introduced.
- Preserve every higher-priority exit and the `trailing_active` exclusion.

## Configuration

The installed policy remains:

```json
{
  "stagnationExitEnabled": true,
  "stagnationPeakPct": 1,
  "stagnationMinAgeMinutes": 105,
  "stagnationMaxAgeMinutes": null
}
```

No configuration key, default, validator, or runtime mutation behavior changes.

## Scope

### `index.js`

- Remove the normal-path `peak_authority_version` requirement from
  `evaluateStagnationExit()`.
- Derive `effectivePeak` from stored `peak_pnl_pct`, falling back to zero.
- Use `effectivePeak` for comparison, reason text, and decision details.

### `state.js`

- Mirror the same stored-peak semantics in `updatePnlAndCheckExits()`.
- Keep the existing age, config, evaluation-order, and trailing checks.

### Tests

- Replace source-level assertions requiring peak authority with assertions that
  both evaluators use stored-peak fallback semantics.
- Verify a non-authoritative stored peak below 1% closes at or after 105m.
- Verify a missing stored peak is treated as 0 and closes at or after 105m.
- Verify a non-authoritative stored peak equal to or above 1% does not close.
- Preserve tests for minimum age, disabled policy, trailing ownership, invalid
  config, and optional last-resort behavior.

## Non-Goals

- Changing `stagnationPeakPct` or `stagnationMinAgeMinutes`.
- Setting or repurposing `stagnationMaxAgeMinutes`.
- Changing peak confirmation for trailing TP or direct TP.
- Adding grace periods, drawdown gates, current-PnL gates, or new config.
- Changing exit priority, close execution, cooldown attribution, or settlement.

## Acceptance Criteria

1. At age 104m, a position with stored peak below 1% does not close from stagnation.
2. At age 105m or later, a position with stored peak below 1% closes as stagnation regardless of `peak_authority_version`.
3. At age 105m or later, a missing/non-finite stored peak is evaluated as 0% and closes as stagnation.
4. A stored peak of exactly 1% or higher does not close from stagnation.
5. A trailing-active position does not close from stagnation.
6. `stagnationMaxAgeMinutes` remains `null` in the installed configuration.
7. Both stagnation evaluators implement the same stored-peak policy.
8. Focused stagnation tests and the full test suite pass.
