# Meridian v2.3.7 Post-Close LP Estimator Integrity PRD

## Status

- Release: v2.3.7 research-instrumentation correction patch
- Decision date: 2026-09-12
- Parent contract: `prds/meridian-v2.3.6-post-close-trailing-shadow-prd.md`
- Production trading behavior: unchanged
- Config migration: none
- Accounting/trade-history schema migration: none
- Persistent shadow job/summary/observation schema: unchanged
- LP estimator artifact schema: superseded, `model_version` advances to
  `post-close-lp-knn-v2`

## Problem

The v2.3.6 post-close LP continuation estimator produces a per-horizon
`estimated_hold_pnl_usd` and `estimated_delta_vs_actual_close_usd` from a
weighted kNN over historical analogs. A code audit of the shipped
implementation and of the 17 live jobs on disk found six defects that make the
reported numbers, and the reported uncertainty, unfaithful to the underlying
evidence.

### P1. Training and inference features are measured at different resolutions

`buildHistoricalLpTraining` derives `path_features` from `pnl_tick` snapshot rows
sampled at `config.pnl.pollIntervalSec` (3 seconds), producing hundreds of path
points per horizon window. `buildShadowLpTarget` derives the same named features
from 5-minute OHLCV candles, producing at most 12 points. The features are
therefore not comparable across the two paths even though the estimator asserts
key-set equality and scales them with a shared IQR.

Measured on live data, shadow median versus training p10/p50/p90:

| Feature | Horizon | Shadow median | Training p10/p50/p90 |
|---|---|---|---|
| `prefix_realized_variation` | 5m | 0.0995 | 0.0597 / 0.2278 / 0.5290 |
| `prefix_realized_variation` | 30m | 0.3383 | 0.3022 / 0.9885 / 1.9924 |
| `prefix_max_log_return` | 5m | 0.0000 | 0.0000 / 0.0275 / 0.1637 |
| `prefix_in_range_fraction` | 30m | 1.0000 | 0.0000 / 0.9359 / 1.0000 |

`prefix_realized_variation` is understated by a factor of 2.3x to 2.9x relative
to the training median. This is a sampling artifact, not a market observation.
Because the kNN distance is IQR-scaled per feature, every shadow target is
displaced toward the low-variation region of the donor cloud, so neighbor
selection is systematically biased rather than merely noisy.

### P2. `prefix_in_range_fraction` has two different definitions

Training reads the boolean `row.in_range` recorded on the position state
snapshot. Inference reconstructs an estimated bin from a log return via
`active + value / Math.log(1 + binStep / 10_000)` and tests containment. The two
quantities share a feature name and a scaling entry but do not measure the same
thing.

### P3. Short horizons have insufficient path resolution

Candle counts inside each horizon window, measured across the 17 live jobs:

| Horizon | min | median | max | Jobs with fewer than 2 candles |
|---|---|---|---|---|
| 1m | 0 | 0 | 1 | 16/16 |
| 5m | 1 | 1 | 1 | 16/16 |
| 15m | 3 | 3 | 3 | 0/16 |
| 30m | 5 | 6 | 6 | 0/16 |
| 1h | 5 | 12 | 12 | 0/16 |

With fewer than two candles the path collapses: `pathReturns` falls back to
`[terminalReturn]`, so `prefix_realized_variation` degenerates to
`|terminal_log_return|` and `prefix_min_log_return` / `prefix_max_log_return`
degenerate to a bound of zero and the terminal value. The estimator nonetheless
returns `status: "ok"` for 12 jobs at `1m` and 16 jobs at `5m`. Observed
`lag_ms` reaches 29,921 ms on the 60,000 ms horizon, a timing error of
approximately 50 percent of the horizon, and is not surfaced.

### P4. Two anchors are mixed without correction or disclosure

