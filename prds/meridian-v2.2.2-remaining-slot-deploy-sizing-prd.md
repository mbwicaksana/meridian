# Meridian v2.2.2 Remaining-Slot Deploy Sizing PRD

## Status

- Owner: Meridian
- Target version: 2.2.2
- Created: 2026-08-09
- Status: implemented and verified; production rollout not started
- Scope: calculate automatic canonical deploy amounts from deployable free SOL
  divided by the number of remaining position slots

Implementation and verification are complete. This document does not authorize
configuration, process, wallet, position, on-chain, restart, or production
rollout changes; production rollout requires separate approval.

## SemVer Decision

The target version is `2.2.2`, advancing from `2.2.1`.

This is a PATCH release because it corrects automatic capital allocation within
the existing `maxPositions`, `gasReserve`, `maxDeployAmount`, minimum-deploy, and
age-aware sizing contracts. It does not add a configuration key, change the
deploy tool schema, migrate persisted data, or alter existing open positions.

## Intent

Allocate deployable wallet SOL evenly across the position slots that remain at
the moment of final deploy authorization. As slots are consumed, later automatic
deployments receive an updated share of the free SOL still available.

The canonical sizing formula becomes:

```text
deployableFreeSol = max(0, freeWalletSol - gasReserve)
remainingSlots    = maxPositions - openPositions
rawCanonicalSol   = deployableFreeSol / remainingSlots
canonicalSol      = floorToCents(min(rawCanonicalSol, maxDeployAmount))
```

The existing base-mint age-aware policy is then applied exactly once to
`canonicalSol`:

```text
finalAutomaticSol = existingAgeAwarePolicy(canonicalSol)
```

This release changes only the canonical amount supplied to that policy. It does
not change first-versus-repeat classification, token-age tiers, multipliers,
minimum clamping, exposure-ledger authority, or explicit-override semantics.

## Problem

The current canonical calculator values the complete portfolio in SOL-equivalent
terms and divides it by the configured maximum position count:

```text
(portfolioSolEquivalent - gasReserve) / maxPositions
```

That denominator remains constant even when some position slots are already
occupied. A final available slot can therefore receive only the original equal
portfolio target while materially more deployable SOL remains in the wallet.

Production telemetry for the MANLET-SOL deployment demonstrated the issue:

```text
free wallet SOL:          2.922103
gas reserve:              0.1
open positions:           3
max positions:            4
portfolio SOL-equivalent: 7.770662790697674
old raw canonical amount: 1.9176656976744186
old canonical amount:     1.91
age-aware multiplier:     1.00
submitted amount:         1.91
```

The wallet had one remaining slot and approximately `2.82 SOL` deployable after
reserve, but the old constant-denominator formula authorized only `1.91 SOL`.
The existing final-slot branch can reduce an unfundable equal target; it cannot
increase a fundable target to use the remaining deployable SOL.

## Decision Summary

| Area | v2.2.2 decision |
|---|---|
| Automatic canonical capital basis | Active wallet's authoritative free SOL |
| Deployable free SOL | `max(0, freeWalletSol - gasReserve)` |
| Denominator | `maxPositions - openPositions` |
| Reserve treatment | Subtract once before division |
| Position count | Fresh definitive active-wallet scan at final authorization |
| Live deploy reservations | Continue subtracting before canonical sizing |
| Canonical cap | Existing `maxDeployAmount` |
| Canonical rounding | Floor to two decimal SOL precision |
| Age-aware policy | Unchanged and applied exactly once after canonical sizing |
| First/repeat identity | Unchanged: active wallet plus exact base mint |
| Minimum automatic deploy | Existing `deployAmountSol` contract unchanged |
| Explicit current-request amount | Existing override semantics unchanged |
| Portfolio valuation | Observability only; no longer sizing authority |
| Static valuation fallback | Not used to select an automatic amount |
| Final slot | Uses all deployable free SOL up to `maxDeployAmount`, before age multiplier |
| Existing positions | Never resized, topped up, closed, or rebalanced |
| Dependencies/services | Do not add |

## Goals

1. Divide deployable free SOL by the exact number of currently remaining slots.
2. Allow the fourth of four positions to use free SOL minus reserve, up to
   `maxDeployAmount`, before the existing age-aware multiplier is applied.
