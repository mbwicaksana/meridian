# Meridian v2.4.0 Rollout Record

## Release

- Version: `2.4.0`
- Release type: additive minor release
- Date: 2026-09-12
- PRD: `prds/meridian-v2.4.0-dashboard-evidence-and-access-prd.md`
- Agent trading behavior: unchanged
- Config migration: none
- Persistent schema migration: none
- New persistent artifacts: none
- New HTTP endpoints: `GET /api/post-close-shadow/coverage`,
  `GET /api/trades/:position/shadow`
- New read-model accessors: `byPosition`, `badgeForPosition`, `backtest`,
  `refreshStatus`, `jobsAndSummaries`

MINOR rather than PATCH because the release grows a public interface. The v2.3.1
versioning decision defines a patch as adding "no public API, config key,
persistent schema, or transaction authority"; this release adds public API.

## Implemented Contract

### Evidence pass-through

`compactEstimate` now forwards `presentation`, `basis_calibration_status`,
`backtest_passed`, `anchor_gap_ms`, `feature_grid_ms`, `reasons`,
`horizon_anchor_gap_ms`, `horizon_feature_grid_ms`, `model_version`,
`generated_at`, `authority`, and `artifact_status`. A missing field is forwarded
as `null` through a single `passThrough` helper; the server never defaults or
invents a value.

`detail()` gained `lp_provenance`, a stable block exposing the artifact-root
`validation`, `backtest`, `basis_calibration`, `anchor_gap_ms`,
`lp_state_anchor`, `price_path_anchor`, `model_version`, `feature_grid_ms`,
`schema_version`, `authority`, `status`, and `generated_at`. It also exposes
`terminal_reason` and the horizon membership sets. The full uncompacted estimate
is still returned alongside.

### Horizon ordering

`LP_ESTIMATION_HORIZONS`, `LP_COVERAGE_ONLY_HORIZONS`, `SHADOW_HORIZONS`,
`SHADOW_STATUSES`, and `LP_HEADLINE_HORIZON_ORDER` are exported from one module
and shipped in the list and detail payloads. `LP_HEADLINE_HORIZON_ORDER` is
derived by reversing the enabled set, so a coverage-only horizon cannot become a
headline. The client treats the payload as authoritative and keeps only
last-resort fallbacks.

### Coverage endpoint

`GET /api/post-close-shadow/coverage` loads the agent's own
`post-close-shadow.js` through an injectable loader and calls `computeCoverage`
and `evaluateDecisionGate` directly, supplying the persisted backtest artifact as
gate evidence. It deliberately supplies no `candidate` evidence, so the verdict
remains `INSUFFICIENT_EVIDENCE` and the gate is unreachable from the UI. Loader
or evaluation failure degrades to `available: false` with a reason.

### Trade-to-shadow join

`byPosition` resolves a shadow job by position. `badgeForPosition` returns a
six-field bounded badge. `GET /api/trades` attaches `shadow` per row;
`GET /api/trades/:position/shadow` returns the joined record with 404 when
absent.

### Inclusive date bound

`to` is expanded to `${date}T23:59:59.999Z` when it matches `YYYY-MM-DD`.

### Client

Keyboard-operable rows, a conformant modal dialog, server-backed sorting,
data-derived filters, corrected units, uncertainty at headline altitude,
evidence markers distinguishing estimates from settlements, coverage-endpoint
metrics, legend before table, sticky row identity, and removal of the duplicated
`extremaUsd` derivation.

## Defect Found And Fixed During Implementation

`redact` in `dashboard/server/src/security.ts` used a single traversal-wide
`WeakSet`, so any object reached twice was reported as `[CIRCULAR]` even when the
payload was acyclic. This corrupted the new `lp_provenance` block, whose
`basis_calibration`, `validation`, and `backtest` are the same object references
already reached through `lp_estimate`.

Observed before the fix:

```
"basis_calibration": "[CIRCULAR]",
"validation": "[CIRCULAR]",
"backtest": "[CIRCULAR]",
```

Cycle detection now tracks only the current ancestor path, with the ancestor
removed in a `finally` block. Verified behaviour:

| Input | Result |
|---|---|
| shared acyclic reference | preserved on both paths |
| repeated array element | preserved for every element |
| direct self-cycle | `[CIRCULAR]` |
| array cycle | `[CIRCULAR]` |
| nested ancestor cycle | `[CIRCULAR]` |

This was a pre-existing latent defect, not one introduced by this release. Any
DAG-shaped payload served by the dashboard was affected. A regression test covers
all five cases.

## Measured Evidence