`lp_state_anchor` is `trigger_observation` and `price_path_anchor` is
`execution_anchor`. Capital, bin geometry, and inventory are read at the trigger
instant; the price path is measured from the execution instant. Live
`anchor_gap_ms` is 40,232 ms on the inspected job. The gap is neither corrected
nor represented in the reported uncertainty.

### P5. Basis noise is excluded from the prediction interval

`estimated_hold_pnl_usd` is `trigger_pnl_usd + continuation_usd`, where
`trigger_pnl_usd` is a poller tick value, while the comparison target
`actual_close_settled_pnl_usd` is authoritative Meteora settlement. The basis
difference largely cancels between the two sides of the delta, so this is not a
first-order bias, but the residual is material relative to the signal:

- tick-versus-settlement difference as a share of anchor capital, across 17
  jobs: median -0.155 percent, range -0.875 percent to +0.341 percent, spread
  approximately 1.2 percentage points.
- `continuation_rate` p10 to p90: -0.53 percent to +1.31 percent, spread
  approximately 1.84 percentage points.

The residual is approximately 65 percent of the signal spread and is absent from
every reported interval, so intervals are narrower than the evidence supports.

### P6. Prediction intervals are computed beyond their resolution

`weightedQuantile` is a step function without interpolation. With `K = 20`
donors, the `p2_5` and `p97_5` requests resolve to the extreme donor for any
plausible weight distribution, so the reported 95 percent interval carries no
distributional information while being presented with the same authority as the
80 percent interval.

### P7. The LP decision gate is unsatisfiable

`evaluateDecisionGate` requires at least 30 trades with a valid 24h horizon.
`COVERAGE_ONLY_HORIZONS` permanently blocks `4h` and `24h` from estimation. The
gate that governs LP-based conclusions can therefore never pass.

### P8. Estimator refresh failures are silent

`refreshShadowLpEstimates` wraps `generateShadowLpEstimates` in
`try { ... } catch { return null }`. A persistent generation failure is
indistinguishable from a run with no eligible jobs. The 17 estimate files on
disk lack `actual_close_settled_pnl_pct` and
`estimated_delta_vs_actual_close_pct_points` because they were produced by a
long-running process whose module graph predates the fields, and no signal
records that the artifacts are stale relative to the code.

## Goal

Make the post-close LP continuation estimate, and the uncertainty reported with
it, faithful to the evidence actually available at inference time. Establish a
reproducible settlement-denominated backtest that the operator can read as the
authority on whether the estimate is trustworthy at all.

## Non-Goals

1. Changing any live trailing trigger, trailing drop, tier, exit priority,
   confirmation rule, sizing rule, entry filter, or config value.
2. Granting the estimator, the backtest, or the dashboard any authority over
   deploy, close, claim, swap, config mutation, lessons, daily-cap accounting,
   or portfolio valuation.
3. Increasing price sampling frequency or adding upstream price calls. The
   feature grid is unified downward onto the existing 5-minute candle cadence.
4. Enabling LP continuation estimation for `1m`, `5m`, `4h`, or `24h`.
5. Rewriting immutable records under `trade-history/records/`.
6. Changing the shadow job, summary, or observation persisted schemas, the job
   state machine, the eligibility rule, or the sampling horizons.
7. Implementing a full virtual DLMM, bin-traversal simulation, or portfolio
   counterfactual.
8. Backfilling missing prices with zero or silently dropping unpriceable rows.
9. Auto-tuning production config from estimator or backtest output.
10. Sending Telegram notifications for estimator or backtest activity.
11. Repairing the 12 `1m` and 16 `5m` estimates retroactively; those horizons
    become coverage-only and their prior estimates are superseded, not fixed.

## Feature Resolution Policy

1. A single feature grid of 300,000 ms governs both training and inference. The
   constant is exported as `LP_FEATURE_GRID_MS`.
2. Training path features must be derived from grid-bucketed observations. Tick
   rows are assigned to `floor(observedAt / LP_FEATURE_GRID_MS)` buckets
   relative to the anchor, and at most one representative observation per bucket
   contributes to the path accumulators.