3. Recalculate the amount from fresh wallet and position authority immediately
   before deployment.
4. Preserve sufficient SOL for the configured gas reserve.
5. Preserve the complete v2.2.0 base-mint age-aware sizing matrix and exposure
   ledger behavior.
6. Preserve maximum-position, minimum-deploy, duplicate, daily-cap, blackout,
   wallet-identity, finality, and reconciliation protections.
7. Produce telemetry that makes the complete remaining-slot calculation
   auditable.
8. Keep explicit operator amounts under their existing safety and provenance
   contract.

## Non-Goals

1. Changing `maxPositions`, `gasReserve`, `maxDeployAmount`, `deployAmountSol`,
   `minSolToOpen`, or `positionSizePct` configuration values.
2. Changing the token-age eligibility filter or maximum token age.
3. Changing first-versus-repeat exposure classification.
4. Changing any age-aware multiplier:
   - `6-<12h`: first `25%`, repeat `100%`;
   - `12-<24h`: first `25%`, repeat `50%`;
   - `>=24h`: first `100%`, repeat `100%`.
5. Changing the existing `0.5 SOL` production minimum or its clamp behavior.
6. Using total portfolio value, position PnL, unclaimed fees, token balances, or
   projected close value as deployable capital.
7. Automatically withdrawing, closing, rebalancing, or topping up an existing
   position to fund a new deployment.
8. Spending the configured gas reserve.
9. Guaranteeing that all wallet SOL above reserve is deployed when the age-aware
   policy applies a multiplier below `100%`.
10. Changing screening, Opportunity Poller, stop-loss, trailing-TP, OOR,
    low-yield, daily-cap, or close behavior.
11. Adding a database, daemon, queue, external service, or dependency.

## Definitions

- **Free wallet SOL**: authoritative native SOL balance for the active wallet,
  adjusted by any existing live deployment reservations before sizing.
- **Open positions**: definitive active-wallet positions returned by the fresh
  final-admission scan, including existing reservation adjustments.
- **Remaining slots**: `maxPositions - openPositions`.
- **Deployable free SOL**: free wallet SOL minus the configured gas reserve,
  bounded at zero.
- **Canonical amount**: automatic base amount after remaining-slot division,
  `maxDeployAmount` cap, and cent flooring, but before age-aware sizing.
- **Final automatic amount**: canonical amount after the existing age-aware
  policy and minimum rules are applied.
- **Explicit override**: an amount supplied through the existing trusted
  current-request operator provenance path.

## Authoritative Sizing Contract

### Preconditions

Automatic sizing must fail closed unless all of the following are authoritative
and valid:

1. the active wallet identity;
2. a finite nonnegative free SOL balance for that wallet;
3. a fresh, complete position scan bound to the same wallet;
4. definitive exposure identity for every open position;
5. a positive integer `maxPositions`;
6. finite valid `gasReserve`, `maxDeployAmount`, and `deployAmountSol`; and
7. no unresolved condition already prohibited by deploy admission.

This release must not convert wallet, scan, identity, or configuration failures
into a fallback amount.

### Calculation order

For an automatic deploy with no explicit current-request amount:

```text
1. Obtain the final authoritative wallet balance.
2. Obtain the final definitive active-wallet position scan.
3. Apply existing live deployment reservations to both authorities.
4. Block when openPositions >= maxPositions.
5. remainingSlots = maxPositions - openPositions.
6. deployableFreeSol = max(0, freeWalletSol - gasReserve).
7. rawCanonicalSol = deployableFreeSol / remainingSlots.
8. cappedCanonicalSol = min(rawCanonicalSol, maxDeployAmount).
9. canonicalSol = floor(cappedCanonicalSol * 100) / 100.
10. Apply the existing base-mint age-aware policy exactly once.
11. Run every existing final balance, reserve, minimum, and admission check.
12. Submit only the final authorized amount.
```

The implementation must not subtract `gasReserve` once per remaining slot. The
reserve is a wallet-level reserve and is subtracted exactly once before division.

### Rounding

Canonical sizing floors, never rounds to nearest, at two decimal SOL precision:

```text
floorToCents(value) = floor(value * 100) / 100
```

