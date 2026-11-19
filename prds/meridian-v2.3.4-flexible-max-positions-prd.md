# Meridian v2.3.4 Flexible Max Positions PRD

## Status

- Release: v2.3.4
- Decision date: 2026-08-31
- Config migration: none
- Persistent schema migration: none

## Problem

Remaining-slots sizing already computes deploy amount as deployable free SOL
divided by the exact number of remaining slots, but its validator hard-codes
`maxPositions: 4`. An operator cannot select a three-position portfolio without
triggering `sizing_config_invalid`, even though the arithmetic is naturally
defined for three positions.

## Policy

When `activePositionTierSizingEnabled=false`, accept either:

```text
maxPositions = 3
maxPositions = 4
```

Allocation must be:

| Maximum | Active before deploy | Divisor | Meaning |
|---:|---:|---:|---|
| 3 | 0 | 3 | first trade receives deployable free SOL / 3 |
| 3 | 1 | 2 | second trade receives remaining deployable free SOL / 2 |
| 3 | 2 | 1 | third trade receives remaining deployable free SOL |
| 3 | 3 | blocked | maximum reached |
| 4 | 0 | 4 | first trade receives deployable free SOL / 4 |
| 4 | 1 | 3 | second trade receives remaining deployable free SOL / 3 |
| 4 | 2 | 2 | third trade receives remaining deployable free SOL / 2 |
| 4 | 3 | 1 | fourth trade receives remaining deployable free SOL |
| 4 | 4 | blocked | maximum reached |

The allocation authority remains:

```text
deployable free SOL = authoritative free wallet SOL - gasReserve
divisor = maxPositions - activePositions
amount = floor(min(deployable free SOL / divisor, maxDeployAmount), 2 decimals)
```

The installed and product default remains max 4. This release enables operator
choice; it does not automatically migrate a live installation to max 3.

## Separate Active-Tier Mode

`activePositionTierSizingEnabled=true` remains unchanged and valid only with
`maxPositions=8`. Its divisors remain `4` for active counts `0-3` and `1` for
active counts `4-7`.

All other pairs fail closed:

```text
false + maxPositions <3 or >4 -> sizing_config_invalid
true  + maxPositions !=8      -> sizing_config_invalid
```

## Invariants

1. Wallet identity and complete fresh position scan remain mandatory.
2. Live deployment reservations count as active positions.
3. `gasReserve` is subtracted exactly once.
4. `maxDeployAmount` caps every slot.
5. Amounts are floored, never rounded upward.
6. Amounts below `deployAmountSol` fail closed.
7. Existing age-aware sizing behavior is unchanged: disabled remaining-slots
   mode uses canonical passthrough; active-tier mode retains age-aware sizing.
8. No transaction, exposure-ledger, entry-filter, or exit policy changes.

## Historical Simulation Evidence

An operator-local observed interval replay found a maximum overlap of four.
With historical sizes held fixed, the marginal fourth slot added 15 trades and
`+$32.01`. With equal allocation from the same `$1,000` initial capital, max 3
produced a higher simulated return but larger concentration drawdown. These
results motivate flexibility rather than forcing one setting globally.

Trade history is wallet-local and intentionally excluded from Git. These values
are operator decision evidence, not a clean-checkout release fixture. The
committed synthetic simulator test covers capacity, allocation, and chronological
close accounting without requiring private history.

The committed simulator must disclose that skipped trades do not generate
replacement opportunities and historical PnL paths remain fixed after policy
divergence.

## Test Matrix

1. Max 3 divisors `3/2/1` and block at active count 3.
2. Max 4 divisors `4/3/2/1` and block at active count 4.
3. Max 2 and max 5 fail closed in remaining-slots mode.
4. Active-tier `true + 8` remains valid; other active-tier limits fail closed.
5. Final deploy integration covers the final available slot for max 3 and max 4.
6. Reserve subtraction, cap, floor, minimum amount, identity, scan completeness,
   and live reservation regressions remain green.
7. Setup validation accepts only the three approved pairs.
8. Root/dashboard/runtime version surfaces identify v2.3.4.

## Acceptance Criteria

1. Operators may set max 3 or max 4 in remaining-slots mode and restart.
2. Divisors exactly match this PRD.
3. Installed live config remains max 4 unless explicitly changed by operator.
4. Focused sizing, integration, simulator, syntax, and version tests pass.
5. No unrelated config, sniper, screening, or exit changes enter the release
   commit.
