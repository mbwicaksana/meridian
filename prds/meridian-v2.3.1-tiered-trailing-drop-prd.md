# Meridian v2.3.1 Tiered Trailing Drop PRD

## Status

- Owner: Meridian
- Target version: 2.3.1
- Created: 2026-08-27
- Status: implemented and verified; rollout approved by operator command
- Release type: behavioral patch release
- Scope: trailing-drop calibration, tests, backtest, and release documentation

## Versioning Decision

The target is **v2.3.1**, not v2.2.7 and not v2.4.0.

- v2.3.0 is the current package and runtime release.
- This change recalibrates an existing exit rule.
- It adds no public API, config key, persistent schema, or transaction authority.
- It is therefore a backward-compatible behavioral patch to v2.3.0.
- The implementation must update all package, lockfile, dashboard, runtime-test,
  changelog, and operator-documentation version surfaces together.

References to v2.2.7 in this PRD describe the origin of the current tier
implementation only. They are not the target release version.

## Background

The current v2.3.0 behavior, inherited from the v2.2.7 tier calibration in
`getDynamicTrailingDrop`, is:

| Confirmed peak PnL | Nominal trailing drop |
|---:|---:|
| `< 5%` | configured base, currently `0.5 pp` |
| `>= 5%` and `< 10%` | `1.0 pp` |
| `>= 10%` | `1.5 pp` |

With `trailingTriggerPct: 1`, a confirmed peak at or above `+1%` activates
trailing. The operator wants more room after `+1%` so normal pullbacks do not
prematurely close positions that may continue accumulating fees or extend to a
higher peak.

This thesis does not mean the proposed schedule always locks positive PnL. The
initial persisted floor depends on the first confirmed peak observed when
trailing activates.

## Goal

Reduce premature trailing exits after a position reaches a confirmed `+1%`
peak while preserving:

- confirmed-peak authority;
- cross-source valuation checks;
- two-observation trailing-drop confirmation;
- a monotonically non-decreasing persisted floor; and
- all current stop-loss, stagnation, direct-TP, and low-yield behavior.

## Proposed Policy

| Confirmed peak PnL | Behavior / nominal trailing drop |
|---:|---:|
| `< 1%` | trailing not active |
| `= 1%` | `0.5 pp` |
| `> 1%` and `< 5%` | `1.5 pp` |
| `>= 5%` and `< 10%` | `2.0 pp` |
| `>= 10%` | `2.5 pp` |

Exact boundary semantics:

```text
peak < 1            -> trailing inactive
peak == 1           -> configured base drop (0.5 installed)
peak > 1 && peak < 5 -> 1.5
peak >= 5 && peak < 10 -> 2.0
peak >= 10          -> 2.5
```

The `peak == 1` branch is intentionally exact. Confirmed PnL observations are
not guaranteed to include exactly `1.00`; the backtest must use the actual
first activating confirmed peak rather than inserting a synthetic one.

## Safety Invariants

1. `trailingTakeProfit` and `trailingTriggerPct` remain the activation authority.
2. `trailingTriggerPct` remains `1` in the installed configuration.
3. `trailingDropPct` remains `0.5` as the exact-trigger and invalid-peak fallback.
4. Peak authority remains v2.1.15 and still requires coherent confirmation.
5. `getTrailingStopFloorPct` remains `max(previousFloor, candidateFloor)`.
6. A floor already persisted in state can never decrease.
7. Cross-source sanity and structural valuation checks remain unchanged.
8. Trailing-drop confirmation remains two distinct observations within the
   15-second freshness window.
9. Existing open positions retain their persisted `trailing_stop_floor_pct`.
10. No config or persistent-state schema changes are permitted.

## Initial-Floor Behavior

The ratchet protects a floor only after that floor has been persisted. It does
not guarantee that every position first locks `+0.50%`.

If activation observes exact `1.00%` first:

| Peak | Drop | Previous floor | Effective floor |
|---:|---:|---:|---:|
| `1.00` | `0.5` | none | `+0.50%` |
| `1.10` | `1.5` | `+0.50%` | `+0.50%` |
| `2.00` | `1.5` | `+0.50%` | `+0.50%` |
| `2.50` | `1.5` | `+0.50%` | `+1.00%` |

If the first activating confirmed peak is `1.10%`:

| Peak | Drop | Previous floor | Effective floor |
|---:|---:|---:|---:|
| `1.10` | `1.5` | none | `-0.40%` |
| `2.00` | `1.5` | `-0.40%` | `+0.50%` |
| `2.50` | `1.5` | `+0.50%` | `+1.00%` |

This is a required disclosure, not a request for extra behavior. Guaranteeing a
minimum `+0.50%` activation floor would require separate logic and is outside
this PRD.

At the `5%` and `10%` tier transitions, the larger nominal drop can produce a
candidate below the existing floor. The ratchet keeps the existing floor until
a later peak produces a higher candidate.

## Implementation Requirements

### Tier function

Update `getDynamicTrailingDrop` in `state.js` to implement:

```js
export function getDynamicTrailingDrop(peakPnlPct, mgmtConfig) {
  const base = Number(mgmtConfig?.trailingDropPct);
  const fallback = Number.isFinite(base) ? base : 1;
  const peak = Number(peakPnlPct);
  if (!Number.isFinite(peak)) return fallback;
  // v2.3.1: wider room after +1%.
  if (peak >= 10) return 2.5;
  if (peak >= 5) return 2;
  if (peak > 1) return 1.5;
  return fallback;
}
```

Do not change `getTrailingStopFloorPct`.

### Unit coverage

Cover at least these tier inputs with `trailingDropPct: 0.5`:

| Peak | Expected drop |
|---:|---:|
| `0.99` | `0.5` from pure-function fallback; caller keeps trailing inactive |
| `1.00` | `0.5` |
| `1.01` | `1.5` |
| `4.99` | `1.5` |
| `5.00` | `2.0` |
| `9.99` | `2.0` |
| `10.00` | `2.5` |
| `15.00` | `2.5` |

Cover ratcheting across sequential peaks and both transition boundaries. Tests
must prove that a persisted floor never decreases.

### Integration coverage

Both trailing activation paths must prove:

- a confirmed peak below `1%` does not activate trailing;
- exact `1.00%` activates with a `+0.50%` floor;
- a first activating peak at `1.10%` creates a `-0.40%` floor under this policy;
- existing persisted floors are not lowered after upgrade;
- confirmation and cross-source eligibility remain required;
- positive-exit authority prevents nonpositive observations from confirming a
  trailing close even when the persisted floor is negative.

## Backtest Requirements

The backtest is a release gate and must run before live code activation.

1. Use all available PnL snapshots and authoritative settlements in
   `lessons.json`.
2. Include every position whose confirmed peak reached `1%`, not only trades
   actually closed by trailing TP. Restricting the cohort to trailing closes
   creates selection bias.
3. Reconstruct the exact confirmed-peak sequence. Do not use raw peaks as a
   substitute and do not insert an exact `1.00%` observation.
4. Replay current v2.3.0 and proposed v2.3.1 schedules with identical
   structural, cross-source, and two-observation confirmation rules.
5. Initialize each floor from the actual first activating confirmed peak.
6. Preserve observed information only. Do not claim exact counterfactual DLMM
   settlement after an earlier hypothetical close.
7. Report for each policy:
   - positions eligible for trailing;
   - trigger count and trigger time;
   - PnL percent and USD at trigger;
   - later observed recovery and later peak;
   - authoritative actual settlement;
   - winner-to-loser and loser-to-winner classifications;
   - initial-floor distribution: negative, zero, and positive; and
   - results split by peak tiers `1-5`, `5-10`, and `>=10`.
8. A position where v2.3.0 signals but v2.3.1 does not signal before the actual
   historical close must be classified as `hold/censored`, not as a win.

## Release Gate

Release requires all of the following:

1. Backtest methodology satisfies this PRD and is deterministic.
2. No unreported winner-to-loser conversion.
3. Negative initial-floor frequency and downside are explicitly accepted by
   the operator.
4. Hold/censored outcomes and negative initial floors are explicitly accepted
   by the operator; they are not represented as proven profit improvement.
5. Unit and integration tests pass.
6. Full `npm run test:unit` passes in an isolated state path where required.
7. All runtime/package version surfaces consistently report v2.3.1.

## Rollout

1. Complete and review the counterfactual backtest.
2. Obtain explicit operator approval for its results.
3. Implement the tier function and tests.
4. Update package versions, lockfiles, dashboard versions, current-version
   tests, changelog, and release/operator docs to v2.3.1.
5. Run syntax, focused, and full unit verification.
6. Restart through the existing runtime owner and verify one runtime process.
7. Verify operator-facing headers report v2.3.1.
8. Monitor the first 10-20 trailing closes against approved backtest bounds.

## Risks

| Risk | Mitigation |
|---|---|
| First activation above `1%` can create a zero or negative initial floor | Replay real confirmed activation sequences and require explicit operator acceptance |
| At peak `+3%`, nominal floor changes from `+2.5%` to `+1.5%` | Quantify whether extra room produces higher later peaks/fees or only returns profit |
| The `1-5%` tier likely affects most trailing positions | Report this tier separately and make it the primary release gate |
| Exact `peak == 1` branch is discontinuous from `1.01` | Lock boundaries in tests and report real observation distribution near activation |
| Wider tiers delay exit during rapid reversal | Preserve coherent confirmation, cross-source checks, ratchet, and stop-loss authority |

## Out Of Scope

- New configurable tier keys.
- A guaranteed minimum activation floor.
- Changes to `trailingTriggerPct` or installed `trailingDropPct`.
- Changes to peak authority, confirmation, or recheck.
- Changes to stop loss, stagnation, low-yield exit, direct TP, or guard logic.
- Persistent-state or config schema migration.

## Acceptance Criteria

1. All boundaries return the values in Proposed Policy.
2. Both activation paths use the same tier function and confirmed-peak authority.
3. Persisted floors never decrease across ticks, restart, or v2.3.0 upgrade.
4. Backtest covers every observed confirmed peak reaching `1%` without a
   synthetic trigger observation.
5. Backtest reports trigger PnL/USD, recovery, settlement, conversion classes,
   initial-floor sign distribution, and count of nonpositive proposed signals.
6. Version surfaces and current-version tests consistently identify v2.3.1.
7. No config key or persistent schema changes.

## Implementation Review

Implementation review completed on 2026-08-28:

- Tier boundaries and persisted-floor ratchet match this PRD.
- Positive-exit authority still requires positive derived and reported PnL, so
  a negative initial floor cannot authorize a negative trailing close.
- Replay covered 297 closed positions and 268,008 joined observations with
  96.62% exact baseline trigger fidelity on 148 actual trailing closes.
- Of 158 trailing-eligible positions, 113 had a negative initial floor and 45
  had a positive initial floor. This is accepted as the explicit consequence
  of giving positions wider room immediately after activation.
- v2.3.1 produced 13 historical signal marks and no nonpositive signal marks.
  The other 134 v2.3.0-only signals are classified hold/censored, not proven
  gains; exact counterfactual settlement is not claimed.
- Focused tests, syntax checks, all release-relevant tests, and the unit suite
  through the known example-template fixture boundary passed. The remaining
  tests after that boundary were also run directly and passed.