Verified against the live dashboard at `100.106.76.108:3101` after restart.

### Versions

```
/api/meta -> {"meridianVersion":"2.4.0","dashboardVersion":"2.4.0"}
```

### Evidence pass-through, live artifact

```
latest_horizon                   1h
presentation                     research_only
basis_calibration_status         calibrated
backtest_passed                  false
anchor_gap_ms                    55090
feature_grid_ms                  300000
model_version                    post-close-lp-knn-v2
actual_close_settled_pnl_pct     1.9461370001042273
p2_5_p97_5_status                insufficient_effective_sample
```

Before this release every one of these fields was absent from the client
payload; a grep of `pages.tsx` for `presentation`, `basis_calibration`,
`anchor_gap`, `validation`, `backtest`, and `p2_5` returned zero matches.

### Provenance block, live artifact

```
model_version       post-close-lp-knn-v2
feature_grid_ms     300000
anchor_gap_ms       55090
lp_state_anchor     trigger_observation
price_path_anchor   execution_anchor
authority           statistical_estimate_only
status              experimental_estimate
generated_at        2026-09-12T21:29:50.313Z
basis_calibration   {"status":"calibrated","sample_count":627,"std_rate":0.00652647455864015, ...}
validation 1h       {"holdout_examples":60,"model_mae_rate":0.012173059807984053,
                     "zero_continuation_mae_rate":0.012589345367933725,
                     "mae_improvement_pct":3.3066497723542643,"passed":true}
backtest            {"15m":false,"30m":true,"1h":false}
CIRCULAR leaks      0
```

### Horizon membership, live payload

```
estimation      ["15m","30m","1h"]
coverage_only   ["1m","5m","4h","24h"]
all             ["1m","5m","15m","30m","1h","4h","24h"]
headline_order  ["1h","30m","15m"]
statuses        9
```

`headline_order` contains no coverage-only horizon. The previous literal
`["1h","30m","15m","5m","1m"]` ranked the retired `5m` and `1m` ahead of live
horizons in both the client and the server.

### Coverage endpoint, live evaluation

```
available            true
lp_decision_horizon  1h
decision             INSUFFICIENT_EVIDENCE

coverage: eligible_jobs 18 · valid_execution_anchors 18 · execution_anchor_coverage 1
          lp_matured_jobs 18 · valid_lp_horizon_jobs 18 · lp_horizon_coverage 1
          matured_jobs 0 · valid_24h_jobs 0 · horizon_24h_coverage 0

gates:    execution_anchor_coverage true · lp_horizon_coverage true
          independent_tier_sample true · basis_calibrated true
          minimum_valid_trades false · backtest_passed false
          interval_coverage_within_tolerance false · operator_only false
          weighting_reports_present false · positive_models false
          median_and_tail false · not_concentrated false
          chronological_holdout false
```

`operator_only` is false because the dashboard supplies no candidate evidence, so
the verdict cannot pass from the UI. Note `lp_horizon_coverage` is 1 against a
`horizon_24h_coverage` of 0: the v2.3.7 rescope from 24h to 1h is what makes the
LP gate satisfiable in principle, and this is the first time that is visible to
an operator.

### Trade-to-shadow join, live data

```
/api/trades?limit=200 -> 200 rows, 18 carrying a shadow badge
badge keys: backtest_passed, estimated_delta_vs_actual_close_usd,
            latest_horizon, presentation, shadow_job_id, status
badge: {"shadow_job_id":"postclose:fedea14a-a28b-4190-b631-3c72a9ea0d25",
        "status":"active","presentation":"research_only","latest_horizon":"1h",
        "estimated_delta_vs_actual_close_usd":0.7574413788285348,
        "backtest_passed":false}

/api/trades/3b5Ggw9TRMdtDCfWJXMFtVJAfy19TAQD8YZat1yG3yPM/shadow -> 200
```

The badge carries no `analog_evidence`, `prediction_intervals`, `coverage`,
`observations`, or `feature_scaling`, asserted both by test and by string
inspection of the live payload.

### Inclusive date bound

```
to=2026-09-12            -> 645 trades
from=2026-09-12&to=2026-09-12 -> 32 trades
```

Under the previous string comparison the same-day query returned 0, because every
`recorded_at` for that day sorts after the bare date.

### Server-backed sorting

```
sort=pnl_usd&order=desc -> +42.35 ALL-SOL
sort=pnl_usd&order=asc  -> -203.27 MOS-SOL
```

Previously unreachable: `DataTable` built with `getCoreRowModel()` only, so the
ledger was permanently `recorded_at desc` and the worst trades could not be
surfaced.

