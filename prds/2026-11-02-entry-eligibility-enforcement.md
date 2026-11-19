# PRD: Entry eligibility enforcement — 1.2.1

## Approved amendment: upward organic rounding
User approved rounding valid base-token organic scores upward in screening and
executor. Validate 0–100 finite numeric evidence first, then apply Math.ceil.
At minimum 60, raw 59 fails and raw 59.01 passes. Log raw/rounded scores.
Align upstream base-organic query with this boundary; quote organic is unchanged.

## Problem
S6 removes ineligible pools, but the ordinary screening tool callback does not
reject a requested pool absent from its passing shortlist. Executor preflight
checks pool volume but omits organic. A direct request can therefore bypass S6.

## Scope and acceptance criteria
1. Automatic ordinary and opportunity screening may request only a pool present
   in that cycle's passing shortlist. Reject before acquiring the entry lock or
   invoking execution, with code `screening_candidate_not_eligible`.
2. Preserve existing generation freshness and opportunity revalidation checks.
3. Every executor deploy preflight checks raw fresh Meteora
   `token_x.organic_score` against configured `minOrganic`, alongside pool volume.
   Missing, blank, boolean, nonnumeric, nonfinite or out-of-range organic evidence
   fails closed when the threshold is enabled. Equal-to-minimum passes.
4. The preflight's existing pool identity validation precedes quality evaluation.
   Caller-supplied scores and stale screening scores cannot authorize deployment.
5. No additional organic API call or inferred GMGN fallback: fresh Meteora is the
   execution authority. Missing Meteora data can reduce entries intentionally.
6. Explicit manual entry need not belong to an automatic shortlist, but must pass
   executor organic validation. Do not change sizing, thresholds or exit policies.

## Verification
Run isolated behavioral tests of the actual screening callback and executor
preflight: absent candidate, eligible candidate, organic 59/60, missing/invalid
evidence, disabled threshold, pool mismatch and volume regression. Run related
entry-quality, sizing and executor regressions plus syntax and diff checks.
Tests must not submit transactions. Record results and any fixture limitations.

## Release
Bump root/dashboard packages and lockfiles to 1.2.1; document the change. Commit only scoped
files, restart PM2 Meridian with the existing helper, verify process online and
startup logs. Startup verification does not prove a real rejected/live entry.
Rollback by reverting this scoped commit and restarting; do not reset secrets.
