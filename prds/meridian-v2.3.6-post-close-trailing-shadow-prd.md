# Meridian v2.3.6 Post-Close Trailing Shadow PRD

## Status

- Release: v2.3.6 research instrumentation
- Decision date: 2026-09-11
- Production trading behavior: unchanged
- Config migration: none
- Accounting/trade-history schema migration: none
- Persistent shadow schema: new, isolated sidecar

## Problem

Meridian stops open-position PnL telemetry when a position closes. For a
trailing-TP close, the observed path therefore ends at the decision boundary and
cannot answer whether the same pool price continued upward, reversed, or
collapsed afterward. Existing trailing grid replays can compare signals only up
to the historical close; alternative policies that would hold longer are
censored.

This prevents evidence-based calibration of `trailingTriggerPct`, the sub-5%
drop, and the higher peak tiers. It also creates a temptation to interpret a
post-close token-price move as hypothetical DLMM PnL, even though DLMM PnL also
depends on bin traversal, inventory conversion, fees, liquidity, execution, and
capital reuse.

## Goal

Build a prospective, analysis-only data system that follows the same pool for
24 hours after every authoritative trailing-TP close, survives process restarts,
and produces enough auditable evidence to evaluate trailing alternatives without
changing live exit behavior.

Combine:

1. A historical baseline and fixed trigger/drop grid for immediate directional
   evidence.
2. Opportunistic recovery of partial post-close observations when the same pool
   was later redeployed.
3. A durable prospective sidecar with explicit anchors, fixed sampling horizons,
   restart recovery, and coverage accounting.
4. A strict decision gate before any trailing configuration change.

## Non-Goals

1. Changing any live trailing trigger, trailing drop, tier, exit priority, or
   confirmation rule.
2. Delaying or blocking a close while shadow state is written or sampled.
3. Treating token or pool price continuation as authoritative hypothetical DLMM
   settlement.
4. Adding shadow returns to realized PnL, lessons, daily-cap accounting, or
   portfolio valuation.
5. Rewriting immutable records under `trade-history/records/`.
6. Backfilling missing prices with zero or silently dropping unpriced assets.
7. Sending Telegram notifications for shadow sampling.
8. Auto-tuning production config from the shadow report.
9. Implementing a full virtual DLMM or portfolio counterfactual in this release.

## Evidence Classes

Every result must declare one of these evidence classes. They must never be
silently pooled as equivalent observations.

### `historical_censored`

Existing position telemetry from deploy until the actual historical close.
Suitable for reproducing the current policy and rejecting clearly inferior
trigger/drop combinations before the historical close. It cannot prove what an
alternative hold would settle at after policy divergence.

### `historical_partial_redeploy`

Post-close price observations recovered only because Meridian later opened a new
position in the same pool. This is free directional evidence but has an unknown
gap between close and redeploy and is selected by later screening decisions.
It must report the first recovered timestamp, gap duration, coverage, and
censoring. It is excluded from prospective decision-gate sample counts.

### `prospective_shadow`

A shadow job created for a new machine-attributed trailing close and followed
under the predeclared 24-hour contract. Its lifecycle status records whether the
job is active, complete, partial, missing, or unpriceable. Only this evidence
class is eligible for the primary decision gate.

## Eligibility

A prospective job is eligible only when all conditions hold:

1. The close is machine-attributed as `TRAILING_TP` through `decision_code`,
   `close_class`, or `trigger_snapshot.trigger_exit_action`; reason text alone
   is not sufficient for new records.
2. The close is confirmed on chain or has authoritative closed-position
   settlement.
3. Position, pool address, and base mint are finite, normalized, and mutually
   consistent with retained trigger/tracked evidence.
4. A usable anchor timestamp and price can be established under the anchor
   policy below.

Definite non-submission cancels a pending shadow intent. Ambiguous close
submission remains pending and is resolved without creating a duplicate job.
Manual, low-yield, stop-loss, OOR, stagnation, and direct-TP closes are excluded
from v1.

## Identity And Idempotency

