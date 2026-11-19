# Meridian v2.2.3 Active-Position-Tier Deploy Sizing PRD

## Status

- Owner: Meridian
- Target version: 2.2.3
- Created: 2026-08-10
- Status: implemented and verified; production rollout not started
- Scope: increase the concurrent-position limit to eight and select automatic
  canonical deploy sizing from the current active-position tier

Implementation, verification, and offline configuration preparation are complete. This document
does not authorize process, wallet, position, restart, or on-chain changes.
Production rollout requires separate approval.

## SemVer Decision

The target version is `2.2.3`, advancing from `2.2.2`.

This is a PATCH release because it revises the automatic capital-allocation
formula and installed position limit within the existing deploy, age-aware
sizing, exposure-ledger, and safety architecture. It does not change the deploy
tool schema, add a dependency, migrate existing positions, or alter explicit
operator-amount semantics.

## Intent

Allow up to eight concurrent positions while reserving one quarter of currently
deployable free SOL for each automatic deployment when fewer than four positions
are active. Once four or more positions are active, use all currently deployable
free SOL as the canonical amount before applying the existing age-aware
multiplier.

The sizing tier is determined only by the authoritative active-position count at
final deploy authorization:

```text
active positions 0-3 -> divisor 4
active positions 4-7 -> divisor 1
active positions 8+  -> blocked
```

If positions close and the active count falls below four, the next deployment
returns to divisor `4`. Deployment history, deployment ordinal, base-mint count,
and process lifetime do not determine the tier.

## Problem

Meridian v2.2.2 divides deployable free SOL by the number of remaining position
slots:

```text
remainingSlots  = maxPositions - activePositions
canonicalAmount = deployableFreeSol / remainingSlots
```

With age-aware multipliers below `100%`, each deployment may leave significant
SOL in the wallet. A four-position maximum then prevents the agent from using
that retained capital even when additional guarded candidates are available.

Simply raising `maxPositions` to eight while retaining the remaining-slot
formula would also change the first four deployments to divisors `8`, `7`, `6`,
and `5`. That is not the desired policy. The first four active-position states
must use a constant divisor of four, while later active-position states must stop
dividing the deployable free SOL.

## Authoritative Policy

### Canonical formula

For an automatic deploy with no trusted explicit current-request amount:

```text
deployableFreeSol = max(0, freeWalletSol - gasReserve)
activePositions   = definitiveOpenPositions + liveReservedPositionSlots

if activePositions >= maxPositions:
    block max_positions_reached
else if activePositions < 4:
    allocationTier    = "bootstrap_quarter"
    allocationDivisor = 4
else:
    allocationTier    = "retained_capital"
    allocationDivisor = 1

rawCanonicalSol = deployableFreeSol / allocationDivisor
canonicalSol = floorToCents(min(rawCanonicalSol, maxDeployAmount))
finalAutomaticSol = existingAgeAwarePolicy(canonicalSol)
```

Installed production configuration after rollout:

```text
maxPositions:    8
gasReserve:      0.1 SOL
maxDeployAmount: 10 SOL
deployAmountSol: 0.5 SOL
```

### Active-position authority

`activePositions` must come from the same final definitive active-wallet scan
used by lower-level deploy admission. Existing live deploy reservations must be
applied before sizing so concurrent attempts consume both capital and a position
slot.

The tier must not be derived from:

1. total historical deployments;
2. exposure-ledger confirmed deployment count;
3. base-mint first/repeat count;
4. trade-history row count;
5. positions pruned from local state;
6. deployment count since process restart; or
7. deployment count since release activation.

### Reversibility of the tier

The tier is recalculated for every final authorization. It is not sticky.

Example:

```text
five active positions
two positions close
three active positions remain
next deploy uses divisor 4
```

After that deployment confirms, four positions are active, so the following
automatic deploy uses divisor `1`.

## Decision Summary