The existing age-aware policy continues to perform its current integer-cent
multiplier calculation and floor behavior. No additional rounding rule is added.

### Maximum amount

`maxDeployAmount` remains a hard cap on the canonical amount:

```text
canonicalSol <= maxDeployAmount
```

The age-aware policy must never increase the final amount above the canonical
amount. The existing minimum clamp may raise a reduced desired amount only within
the current policy contract and never above canonical authority.

### Minimum amount

If the canonical amount is below the existing automatic minimum, deployment
remains blocked. This release does not authorize a minimum clamp that spends the
reserve or exceeds canonical authority.

### Final-slot behavior

When `openPositions == maxPositions - 1`:

```text
remainingSlots  = 1
canonicalSol    = floorToCents(
                    min(freeWalletSol - gasReserve, maxDeployAmount)
                  )
```

The existing age-aware multiplier is still applied afterward. Therefore:

1. a `100%` multiplier may use all deployable free SOL up to the cap;
2. a `50%` or `25%` multiplier intentionally leaves additional SOL free; and
3. remaining wallet balance after a reduced multiplier must not be redistributed
   around the risk policy or added back into the same deployment.

### Explicit override

This release does not change explicit current-request amount behavior. A trusted
explicit amount bypasses automatic canonical resizing under the existing v2.2.0
contract, while universal wallet, position-count, reserve, ledger, identity, and
on-chain safety checks remain mandatory.

## Worked Examples

All examples use:

```text
maxPositions:    4
gasReserve:      0.1 SOL
maxDeployAmount: 10 SOL
```

### No open positions, 10 SOL free

```text
remainingSlots    = 4 - 0 = 4
deployableFreeSol = 10 - 0.1 = 9.9
rawCanonicalSol   = 9.9 / 4 = 2.475
canonicalSol      = 2.47
```

Example policy outcomes:

```text
25% multiplier  -> desired 0.61 SOL, final 0.61 SOL
50% multiplier  -> desired 1.23 SOL, final 1.23 SOL
100% multiplier -> final 2.47 SOL
```

The `50%` line is illustrative only. Which multiplier applies remains determined
by the unchanged age-aware policy matrix.

### One open position, 4 SOL free

```text
remainingSlots    = 4 - 1 = 3
deployableFreeSol = 4 - 0.1 = 3.9
rawCanonicalSol   = 3.9 / 3 = 1.3
canonicalSol      = 1.30
```

Example policy outcomes:

```text
25% multiplier  -> desired 0.32 SOL, final 0.50 SOL by existing minimum clamp
50% multiplier  -> final 0.65 SOL
100% multiplier -> final 1.30 SOL
```

### One open position, 7 SOL free

```text
remainingSlots    = 3
deployableFreeSol = 7 - 0.1 = 6.9
rawCanonicalSol   = 6.9 / 3 = 2.3
canonicalSol      = 2.30
100% final        = 2.30 SOL
```

### Three open positions, MANLET production balance

```text
remainingSlots    = 4 - 3 = 1
deployableFreeSol = 2.922103 - 0.1 = 2.822103
rawCanonicalSol   = 2.822103 / 1 = 2.822103
canonicalSol      = 2.82
age tier          = >=24h
exposure class    = first
multiplier        = 100%
final amount      = 2.82 SOL
```

Transaction fees, account rent, and execution details may make the resulting
post-deploy wallet balance differ slightly from exactly `0.1 SOL`. Final
transaction construction must still satisfy the existing balance and reserve
safety checks.

### Final slot with a reduced age multiplier

```text
freeWalletSol     = 2.92
remainingSlots    = 1
canonicalSol      = floorToCents(2.92 - 0.1) = 2.82
multiplier        = 50%
final amount      = 1.41 SOL
```

The undeployed remainder is intentional. The remaining-slot formula defines the
canonical opportunity size; it does not override age-aware risk reduction.

### Maximum deploy cap

```text
freeWalletSol     = 50
openPositions     = 3
remainingSlots    = 1
deployableFreeSol = 49.9
rawCanonicalSol   = 49.9
maxDeployAmount   = 10
canonicalSol      = 10.00
```

## Functional Requirements

### FR-1: Free-SOL authority

Automatic canonical sizing must use authoritative free wallet SOL. Portfolio
SOL-equivalent value must not affect the authorized amount.

