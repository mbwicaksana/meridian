# Meridian v2.1.10 Equal Allocation Position Sizing PRD

## Status

- Owner: Meridian
- Target version: 2.1.10
- Created: 2026-07-29
- Status: implemented
- Scope: equal per-position allocation with bounded static-sizing fallback

## Problem

Meridian currently calculates a deploy amount from free SOL only:

```text
deployable free SOL = free SOL - gasReserve
dynamic amount      = deployable free SOL * positionSizePct
deploy amount       = clamp(dynamic amount, deployAmountSol, maxDeployAmount)
```

Because the percentage is applied again to a shrinking free balance, static
percentage sizing does not divide the portfolio evenly across `maxPositions`.
For example, `positionSizePct=25%` uses only about 68.36% of deployable capital
after four sequential deployments.

The operator wants each newly created position to target an equal share of the
complete portfolio according to `maxPositions`:

```text
maxPositions=4 -> 25% target per position
maxPositions=3 -> 33.33% target per position
```

The existing static `positionSizePct` formula and its v2.1.9 `0.7 SOL` ceiling
must remain available as a
diagnostic fallback so a temporary valuation failure does not automatically
cause Meridian to miss a good pool. The fallback must not weaken position-count,
duplicate-position, wallet-balance, reserve, or maximum-deploy safety checks.

## Required Production Configuration

The implementation release must set:

```json
{
  "maxPositions": 4,
  "maxDeployAmount": 2,
  "fallbackMaxDeployAmount": 0.7,
  "gasReserve": 0.1
}
```

`positionSizePct` and `deployAmountSol` remain configured because they are used
by the static fallback and minimum deploy guard. This PRD does not change their
current values.

Implementation authorization was granted after the initial PRD review. The
release changes configuration and runtime code but does not itself authorize a
manual position deployment or any unrelated on-chain transaction.

## Goals

1. Calculate one equal-allocation target from the complete wallet-level
   portfolio and `maxPositions`.
2. Use the same target in autonomous screening, manual candidate deploy, direct
   deploy fallback, wallet status, and pre-deploy diagnostics.
3. Count free wallet assets, open LP balances, and unclaimed LP fees exactly
   once.
4. Preserve `gasReserve=0.1 SOL` outside deployable portfolio capital.
5. Preserve `maxDeployAmount=2 SOL` as a hard per-position safety ceiling.
6. Leave existing positions unchanged; do not top up, shrink, close, or
   rebalance them to match the new target.
7. Preserve the current `positionSizePct` formula as a bounded fallback when
   equal-allocation valuation fails but deploy safety can still be established.
8. Emit enough structured telemetry to explain every equal, fallback, and
   blocked sizing decision.
9. Fail closed when neither equal allocation nor static fallback can be proven
   safe.

## Non-Goals

1. Top up existing positions to the equal-allocation target.
2. Automatically rebalance unequal existing positions.
3. Guarantee equal market value after token prices or LP PnL move.
4. Spend the gas reserve.
5. Increase `maxPositions` above four.
6. Remove `positionSizePct`, `deployAmountSol`, or `maxDeployAmount`.
7. Treat an incomplete position discovery scan as permission to deploy.
8. Change pool screening, stop-loss, take-profit, close, or daily-profit rules.
9. Submit multiple positions in one screening cycle.

## Definitions

- **Free wallet USD**: `getWalletBalances().total_usd`, containing positive
  native SOL and SPL-token balances held directly by the active wallet.
- **Free SOL**: native liquid SOL from `getWalletBalances().sol`. This is the
  only balance that can fund the current single-sided SOL deploy path.
- **Position balance USD**: sum of `total_value_true_usd` for definitive open
  positions owned by the active wallet.
- **Unclaimed fees USD**: sum of `unclaimed_fees_true_usd` for those positions.
- **Used LP USD**: position balance USD plus unclaimed fees USD.
- **Portfolio USD**: free wallet USD plus used LP USD.
- **Portfolio SOL-equivalent**: portfolio USD divided by the current positive
  SOL/USD price. It is a valuation unit, not a claim that every asset is SOL.
- **Equal target**: one `1 / maxPositions` share of deployable portfolio
  SOL-equivalent.
- **Static fallback**: the existing free-SOL `positionSizePct` calculation,
  including the v2.1.9 `0.7 SOL` ceiling, unchanged except for structured result
  and safety validation.
- **Definitive identity scan**: a fresh, complete, non-partial position scan
  with active-wallet identity, unique non-empty position identities, and a
  trustworthy position count. Full valuation fields are not required for this
  narrower fallback eligibility check.

## Canonical Equal-Allocation Formula

### Portfolio valuation

```text
usedLpUsd = sum(
  position.total_value_true_usd
  + position.unclaimed_fees_true_usd
)

portfolioUsd = wallet.total_usd + usedLpUsd

portfolioSolEquivalent = portfolioUsd / wallet.sol_price
```

