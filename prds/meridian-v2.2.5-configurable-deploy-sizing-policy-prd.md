# Meridian v2.2.5 Configurable Deploy Sizing Policy PRD

## Status

- Owner: Meridian
- Target version: 2.2.5
- Created: 2026-08-10
- Status: approved for implementation and LIVE rollout
- Scope: make the v2.2.3 active-position-tier sizing policy configurable and
  restore the four-slot remaining-slots policy when it is disabled

## Intent

Expose one explicit user-config switch for the automatic deploy sizing policy:

```json
{
  "activePositionTierSizingEnabled": false,
  "maxPositions": 4
}
```

When the switch is disabled, Meridian must use the legacy four-position formula
and must not apply the base-mint age-aware first/repeat sizing multiplier. When
the switch is enabled, Meridian must preserve the existing v2.2.4 eight-position
active-tier formula and age-aware multiplier.

## Authoritative Modes

### Legacy remaining-slots mode

Valid configuration:

```text
activePositionTierSizingEnabled = false
maxPositions = 4
```

Formula:

```text
deployableFreeSol = max(0, freeWalletSol - gasReserve)
activePositions   = definitiveOpenPositions + liveReservedPositionSlots

if activePositions >= 4:
    block max_positions_reached

allocationDivisor = 4 - activePositions
rawCanonicalSol   = deployableFreeSol / allocationDivisor
canonicalSol      = floorToCents(min(rawCanonicalSol, maxDeployAmount))
finalAutomaticSol = canonicalSol
```

The divisors are therefore exactly:

| Active positions | Divisor |
|---:|---:|
| 0 | 4 |
| 1 | 3 |
| 2 | 2 |
| 3 | 1 |
| 4+ | blocked |

The age-aware first/repeat sizing multiplier is disabled in this mode. The
exposure policy still records wallet/base-mint identity, token-age evidence,
first/repeat classification, canonical amount, final amount, and pre-sign
revalidation. Its effective multiplier is `1`, and the final amount must equal
the canonical amount.

### Active-position-tier mode

Valid configuration:

```text
activePositionTierSizingEnabled = true
maxPositions = 8
```

Formula remains unchanged:

```text
active positions 0-3 -> divisor 4
active positions 4-7 -> divisor 1
active positions 8+  -> blocked
finalAutomaticSol     = existingAgeAwarePolicy(canonicalSol)
```

## Configuration Contract

`activePositionTierSizingEnabled` and `maxPositions` remain separate fields so
operators can inspect and edit both explicitly. They must form one of the two
valid pairs above. Every other pair is invalid and must fail closed with
`sizing_config_invalid`.

The switch defaults to `false` for a missing value. This makes the conservative
four-position policy the product default. Existing installations that require
the active-tier policy must explicitly set the switch to `true` and use
`maxPositions: 8`.

Runtime reload must update both fields before screening and final deploy
authorization. A stale in-memory value must not cause screening diagnostics,
executor preflight, lower DLMM authorization, or pre-sign policy recomputation
to disagree.

## Preserved Safety Contracts

Both modes preserve:

1. authoritative native free-wallet SOL as the capital basis;
2. subtraction of `gasReserve` exactly once;
3. live deploy reservations as both capital and position-slot consumers;
4. definitive active-wallet position scans and wallet identity checks;
5. `maxDeployAmount` cap and downward cent flooring;
6. the existing minimum automatic deploy amount;
7. duplicate pool and duplicate base-mint blocks;
8. daily realized-profit cap, screening blackout, and entry admission;
9. token minimum-age and maximum-age eligibility filters;
10. exposure-ledger reservation, submission, confirmation, and reconciliation;
11. pre-sign balance and policy revalidation;
12. explicit operator amount semantics; and
13. transaction finality and recovery behavior.

## Non-Goals

1. Automatically rewriting an invalid config pair at runtime.
2. Supporting arbitrary position limits or custom divisor arrays.
3. Removing token-age evidence or first/repeat classification from the exposure
   ledger.
4. Resizing, closing, topping up, or rebalancing existing positions.
5. Changing `gasReserve`, `maxDeployAmount`, `deployAmountSol`, or pool filters.
6. Adding a dependency, service, or persisted-data migration.

## Reporting And Telemetry

Sizing results must identify the active policy:

```text
remaining_slots_allocation
active_position_tier_allocation
```

The allocation tier must be respectively:

```text
remaining_slots
bootstrap_quarter | retained_capital
```

Screening diagnostics and deploy reports must continue to expose active
positions, reserved slots, deployable SOL, divisor, canonical amount, and final
amount. Legacy mode must report multiplier `100%` and identical canonical/final
amounts.

## Acceptance Criteria

1. With legacy mode and zero positions, deployable SOL is divided by `4`.
2. With legacy mode and one position, deployable SOL is divided by `3`.
3. With legacy mode and two positions, deployable SOL is divided by `2`.
4. With legacy mode and three positions, deployable SOL is divided by `1`.
5. Legacy mode blocks at four active positions.
6. Legacy mode final automatic amount equals canonical amount for first and
   repeat exposures at every supported token-age tier.
7. Active-tier mode preserves divisors `4` and `1`, blocks at eight, and retains
   the age-aware first/repeat multiplier.
8. `false + 8`, `true + 4`, missing/invalid booleans, and other limits fail
   closed as `sizing_config_invalid`.
9. Live reservations affect the divisor and maximum-position guard in both
   modes.
10. Executor preflight, lower DLMM authorization, and pre-sign recomputation use
    the same effective mode.
11. The production user config is set to legacy mode with `maxPositions: 4`.
12. Full automated tests, syntax checks, and diff checks pass before restart.
13. After restart, one LIVE process reports the legacy remaining-slots mode and
    a maximum of four positions.

## Rollout

1. Implement and test both modes while leaving the running process unchanged.
2. Update production `user-config.json` to:

   ```json
   {
     "activePositionTierSizingEnabled": false,
     "maxPositions": 4
   }
   ```

3. Restart the single Meridian tmux process.
4. Verify startup health, effective position limit, and next-deploy diagnostic.
5. Do not trigger a manual deploy solely for rollout verification.

## Rollback

Restore active-tier mode by setting both fields explicitly and restarting (or
allowing the protected runtime reload path to apply them before the next cycle):

```json
{
  "activePositionTierSizingEnabled": true,
  "maxPositions": 8
}
```

No persisted position or exposure-ledger migration is required in either
direction.