3. The bucket representative is the last reliable tick within the bucket, chosen
   deterministically by observation time then by a stable tiebreak.
4. Inference continues to derive path features from 5-minute candles, which are
   already one observation per grid bucket.
5. `prefix_realized_variation`, `prefix_min_log_return`,
   `prefix_max_log_return`, and `terminal_log_return` must be computed by one
   shared accumulator implementation used by both paths.
6. `prefix_in_range_fraction` must be computed by one shared bin-containment
   estimator used by both paths, derived from the anchor bin geometry and the
   grid-bucketed log return. The training-only boolean `row.in_range` must not
   be used as a feature source.
7. A feature-parity assertion must reject any target whose feature key set,
   ordering, or `path_features_horizon` diverges from the training rows, as
   today, and must additionally reject any row whose declared grid does not
   equal `LP_FEATURE_GRID_MS`.

## Horizon Estimation Policy

1. Estimation-enabled horizons are exactly `15m`, `30m`, `1h`.
2. Coverage-only horizons are exactly `1m`, `5m`, `4h`, `24h`. These continue to
   be sampled, persisted, and reported as observed price continuation. They must
   not produce an LP estimate.
3. A coverage-only horizon must report a distinguishable reason. `1m` and `5m`
   report `insufficient_path_resolution`. `4h` and `24h` report
   `horizon_not_enabled_for_estimation`, preserving the existing v2.3.6 reason
   for those two horizons.
4. A minimum of two distinct grid buckets inside the horizon window is required
   for an estimate. A target with fewer must report
   `insufficient_path_resolution` and must not fall back to a single terminal
   return.
5. Horizon membership must be derived from exported constants, not repeated
   literals, so that the estimator, the pipeline, the backtest, and the tests
   cannot disagree.

## Anchor Policy

1. The LP state anchor remains the trigger observation. The price path anchor
   remains the execution anchor. Neither is redefined by this release.
2. `anchor_gap_ms` must be computed as a non-negative magnitude and must be
   carried on every per-horizon estimate result, not only at the artifact root.
3. `anchor_gap_ms` must be represented in the reported uncertainty through the
   basis-variance component defined below.
4. An estimate whose `anchor_gap_ms` is not finite must be blocked with
   `anchor_provenance_unavailable` rather than estimated with an assumed gap.

## Uncertainty Policy

1. The reported interval must combine donor dispersion with a basis-variance
   component that accounts for the tick-versus-settlement residual described in
   P5.
2. The basis-variance component must be calibrated from completed
   authoritative-settlement trades, expressed as a rate of anchor capital, and
   persisted in the training artifact as
   `basis_calibration.{sample_count, mean_rate, std_rate, p10_rate, p90_rate}`.
3. Basis calibration must be computed only from trades whose settlement status is
   authoritative and whose trigger snapshot exposes a finite
   `trigger_pnl_usd` and a positive anchor capital.
4. If basis calibration is unavailable or has fewer than 20 samples, the
   estimator must widen intervals using the available dispersion and must mark
   `basis_calibration_status: "unavailable"`. It must not silently omit the
   component.
5. `weightedQuantile` must interpolate between adjacent weighted order
   statistics rather than returning a step value.
6. A 95 percent interval must be reported only when the effective sample size is
   at least 40. Below that threshold the field must be `null` with
   `p2_5_p97_5_status: "insufficient_effective_sample"`. The 80 percent interval
   remains gated by the existing `MIN_EFFECTIVE_SAMPLE_SIZE` of 10.
7. Every interval array must remain ordered low to high after the basis
   component is applied.

## Model Versioning Policy

1. `LP_ESTIMATOR_MODEL_VERSION` advances to `post-close-lp-knn-v2`.
2. The training artifact must record the model version, the feature grid, the
   enabled horizons, and the basis calibration.