Only current LP balances and current unclaimed fees are added. The calculation
must not add any of the following:

- historical deposits;
- realized or unrealized PnL as a separate amount;
- collected fees as a separate amount;
- initial position value;
- closed positions; or
- wallet tokens a second time.

Those values are already reflected in current wallet or LP balances where
applicable. Adding them separately would double count capital.

### Equal target

```text
deployablePortfolioSol = max(0, portfolioSolEquivalent - gasReserve)
rawEqualTargetSol       = deployablePortfolioSol / maxPositions
cappedEqualTargetSol    = min(rawEqualTargetSol, maxDeployAmount)
deployAmountSol         = floor(cappedEqualTargetSol * 100) / 100
```

Required configuration for this release:

```text
maxPositions    = 4
maxDeployAmount = 2 SOL
fallbackMaxDeployAmount = 0.7 SOL
gasReserve      = 0.1 SOL
```

The implementation must round down, never to nearest, so displayed precision
cannot authorize more SOL than the formula permits.

### Worked examples

With a portfolio worth `5.0 SOL-equivalent`:

```text
deployable = 5.0 - 0.1 = 4.9 SOL
target     = 4.9 / 4   = 1.225 SOL
rounded    = 1.22 SOL
```

With `maxPositions=3` and the same reserve:

```text
deployable = 5.0 - 0.1 = 4.9 SOL
target     = 4.9 / 3   = 1.633333... SOL
rounded    = 1.63 SOL
```

With a `12 SOL-equivalent` portfolio and the required `2 SOL` ceiling:

```text
raw target = (12 - 0.1) / 4 = 2.975 SOL
capped     = 2 SOL
```

The ceiling intentionally prevents full equal allocation for larger wallets.
It remains a safety control, not an arithmetic error.

## Existing Position Semantics

The equal target is portfolio-wide and does not divide only the remaining free
SOL by remaining slots. Existing positions are not modified.

If two existing positions were deployed at `0.7 SOL` and the current portfolio
target is `1.19 SOL`, the next position may target `1.19 SOL`; the existing two
remain at their current market values. Full equality is naturally achieved only
after a future position set is built from zero open positions under this policy.

The target is recalculated from fresh data before each deploy attempt. Exact
equality is therefore subject to price movement, fees, transaction costs, and
rounding between deployments. No persistent batch lock is introduced in this
patch.

## Equal-Allocation Data Contract

Equal allocation is available only when all of these conditions hold:

1. Wallet address is present and matches the definitive position scan wallet.
2. Wallet balance has no error.
3. Free SOL, SOL price, and free wallet total USD are finite and non-negative;
   SOL price is strictly positive.
4. Every positive wallet token balance has a finite non-negative USD value.
5. Position scan is complete, non-partial, fresh, and not wide-range incomplete.
6. Position count exactly matches the position array length.
7. Position identities are non-empty and unique.
8. Every position belongs to the active wallet or was obtained from the
   definitive active-wallet scan.
9. Every position has `valuation_complete === true`.
10. Every position balance and unclaimed fee value is finite and non-negative.
11. Every aggregate and derived arithmetic result remains finite and
    non-negative.
12. `maxPositions` is a positive safe integer, `gasReserve` is finite and
    non-negative, and `maxDeployAmount` is finite and positive.

Failure of any valuation-specific rule makes equal allocation unavailable. It
does not automatically authorize fallback; fallback has its own narrower
eligibility contract.

## Static Fallback Contract

### Existing formula

The fallback must preserve the current formula exactly:

```text
fallbackDeployable = max(0, freeSol - gasReserve)
fallbackDynamic    = fallbackDeployable * positionSizePct
fallbackRaw        = max(deployAmountSol, fallbackDynamic)
fallbackCapped     = min(fallbackMaxDeployAmount, fallbackRaw)
fallbackAmount     = floor(fallbackCapped * 100) / 100
```

### When fallback is allowed

Static fallback is allowed only when:

1. equal allocation failed because complete portfolio valuation was unavailable
   or invalid;
2. a definitive identity scan still proves the active-wallet position count and
   unique position identities;
3. the active wallet has a fresh, valid native SOL balance;
4. `positionSizePct`, `deployAmountSol`, `gasReserve`, and
   `fallbackMaxDeployAmount` are
   finite and within their existing accepted ranges;
5. an open slot remains under `maxPositions`;
6. duplicate pool and duplicate base-mint checks can still run from the
   definitive scan; and
7. the fallback amount passes all existing amount and wallet reserve checks.

Examples of fallback-eligible equal-allocation failures:

- Jupiter cannot price one LP token, but position identities/count are complete;
- a position valuation field is missing while position discovery remains
  definitive; or
