# Shadow deterioration rollout — 2026-09-27

PRD: `prds/meridian-shadow-deterioration-telemetry-replay-prd.md`.

Local watch threshold: 11.5% -> 3%; mode remains shadow, inventory >=95%,
two distinct confirmations. Existing additional deterioration requirements stay
unchanged: fast +8 pp distance / -10 pp PnL; sustained +15 / -15 pp.
Native `guard_evaluation` records are appended to daily snapshot logs.

Run read-only replay from project root:
`node scripts/replay-shadow-deterioration.js`

Initial replay: 437 closed trades, 225 with historical ticks in the observed
deploy-to-trigger interval. Zero hypothetical exits with this baseline. Therefore
there is no measured net benefit or justified estimated dollar saving. Missing
coverage is excluded, not treated as successful protection. The comparator is
a two-distinct-valid-observation -12% threshold proxy, not a reproduction of all
production hard-stop safety/confirmation rules. Historical adapter input is
reconstructed from flattened snapshots; native future telemetry is preferable.

The report distinguishes hypothetical mark-to-market delta from actual settled
USD and includes per-exit cost sensitivity when signals exist. It does not claim
executable quotes, replacement-deploy profit, or counterfactual price paths.
No trade authority is granted by telemetry or replay.