3. `generateShadowLpEstimates` must refuse to estimate from a training artifact
   whose `model_version` or `feature_grid_ms` does not match the running
   estimator, reporting `training_artifact_version_mismatch` rather than mixing
   generations.
4. Every estimate artifact must carry `model_version`, `feature_grid_ms`,
   `generated_at`, and the enabled-horizon set so that a stale artifact is
   detectable by inspection.

## Decision Gate Policy

1. The LP decision gate must be evaluated against estimation-enabled horizons.
   The `24h` requirement is replaced by a requirement on the longest
   estimation-enabled horizon, `1h`.
2. The observed-price-continuation coverage gates, including the `24h`
   continuation coverage requirement in `computeCoverage`, remain unchanged.
   Only the LP-estimate gate is rescoped.
3. The gate must additionally require that the backtest for the horizon under
   consideration passed, that its interval coverage is within tolerance, and
   that `basis_calibration_status` is `calibrated`.
4. `explicit_operator_decision_required` remains outside the programmatic pass
   reduction. The terminal verdict remains operator-gated.

## Observability Policy

1. `refreshShadowLpEstimates` must not swallow failures. It must log a
   structured event and return a result object carrying
   `{ ok, jobs, error, failed_at }`.
2. The most recent refresh outcome must be persisted to a status artifact under
   the sidecar root so that a consumer can distinguish "no eligible jobs" from
   "generation failing".
3. Estimator failures must remain incapable of affecting close remediation,
   deploy, or any cron cycle. All new logging must be wrapped so that a logging
   failure cannot propagate.

## Backtest Contract

1. A new analysis module must evaluate the estimator against completed trades
   whose settlement is authoritative, using strictly chronological
   walk-forward: for a target closed at time `t`, only donors closed before `t`
   are eligible. Same-position donors remain excluded.
2. The backtest must report, per estimation-enabled horizon:
   - `sample_count`
   - `model_mae_usd`, `baseline_mae_usd` where the baseline is zero
     continuation
   - `model_mae_rate`, `baseline_mae_rate` as a share of anchor capital
   - `mae_improvement_pct`
   - `bias_usd` and `bias_rate` as signed means
   - `interval_coverage_80` and, when reported, `interval_coverage_95`
   - `passed`
3. `passed` requires `sample_count >= 30`, `model_mae_rate < baseline_mae_rate`,
   and `interval_coverage_80` within 0.10 absolute of 0.80.
4. The backtest must be settlement-denominated. It must compare an estimated
   hold PnL against `settled_pnl_usd` in USD and as a percentage of anchor
   capital, not only as an error on `continuation_rate`.
5. The backtest must be analysis-only, must carry
   `authority: "analysis_only_no_config_mutation"`, and must not import any
   transaction-capable module. This must be enforced by the existing import-guard
   loader pattern.
6. The backtest artifact must be persisted under the sidecar root and must be
   readable without re-running the computation.

## Reporting Policy

1. When a backtest for a horizon has not passed, the estimate for that horizon
   must be labeled `research_only` in the artifact so that a consumer can
   withhold presentation of the number.
2. The existing `authority: "statistical_estimate_only"` and
   `status: "experimental_estimate"` markers remain on every artifact.
3. Existing v2.3.6 warning semantics, including
   `lp_counterfactual_status: "not_estimated"` on summaries and the
   analysis-module `lp_pnl_warning` strings, remain unchanged.

## Implementation Scope

Modified:

1. `post-close-lp-estimator.js`
   - Import horizon membership and grid constants rather than declaring
     literals.
   - Add the shared path accumulator and the shared bin-containment estimator,
     or consume them from a shared module.
   - Add the two-bucket minimum and the `insufficient_path_resolution` reason.
   - Interpolating `weightedQuantile`.
   - Basis-variance composition, `basis_calibration_status`, the ESS-40 gate for
     the 95 percent interval, and `p2_5_p97_5_status`.
   - Carry `anchor_gap_ms` and `feature_grid_ms` on results; add
     `anchor_provenance_unavailable`.
