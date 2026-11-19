# Shadow deterioration telemetry and stateful replay

## Scope (2026-09-27)
Observe every invocation of the production guard with an allowlisted, versioned
`guard_evaluation` daily snapshot. Record adapter rejection details, source identity,
observation freshness, inventory and below-range distance, watch before/after,
pause/reset reasons, hypothetical exit, and effective guard configuration.
Record an SL threshold comparison separately from confirmed SL: a tick below -12%
alone must never be described as a confirmed hard-stop execution.

Change local shadow watch threshold from 11.5% to 3%, retaining inventory >=95%,
two distinct confirmations, and existing fast/sustained deterioration requirements
(fast: +8 pp move / -10 pp PnL in 5m; sustained: +15/-15 pp after 30m).
These deliberately unchanged branch settings are a baseline, not an optimized policy.
No guard decision may submit a close. Live remains disabled by release capability.

## Replay
Use the actual coordinator/evaluator in an isolated VM with in-memory watch state,
never production state mutation. Restrict historical ticks to deploy through close
trigger; use recorded source timestamps/IDs, scan authority and flags. Historical
flattened snapshots require explicit reconstruction of the adapter shape; mark
this evidence as reconstructed, never native production telemetry.
Compare first hypothetical signal with two distinct valid observations <= -12%.
Report coverage, rejected observations, signals before/after SL, and settlement
of affected winners/losers. Estimate mark-to-market differences separately from
realized PnL, with an explicit no-executable-quote caveat and cost sensitivity.
Missing evidence must not be converted into zero economic benefit.

## Acceptance
Every coordinator return path logs a shadow evaluation without secrets or raw
provider errors. Rejected observations cannot authorize a hypothetical exit.
Replay exercises production confirmation logic and cannot write state or submit
transactions. Test telemetry, duplicate observations and shadow-only capability;
run existing guard regressions. Restart only Meridian after successful checks and
verify native evaluation records and effective 3%/95% shadow configuration.
