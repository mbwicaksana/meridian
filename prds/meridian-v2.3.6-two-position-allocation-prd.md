# Meridian v2.3.6 Two-Position Allocation PRD

## Status

- Release: v2.3.6
- Decision date: 2026-09-04
- Config migration: installed `maxPositions` from 3 to 2
- Persistent schema migration: none

## Problem

Remaining-slots sizing currently accepts maximums of three or four positions.
Historical equal-allocation replay over all 457 valid trades found that two
larger slots produced a higher simulated return than three smaller slots, at the
cost of materially higher concentration and drawdown. The operator has selected
the aggressive two-position policy to deploy available capital sooner.

## Policy

When `activePositionTierSizingEnabled=false`, accept `maxPositions` 2, 3, or 4.
For max 2:

| Active before deploy | Divisor | Allocation |
|---:|---:|---|
| 0 | 2 | half of deployable free SOL |
| 1 | 1 | all remaining deployable free SOL, subject to cap/floor |
| 2 | blocked | `max_positions_reached` |

The unchanged authority is:

```text
deployable free SOL = authoritative wallet SOL - gasReserve
divisor = maxPositions - activePositions
raw amount = deployable free SOL / divisor
amount = floor(min(raw amount, maxDeployAmount), 2 decimals)
```

The installed policy moves to max 2. The compiled fallback remains max 4. Max 3
and max 4 remain supported rollback/operator choices. Active-tier mode remains
valid only as `true + maxPositions=8`.

## Historical Evidence

All available valid trade intervals from 2026-08-20 through 2026-09-04 were
replayed with `$1,000` initial capital and historical settled PnL percentages:

| Metric | Max 2 | Max 3 |
|---|---:|---:|
| Accepted trades | 377 | 442 |
| Skipped trades | 80 | 15 |
| Simulated profit | `$736.64` | `$648.13` |
| Simulated return | `73.66%` | `64.81%` |
| Max realized drawdown | `14.45%` | `9.12%` |
| Largest simulated loss | `-$236.80` | `-$140.27` |

Max 2 exceeded max 3 by `$88.50` per `$1,000`. It remained ahead after removing
PUMPCAT, removing the three worst trades, and winsorizing losses at `-10%`.
However, the recent max-3 production cohort favored max 3 and showed lower
drawdown. This release explicitly accepts that concentration risk based on the
operator's full-history decision rule.

The 65 marginal third-slot trades had `+$116.13` nominal historical PnL and a
`73.85%` win rate. Max 2 wins through larger allocation/compounding, not because
third-slot opportunities were poor.

## Safety Invariants

1. Wallet identity and a fresh complete position scan remain mandatory.
2. Live deploy reservations consume slots.
3. `gasReserve` is subtracted exactly once.
4. `maxDeployAmount` caps both max-2 slots.
5. Amounts are floored and never rounded upward.
6. Amounts below `deployAmountSol` remain blocked.
7. Active count 2 blocks before a zero divisor is possible.
8. Explicit amount cannot bypass max positions or sizing-config validation.
9. Duplicate pool and duplicate exact base mint remain blocked.
10. Remaining-slots mode keeps canonical passthrough and multiplier 1.
11. Final lower-boundary sizing/config checks remain authoritative before signing.
12. Existing positions are not resized, topped up, closed, or rebalanced.
13. If max 2 is installed while more than two positions are open, new entries
    fail closed while management and exits continue.
14. No screening, trailing, stop-loss, range, transaction, or auto-swap policy
    changes are part of this release.

## Scope

1. Change `REMAINING_SLOTS_MIN_POSITIONS` from 3 to 2.
2. Update setup validation and guidance.
3. Extend sizing/final-boundary/simulator tests for max 2.
4. Extend the historical report to compare max 2, 3, and 4.
5. Update examples, active documentation, release version surfaces, and installed
   max-position configuration.

## Test Matrix

1. Max 2 divisors are exactly `2/1`.
2. Max 2 blocks the third position.
3. Max 3 and max 4 behavior is unchanged.
4. Remaining-slots accepts only safe integers 2 through 4.
5. Active-tier accepts only `true + 8`.
6. Final deploy integration accepts max 2 and preserves canonical passthrough.
7. Reserve, cap, floor, minimum, scan, identity, and reservation regressions pass.
8. Simulator reports max 2 versus max 3 using deterministic chronology.
9. All root/dashboard/runtime versions identify v2.3.6.
10. Full regression suite passes.

## Acceptance Criteria

1. Installed max 2 authorizes half deployable free SOL at zero active positions
   and remaining deployable free SOL at one active position.
2. Every invariant and focused test passes.
3. Adversarial review finds no release-blocking sizing, concentration-reporting,
   transaction, or migration issue.
4. Only v2.3.6 scope is committed; unrelated worktree changes remain uncommitted.
5. Runtime restarts through tmux and reports v2.3.6 LIVE with healthy pollers.