2. `post-close-lp-pipeline.js`
   - Grid-bucketed training derivation.
   - Basis calibration computation and persistence.
   - Training artifact metadata: `model_version`, `feature_grid_ms`,
     `enabled_horizons`, `basis_calibration`.
   - Training-artifact version guard in `generateShadowLpEstimates`.
   - Shared feature derivation for `buildShadowLpTarget`, replacing the local
     in-range reconstruction.
   - `refreshShadowLpEstimates` structured result, status artifact, and
     non-swallowing error path.
   - `model_version` bump to `post-close-lp-knn-v2`.
   - `research_only` labeling driven by backtest state.
3. `post-close-shadow.js`
   - `evaluateDecisionGate` LP-estimate gates rescoped to estimation-enabled
     horizons plus backtest and basis-calibration conditions. Observed-price
     continuation coverage unchanged.

Added:

4. `post-close-lp-backtest.js` implementing the backtest contract.
5. `scripts/report-post-close-lp-backtest.js` as the operator entry point.
6. `test/test-post-close-lp-backtest.js` and
   `test/test-post-close-lp-feature-parity.js`.
7. `prds/meridian-v2.3.7-rollout-record.md`.

Version surface:

8. `package.json`, `package-lock.json`, `dashboard/package.json`,
   `dashboard/package-lock.json`, `dashboard/client/package.json`,
   `dashboard/server/package.json` advance to `2.3.7`.
9. `test/test-v220-current-version.js` asserts `2.3.7` and the new estimator
   constants.
10. `package.json` scripts gain `test:v237` and the backtest report entry, and
    `test:post-close-shadow` includes the new tests.
11. `docs/CHANGELOG.md` gains a `v2.3.7` entry.

Explicitly out of scope for this release: all dashboard client and server
changes. Dashboard detail, uncertainty presentation, trade-to-shadow joins,
sorting, filters, keyboard access, and drawer semantics are deferred to a
separate PRD and are not touched here beyond the version field required by the
release-version test.

## Test Matrix

1. Feature parity: a fixture exercised through both the training derivation and
   the inference derivation yields identical feature keys, identical
   `feature_grid_ms`, and per-feature values within a stated tolerance.
2. Grid bucketing: multiple ticks inside one bucket contribute exactly one path
   step; bucket assignment is deterministic under input reordering.
3. Shared in-range estimator: training and inference agree on containment for a
   constructed bin geometry and log-return series.
4. Horizon membership: `15m`, `30m`, `1h` estimate; `1m` and `5m` return
   `insufficient_path_resolution`; `4h` and `24h` return
   `horizon_not_enabled_for_estimation`.
5. Two-bucket minimum: a single-bucket target returns
   `insufficient_path_resolution` and never a terminal-return fallback.
6. Quantile interpolation: a known weighted distribution produces interpolated
   values, monotonic in probability.
7. ESS gating: ESS below 10 blocks the estimate; ESS in `[10, 40)` reports an 80
   percent interval and a null 95 percent interval with
   `p2_5_p97_5_status: "insufficient_effective_sample"`; ESS at or above 40
   reports both.
8. Basis composition: a known calibration widens the interval, preserves
   ordering, and leaves the point estimate unchanged; missing calibration yields
   `basis_calibration_status: "unavailable"` without omitting the component.
9. Anchor provenance: a non-finite gap yields
   `anchor_provenance_unavailable`.
10. Training-artifact version guard: a mismatched `model_version` or
    `feature_grid_ms` yields `training_artifact_version_mismatch`.
11. Backtest: walk-forward excludes future and same-position donors; USD and
    rate metrics are reported; `passed` honors the sample, MAE, and interval
    coverage thresholds; the artifact is analysis-only.
12. Backtest import guard: the module resolves without any transaction-capable
    import, enforced by the existing loader.
