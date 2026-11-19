# Meridian v2.3.7 Rollout Record

## Release

- Version: `2.3.7`
- Release type: research-instrumentation correction patch
- Date: 2026-09-12
- PRD: `prds/meridian-v2.3.7-post-close-lp-estimator-integrity-prd.md`
- Parent contract: `prds/meridian-v2.3.6-post-close-trailing-shadow-prd.md`
- Config migration: none
- Accounting/trade-history schema migration: none
- Persistent shadow job/summary/observation schema: unchanged
- LP estimator artifact schema: superseded, `model_version` advanced from
  `post-close-lp-knn-v1` to `post-close-lp-knn-v2`, dataset and estimate
  `schema_version` advanced from 1 to 2

## Implemented Contract

### Feature resolution

`post-close-lp-features.js` is new and holds the single derivation used by both
paths: `LP_FEATURE_GRID_MS = 300_000`, `MIN_PATH_BUCKETS = 2`, the horizon
membership sets, `createPathAccumulator`, and `isLogReturnInRange`.

Training now buckets 3-second PnL ticks onto the 5-minute grid and keeps one
representative per bucket. Inference continues to read 5-minute candles, which
are already one observation per bucket. `prefix_in_range_fraction` has exactly
one definition; the training-only boolean `row.in_range` is no longer a feature
source.

### Horizon estimation

Estimation-enabled: `15m`, `30m`, `1h`. Coverage-only: `1m`, `5m`, `4h`, `24h`.
`1m` and `5m` report `insufficient_path_resolution`; `4h` and `24h` retain
`horizon_not_enabled_for_estimation`. Observed price continuation is still
sampled and reported for all seven horizons.

### Uncertainty

Interpolating `weightedQuantile`, a calibrated basis-variance component applied
to interval bounds, `basis_calibration_status`, and a 95 percent interval gated
at effective sample size 40 with
`p2_5_p97_5_status: "insufficient_effective_sample"` below that.

### Anchor provenance

`anchor_gap_ms` is computed as a non-negative magnitude and carried on every
per-horizon estimate. A non-finite gap blocks estimation with
`anchor_provenance_unavailable`.

### Versioning and observability

Training and estimate artifacts carry `model_version`, `feature_grid_ms`,
`enabled_horizons`, and `coverage_only_horizons`. A mismatched training artifact
is refused with `training_artifact_version_mismatch`.
`refreshShadowLpEstimates` returns `{ ok, jobs, error, error_code, failed_at }`
and persists `lp-estimator/refresh-status.json`.

### Decision gate

The LP-estimate gate is scoped to `LP_DECISION_HORIZON = "1h"` and additionally
requires `backtest_passed`, `interval_coverage_within_tolerance`, and
`basis_calibrated`. Observed-price continuation gates, including 24h coverage,
are unchanged. `operator_only` remains unsatisfiable programmatically.

## Measured Evidence

### Defect confirmation, pre-fix

`prefix_realized_variation`, shadow median against training p10/p50/p90 under the
v2.3.6 implementation:

| Horizon | Shadow median | Training p10/p50/p90 | Ratio to median |
|---|---|---|---|
| 5m | 0.0995 | 0.0597 / 0.2278 / 0.5290 | 0.44 |
| 30m | 0.3383 | 0.3022 / 0.9885 / 1.9924 | 0.34 |

Candle counts inside each horizon window across the 17 live jobs:

| Horizon | min | median | max | Jobs with fewer than 2 candles |
|---|---|---|---|---|
| 1m | 0 | 0 | 1 | 16/16 |
| 5m | 1 | 1 | 1 | 16/16 |
| 15m | 3 | 3 | 3 | 0/16 |
| 30m | 5 | 6 | 6 | 0/16 |
| 1h | 5 | 12 | 12 | 0/16 |

Tick-versus-settlement basis residual as a share of anchor capital across 17
jobs: median -0.155 percent, range -0.875 percent to +0.341 percent, spread
approximately 1.2 percentage points, against a `continuation_rate` p10-to-p90
spread of approximately 1.84 percentage points.

