# Meridian v2.3.3 Rollout Record

## Release

- Version: 2.3.3
- Date: 2026-08-30
- Change: profit-locking `0.5 pp` trailing drop for confirmed peaks below `5%`
- Config migration: none
- Persistent schema migration: none

## Operator Historical Replay

The clean local operator cohort contains positions deployed after the v2.3.2 runtime
started at `2026-08-28T15:25:37.625Z` and closed no later than
`2026-08-30T09:55:50.764Z`.

| Metric | Result |
|---|---:|
| Closed trades | 38 |
| Trailing-eligible trades | 26 |
| v2.3.2 signals | 21 |
| v2.3.3 signals | 25 |
| Historical v2.3.2 signals lost | 0 |
| Common paths moved earlier | 15 |
| Common paths moved later | 0 |
| v2.3.2 negative signal marks | 10 |
| v2.3.3 negative signal marks | 3 |
| v2.3.2 mean signal PnL | `+0.29%` |
| v2.3.3 mean signal PnL | `+0.8172%` |

The historical proxy advantage after charging the observed settlement
opportunity cost of four additional earlier exits was approximately `+$15.58`.
Signal observations are mark-to-market evidence, not guaranteed
counterfactual settlements. Wallet history and logs are intentionally ignored
by Git, so these aggregate rollout metrics are review evidence rather than a
clean-checkout fixture. Committed synthetic replay tests cover the policy delta
without depending on private runtime data.

## Implemented Policy

```text
confirmed peak < 1%       -> trailing inactive
confirmed peak 1%..<5%    -> configured base drop (0.5 pp installed)
confirmed peak 5%..<10%   -> 2.0 pp
confirmed peak >=10%      -> 2.5 pp
```

The persisted floor remains monotonic. v2.3.2 signed floor execution and all
valuation/confirmation safety gates remain unchanged.

## Verification

- `npm run test:v233`: passed.
- `npm run test:v232`: passed.
- `npm run test:v231`: passed with the historical v2.3.1 replay baseline.
- `npm run test:syntax`: passed.
- `node test/test-unit.js`: 72/72 passed with isolated state.
- PnL engine, TP peak, v2.1.15 authority, v2.1.20 observability, confirm-tick,
  deterministic-management, reliability, stop-loss, executor, deploy guard,
  daily cap, and price-failure regression tests passed when invoked directly.
- Dashboard tests: 8/8 passed.
- Dashboard typecheck and production build passed; Vite retained its existing
  large-chunk warning.
- `git diff --check`: passed.

The broad root unit chain stops at a pre-existing continuing-deterioration
fixture (`R18.7`, `clearFarBelowWatch` returns false). A later standalone
stagnation test also retains the known template mismatch: it expects
`stagnationExitEnabled=false` while the uncommitted operator template mirrors
the live value `true`. Neither path is touched by v2.3.3; release-relevant and
post-boundary suites were run directly.

## Review Decision

Approved by the operator's explicit instruction to implement, test, commit, and
restart. The release intentionally accepts earlier exits for some runners in
exchange for reducing profit giveback and negative trailing exits below a `5%`
confirmed peak.

## Monitoring Gate

Review after at least 20-30 new trailing-eligible closed trades. Split evidence
by peak tiers `1-5%`, `5-10%`, and `>=10%`, and report signal PnL, negative
signals, settlement, later peak, holding time, and runner opportunity cost.
Do not retune the upper tiers before that review.