- portfolio SOL-equivalent cannot be derived, but current free SOL is valid.

### When fallback is forbidden

Fallback must not run when:

- position discovery is incomplete, partial, stale, malformed, or
  wallet-mismatched;
- position identities are missing or duplicated;
- wallet address or native SOL balance is unavailable;
- `maxPositions` has already been reached;
- the pool or base mint duplicates an open position;
- daily realized-profit policy blocks entry;
- another entry path holds the entry lock;
- the valid equal target is below the minimum deploy amount;
- free SOL cannot fund the valid equal target plus reserve;
- the valid equal target is zero; or
- any existing deploy safety rule rejects the attempt.

These are valid safety or business decisions, not calculator failures. Falling
back in these cases would silently bypass equal allocation or another guard.

## Result Contract

The sizing helper must return a structured result rather than a bare number:

```json
{
  "status": "equal_allocation",
  "amount_sol": 1.19,
  "raw_amount_sol": 1.1947,
  "max_positions": 4,
  "open_positions": 2,
  "portfolio_usd": 350.12,
  "portfolio_sol_equivalent": 4.88,
  "gas_reserve_sol": 0.1,
  "max_deploy_amount_sol": 2,
  "fallback_used": false,
  "fallback_reason": null,
  "block_code": null
}
```

Allowed statuses:

- `equal_allocation`: complete portfolio calculation succeeded;
- `static_fallback`: equal valuation failed and fallback eligibility passed;
- `blocked`: neither path may safely authorize a deploy.
- `explicit_override`: an amount supplied directly by the operator; it bypasses
  target selection only and remains subject to every universal deploy guard.

Required stable block/reason codes include:

- `equal_valuation_unavailable`;
- `position_scan_incomplete`;
- `position_scan_wallet_mismatch`;
- `position_identity_invalid`;
- `wallet_balance_invalid`;
- `sizing_config_invalid`;
- `max_positions_reached`;
- `equal_target_below_minimum`;
- `insufficient_free_sol_for_equal_target`;
- `fallback_below_minimum`;
- `insufficient_free_sol_for_fallback`; and
- `fallback_not_safe`.

Human messages may change, but stable codes are required for debugging and
tests.

## Deployment Safety Dependencies

Cheap side-effect-free pool, range, volatility, and cooldown checks may run
before portfolio valuation. The required ordering constraints are:

1. Daily realized-profit authorization and the process-wide entry lock precede
   deploy authorization.
2. A fresh wallet balance and definitive identity scan authorize position count,
   duplicate checks, and calculated sizing.
3. Static fallback is evaluated only after a technical valuation failure.
4. Minimum amount and the applicable equal/fallback ceiling are checked before
   submission.
5. The transaction layer performs the final free-SOL check:

   ```text
   freeSol >= selectedAmountSol + gasReserve
   ```

6. No transaction is submitted until every applicable guard passes.

The safety checker must revalidate the selected amount against a fresh wallet
balance immediately before submission. A sizing value calculated earlier in a
screening cycle is not sufficient authority after the balance changes.

## Integration Requirements

All deploy-capable or amount-reporting paths must use the same pure formula,
validator, status schema, and reason codes. Each authoritative deploy attempt
must calculate a fresh result; an earlier diagnostic result is never authority:

1. Autonomous screening in `index.js`.
2. Deterministic/manual cached-candidate deploy in `index.js`.
3. Direct deploy fallback in `tools/dlmm.js` when no explicit amount is passed.
4. Executor preflight in `tools/executor.js`.
5. Wallet/status display and screening prompt diagnostics.

Explicit operator-provided deploy amounts remain subject to current minimum,
maximum, reserve, and position safety checks. This patch must specify in the
implementation notes whether an explicit amount overrides equal allocation;
the default requirement is that manual explicit amounts remain allowed because
they represent direct operator intent, while autonomous paths must use the
canonical sizing result.

Only an amount supplied in the current operator command/API request is explicit.
Autonomous screening, Telegram cached-candidate deploy, and REPL default deploys
must omit the amount and use canonical sizing.

## Telemetry and Debugging

Every sizing decision must log one bounded structured event containing:

- status;
- selected amount;
- equal raw and capped targets when available;
- free SOL;
- portfolio USD and SOL-equivalent when available;
- open and maximum position counts;
- reserve and ceiling;
- whether fallback was used;
- stable equal-calculation failure code;
- stable fallback rejection code, if any;
- position scan source, scan ID, and observation timestamp; and
- wallet address in bounded/redacted form.

Telemetry must not contain private keys, RPC credentials, API keys, Telegram
tokens, full credential-bearing URLs, or raw wallet token lists.

When fallback is used, Telegram/screening output must clearly say:

```text
Sizing mode: static fallback
Reason: <bounded reason>
```