13. Decision gate: LP gates evaluate against `1h` rather than `24h`; a failing
    backtest or uncalibrated basis blocks the pass;
    `explicit_operator_decision_required` remains unsatisfiable
    programmatically; observed-continuation coverage behavior is unchanged.
14. Refresh observability: a forced generation failure returns
    `{ ok: false, error }`, writes the status artifact, and does not throw.
15. Regression: existing post-close shadow tests, `test-post-close-lp-estimator`,
    `test-post-close-lp-pipeline`, and the full `npm test` chain pass.

## Acceptance Criteria

1. Training and inference path features are derived on the same 300,000 ms grid
   through shared implementations, and a parity test enforces it.
2. `prefix_in_range_fraction` has exactly one definition used by both paths.
3. LP estimation is enabled only for `15m`, `30m`, `1h`; `1m` and `5m` report
   `insufficient_path_resolution`; `4h` and `24h` retain
   `horizon_not_enabled_for_estimation`.
4. No estimate is produced from fewer than two distinct grid buckets.
5. Reported intervals include a calibrated basis-variance component, or
   explicitly declare `basis_calibration_status: "unavailable"`.
6. The 95 percent interval is reported only at effective sample size 40 or
   above, and is otherwise null with an explicit status.
7. `weightedQuantile` interpolates and is monotonic in probability.
8. `anchor_gap_ms` is finite, non-negative, and present on every per-horizon
   estimate; a non-finite gap blocks the estimate.
9. `model_version` is `post-close-lp-knn-v2`, artifacts carry the grid and
   enabled horizons, and a mismatched training artifact is refused.
10. The LP decision gate is satisfiable in principle, is gated on backtest pass
    and basis calibration, and remains operator-gated.
11. A settlement-denominated walk-forward backtest reports USD and rate MAE,
    bias, and interval coverage per enabled horizon, and is analysis-only with
    no transaction-capable imports.
12. Estimator refresh failures are observable through a structured result and a
    persisted status artifact, and cannot affect close, deploy, or cron.
13. Production trading behavior, config values, live exit rules, immutable trade
    records, `lessons.json`, daily-cap accounting, and the shadow job, summary,
    and observation schemas are unchanged.
14. No dashboard client or server behavior changes in this release apart from
    the version field.
15. Release version is `2.3.7` across all six package manifests and the runtime
    version test.
16. Focused tests, `npm run test:syntax`, `git diff --check`, and full
    `npm test` pass.
17. The running agent restarts cleanly under tmux with one healthy process and
    no startup errors, and regenerates estimator artifacts under the new model
    version.

## Rollout

1. Land the estimator, pipeline, gate, backtest, tests, and version bump.
2. Run focused tests, then the full `npm test` chain.
3. Rebuild the training artifact with grid bucketing and basis calibration.
4. Run the backtest report and record per-horizon MAE, bias, and interval
   coverage in the rollout record.
5. Present posture to the operator, confirm, then restart the tmux session.
6. Regenerate estimator artifacts and verify `model_version`,
   `feature_grid_ms`, horizon statuses, and interval fields on disk.
7. Verify one healthy process, no startup errors, and that the daemon writes a
   refresh status artifact.
8. Do not change any production config. Any trailing or sizing change requires a
   separate PRD after the decision gate passes.

## Deliverables

- Unified feature-grid derivation shared by training and inference.
- Single in-range definition.
- Horizon estimation policy with explicit, distinguishable insufficiency
  reasons.
- Interpolating weighted quantiles with basis-variance composition and
  sample-size-gated intervals.
- Anchor-gap provenance on every estimate.
- Versioned training and estimate artifacts with a mismatch guard.
- Satisfiable, backtest-gated, operator-gated LP decision gate.
- Settlement-denominated walk-forward backtest module, report script, and
  persisted artifact.
- Observable estimator refresh with a persisted status artifact.
- Test coverage for parity, bucketing, horizons, intervals, gate, backtest, and
  observability.
- `v2.3.7` release version across all manifests and a changelog entry.
- Rollout record with measured backtest evidence.