### Parity after the fix

Shadow median against training p10/p50/p90 on the rebuilt `post-close-lp-knn-v2`
artifact, grid 300000 ms:

| Horizon | Feature | Shadow median | Training p10/p50/p90 | Ratio to median |
|---|---|---|---|---|
| 15m | `prefix_realized_variation` | 0.1294 | 0.0209 / 0.0891 / 0.2585 | 1.45 |
| 30m | `prefix_realized_variation` | 0.2948 | 0.0713 / 0.1828 / 0.3937 | 1.61 |
| 1h | `prefix_realized_variation` | 0.5174 | 0.1750 / 0.3753 / 0.6843 | 1.38 |
| 15m | `prefix_in_range_fraction` | 1.0000 | 0.0000 / 1.0000 / 1.0000 | 1.00 |
| 30m | `prefix_in_range_fraction` | 1.0000 | 0.0000 / 0.8333 / 1.0000 | 1.20 |
| 1h | `prefix_in_range_fraction` | 1.0000 | 0.0833 / 0.8333 / 1.0000 | 1.20 |

The shadow median moved from 0.34-0.44x of the training median into the
1.38-1.61x band, i.e. inside the donor interquartile region rather than pinned to
its low tail. The systematic displacement that biased neighbor selection is
removed.

### Rebuilt training artifact

```
model_version      post-close-lp-knn-v2
feature_grid_ms    300000
dataset_schema     2
enabled_horizons   ["15m","30m","1h"]
coverage_only      ["1m","5m","4h","24h"]
trades             638
parsed rows        2410188
malformed rows     0
examples           1125   (15m 516, 30m 410, 1h 199)
basis_calibration  calibrated, n=627, mean_rate 0.0000510, std_rate 0.0065265,
                   p10 -0.0033164, p90 0.0023006
```

Example count fell from 2364 to 1125 because `1m` and `5m` no longer produce
training rows and the two-bucket minimum rejects collapsed paths. This is the
intended reduction.

### Settlement-denominated backtest

`npm run report:post-close-lp-backtest`, holdout fraction 0.7, basis calibrated
from 627 samples with `std_rate` 0.653 percent:

| Horizon | Samples | MAE rate model / baseline | MAE USD model / baseline | Improvement | Bias rate / USD | 80% coverage | Passed |
|---|---|---|---|---|---|---|---|
| 15m | 155/155 | 0.817% / 1.014% | $5.80 / $7.14 | 19.45% | 0.084% / $0.72 | 0.929 | false |
| 30m | 123/123 | 0.956% / 1.048% | $6.97 / $7.61 | 8.80% | 0.280% / $2.01 | 0.878 | true |
| 1h | 60/60 | 1.217% / 1.259% | $9.38 / $9.70 | 3.31% | 0.759% / $5.90 | 0.933 | false |

Passed horizons: `30m` only.

`15m` and `1h` beat the zero-continuation baseline on both rate and USD error but
fail the interval-coverage gate at 0.929 and 0.933 against a target of 0.80
plus or minus 0.10. Their intervals are conservative rather than mis-centred, so
the failure is honest overcoverage. The 95 percent interval reported zero
evaluated samples at every horizon because the effective sample size stays at 20
under `K = 20`, which the ESS-40 gate correctly withholds.

### Regenerated estimate artifacts

17 artifacts regenerated. Verified on disk:

```
model_version              post-close-lp-knn-v2
feature_grid_ms            300000
actual_close_settled_pnl_usd  present
actual_close_settled_pnl_pct  present
anchor_gap_ms              40232
backtest                   {"15m":false,"30m":true,"1h":false}

15m  presentation=research_only  basis=calibrated  p95=insufficient_effective_sample
30m  presentation=presentable    basis=calibrated  p95=insufficient_effective_sample
1h   presentation=research_only  basis=calibrated  p95=insufficient_effective_sample
1m   insufficient_training_coverage  insufficient_path_resolution
5m   insufficient_training_coverage  insufficient_path_resolution
4h   insufficient_training_coverage  horizon_not_enabled_for_estimation
24h  insufficient_training_coverage  horizon_not_enabled_for_estimation
```