### FR-2: Remaining-slot denominator

The denominator must equal `maxPositions - openPositions` from the same final
position authority used for deploy admission.

### FR-3: Reservation awareness

Concurrent live deployment reservations must continue to reduce available free
SOL and slots before sizing. Two concurrent attempts must not independently size
against the same capital or slot.

### FR-4: Reserve preservation

The calculator must subtract the configured wallet-level gas reserve once before
division. Final admission must reject an amount that cannot preserve reserve.

### FR-5: Age-aware composition

The output canonical amount must enter the unchanged
`BASE_MINT_AGE_AWARE_SIZING_V1` policy. That policy must be applied exactly once.

### FR-6: No valuation fallback

An unavailable or malformed portfolio valuation must not force a smaller static
fallback because portfolio valuation is no longer an input to automatic sizing.
Wallet or definitive position authority failures must remain blocked.

### FR-7: All entry paths

The same calculation must govern every automatic missing-amount deployment path,
including scheduled screening, management-triggered screening, Opportunity
Poller-origin screening, Telegram cached candidates, TTY/REPL, and LLM-mediated
tool calls.

### FR-8: No existing-position mutation

The change applies only when authorizing a new automatic deployment. It must not
alter deployed principal, tracked state, range, or management behavior for an
existing position.

## Telemetry Requirements

Every automatic sizing decision must make the following values auditable:

```text
free_sol
gas_reserve_sol
deployable_free_sol
max_positions
open_positions
remaining_slots
raw_amount_sol
amount_sol
max_deploy_amount_sol
status
block_code
scan_source
scan_id
scan_observed_at
wallet
```

Telemetry requirements:

1. `raw_amount_sol` records deployable free SOL divided by remaining slots before
   cap and cent flooring.
2. `amount_sol` records canonical SOL after cap and cent flooring, before the
   age-aware policy.
3. `remaining_slots` must be emitted explicitly; consumers must not infer it from
   unrelated state.
4. The age-aware decision event continues to record canonical amount,
   classification, tier, multiplier, desired amount, and adjusted amount.
5. Portfolio valuation fields may remain temporarily for diagnostics, but must be
   clearly non-authoritative and must not be required for successful sizing.
6. The old `equal_target_sol` name should not describe the new authority unless
   its semantics and consumers are explicitly migrated. New telemetry should use
   a remaining-slot-specific name or document `amount_sol` as canonical authority.
7. No wallet secret, signing key, API credential, or private transaction material
   may enter telemetry.

## Failure Behavior

| Condition | Required result |
|---|---|
| Invalid wallet identity or SOL balance | Block |
| Incomplete or mismatched position scan | Block |
| Missing position exposure identity | Block |
| `openPositions >= maxPositions` | Block with maximum-position reason |
| `remainingSlots <= 0` | Block; never divide |
| Invalid sizing configuration | Block |
| Canonical amount below automatic minimum | Block |
| Final amount cannot preserve reserve | Block |
| Age evidence or exposure authority invalid | Existing age-aware fail-closed behavior |
| Portfolio valuation unavailable | Do not block solely for valuation; size from authoritative free SOL |

## Acceptance Criteria

### Calculation

1. With `10 SOL`, zero open positions, four maximum positions, and `0.1 SOL`
   reserve, canonical amount is `2.47 SOL`.
2. With `4 SOL`, one open position, four maximum positions, and `0.1 SOL`
   reserve, canonical amount is `1.30 SOL`.
3. With `7 SOL`, one open position, four maximum positions, and `0.1 SOL`
   reserve, canonical amount is `2.30 SOL`.
4. With `2.922103 SOL` and three of four positions open, canonical amount is
   `2.82 SOL`.
5. The canonical amount never exceeds `maxDeployAmount`.
6. Gas reserve is subtracted once, not once per slot.
7. Every canonical amount is floored to two decimals.

### Policy preservation

8. Exact age boundaries and first/repeat outcomes from v2.2.0 remain unchanged.
9. A `6-<12h` first exposure still receives `25%` of the new canonical amount.
10. A `6-<12h` repeat exposure still receives `100%`.
11. A `12-<24h` first exposure still receives `25%`.
12. A `12-<24h` repeat exposure still receives `50%`.
13. An eligible `>=24h` exposure still receives `100%` regardless of first or
    repeat classification.
