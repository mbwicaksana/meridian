# Meridian v2.3.3 Profit-Locking Trailing Tier PRD

## Status

- Release: v2.3.3
- Decision date: 2026-08-30
- Config migration: none
- Persistent schema migration: none

## Problem

v2.3.2 uses a `1.5 pp` nominal trailing drop after a confirmed peak moves above
`1%` and remains below `5%`. With signed trailing execution, an activating peak
between `1.01%` and `1.49%` produces a negative initial floor and can return a
confirmed winner to a loss before closing.

The clean v2.3.2 cohort contains 38 closed trades deployed after the v2.3.2
runtime started at `2026-08-28T15:25:37.625Z`. Replaying the same signed
valuation, identity, freshness, and two-tick rules produced:

| Metric | v2.3.2 | Proposed v2.3.3 |
|---|---:|---:|
| Trailing-eligible trades | 26 | 26 |
| Trailing signals | 21 | 25 |
| Mean PnL at signal | `+0.29%` | `+0.8172%` |
| Median PnL at signal | `+0.03%` | `+0.74%` |
| Negative signals | 10 | 3 |
| Historical v2.3.2 signals lost | n/a | 0 |

The proposed policy produced a `+$15.58` historical proxy advantage after
subtracting the observed opportunity cost of four additional earlier exits.
This is observed-information evidence, not guaranteed counterfactual
settlement.

## Policy

Keep the installed activation and base config:

```text
trailingTakeProfit = true
trailingTriggerPct = 1
trailingDropPct = 0.5
```

Use this nominal tier schedule:

| Confirmed peak PnL | Nominal trailing drop |
|---:|---:|
| `<1%` | trailing remains inactive |
| `>=1%` and `<5%` | configured base, installed `0.5 pp` |
| `>=5%` and `<10%` | `2.0 pp` |
| `>=10%` | `2.5 pp` |

Do not add `1-3%` or `3-5%` buckets. The tested bucket variants underperformed
the flat sub-5% policy on the clean v2.3.2 cohort.

## Invariants

1. The persisted floor remains monotonically non-decreasing:
   `max(previousFloor, peak - nominalDrop)`.
2. Existing persisted floors are never lowered during rollout.
3. Confirmed peak authority remains positive-only.
4. Direct take profit remains positive-only.
5. An already-armed trailing floor retains v2.3.2 signed authority.
6. Structural eligibility, reported authority, cross-source divergence,
   observation identity, freshness, coherence, and two-tick confirmation remain
   mandatory.
7. Fabricated or suspicious price-failure observations remain blocked.
8. Stop loss, stagnation, low-yield, OOR, and manual close behavior is unchanged.

## Implementation

Change only `getDynamicTrailingDrop` production behavior below `5%`. Preserve
the v2.3.2 replay function and add a v2.3.3 replay function so release evidence
remains reproducible.

No new config keys are introduced. The installed `trailingDropPct` remains the
sub-5% authority and invalid-peak fallback.

## Test Matrix

Test all tier boundaries and representative values:

| Peak | Expected drop |
|---:|---:|
| `0.99` | `0.5` from pure-function fallback; caller remains inactive |
| `1.00` | `0.5` |
| `1.01` | `0.5` |
| `4.99` | `0.5` |
| `5.00` | `2.0` |
| `9.99` | `2.0` |
| `10.00` | `2.5` |
| `15.00` | `2.5` |

Also cover custom base fallback, invalid/non-finite input, activation below and
at the threshold, exact floor breach, above-floor hold, 5% and 10% transitions,
persisted-floor ratcheting, signed two-tick execution, duplicate/recovery
behavior through v2.3.2 regressions, and fabricated tick rejection.

The operator historical replay used for the rollout decision must report:

- 38 closed v2.3.2-cohort trades;
- 21 v2.3.2 signals versus 25 v2.3.3 signals;
- zero v2.3.2 signals lost;
- negative signals reduced from 10 to 3;
- 15 common paths move earlier and none move later; and
- mean signal PnL moves from `+0.29%` to `+0.8172%`.

Wallet trade history and logs are intentionally excluded from the release tree.
Committed tests therefore must not depend on those local files. Deterministic
synthetic replay tests must cover sub-5% v2.3.3-only signals, earlier common
signals, signed negative v2.3.2 comparison, unchanged `1%`, `5%`, and `10%`
boundaries, and fabricated observation rejection.

## Rollout And Evaluation

1. Release as v2.3.3 and restart through the existing tmux runtime owner.
2. Verify exactly one runtime process and v2.3.3 operator headers.
3. Preserve a rollout baseline containing the clean historical replay metrics.
4. Review after at least 20-30 new trailing-eligible closed trades.
5. Report the review by peak tiers `1-5%`, `5-10%`, and `>=10%`.
6. Specifically report signal PnL, signed negative exits, later observed peak,
   settlement, holding time, and runner opportunity cost.
7. Do not change the `5-10%` or `>=10%` tiers until those cohorts have enough
   observations for a separate decision.

## Acceptance Criteria

1. Production and v2.3.3 replay tier boundaries match this PRD.
2. No config or persistent-state migration occurs.
3. All focused, signed-authority, syntax, and release-version tests pass.
4. Deterministic synthetic replay covers every changed policy path.
5. Release docs and root/dashboard version surfaces identify v2.3.3.
6. Runtime restarts under tmux with one healthy v2.3.3 process.