- `shadow_job_id`: `postclose:{close_attempt_id}`
- `trade_id`: `solana:{position}`
- One job per close attempt and position lifecycle.
- The immutable identity fingerprint includes:
  `position`, `close_attempt_id`, `pool`, `base_mint`,
  `trigger_observation_id`, and `trigger_observed_at`.
- Replaying the same event is idempotent.
- A duplicate with conflicting immutable identity moves to
  `blocked_identity_conflict` and produces bounded audit telemetry.
- A repeated deployment of the same base mint or pool creates a separate job;
  later reports cluster by base mint so repeat trades cannot dominate inference.

## Anchor Policy

Two anchors are retained because they answer different questions.

### Signal Anchor

- Timestamp: `trigger_observed_at` from the exact trailing observation.
- Observation identity: `trigger_observation_id`.
- Price: same-pool price from that observation when available; otherwise a
  reconstructed price from finite trigger token amount/value, explicitly marked
  `reconstructed_trigger_price`.

This answers: "What happened after the signal that requested the close?"

### Execution Anchor

Preferred timestamp order:

1. Finalized Solana block time of the successful remove-liquidity/close
   transaction.
2. Exact-position closure verification observation time.
3. Local `closed_at`.
4. Accounting `recorded_at`, marked `accounting_time_fallback`.

The execution anchor price is the first valid same-pool price observation at or
available within 2 minutes, the job becomes `blocked_missing_anchor`; it must not
select a later price after inspecting the path. The anchor tolerance is part of
the versioned policy and cannot be changed retroactively for an observed cohort.

Primary analysis uses the execution anchor. Signal-relative results are reported
separately.

## Price Semantics And Sources

The primary series is the price of the base token in SOL for the exact Meteora
pool that was closed. Store explicit orientation and identity:

```text
base_mint
quote_mint
base_per_quote
quote_per_base
base_usd
quote_usd
```

Source order:

1. Same-pool Meteora price/OHLCV or on-chain pool state.
2. Jupiter base-token USD and SOL USD, retained as a separate corroborating
   series and converted to token/SOL.
3. Approved secondary spot/candle source only when its source name, timestamp,
   and identity are persisted.

Sources are never silently spliced. Source disagreement is recorded as
`source_divergence`. Missing or malformed price is `price_missing`, not zero.
The implementation must validate Meteora token-X/token-Y orientation before
calculating returns.

## Sampling Contract

Monitor each eligible close for 24 hours with fixed horizons:

```text
+1 minute
+5 minutes
+15 minutes
+30 minutes
+1 hour
+4 hours
+24 hours
```

For each horizon, choose the first valid observation at or after
`execution_anchor_at + horizon` within a predeclared tolerance:

| Horizon | Maximum lateness |
|---|---:|
| 1m | 30s |
| 5m | 2m |
| 15m | 2m |
| 30m | 2m |
| 1h | 5m |
| 4h | 15m |
| 24h | 60m |

Persist the target timestamp, actual market timestamp, request timestamp, and
lag. A late observation outside tolerance is not relabeled as the requested
horizon.

Raw pool candles/observations may be collected densely enough to derive
post-close MFE/MAE. Fixed-horizon observations and MFE/MAE must be derived from
the retained raw series, not from hand-selected points.

## Durable Sidecar

Shadow data is isolated from accounting and immutable trade history:

```text
post-close-shadow/
  jobs/
    {position}-{close_attempt_id}.json
  observations/
    YYYY-MM-DD.jsonl
  summaries/
    {position}-{close_attempt_id}.json
  index.json
```

### Job Manifest

Atomically updated and fsynced. Required fields include:

```text
schema_version
policy_version
shadow_job_id
trade_id
position
close_attempt_id
pool
base_mint
quote_mint
identity_fingerprint
eligibility_evidence
signal_anchor
execution_anchor
status
created_at
updated_at
completed_horizons
retry_state
terminal_reason
```

### Observations

Append-only JSONL with durable event IDs. Required fields include:

```text
schema_version
event_id
shadow_job_id
source
source_endpoint_version
requested_at
target_horizon
target_at
market_observed_at
received_at
status
http_status_or_error_code
attempt_number
pool
base_mint
quote_mint
price_orientation
prices
liquidity_metadata
```

Observation idempotency key:
`shadow_job_id + source + target_horizon + market_observed_at`.

### Summaries And Index

Summaries and `index.json` are derived, rebuildable views. Corruption or deletion
of a derived view must not destroy jobs or raw observations. Neither view is an
accounting authority.

## Job Lifecycle

Allowed statuses:

```text
awaiting_close_confirmation
awaiting_anchor_price
active
complete
partial
cancelled_not_submitted
blocked_identity_conflict
blocked_missing_anchor
expired_insufficient_coverage
```

Lifecycle:

1. Persist a shadow intent when an eligible trailing close attempt is durably
   identified.
2. Never delay the on-chain close on shadow-write failure; log the bounded
   failure for later reconciliation.
3. Cancel the intent if the close definitely did not submit.
4. Keep ambiguous closes in `awaiting_close_confirmation`.
5. Activate only after confirmed closure and a valid anchor.
6. Collect due horizons independently from open-position monitoring.
7. Complete after the 24h horizon is recorded or terminally classified.

## Scheduler And Restart Recovery

The shadow coordinator is a low-priority independent timer. It must not reuse the
open-position PnL poller's early return because shadow jobs may exist while the
wallet has no open positions.

On startup and periodically:

1. Acquire one owner-safe shadow coordinator lock.
2. Load every non-terminal job.
3. Reconcile `awaiting_close_confirmation` jobs against pending accounting,
   exact position state, and immutable trade history.
4. Validate pool/base-mint identity again.
5. Determine which horizons are due and not durably recorded.
6. Backfill due observations from same-pool OHLCV when the API contract supports
   the required timestamp and orientation.
7. Schedule only missing horizons; never duplicate completed observations.
8. Mark missed/unrecoverable horizons explicitly and retain them in coverage.
9. Rebuild summaries/index from durable raw inputs.

Shutdown aborts in-flight fetches and releases the owner-safe lock. A crash after
append but before manifest update must recover idempotently from the observation
event on restart.

## API Failure Policy

- Every request has a bounded timeout.
- Retry only network errors, timeout, HTTP 408/425/429, and 5xx.
- Respect `Retry-After` for 429.
- Use bounded exponential backoff with jitter and no infinite loop.
- Ordinary 4xx is terminal for that attempt/horizon.
- Coalesce in-flight requests for the same pool/source.
- Persist failure status and attempt count; do not make failed jobs disappear.
- Distinguish `temporary_api_failure`, `rate_limited`, `malformed_response`,
  `identity_mismatch`, `price_missing`, `stale_observation`,
  `source_divergence`, and `horizon_missed`.

## Historical Baseline

### Fixed Grid

Run a deterministic 25-cell grid over the current and proposed trigger/drop
space. Exact values are declared by the report invocation and persisted in its
output; the report must not silently change the grid after observing results.

The baseline replays only evidence available at each observation timestamp and
must retain existing positive-exit authority, coherence, identity, freshness,
and two-tick rules. It reports:

- Actual current-policy signal reproduction.
- Signal count and trigger mark for every grid cell.
- Earlier/later/same/no-signal classifications.
- Censored paths once a candidate policy diverges beyond historical close.
- Results by confirmed peak tier: `1-5%`, `5-10%`, and `>=10%`.

No grid cell may convert a censored path into a hypothetical settlement.

### Redeploy Recovery

Join later open-position observations only when exact pool and base mint match.
Persist:

- Historical close timestamp.
- First later observation timestamp.
- Unobserved gap duration.
- Available post-close intervals.
- Evidence class `historical_partial_redeploy`.

This dataset is reported separately and is directional only. It cannot satisfy
the prospective minimum sample gate.

## Metrics

Per job and price source:

- Return at every fixed horizon.
- Post-close maximum favorable excursion (MFE).
- Post-close maximum adverse excursion (MAE).
- Time to post-close high and low.
- Whether price exceeded the pre-close confirmed peak-equivalent price.
- Signal-to-execution movement/slippage when both anchors are valid.
- Anchor quality, source quality, actual horizon lag, and coverage status.

Continuous metrics are authoritative; labels are derived presentation fields.
Initial classification band is fixed at +/-0.5%:

```text
CONTINUED_UP
CONTINUED_DOWN
SIDEWAYS
DUMP_THEN_RECOVER
PUMP_THEN_RETRACE
UNPRICEABLE
SOURCE_DIVERGENCE
INSUFFICIENT_DATA
```

## Price Continuation Versus LP PnL

The report must expose two explicitly separate sections.

### Price Continuation Evidence

Observed same-pool/token price returns, MFE/MAE, and classifications after the
actual close. These are direct market observations.

### LP Counterfactual Status

For v1, the status is one of:

```text
not_estimated
price_only_proxy
fee_estimate_only
```

Any optional fee estimate must be labeled non-authoritative and reported both
with and without fees. It must not be called hypothetical settled PnL.

Authoritative virtual DLMM PnL requires a later model containing exact liquidity
per bin, inventory path, fee accrual, liquidity changes, execution costs,
competing exits, and portfolio capital reuse. That model is outside this PRD.

## Decision Gate

No production trailing config changes are authorized until all primary gates
pass:

1. At least 30 eligible `prospective_shadow` trailing-close jobs with valid 24h
   outcomes for the candidate comparison. Seven horizons from one trade still
   count as one trade.
2. At least 80% valid execution-anchor coverage.
3. At least 80% valid 24h-horizon coverage. The denominator is every eligible
   job whose execution anchor is at least 25 hours old; missing, partial,
   blocked-anchor, and unpriceable jobs remain in that denominator. Jobs that
   have not yet matured are reported but excluded from the coverage denominator.
4. Results reported both equal-weighted by trade and clustered/equal-weighted by
   base mint.
5. Candidate improvement is positive in both:
   - price-only continuation replay;
   - conservative fee-estimate sensitivity model.
6. Median improvement is positive and tail loss does not materially worsen.
7. The result is not driven by one base mint, one pool, or one peak tier.
8. The candidate beats the installed policy on a chronological holdout, not only
   the same sample used to select it.
9. Trigger/drop tier `5-10%` remains unchanged until it independently has at
   least 30 eligible prospective trades; the `>=10%` tier has the same separate
   gate.
10. Any config change remains an explicit operator decision; the report cannot
    mutate config.

If a gate fails, the output is `INSUFFICIENT_EVIDENCE`, not a recommendation to
change production behavior. A calendar week is a review checkpoint, not a
substitute for the minimum trade count.

## Bias Controls

1. Prospective jobs are created for every eligible trailing close, not only
   memorable winners or tokens that remain priced.
2. Unpriceable/missing jobs remain in all coverage denominators.
3. Historical redeploy observations remain separate because later screening
   creates selection and survivor bias.
4. Anchors, horizons, tolerances, source order, neutral band, and grid are
   versioned before outcomes are observed.
5. Reports must not select a source, candle, or observation after inspecting
   which gives the best result.
6. Repeat base-mint trades are clustered and also reported equal-mint weighted.
7. Training/selection and validation use chronological splits.
8. Future observations are used only as labeled outcome evidence, never as input
   to an earlier simulated decision.

## Implementation Scope

1. Add a `post-close-shadow` module for validation, job state transitions,
   atomic manifests, durable observation append, summaries, and index rebuild.
2. Add trailing-close intent/finalization hooks without modifying close
   execution authority or accounting outcomes.
3. Persist enough close signature/block-time evidence to establish execution
   anchor quality for new closes.
4. Add a same-pool price/OHLCV client with explicit orientation, bounded retries,
   pacing, and injectable fetch/sleep/clock functions.
