# Meridian v2.1.11 Last-Slot Liquidity Cap PRD

## Status

- Owner: Meridian
- Target version: 2.1.11
- Created: 2026-08-01
- Status: implemented
- Scope: fund the fourth/final position from remaining liquid SOL while preserving the configured gas reserve

## Problem

Meridian v2.1.10 divides deployable portfolio SOL-equivalent by
`maxPositions`. With the production value `maxPositions=4`, each position
targets one quarter of the complete portfolio:

```text
equalTargetSol = floor(
  min((portfolioSolEquivalent - gasReserve) / 4, maxDeployAmount) * 100
) / 100
```

The valid target currently blocks when free SOL cannot fund the full target plus
reserve. After the first three positions have been opened, transaction costs,
price movement, or unequal existing positions can leave enough SOL for a safe
fourth position but slightly less than the full equal target. Blocking in that
case leaves the configured fourth slot unused even though the remaining liquid
SOL exceeds the minimum deploy amount.

## Operator Requirement

1. Continue dividing the portfolio into four target positions according to
   `maxPositions=4`.
2. For the fourth/final deployment, if free SOL cannot fund the full equal target,
   deploy the remaining free SOL minus the configured gas reserve.
3. Never spend the configured gas reserve.
4. Do not weaken the minimum deploy, maximum deploy, position-count, duplicate,
   daily-cap, range, entry-lock, or fresh-balance guards.

## Goals

1. Preserve the v2.1.10 equal target for positions before the final slot.
2. Allow only the final available slot to reduce a valid equal target to the
   safely deployable free-SOL amount.
3. Round both targets down to two decimals so sizing never authorizes more SOL
   than the inputs permit.
4. Keep static fallback restricted to technical valuation failures.
5. Emit structured data that distinguishes a full equal target from a
   liquidity-capped final target.
6. Recalculate sizing at all existing authoritative boundaries and preserve the
   final fresh wallet-balance check before transaction submission.

## Non-Goals

1. Divide only the remaining free SOL among all remaining slots.
2. Reduce positions one through three when the equal target is not liquid.
3. Top up, shrink, close, or rebalance existing positions.
4. Change `maxPositions`, `maxDeployAmount`, `fallbackMaxDeployAmount`,
   `deployAmountSol`, `positionSizePct`, or `gasReserve`.
5. Permit a final deployment below the configured minimum.
6. Change explicit operator amount behavior.
7. Submit an on-chain transaction as part of the release.

## Definitions

- **Equal target**: the v2.1.10 portfolio-wide target after the per-position
  ceiling and downward cent rounding.
- **Final available slot**: `openPositions === maxPositions - 1` after a fresh,
  complete, definitive active-wallet scan.
- **Deployable free SOL**:

  ```text
  floor(max(0, freeSol - gasReserve) * 100) / 100
  ```

- **Liquidity-capped final target**: the smaller of the equal target and
  deployable free SOL, used only for the final available slot when the full equal
  target plus reserve is not fundable.

## Canonical Algorithm

After all v2.1.10 configuration, wallet, scan, count, identity, and valuation
checks pass:

```text
rawEqualTargetSol = max(0, portfolioSolEquivalent - gasReserve) / maxPositions
equalTargetSol = floor(min(rawEqualTargetSol, maxDeployAmount) * 100) / 100
deployableFreeSol = floor(max(0, freeSol - gasReserve) * 100) / 100
isFinalAvailableSlot = openPositions == maxPositions - 1

if equalTargetSol < minimumDeploySol:
  block equal_target_below_minimum

if freeSol >= equalTargetSol + gasReserve:
  amountSol = equalTargetSol
  liquidityCapped = false
else if isFinalAvailableSlot:
  amountSol = min(equalTargetSol, deployableFreeSol)
  if amountSol < minimumDeploySol:
    block last_slot_liquidity_below_minimum
  liquidityCapped = true
else:
  block insufficient_free_sol_for_equal_target
```

All arithmetic used for authorization must remain finite and non-negative. The
existing `maxDeployAmount` ceiling applies before the liquidity cap, and the
liquidity cap can only reduce that amount.

## Worked Example

Production configuration:

```text
maxPositions = 4
maxDeployAmount = 2 SOL
gasReserve = 0.1 SOL
minimumDeploySol = 0.5 SOL
```

With three open positions, equal target `1.17 SOL`, and free SOL `1.18`:

```text
deployableFreeSol = floor((1.18 - 0.1) * 100) / 100
selected amount = min(1.17, deployableFreeSol)
post-selection balance is at least the configured reserve before transaction costs
```

JavaScript binary floating-point can make the conservative floor one cent lower
than decimal arithmetic (for example, `1.07` instead of mathematical `1.08`).
This is accepted because it cannot spend the reserve or exceed the target.

With only two open positions, the same insufficient balance remains blocked.
With three open positions but only `0.59 SOL` free, deployable free SOL is
`0.49 SOL`, below the production minimum, so the final slot remains blocked.

## Result and Telemetry Contract

The structured sizing result must preserve existing fields and add:

```json
{
  "status": "equal_allocation",
  "amount_sol": 1.08,
  "raw_amount_sol": 1.1714,
  "equal_target_sol": 1.17,
  "deployable_free_sol": 1.08,
  "liquidity_capped": true,
  "liquidity_cap_reason": "last_slot_free_sol_minus_reserve",
  "open_positions": 3,
  "max_positions": 4,
  "gas_reserve_sol": 0.1,
  "block_code": null
}
```