14. Existing minimum clamping and below-minimum blocking remain unchanged.
15. Age-aware sizing is never applied twice.

### Safety

16. A complete active-wallet scan remains mandatory.
17. A wallet/scan identity mismatch remains blocked.
18. The fifth position remains blocked when `maxPositions=4`.
19. Concurrent reservations cannot oversubscribe free SOL or remaining slots.
20. Explicit override behavior and universal safety blocks remain unchanged.
21. Existing positions are not mutated by deployment sizing.

### Observability

22. Sizing telemetry includes `remaining_slots` and all inputs needed to
    reproduce canonical amount.
23. Age-aware telemetry shows the new canonical amount and unchanged multiplier.
24. Production dry verification can reconstruct each authorized amount without
    using portfolio valuation.

## Test Requirements

Implementation must include deterministic coverage for:

1. zero, one, two, and three open positions with `maxPositions=4`;
2. a final slot consuming free SOL minus reserve at a `100%` multiplier;
3. a final slot intentionally retaining SOL at `25%` and `50%` multipliers;
4. cent-floor boundaries;
5. `maxDeployAmount` capping;
6. canonical amount below minimum;
7. an age-reduced amount clamped to the existing minimum;
8. insufficient balance after reservation adjustment;
9. maximum positions reached;
10. incomplete scan, wallet mismatch, and invalid exposure identity;
11. portfolio valuation absence not changing or blocking free-SOL sizing;
12. live reservation adjustment preventing concurrent oversubscription;
13. explicit override preservation;
14. one integration path from automatic deploy admission through final
    age-aware amount authorization; and
15. telemetry field values for representative calculations.

Required verification before rollout:

```text
focused deploy-sizing tests
base-mint age-aware sizing tests
final deploy integration tests
executor provenance and safety tests
full Meridian test suite
syntax checks
git diff --check
```

## Rollout Plan

1. Implement and test without changing production configuration.
2. Verify that all automatic entry paths use the same final lower-level sizing
   authority.
3. Run deterministic examples from this PRD against the implementation.
4. Start in non-submitting verification or equivalent controlled validation and
   inspect sizing plus age-policy telemetry.
5. Confirm that `remaining_slots`, canonical amount, multiplier, and final amount
   reconcile exactly.
6. Restart the normal runtime only under separate rollout approval.
7. Closely inspect the first production sizing decision for each open-position
   count encountered.

No configuration migration is required.

## Rollback Plan

Rollback restores the previous portfolio-SOL-equivalent divided-by-
`maxPositions` canonical calculator and its prior telemetry semantics.

Rollback must not:

1. close, resize, or rebalance positions opened under v2.2.2;
2. remove or rewrite confirmed base-mint exposure history;
3. alter trade history or accounting records; or
4. change current production configuration.

Because each deployment persists its actual authorized amount and age-policy
decision, positions opened under this release remain interpretable after code
rollback.

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Later slots become larger than earlier slots | This is intended remaining-capital allocation; preserve age policy and hard cap |
| Final slot leaves too little SOL for operations | Subtract gas reserve first and retain final balance safety checks |
| Age multiplier is accidentally bypassed | Keep policy composition separate and test each tier/classification |
| Age multiplier is applied twice | Preserve one lower-level authority and assert integration output |
| Concurrent deploys size against the same balance | Apply durable live reservations before sizing and retain admission serialization |
| Wallet token value is mistaken for spendable SOL | Use native free SOL only |
| Telemetry consumers misread old equal target fields | Add explicit remaining-slot telemetry and migrate semantic labels |
| Larger final deployment increases concentration | Preserve `maxDeployAmount`, age-aware reduction, and all entry-risk checks |

## Release Gate

The release is ready for rollout only when:

1. all acceptance criteria have automated coverage where practical;
2. focused and full tests pass;
3. the four operator examples reproduce the specified canonical amounts;
4. age-aware policy fixtures produce unchanged classifications and multipliers;
5. telemetry reproduces canonical and final amounts exactly;
6. no production configuration, wallet, existing position, or historical record
   was modified during implementation; and
7. production restart and rollout receive separate approval.