| Area | v2.2.3 decision |
|---|---|
| Maximum concurrent positions | Increase installed value from `4` to `8` |
| Tier authority | Final active-position count after live reservations |
| Active positions `0-3` | Divide deployable free SOL by `4` |
| Active positions `4-7` | Divide deployable free SOL by `1` |
| Active positions `8+` | Block |
| Tier persistence | None; recalculate every authorization |
| Position closures | Can move the next deploy back to divisor `4` |
| Capital basis | Authoritative native free wallet SOL |
| Deployable SOL | `max(0, freeWalletSol - gasReserve)` |
| Canonical cap | Existing `maxDeployAmount` |
| Canonical rounding | Floor to two decimal SOL precision |
| Age-aware sizing | Unchanged and applied exactly once after canonical sizing |
| First/repeat identity | Unchanged: active wallet plus exact base mint |
| Minimum automatic deploy | Existing `deployAmountSol` contract unchanged |
| Explicit current-request amount | Existing override semantics unchanged |
| Portfolio valuation | Reporting only; not sizing authority |
| Existing positions | Never resized, topped up, closed, or rebalanced |
| Dependencies/services | Do not add |

## Goals

1. Permit up to eight concurrent guarded positions.
2. Use a constant divisor of four whenever zero through three positions are
   active.
3. Use all deployable free SOL as canonical capital whenever four through seven
   positions are active.
4. Return to divisor four whenever closures reduce the active count below four.
5. Preserve the configured wallet-level gas reserve.
6. Preserve `maxDeployAmount`, cent flooring, minimum deploy behavior, and final
   balance checks.
7. Preserve the complete base-mint age-aware first/repeat policy unchanged.
8. Prevent concurrent attempts from sizing against the same capital or slot.
9. Emit enough telemetry to reproduce the tier, divisor, canonical amount, and
   final age-adjusted amount.
10. Preserve every existing entry, identity, daily-cap, blackout, duplicate,
    finality, and reconciliation guard.

## Non-Goals

1. Allowing more than eight concurrent positions.
2. Changing `gasReserve`, `maxDeployAmount`, `deployAmountSol`,
   `fallbackMaxDeployAmount`, `positionSizePct`, or `minSolToOpen`.
3. Changing token-age eligibility or maximum token age.
4. Changing base-mint first-versus-repeat classification.
5. Changing any age-aware multiplier.
6. Redistributing capital after the age-aware multiplier reduces an amount.
7. Topping up or resizing an existing position.
8. Closing positions to make a slot available.
9. Using portfolio SOL-equivalent value, LP value, fees, PnL, or token balances
   as spendable native SOL.
10. Tracking a historical deployment ordinal for this policy.
11. Making the retained-capital tier sticky after it is first reached.
12. Changing explicit operator override behavior.
13. Changing screening, Opportunity Poller, range, stop-loss, trailing-TP, OOR,
    low-yield, claim, swap, daily-cap, or close behavior.
14. Adding a database, daemon, queue, external service, or dependency.

## Definitions

- **Definitive open positions**: active-wallet positions returned by the fresh,
  complete final-admission scan.
- **Live reserved position slots**: unresolved concurrent deploy reservations
  already counted by the existing reservation authority.
- **Active positions**: definitive open positions plus live reserved position
  slots after reservation adjustment.
- **Deployable free SOL**: authoritative free native SOL after subtracting live
  capital reservations and the configured wallet-level gas reserve.
- **Bootstrap-quarter tier**: active positions `0-3`, with allocation divisor
  `4`.
- **Retained-capital tier**: active positions `4-7`, with allocation divisor
  `1`.
- **Canonical amount**: amount after tier division, `maxDeployAmount` cap, and
  cent flooring, but before age-aware sizing.
- **Final automatic amount**: canonical amount after the existing age-aware
  policy and minimum rules.

## Age-Aware Policy Preservation

The existing matrix remains authoritative:

| Token age at authorization | First exact-base-mint exposure | Repeat exact-base-mint exposure |
|---|---:|---:|
| `< 6h` | blocked | blocked |
| `>= 6h` and `< 12h` | `25%` | `100%` |
| `>= 12h` and `< 24h` | `25%` | `50%` |
| `>= 24h` | `100%` | `100%` |

The selected tier produces the canonical amount. The age-aware policy is then
applied exactly once:

```text
desiredFinalSol = floorToCents(canonicalSol * ageMultiplier)
finalSol = existingMinimumAndCanonicalClamp(desiredFinalSol)
```

An age multiplier below `100%` may intentionally leave SOL in the wallet. The
remainder must not be added back into the same deployment.

## Calculation Order

For every automatic deployment:

1. Obtain a fresh authoritative wallet balance and wallet identity.
2. Obtain a fresh definitive active-wallet position scan.
3. Reconcile exposure admission through the existing authority.
4. Apply all live capital and position-slot reservations.
5. Validate the adjusted wallet and scan identities.
6. Set `activePositions` from the adjusted scan.
7. Block when `activePositions >= maxPositions`.
8. Subtract `gasReserve` exactly once from adjusted free SOL.
9. Select divisor `4` when `activePositions < 4`; otherwise select divisor `1`.
10. Divide deployable free SOL by the selected divisor.
11. Apply `maxDeployAmount` and floor to cents.
12. Block when canonical amount is below the existing automatic minimum.
13. Apply the existing age-aware policy exactly once.
14. Recompute policy and balance authority before signing as currently required.
15. Submit only the final authorized amount.

## Worked Examples

Unless otherwise stated:

```text
maxPositions:    8
gasReserve:      0.1 SOL
maxDeployAmount: 10 SOL
```

### Zero active positions

```text
freeWalletSol      = 10
activePositions    = 0
allocationDivisor  = 4
deployableFreeSol  = 9.9
rawCanonicalSol    = 9.9 / 4 = 2.475
canonicalSol       = 2.47
```

At a `50%` age-aware multiplier:

```text
finalSol = floorToCents(2.47 * 0.50) = 1.23 SOL
```

### Three active positions

```text
freeWalletSol      = 4
activePositions    = 3
allocationDivisor  = 4
deployableFreeSol  = 3.9
rawCanonicalSol    = 3.9 / 4 = 0.975
canonicalSol       = 0.97
```

At a `50%` multiplier, desired amount is `0.48 SOL`; the existing minimum policy
may clamp the final amount to `0.50 SOL` when canonical authority permits it.

### Four active positions

```text
freeWalletSol      = 4
activePositions    = 4
allocationDivisor  = 1
deployableFreeSol  = 3.9
rawCanonicalSol    = 3.9
canonicalSol       = 3.90
```

At a `50%` multiplier:

```text
finalSol = 1.95 SOL
```

### Seven active positions

```text
freeWalletSol      = 3
activePositions    = 7
allocationDivisor  = 1
deployableFreeSol  = 2.9
canonicalSol       = 2.90
```

At a `50%` multiplier:

```text
finalSol = 1.45 SOL
```

After confirmation, eight positions are active and further deployment is
blocked.

### Five positions fall to three

Initial state:

```text
activePositions = 5
allocationDivisor = 1
```

Two positions close before the next deployment:

```text
activePositions = 3
allocationDivisor = 4
canonicalSol = floorToCents(
  min((freeWalletSol - gasReserve) / 4, maxDeployAmount)
)
```

The historical fact that five positions were previously active has no effect.

### Cap behavior

```text
freeWalletSol      = 50
activePositions    = 4
allocationDivisor  = 1
deployableFreeSol  = 49.9
rawCanonicalSol    = 49.9
canonicalSol       = 10.00
```

`maxDeployAmount` remains authoritative.

### Live reservation boundary

If the definitive scan contains three positions and one concurrent deployment
has reserved a slot:

```text
definitiveOpenPositions = 3
reservedPositionSlots   = 1
activePositions         = 4
allocationDivisor       = 1
```

The concurrent reservation also reduces free SOL before the divisor is applied.

## Functional Requirements

### FR-1: Maximum positions

Installed production `maxPositions` must be exactly `8`. Every executor and
lower-level maximum-position guard must use the effective configured value.

### FR-2: Constant bootstrap divisor

Active-position counts `0`, `1`, `2`, and `3` must all select divisor `4`.
The divisor must not be `maxPositions`, remaining slots, or active positions.

### FR-3: Retained-capital divisor

Active-position counts `4`, `5`, `6`, and `7` must select divisor `1`.

### FR-4: Dynamic tier reversal

Closing positions must immediately affect the next fresh authorization. An
active count that falls from at least four to at most three must select divisor
`4` without restart, migration, or counter reset.

### FR-5: Reservation awareness

Live reserved capital and slots must be applied before tier selection. Concurrent
attempts must not both size from the same free SOL or active-position count.

### FR-6: Age-aware composition

The canonical output must enter `BASE_MINT_AGE_AWARE_SIZING_V1` unchanged and
exactly once.

### FR-7: All automatic entry paths