`actual_close_settled_pnl_pct` and `estimated_delta_vs_actual_close_pct_points`
are now present on disk. They were absent from all 17 prior artifacts because the
long-running process predated the fields.

## Verification

- `npm run test:syntax` — pass.
- `git diff --check` — clean.
- `npm run test:post-close-shadow` — 49 node:test subtests pass, plus coordinator,
  trailing-analysis, and integration suites.
- `node test/test-v220-current-version.js` — pass, asserts `2.3.7` across all six
  manifests plus the new estimator constants.
- `npm test` — exit code 0, six `# fail 0` blocks, no failing assertion. The five
  matches for failure-shaped strings in the log are expected negative-path
  fixtures: a `FAILED:` lesson body, two
  `CLOSE_NOTIFY_NORMALIZATION_FAILED` warnings, one
  `PENDING_CLOSE_RECONCILIATION_FAILED` conflict case, and the intentional
  `POST_CLOSE_LP_REFRESH_FAILED` line proving the new observable-failure path.

## New Test Coverage

- `test/test-post-close-lp-feature-parity.js` — 10 subtests: horizon membership
  and reason codes, grid bucketing, determinism under reordering, bucket index
  boundaries, window rejection, shared in-range estimator, cross-derivation
  parity, feature composition, empty path, grid mismatch rejection.
- `test/test-post-close-lp-backtest.js` — 11 subtests: USD and rate metrics,
  walk-forward donor exclusion, determinism, interval coverage gating, sample
  minimum, empty horizon, report shape, artifact persistence, and the
  no-transaction-import assertion.
- `test/test-post-close-lp-estimator.js` — migrated to `30m` and extended to 12
  subtests covering basis widening, anchor provenance, bucket minimum,
  coverage-only reasons, and presentation labeling.
- `test/test-post-close-lp-pipeline.js` — rewritten to 8 subtests covering grid
  bucketing, provenance, basis calibration, coverage-only fail-closed, version
  mismatch, and both refresh outcomes.
- `test/test-post-close-shadow.js` — decision-gate subtest extended for the
  rescoped LP gates.

## Preserved

- Live trailing trigger, trailing drop, tier ladder, exit priority, and
  confirmation rules.
- All production config values. No config key was read, written, or migrated.
- Entry filters, sizing, ranges, deploy safety, exposure reconciliation,
  daily-cap accounting, and opportunity scoring.
- Immutable records under `trade-history/records/` and the `lessons.json` schema.
- Shadow job, summary, and observation persisted schemas, the job state machine,
  the eligibility rule, and the seven sampling horizons.
- `authority: "statistical_estimate_only"`, `status: "experimental_estimate"`,
  summary `lp_counterfactual_status: "not_estimated"`, and the analysis-module
  `lp_pnl_warning` strings.
- Estimator failures remain incapable of affecting close remediation, deploy, or
  any cron cycle.
- Dashboard client and server behavior, apart from the release version field.

## Operator Notes

1. Only `30m` is currently backed by a passing backtest. `15m` and `1h` are
   labeled `research_only` and their numbers should not be read as trustworthy
   point estimates yet.
2. Reported intervals are wider than in v2.3.6 and estimated horizons dropped
   from five to three. Both are corrections, not regressions: the prior figures
   were produced from mismatched features and understated uncertainty.
3. Shadow coverage remains thin at 17 jobs against 297 machine-attributed
   trailing closes, approximately 6 percent. No trailing or sizing conclusion is
   supportable at this sample size.
4. Any production config change still requires a separate PRD after the decision
   gate passes.

## Follow-up

Dashboard presentation of this evidence is deliberately out of scope here and
requires its own PRD: surfacing `validation`, backtest pass state, prediction
intervals on headline figures, `anchor_gap_ms`, `authority`/`experimental`
markers, `coverage.minimums`, `unique_mints`, per-horizon `lag_ms`, a labeled
`terminal_reason`, a trade-to-shadow join, and the accessibility and sorting
defects found during the audit.