For an uncapped result, `liquidity_capped=false` and
`liquidity_cap_reason=null`. The new stable block code is
`last_slot_liquidity_below_minimum`. Existing non-final insufficiency continues
to use `insufficient_free_sol_for_equal_target`.

Logs and wallet/screening status must identify the liquidity-capped final-slot
mode. Telemetry must remain bounded and must not include secrets or raw wallet
token lists.

## Safety Requirements

1. A fresh definitive scan must prove the final slot; an incomplete, stale,
   partial, malformed, or wallet-mismatched scan never authorizes the cap.
2. `max_positions_reached` continues to block before sizing.
3. Duplicate pool and base-mint checks remain unchanged.
4. Static fallback cannot be entered because of insufficient free SOL.
5. The selected amount must be at least
   `max(0.1, deployAmountSol)` and no greater than `maxDeployAmount`.
6. The executor and DLMM boundary retain their fresh balance requirement:

   ```text
   freshFreeSol >= selectedAmountSol + gasReserve
   ```

7. If balance falls after sizing, the attempt blocks rather than reducing the
   amount again at transaction submission.
8. Explicit operator amounts override target selection only and retain all
   universal guards.

## Required Tests

1. Four-slot configuration still computes one quarter of deployable portfolio.
2. A fundable final equal target is not marked liquidity-capped.
3. Three of four open positions plus insufficient free SOL selects
   `floor(freeSol - gasReserve, 2 decimals)`.
4. The final selected amount never exceeds the equal target or maximum deploy.
5. Downward cent rounding never spends reserve through rounding up.
6. The same insufficient free SOL with fewer than three open positions remains
   blocked with `insufficient_free_sol_for_equal_target`.
7. Final deployable free SOL below minimum blocks with
   `last_slot_liquidity_below_minimum`.
8. Final deployable free SOL exactly at minimum is authorized.
9. Full positions, invalid configuration, invalid scan identity, and valuation
   fallback behavior remain unchanged.
10. Focused sizing tests, full `npm test`, syntax checks, and
    `git diff --check` pass.

## Acceptance Criteria

1. Positions one through three retain the canonical v2.1.10 equal target and
   insufficiency behavior.
2. Only a proven fourth/final slot can use remaining free SOL minus configured
   gas reserve.
3. The final capped amount is downward-rounded, meets minimum, respects maximum,
   and leaves the configured reserve.
4. Static fallback semantics are unchanged.
5. All autonomous/default deploy paths receive the behavior through the shared
   sizing helper; explicit amounts remain unchanged.
6. Structured diagnostics and operator output identify final-slot liquidity
   capping and report the equal target plus deployable free SOL.
7. Existing safety and transaction guards remain active.
8. No state migration or existing-position mutation occurs.
9. All required tests pass.
10. A post-implementation review maps every acceptance criterion to code and
    test evidence before commit and restart.

## Rollout

1. Implement the pure sizing change and focused regression tests.
2. Update operator diagnostics and active documentation.
3. Run focused and full verification.
4. Review the final diff against every acceptance criterion.
5. Commit only scoped implementation, PRD, test, version, and documentation
   changes.
6. Gracefully interrupt the existing `meridian:0.0` runtime, start `npm start`
   once in the same tmux pane, and verify one LIVE process chain, version
   `2.1.11`, active-wallet startup, poller health, and absence of startup errors.

## Implementation Review

Reviewed after implementation on 2026-08-01:

| Acceptance criterion | Evidence | Result |
|---|---|---|
| AC1: positions before final slot retain equal target and insufficiency behavior | `deploy-sizing.js` final-slot equality check; non-final regression test | Pass |
| AC2: only proven final slot can use remaining free SOL minus reserve | definitive scan validation precedes `open_positions === maxPositions - 1`; final-slot regression test | Pass |
| AC3: cap rounds down, meets minimum/maximum, and preserves reserve | shared `floorCents`; explicit target, ceiling, reserve, below-minimum, and exact-minimum assertions | Pass |
| AC4: static fallback unchanged | fallback branch and v2.1.9 ceiling test unchanged and passing | Pass |
| AC5: default paths use shared helper; explicit behavior unchanged | existing `index.js`, executor, and DLMM integrations still call `resolveDeploySizing`; no explicit-override changes | Pass |
| AC6: diagnostics identify capping and both amounts | structured result fields, screening log, and wallet status output | Pass |
| AC7: safety and transaction guards remain active | position/identity checks precede cap; executor and DLMM minimum, maximum, duplicate, and fresh balance checks unchanged | Pass |
| AC8: no migration or position mutation | pure calculator and presentation/test changes only | Pass |
| AC9: tests pass | focused sizing `16/16`, full `npm test`, syntax checks, and `git diff --check` | Pass |
| AC10: post-implementation review before commit/restart | this review and final diff audit completed before rollout | Pass |

Review finding: no unresolved requirement gap or safety regression. Residual risk is
normal balance movement between sizing and submission; the existing fresh
pre-submission check remains fail-closed and prevents spending through the
configured reserve.

## Rollback

Stop v2.1.11 and restart the committed v2.1.10 predecessor. No state or on-chain
migration rollback is required.