The same lower-level formula must govern scheduled screening,
management-triggered screening, Opportunity Poller-origin screening, Telegram,
TTY/REPL, LLM-mediated, and direct missing-amount deployments.

### FR-8: Explicit override preservation

Trusted current-request explicit amounts retain existing behavior, subject to
all universal wallet, reserve, slot, ledger, identity, and on-chain checks.

### FR-9: No existing-position mutation

Changing `maxPositions` and automatic sizing must not resize, close, top up, or
re-range any existing position.

## Telemetry Requirements

Every automatic sizing decision must include:

```text
event
status
amount_sol
raw_amount_sol
canonical_amount_sol
free_sol
gas_reserve_sol
deployable_free_sol
max_positions
active_positions
reserved_position_slots
allocation_tier
allocation_divisor
scan_source
scan_id
scan_observed_at
block_code
wallet
```

Required semantics:

1. `active_positions` is the adjusted count used by sizing.
2. `allocation_tier` is `bootstrap_quarter` or `retained_capital`.
3. `allocation_divisor` is exactly `4` or `1`.
4. `raw_amount_sol` is deployable free SOL divided by the selected divisor before
   cap and flooring.
5. `canonical_amount_sol` is the capped, cent-floored pre-age amount.
6. The age-aware telemetry continues to record canonical status, classification,
   tier, multiplier, desired amount, adjusted amount, and minimum clamp.
7. Telemetry must not include wallet secrets, signing keys, API credentials, or
   private transaction material.

The recommended successful sizing status is:

```text
active_position_tier_allocation
```

The old `remaining_slot_allocation` name must not describe this policy because
remaining slots no longer determine the divisor.

## Failure Behavior

| Condition | Required result |
|---|---|
| Invalid wallet identity or SOL balance | Block |
| Incomplete, stale, or mismatched position scan | Block |
| Missing or duplicate position identity | Block |
| Invalid sizing configuration | Block |
| `activePositions >= 8` | Block with `max_positions_reached` |
| Invalid selected divisor | Block with sizing configuration error |
| Canonical amount below automatic minimum | Block |
| Final amount cannot preserve reserve | Block |
| Invalid age or exposure evidence | Existing age-aware fail-closed behavior |
| Portfolio valuation unavailable | Do not block solely for valuation |

## Configuration Change

The production configuration change is:

```json
{
  "maxPositions": 8
}
```

No LLM or runtime config mutation may perform this change. `maxPositions` remains
safety-critical. The value must be changed offline as part of an approved atomic
rollout after code and tests are ready.

No other production config value is changed by this release.

## Acceptance Criteria

### Tier selection

1. Active counts `0`, `1`, `2`, and `3` select divisor `4`.
2. Active counts `4`, `5`, `6`, and `7` select divisor `1`.
3. Active count `8` blocks with `max_positions_reached`.
4. A transition from active count `5` to `3` causes the next deploy to select
   divisor `4`.
5. A transition from active count `3` to `4` causes the next deploy to select
   divisor `1`.
6. Historical deployment count does not affect the tier.

### Calculation

7. With `10 SOL`, zero active positions, and `0.1 SOL` reserve, canonical amount
   is `2.47 SOL`.
8. With `4 SOL`, three active positions, and `0.1 SOL` reserve, canonical amount
   is `0.97 SOL`.
9. With `4 SOL`, four active positions, and `0.1 SOL` reserve, canonical amount
   is `3.90 SOL`.
10. With `3 SOL`, seven active positions, and `0.1 SOL` reserve, canonical amount
    is `2.90 SOL`.
11. Canonical amount never exceeds `maxDeployAmount`.
12. Reserve is subtracted exactly once.
13. Canonical amount is always floored to cents.

### Policy preservation

14. Every v2.2.0 token-age boundary and first/repeat multiplier remains
    unchanged.
15. Age-aware sizing is applied exactly once.
16. Existing minimum clamp and below-minimum behavior remain unchanged.
17. Explicit override semantics remain unchanged.

### Safety and concurrency

18. A complete active-wallet scan remains mandatory.
19. Wallet/scan identity mismatch remains blocked.
20. A live reserved slot participates in active-position tier selection.
21. Live reserved capital is removed before sizing.
22. Concurrent deployment attempts cannot oversubscribe capital or exceed eight
    effective positions.
23. Existing positions are not mutated.