5. Add an independent coordinator with startup and periodic recovery.
6. Add historical grid and redeploy-partial report generation.
7. Add prospective report generation and decision-gate evaluation.
8. Add package scripts for deterministic rebuild/report operations.
9. Optionally expose derived summaries in the dashboard only after runtime data
   integrity tests pass; dashboard integration is not required for initial
   collection rollout.

## Test Matrix

1. Only machine-attributed authoritative trailing closes create eligible jobs.
2. Reason text alone cannot create a new prospective job.
3. Duplicate close callbacks create one idempotent job.
4. Conflicting identities fail closed.
5. Definite non-submission cancels the shadow intent.
6. Ambiguous close survives restart without duplicate submission or job.
7. Recovery preserves trailing attribution after accounting reconciliation.
8. Signal and execution anchors remain distinct and store quality/provenance.
9. Anchor selection uses the first valid observation at/after execution within
   tolerance.
10. Missing anchor becomes terminally explicit, never zero.
11. Pool/base-mint or price-orientation mismatch blocks sampling.
12. Every horizon applies the declared target/tolerance exactly.
13. Late observations are not mislabeled as exact horizons.
14. Missing price and verified unpriceability are distinct.
15. 408/425/429/5xx/network/timeout retry behavior is bounded and deterministic.
16. `Retry-After` is honored and ordinary 4xx is not retried.
17. Crash after observation append recovers without duplicate event.
18. Partial final JSONL line cannot corrupt prior valid observations.
19. Completed jobs are not resampled after restart.
20. Summaries/index rebuild deterministically regardless of input file order.
21. Historical grid never reads future evidence into an earlier decision.
22. Historical policy divergence is marked censored, not settled.
23. Redeploy joins require exact pool and mint and report the observation gap.
24. Redeploy evidence cannot increment the prospective decision-gate count.
25. Decision gate counts trades, not horizon observations.
26. Matured coverage denominators retain missing, partial, blocked-anchor, and
    unpriceable jobs while excluding jobs younger than 25 hours.
27. Equal-trade and equal-base-mint reports are both generated.
28. Price continuation never mutates realized PnL or daily-cap accounting.
29. Report labels fee estimates as non-authoritative and emits the no-fee result.
30. Existing close, pending-accounting, trade-history, trailing-authority,
   screening, and full regression suites remain green.

## Acceptance Criteria

1. Shadow instrumentation has zero authority over deploy, close, or config.
2. Every eligible new trailing close creates at most one durable job.
3. Jobs continue and backfill deterministically after process restart.
4. Fixed horizons through 24h are persisted with source and anchor provenance.
5. Missing, stale, divergent, and unpriceable data remain explicit.
6. Immutable trade records and `lessons.json` schemas remain unchanged.
7. Baseline, partial redeploy, and prospective evidence are separately labeled.
8. Reports separate observed price continuation from LP counterfactual status.
9. Decision output remains `INSUFFICIENT_EVIDENCE` until every gate passes.
10. Focused tests, syntax checks, `git diff --check`, and full `npm test` pass.
11. Runtime restarts under tmux with one healthy process and no startup errors.

## Rollout

1. Freeze and generate the historical 25-cell baseline report.
2. Generate the separately labeled historical partial-redeploy report.
3. Deploy sidecar collection in shadow-only mode with no dashboard or Telegram
   dependency.
4. Verify the first trailing close creates one job and survives one controlled
   restart.
5. Audit the first five completed jobs for anchor, identity, source orientation,
   horizon lag, and missingness.
6. Review weekly, but do not change config before the decision gate passes.
7. After at least 30 eligible prospective jobs, run chronological holdout and
   fee sensitivity reports.
8. Present evidence to the operator; production changes require a separate PRD
   or explicit approved patch.

## Deliverables

- Versioned sidecar schemas and state-transition contract.
- Durable prospective collection and restart recovery.
- Historical grid report with censoring.
- Historical partial-redeploy report with gaps and bias warning.
- Prospective continuation report through 24h.
- Decision-gate report with coverage and equal-mint weighting.
- Operator documentation explaining that market continuation is not DLMM PnL.
