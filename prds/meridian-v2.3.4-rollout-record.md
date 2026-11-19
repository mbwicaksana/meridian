# Meridian v2.3.4 Rollout Record

## Release

- Version: 2.3.4
- Date: 2026-08-31
- Change: remaining-slots sizing accepts max 3 or max 4
- Config migration: none
- Persistent schema migration: none
- Installed live selection: max 4 remains unchanged

## Implemented Contract

```text
activePositionTierSizingEnabled=false + maxPositions=3 -> divisors 3/2/1
activePositionTierSizingEnabled=false + maxPositions=4 -> divisors 4/3/2/1
activePositionTierSizingEnabled=true  + maxPositions=8 -> existing active-tier mode
all other pairs -> sizing_config_invalid
```

The remaining-slots divisor is `maxPositions - activePositions`. Entry blocks
before division when active positions, including live reservations, reach the
selected maximum.

## Operator Simulation Evidence

The wallet-local interval replay found that the marginal fourth slot was
historically profitable, while equal allocation across max 3 concentrated more
capital per accepted trade and produced a higher simulated return with higher
drawdown. Private trade history is ignored by Git, so these aggregates are
operator decision evidence rather than a clean-checkout fixture. The committed
synthetic simulator test covers capacity, allocation, and chronological close
accounting.

## Verification

- `npm run test:v234`: passed.
- v2.3.3 trailing regressions included by the v2.3.4 gate: passed.
- Deploy sizing: 23/23 passed.
- Final deploy integration: passed for max 3, max 4, and active-tier max 8.
- Max-position simulator test: passed.
- Current version surfaces: passed.
- Core `test/test-unit.js`: 72/72 passed.
- `npm run test:syntax`: passed.
- Dashboard typecheck and build: passed, with the existing Vite large-chunk warning.
- Dashboard tests: 8/8 passed.
- `git diff --check`: passed.

The full root suite progressed through release, sizing, entry, accounting,
authority, and executor tests, then stopped at the known operator-template
fixture: `test/test-stagnation-exit.js` expects the example to ship disabled,
while the existing uncommitted template mirrors live `true`. v2.3.4 does not
modify or stage that template.

## Review Decision

Approved by the operator's explicit instruction to implement, review, commit,
and restart. Independent review confirmed the core divisor and fail-closed pair
logic after the dashboard lockfile, simulator close ordering, documentation, and
regression fixtures were corrected.