### Observability

24. Sizing telemetry records active count, tier, divisor, raw amount, canonical
    amount, and adjusted free SOL.
25. Operator presentation does not call the policy remaining-slot allocation.
26. Production telemetry can reproduce canonical and final amounts exactly.

## Test Requirements

Implementation must add deterministic coverage for:

1. every active-position count from `0` through `8`;
2. identical divisor `4` at active counts `0-3`;
3. identical divisor `1` at active counts `4-7`;
4. the `3 -> 4` tier boundary;
5. the `5 -> 3` closure scenario;
6. wallet-level reserve subtraction exactly once;
7. cent-floor boundaries;
8. `maxDeployAmount` cap in both tiers;
9. canonical amount below minimum in both tiers;
10. age-adjusted minimum clamp;
11. every unchanged first/repeat age tier;
12. complete scan, stale scan, wallet mismatch, and identity failures;
13. one and multiple live slot reservations at the tier boundary;
14. capital reservation preventing oversubscription;
15. explicit override behavior;
16. all automatic deploy entry paths using the same lower-level authority;
17. telemetry field values and status; and
18. version and production configuration assertions for `2.2.3` and
    `maxPositions=8`.

Required verification before rollout:

```text
focused deploy-sizing tests
base-mint age-aware sizing tests
reservation and final deploy integration tests
executor provenance and safety tests
full Meridian test suite
dashboard typecheck, build, and tests
syntax checks
```

## Rollout Plan

1. Implement the pure sizing change and telemetry without changing production
   configuration.
2. Update tests and all operator-facing sizing labels.
3. Verify active counts `0-8`, both tier boundaries, and reservation behavior.
4. Run the complete Meridian and dashboard verification suites.
5. Update release surfaces to `2.2.3`.
6. Under separate rollout approval, atomically change installed
   `maxPositions` from `4` to `8`.
7. Restart Meridian through the established tmux production command.
8. Confirm LIVE mode, wallet identity, definitive position count, PnL poller,
   management cron, screening cron, Opportunity Poller, and Telegram polling.
9. Inspect the first production sizing telemetry in each encountered tier.

The code release and configuration change must be deployed together. Running the
new formula with `maxPositions=4` would make the retained-capital tier unreachable
because admission would block at four positions.

## Rollback Plan

Rollback must be atomic:

1. restore the v2.2.2 remaining-slot calculator;
2. restore installed `maxPositions` from `8` to `4`;
3. restore v2.2.2 release metadata and operator labels; and
4. restart Meridian through tmux.

Rollback must not:

1. close positions solely because more than four remain open;
2. resize, top up, re-range, or rewrite any existing position;
3. rewrite confirmed exposure history;
4. alter trade-history or accounting records; or
5. delete telemetry produced under v2.2.3.

If rollback occurs while more than four positions are open, management and close
paths must remain active. New deployments remain blocked until the active count
falls below the restored maximum. Rollback must not force-close positions.

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Positions five through eight become materially larger | Preserve `maxDeployAmount`, age-aware multipliers, reserve, and all entry guards |
| A `100%` multiplier at active count four consumes almost all deployable SOL | This is intended policy; retain reserve and final balance authority |
| Concurrent attempts select the wrong tier | Apply live reserved slots and capital before sizing |
| Closures are not reflected promptly | Require a fresh definitive final-admission scan |
| Historical deployment count is accidentally used | Keep tier selection pure from active count and test restart/history independence |
| Operator output mislabels the policy | Replace remaining-slot terminology with active-position tier terminology |
| Raising max positions increases aggregate exposure | Preserve per-deploy cap and all screening, duplicate, daily-cap, and age-aware controls |
| Rollback finds more than four open positions | Block new entries but never force-close existing positions |

## Release Gate

The release is ready for rollout only when:

1. all acceptance criteria pass;
2. focused and full tests pass;
3. active counts `0-8` produce the exact specified tier behavior;
4. live reservations are proven to affect both capital and tier selection;
5. age-aware classifications and multipliers are unchanged;
6. telemetry reproduces canonical and final amounts exactly;
7. release surfaces consistently report `2.2.3`;
8. the prepared production configuration contains exactly `maxPositions=8`;
9. no existing position or historical record was mutated during implementation;
   and
10. production configuration change and tmux restart receive separate approval.