### Outcome filter coverage

Measured distribution on 2026-09-12: `TRAILING_TP 297`,
`PUMPED_ABOVE_RANGE 148`, `LOW_YIELD 125`, `UNKNOWN 62`, `STOP_LOSS 4`,
`OUT_OF_RANGE 2`, `MANUAL 1`. The previous hardcoded four-option dropdown omitted
335 of 639 trades, roughly 52 percent. Options are now derived from
`/api/performance`.

## Verification

- `dashboard npm run typecheck` — pass, client and server.
- `dashboard npm test` — 17 tests, 17 pass, 0 fail.
- `npm run test:syntax` — pass.
- `git diff --check` — clean.
- `npm test` — exit code 0, six `# fail 0` blocks, zero `not ok` lines.
- `node test/test-v220-current-version.js` — pass, asserts `2.4.0` across all six
  manifests and retains `post-close-lp-knn-v2`.
- Acceptance-criteria audit against the live dashboard — 19 of 19 code-verifiable
  criteria pass. AC20 verified by the test runs above; AC21 verified by process
  inspection below.

### Runtime posture after restart

```
agent:      PID 4153414, uptime 04:59, one daemon, 0 errors, untouched
dashboard:  PID 4183473, one process, HTTP 200 on /health
```

The agent was not restarted, not signalled, and not reconfigured. Only the
dashboard process was replaced, using the existing `dashboard/start-dashboard.sh`
with the same environment the prior process held.

## Test Coverage Added

- `app.test.ts` — shadow badge shape and bounded-payload assertion, trade-shadow
  join with 400 and 404 paths, inclusive date bound, horizon and status payload,
  full evidence pass-through on the list estimate, `lp_provenance` contents,
  coverage endpoint with a stubbed authoritative evaluator including
  backtest-derived gates and the never-passing verdict, plus the preserved
  eight-route removal contract.
- `post-close-shadow.test.ts` — headline order excludes coverage-only horizons,
  pass-through forwards evidence and nulls absent fields, a job without an
  estimate reports `not_estimated` while still producing a badge with null
  estimate fields, `byPosition` and `badgeForPosition` behaviour and bounds,
  artifact readers, and missing-artifact degradation. The pre-existing test that
  asserted `latest_horizon: "5m"` was migrated, since that horizon is retired.
- `security.test.ts` — shared-reference preservation and true-cycle detection
  across five shapes.

## Preserved

- Agent behavior, config values, exit rules, sizing, entry filters, and
  transaction authority.
- The LP estimator, its features, horizons, intervals, model version
  `post-close-lp-knn-v2`, the backtest, and every persisted artifact schema.
- Immutable records under `trade-history/records/` and `lessons.json`.
- Recursive redaction, the `resolveInside` path jail, the 16 KiB body limit,
  numeric and enum query validation, the opaque 5xx message, SQLite as a
  disposable projection, and the eight-route removal contract.
- The tailnet-only security posture. No authentication was added.
- The existing SSE and polling model, route set, and state components.

## Known Open Defect, Deliberately Untouched

`lifecycle.ts` executes tmux while the shipped unit files and READMEs declare
systemd ownership. `systemdRuntimeStatus` at `status.ts:102` is dead relative to
the HTTP surface, and `MERIDIAN_SYSTEMD_UNIT` is never read by `config.ts`. With
`MERIDIAN_LIFECYCLE_ENABLED=true`, a systemd-owned agent reads as not running to
the tmux probe, which enables Start and risks a second concurrent agent on the
same wallet.

The currently running agent is tmux-owned, so the live configuration is
self-consistent today. The divergence remains a latent safety defect and requires
its own PRD. It was explicitly listed as a non-goal here and was not modified.

## Operator Notes

1. Only `30m` currently has a passing backtest. `15m` and `1h` are marked
   `est. · research only` in the UI and should not be read as trustworthy point
   estimates.
2. The dashboard now shows wider intervals and more withheld values than before.
   Both are corrections: the prior UI omitted the basis component and the
   withholding reason entirely.
3. The LP decision gate is visible and fail-closed. It cannot be passed from the
   dashboard, by design.
4. Shadow coverage is 18 eligible jobs against 297 machine-attributed trailing
   closes. No trailing or sizing conclusion is supportable at this sample size.

## Follow-up

- Resolve the tmux-versus-systemd lifecycle divergence under its own PRD.
- Client-side test infrastructure remains absent and out of scope here.
- The client bundle is 935 kB minified and emits a Vite chunk-size warning;
  code-splitting was not attempted in this release.