Fallback use must never be presented as successful equal allocation.

## Configuration and Compatibility

1. Set `maxPositions=4`, `maxDeployAmount=2`,
   `fallbackMaxDeployAmount=0.7`, and `gasReserve=0.1` during the
   implementation release, not while drafting this PRD.
2. Keep `positionSizePct` and `deployAmountSol` readable and editable for
   fallback compatibility.
3. Do not silently reinterpret `positionSizePct` as `1/maxPositions`.
4. Existing state and position records require no migration.
5. Existing open positions remain manageable even when new entry sizing is
   blocked.
6. Rollback to v2.1.9 must also restore the pre-release configuration if the
   old `0.7 SOL` operational ceiling is expected outside the v2.1.10 fallback.

## Required Tests

### Pure calculation

1. `maxPositions=4` produces one quarter of deployable portfolio.
2. `maxPositions=3` produces one third of deployable portfolio.
3. `maxPositions=2` and `1` produce one half and all deployable portfolio.
4. `gasReserve` is subtracted once before division.
5. `maxDeployAmount=2` caps a larger equal target.
6. Amount rounds down to two decimals.
7. Free wallet USD, LP balances, and unclaimed fees are counted exactly once.
8. Collected fees, PnL, deposits, and initial values are not added separately.
9. Zero positions and existing positions use the same portfolio target formula.

### Validation and fallback

10. Complete valuation selects `equal_allocation` and never fallback.
11. Missing LP price with definitive identity scan selects `static_fallback`.
12. Missing position valuation with definitive identity scan selects fallback.
13. Incomplete or partial identity scan blocks without fallback.
14. Wallet mismatch blocks without fallback.
15. Duplicate/missing position identity blocks without fallback.
16. Invalid wallet SOL blocks without fallback.
17. Valid equal target below minimum blocks without fallback.
18. Insufficient free SOL for a valid equal target blocks without fallback.
19. Fallback preserves the current `positionSizePct` formula exactly.
20. Fallback remains capped by the v2.1.9 `fallbackMaxDeployAmount=0.7`.
21. Fallback preserves `gasReserve=0.1`.
22. Max positions, duplicate pool, duplicate token, and daily-cap blocks cannot
    be bypassed by fallback.

### Integration

23. Autonomous screening uses the canonical equal sizing result.
24. Manual candidate deploy uses the same helper.
25. Direct DLMM missing-amount fallback uses the same helper.
26. Executor rechecks fresh free SOL before submission.
27. Wallet status identifies equal versus fallback mode.
28. Structured telemetry includes mode and stable reason codes without secrets.
29. Existing position management continues when entry sizing is blocked.
30. Full `npm test`, syntax validation, and `git diff --check` pass.

## Acceptance Criteria

1. Production configuration is exactly `maxPositions=4`,
   `maxDeployAmount=2`, `fallbackMaxDeployAmount=0.7`, and `gasReserve=0.1`.
2. A fully valued portfolio uses `(portfolioSolEquivalent - reserve) /
   maxPositions`, capped at `maxDeployAmount` and rounded down.
3. Free assets, LP balances, and unclaimed fees are counted once with no PnL,
   deposit, collected-fee, or initial-value double counting.
4. Existing positions are not mutated or rebalanced.
5. Every autonomous deploy path uses the canonical equal sizing result.
6. The current static `positionSizePct` formula and `0.7 SOL` ceiling remain
   behaviorally identical as fallback.
7. Fallback runs only for technical equal-valuation failures with definitive
   position identity/count and valid free SOL.
8. Incomplete discovery, wallet mismatch, full slots, duplicate exposure,
   valid-target insufficiency, and policy blocks never use fallback.
9. Reserve, minimum deploy, maximum deploy, and fresh-balance checks apply to
   both equal and fallback amounts.
10. Logs and operator output distinguish equal allocation, static fallback, and
    blocked decisions with stable codes.
11. Focused tests and the full release gate pass.
12. PRD compliance is audited after implementation and before commit/restart.

## Rollout Plan

1. Implement pure sizing and validation helpers with no on-chain side effects.
2. Add focused calculation and fallback tests.
3. Integrate read-only status output.
4. Integrate autonomous and manual deploy paths.
5. Change the three approved configuration values.
6. Run focused tests, full `npm test`, syntax checks, and `git diff --check`.
7. Audit every acceptance criterion against the final diff.
8. Commit only scoped v2.1.10 files locally.
9. Restart Meridian gracefully in tmux.
10. Verify one LIVE process chain, active wallet identity, open-position count,
    sizing mode diagnostics, and absence of startup errors.

## Rollback

Stop v2.1.10 and restart v2.1.9. The previous `computeDeployAmount(walletSol)`
static formula becomes authoritative again. No state migration or on-chain
rollback is required because this patch does not modify existing positions.
