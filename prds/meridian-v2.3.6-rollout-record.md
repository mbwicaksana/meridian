# Meridian v2.3.6 Rollout Record

## Release

- Release: v2.3.6
- Rollout date: 2026-09-04
- Installed migration: `maxPositions` 3 to 2
- Persistent schema migration: none

## Implemented Contract

- Remaining-slots accepts max 2, 3, or 4.
- Max 2 uses divisors `2/1` and blocks entry at two active positions.
- Active-tier remains valid only as `true + 8`.
- Installed and example configurations select max 2; compiled fallback remains 4.
- No existing position is resized or rebalanced.

## Verification

- `npm run test:v236`: passed.
- `npm test` full suite: passed.
- Deploy sizing: 25/25 tests, including two-position divisors `2/1` and third-position block.
- Final deploy integration: max-2 final-slot canonical passthrough verified.
- Max-positions simulation: max 2/3/4 capacity and allocation verified.
- Official `report:max-positions` reproduces PRD numbers: max 2 `+$736.64` versus
  max 3 `+$648.13` per `$1,000`; marginal third slot 65 trades `+$116.13`.
- JavaScript syntax checks and `git diff --check`: passed.
- Installed config has exactly 2 open positions at rollout; entry fails closed
  until one closes, management and exits continue.

## Review

Focused review confirmed remaining-slots arithmetic is divisor-only
(`maxPositions - activePositions`), so expanding the accepted minimum to 2 yields
the requested `2/1` behavior without new branching. `maxDeployAmount` remains the
authoritative per-position cap: the final slot is the remaining deployable SOL
only when that remainder does not exceed `maxDeployAmount`. Rollback to max 3 or
4 requires only a config change and restart.

## Monitoring

Review after 30-50 post-rollout closes. Compare capital utilization, accepted
opportunities, drawdown, largest position loss, daily PnL, and missed third-slot
opportunities against the v2.3.6 historical baseline.
