# Meridian v2.5.0 Rollout Record

## Release

- Version: `2.5.0`
- Release type: additive minor release
- Date: 2026-09-13
- PRD: `prds/meridian-v2.5.0-post-close-range-productivity-prd.md`
- Agent trading behavior: unchanged
- Config migration: none
- Config value changes: none
- Persistent schema migration: none
- New persistent artifacts: `post-close-productivity/` sidecar, schema version 1
- New model generation: `post-close-lp-productivity-v3`
- New HTTP endpoints: `GET /api/post-close-productivity`,
  `GET /api/post-close-productivity/coverage`,
  `GET /api/post-close-productivity/:id`
- New read-model accessors: `list`, `detail`, `coverage`, `link`
- New npm scripts: `test:post-close-productivity`, `test:v250`,
  `post-close-productivity:build`, `post-close-productivity:collect`,
  `report:post-close-productivity`, `report:trailing-productivity`

MINOR rather than PATCH because the release grows a public interface. The v2.3.1
versioning decision defines a patch as adding "no public API, config key,
persistent schema, or transaction authority"; this release adds public API and a
new persistent research schema. It adds no transaction authority.

## Scope Boundary

Every new module declares `analysis_only_no_config_mutation`. No trailing
trigger, tiered drop, floor, stop-loss, sizing, or entry-filter value moved **by
this release**. The live trailing configuration this release studies but does not
change is: trigger 1 percent, drop 0.5 percentage points below 5 percent, 2
percentage points from 5 to 10 percent, and 2.5 percentage points at or above 10
percent.

### Concurrent unrelated change, verified and acknowledged

Five files were modified by separate work between 03:30 and 03:35 on 2026-09-13,
after this release's first green verification at 01:52 and before the running
agent restarted at 03:53. They are **not** part of this release's scope and are
recorded here only so the verification claim below is accurate:

- `state.js` — `getTrailingStopFloorPct` dropped its `previousFloorPct`
  parameter and the `Math.max(previousFloor, candidateFloor)` ratchet. The floor
  is now recomputed as `peak - drop` on every evaluation. Operator confirmed this
  is the intended design.
- `state.js` — peak confirmation freshness widened to
  `Math.max(OBSERVATION_FRESHNESS_MS, 45000)` for `scan_source === "portfolio"`.
- `state.js` — `first_base_mint_shadow_sizing` added to tracked policy evidence.
- `tools/pnl.js` — reported-PnL provenance is no longer dropped wholesale when
  the cache entry is absent; individual fields become `null` instead.
- `test/test-pnl-engine.js` and
  `test/test-v220-positive-exit-observability.js` — coverage for the above.

The recompute semantics matter for this release because W6 replay uses live floor
behavior as its baseline. The replay baseline was already written as recompute,
so the implementation and this record now agree. That agreement was verified, not
assumed: see the second verification run below.

The v2.3.7 `post-close-lp-knn-v2` artifacts are untouched and continue to serve
the existing shadow surface. They are recorded as `superseded_models` only within
the new v3 research path.

## Implemented Contract

### W1/W2 — Range reconstruction and productivity metrics

`post-close-productivity-analysis.js` is pure: no I/O, no application imports, no
clock reads. It exports `PRODUCTIVITY_SCHEMA_VERSION = 1`,
`PRODUCTIVITY_MODEL_VERSION = post-close-lp-productivity-v3`, `GRID_MS = 300000`,
`ESTIMATION_HORIZONS = ["15m","30m","1h"]`, and seven `HORIZONS`.

- Range provenance is explicit. A finalized capture yields `verified_original`; a
  reconstruction yields `reconstructed_original`; unverifiable pre-close
  allocation yields `unavailable`. Requested bounds are never substituted for
  actual bounds.
- Out-of-range-above and out-of-range-below are separate states. A gap breaks an
  out-of-range run rather than joining two runs across unknown time.
- Coverage is reported as expected versus covered intervals. An observed zero is
  distinct from a missing observation; a gap yields `unknown`, never `0`.
- Bin prices are labelled an explicit float64 proxy. Authoritative SDK endpoint
  prices are stored in a separate field and never overwritten by the proxy.
- `schema_version` mismatch is refused as `unavailable` with
  `unsupported_schema`, and repeated normalization cannot promote it.

### W3 — Bounded source collection

`post-close-productivity-sources.js` exports `createProductivitySourceClient`,
`collectSwapEvents`, and `createRpcSwapAdapter`. Bounds: 2 concurrent requests
globally and 1 per pool, 10 second timeout, at most 3 attempts, at most 10 event
pages per pool per pass, history windows at most 25 hours in chunks of at most 6
hours.

An unverified source contract defaults to `verified: false`, which disables all
monetary interpretation rather than assuming a currency or a fee scope.

### W4 — Model generation v3 and hold-versus-close

`post-close-productivity-model.js` exports `buildProductivityTraining`,
`estimateProductivity`, `backtestProductivity`, `assessHoldVersusClose`,
`verifyProductivityArtifacts`, and `buildProductivityPathBinding`.

- Labels are horizon matched at `T = A + H`. The denominator is anchor capital
  `C_A`.
- Intervals are reported at 80 percent. The 95 percent interval is withheld as
  `unavailable` below an effective sample of 20; there is no fallback to the 80
  percent band presented as 95 percent.
- Costs and claims are counted exactly once. Unidentifiable realized proceeds are
  reported `unavailable` rather than assumed.
- `verifyProductivityArtifacts` recomputes numerical gates. A matching
  fingerprint string cannot certify a report whose coverage or sample gates fail.

### W5 — Dashboard surface

`dashboard/server/src/post-close-productivity.ts` and
`dashboard/client/src/Productivity.tsx`. Detail payloads are bounded, chart
series capped at 300 points, list payloads exclude chart arrays, sidecar paths
are traversal-checked, symlinked evidence is refused as `corrupt_or_unsafe`, and
credential-shaped keys are redacted. A `research_only` estimate is suppressed
from the headline instead of rendering at settlement weight.

### W6 — Trailing replay research

`post-close-productivity-replay.js` and `scripts/report-trailing-productivity.js`.

The baseline reproduces the deployed floor semantics exactly: the floor is
**recomputed** as `peak - drop`, not ratcheted. It can therefore legitimately
fall when a position crosses a tier boundary such as 4.9 to 5 percent or 9.9 to
10 percent. A ratcheting floor exists only as an explicitly named experiment and
is never labelled current behavior.

The replay refuses to derive a two-tick or 15 second exit conclusion from
5 minute candles. Price-path, LP-continuation, and policy-comparison gates carry
separate denominators, so an available price path cannot imply an available
economic comparison.

### Runtime integration

`post-close-productivity-runtime.js` hooks the existing deploy and close paths to
capture the original range at deploy and allocation state before close, across
every close class rather than only trailing exits. The worker spawns without a
shell under an environment allowlist, runs on a 5 minute cadence, and is killed
at 4 minutes. `collection-start.json` is immutable once written, so a later pass
cannot retroactively claim earlier coverage.

Repair bounds: 4 windows per pool per pass, 10 history calls per source, 20
total, 1 event window, 10 event pages, backoff 5 minutes to 1 hour.

## Defects Found and Corrected During Implementation

These were found by audit of the integration, not by the test suite passing.

1. **Source-contract hashing was not canonical.** Two semantically identical
   contracts produced different fingerprints depending on key order. Now hashed
   through a stable key-sorted serialization.
2. **A partial provider response could be recorded `complete`.** Provider
   completeness is now required explicitly before a job reaches `complete`.
3. **Repair conflated three failure kinds.** Price, activity, and event repair
   are now tracked separately for mature jobs, so an activity gap no longer
   consumes the price repair budget.
4. **Model features were not bound to the observations used.** Added
   `path_binding` so an estimate cannot be silently reused against changed
   evidence.
5. **Legacy discovery timestamps could be promoted to an exact clock.** A bracket
   now stays a bracket.
6. **BN values from the SDK produced `null` per-bin data.** Conversion is now
   explicit and bounded, so `per_bin` carries real values.
7. **SDK endpoint prices were overwritten by the float64 proxy.** They are now
   stored separately.

## Test Correction

Three tests were failing against current code before this release and are now
corrected. In each case the assertion was stale, not the implementation.

- `test/test-v220-final-deploy-integration.js:232` and
  `test/test-bugfixes-2026-06-13.js:104` searched for
  `projectConfirmedPosition();`. The call gained a `finalizedPosition` argument
  at `tools/dlmm.js:2954`. Both now assert the current signature; the requirement
  that projection follows ledger confirmation is still verified by index
  ordering.
- `test/test-bugfixes-2026-06-13.js:262` sliced a fixed 600 character window from
  `shutdown()` that no longer reached `process.exit(0)`, which now sits at
  `index.js:2504` after the productivity worker stop and pending-close recovery
  were added. The window is now bounded by the following `process.on("SIGINT")`
  registration, and the test additionally asserts `getMyPositions()` is inside
  the try-catch rather than only that `process.exit` follows a catch.
- `dashboard/server/test/post-close-productivity.test.ts:205` supplied a store
  double with only `readRange`, while `post-close-productivity-pipeline.js:502`
  calls `readCollectionStart()`. The double now provides both.

## Measured Evidence

All verification ran inside an isolated sandbox
(`/tmp/opencode/meridian-safe-harness.mjs`): unshared namespaces, no network, no
access to the real `.env`, `user-config.json`, `gmgn-config.json`, wallet backup,
logs, or process environment. `node_modules` is mounted read-only. Synthetic
config is generated per command from the shipped `*.example.json` templates.

- Run: `/tmp/opencode/meridian-safe-harness-S2uZih`
- Source fingerprint: `4b4ff617bac8b6da25db1e987edba8d42b3b7e5f82ad078efbb9efb1e3d60ad9`
- Snapshot taken: 2026-09-13T01:52:33Z
- Status: **PASS**, 5 of 5 commands, 0 failed

| Command | Result | Counts |
| --- | --- | --- |
| `node --version` | pass | runtime probe |
| isolation probe | pass | filesystem, env, mounts, network isolation verified |
| `node --check` over all JS | pass | 214 files checked, 0 failed |
| `npm test` | pass | 431 tests, 431 pass, 0 fail, 118s |
| `npm test` (dashboard) | pass | 28 tests, 28 pass, 0 fail |

This is the first fully green `npm test` for this work. Earlier passes were
per-suite only.

### Second run against the deployed tree

Run `S2uZih` certifies a snapshot that the five concurrent changes later
superseded, so it does not by itself certify the code the agent is executing. The
verification was therefore repeated after those changes landed.

- Run: `/tmp/opencode/meridian-safe-harness-uHwlAx`
- Source fingerprint: `0a60e3b96d972b7c14c1fc5dee930ba24bde82a1da64071a749368d9c8a0f03a`
- Snapshot taken: 2026-09-13T11:50Z
- Status: **PASS**, 5 of 5 commands, 0 failed
- `npm test`: 431 tests, 431 pass, 0 fail
- Dashboard: 28 tests, 28 pass, 0 fail
- Drift check: all 266 snapshot files re-hashed against the working tree, **0
  differences**; `state.js`, `tools/pnl.js`, `tools/dlmm.js` and both amended
  tests are confirmed present in the tested snapshot.

The removed floor ratchet therefore passes the existing boundary, replay, and
signed-floor suites, including `test-v232-signed-trailing-floor.js` and
`test-v231-tiered-trailing-replay.js`. Those suites passing means the recompute
behavior is consistent with the committed expectations exercised by the test
suite. It is not independent evidence that recompute is the better exit policy;
no such comparison was run, and this release holds no authority to make one.

Productivity coverage inside that run, confirmed present in the TAP stream as a
147-test block:

| Suite | Tests |
| --- | --- |
| `test-post-close-productivity-analysis.js` | 32 |
| `test-post-close-productivity-sources.js` | 39 |
| `test-post-close-productivity-model.js` | 26 |
| `test-post-close-productivity-pipeline.js` | 20 |
| `test-post-close-productivity-runtime.js` | 19 |
| `test-post-close-productivity-replay.js` | 11 |
| **Total** | **147** |

Version consistency is enforced by `test/test-v220-current-version.js`, which now
pins all six manifests plus both lockfile package entries to `2.5.0`, asserts
`VERSION` resolves from `package.json`, and pins the new productivity constants:
schema 1, model `post-close-lp-productivity-v3`, `GRID_MS` 300000, the three
estimation horizons, the seven horizon keys, both authority strings, the replay
schema identity, and that the v3 identity differs from the retained
`post-close-lp-knn-v2`. The string `2.4.0` no longer appears in any manifest
version field; the unrelated `ipaddr.js@2.4.0` dependency pin is deliberately
untouched.

## Acceptance Criteria Status

| AC | Status | Primary evidence |
| --- | --- | --- |
| 01 Range provenance | met | analysis T01 (5 cases), pipeline immutable identity, runtime SDK capture |
| 02 Units and orientation | met | analysis T02, sources reciprocal OHLC, runtime preserved SDK prices |
| 03 Clock cutoffs and parity | met | analysis T03, sources cutoff, pipeline changed-path rejection |
| 04 Fixed range and uncertainty | partial | analysis T04; browser render evidence carried from prior session, not re-verified here |
| 05 Missingness and denominators | met | analysis T05, dashboard pending-prefix test |
| 06 Source monetary contract | met on synthetic | sources T06; deployed contract still unmeasured, see Open Questions |
| 07 Economic activity behavior | met | analysis T07 busy-flat, thin move, quiet oscillation |
| 08 Bounded event evidence | met | sources T08 concurrency, dedup, finality, pagination, RPC bounds |
| 09 No pool-to-position fee attribution | met | analysis outside-activity and ambiguous-overlap, model aggregate-only |
| 10 Independent all-close cohort | met | runtime T10 across all close classes and cancel/reconcile paths |
| 11 Net hold baseline | met on synthetic | model T11; no real legacy proceeds dataset exercised |
| 12 Historical calibration | met structurally | model T12 grouped holdout and prior-only donors; no real-history result claimed |
| 13 Model gates and horizons | met | model T13 sample, MAE, coverage, K20 withholding |
| 14 Assessment and intervals | met | model T14, dashboard recomputation-not-trust test |
| 15 Replay parity, live unchanged | met | replay T15 exact tier crossings, signed floor, named ratchet |
| 16 Candidate report and censoring | met | replay T16 censoring, frozen holdout, position independence |
| 17 Separate gates, no authority | met | replay T17 distinct denominators, authority assertions in 4 modules |
| 18 Bounded additive API | met | dashboard route priority, filters, pagination, traversal, redaction |
| 19 Dashboard honesty and UX | partial | server gates tested; browser and keyboard evidence from prior session |
| 20 Isolated persistence and restarts | met | pipeline locks, torn tails, bounded abort; runtime queue loss and worker lifetime |
| 21 Recorded actual verification | met | this record, run `S2uZih` above |
| 22 Release and schema consistency | met | `test-v220-current-version.js`, all six manifests at 2.5.0 |

## Known Limitations

Stated plainly because they affect how the output should be read.

1. **Scheduled collection supplies no source manifest.** The worker invokes the
   collector with root and history paths only
   (`post-close-productivity-runtime.js:318`), while the manifest option exists
   only on the CLI (`scripts/collect-post-close-productivity.js:10`). Without a
   manifest, monetary activity stays unverified and the pass republishes
   abstentions. Publishing validated model artifacts alone therefore does not
   make scheduled research monetarily usable. Wiring a manifest is a
   configuration decision, not a code gap, and is deliberately left to the
   operator.
2. **Swap events are `unavailable` by design.** No RPC adapter is supplied to the
   scheduled worker, so event-derived evidence is absent unless run explicitly.
3. **W4 targets require a verified last-active range.** The runtime records
   SDK-backed captures as `finalized: false`, so normalization currently yields
   `reconstructed_original` and `unavailable` pre-close state. This is honest
   abstention, not a demonstrated end-to-end W4 target path.
4. **Conflicting captures under one immutable range ID throw rather than persist
   a conflict marker.** The earlier artifact stays labelled verified and only
   telemetry records the conflicting attempt.
5. **Coverage denominators are not yet unified.** The dashboard treats 24h
   maturity as close plus 24 hours while the pipeline and replay use 25 hours,
   and the CLI `usable_estimates` additionally requires a usable economic
   verdict. Each is internally consistent and bounded, but they are not one
   shared definition.
6. **W4 to W6 handoff is not demonstrated.** The replay consumes a hand-shaped
   `lp_assessment`; no conversion bridge from the v3 `estimated_economics`
   artifact is exercised. Declared `sensitivity_cases` are checked for presence
   only.
7. **No real-history validation result is claimed.** All model gate evidence in
   this release is synthetic-fixture evidence. For reference, the retained v2
   backtest recorded only `30m` passing, with `15m` at 0.929 and `1h` at 0.933
   interval coverage against the 0.80 plus or minus 0.10 gate. No v3 equivalent
   exists yet.
8. **Browser evidence is carried forward, not re-verified.** Chromium desktop and
   390px checks were performed in an earlier session against the same client
   source. They were not repeated in run `S2uZih`, which is server-side only.
9. **The agent restarted outside this release's control.** The productivity
   worker went live at 03:53 on 2026-09-13 when the agent was restarted by
   separate work, not by a reviewed deployment step for this release.

## Deployment State

### Agent — already running 2.5.0

The agent restarted at 2026-09-13T03:53:19Z (tmux `meridian`, `npm start`,
`node index.js`). The pre-restart PID recorded earlier in this work no longer
exists. The productivity runtime hooks and the 5 minute worker are therefore
live, and the tree it loaded matches the tested snapshot
`0a60e3b9...` with zero drift.

First observed production behavior, from
`post-close-productivity/collector-status.json` at 05:04:25Z:

| Field | Value |
| --- | --- |
| `status` | `complete` |
| `model_version` | `post-close-lp-productivity-v3` |
| `schema_version` | `1` |
| `authority` | `analysis_only_no_config_mutation` |
| `job_count` / `summary_count` | 659 / 659 |
| `errors` | 0 |
| `repair` | empty |
| `collection_start_at` | 2026-09-13T03:31:40.030Z, immutable |

Cohorts: 5 prospective (2 eligible, 3 excluded), 654 historical. Close-class
split confirms the all-close cohort requirement: 307 trailing versus 659 total.

The worker is **producing no usable research yet, by design**:

- `original_ranges.unavailable` is 659 of 659; `verified_original` is 0.
- `unknown_close_time` is 656 of 659.
- `mature_price_jobs` and `complete_price_jobs` are 0; `price_coverage` is `null`.
- `source_capability` for candles, activity and swaps is `unavailable` with
  reason `not_collected`; `capabilities` is `{}`.
- Every `due_jobs` and `usable_estimates` count is 0 across 15m, 30m and 1h.
- `observations/` contains 112 pool directories, all empty.

This is the abstention path working correctly, not a failure: no source manifest
is wired, so no monetary interpretation is attempted, and jobs whose close time
is only a bracket cannot anchor a horizon. Usable output requires the manifest
decision in Known Limitation 1 plus prospective closes captured after
`collection_start_at`.

### Dashboard — rebuilt and restarted at 2.5.0

Typecheck and build ran clean at `2.5.0` for both workspaces. The previous
`dist` trees were copied to `/tmp/opencode/dist-{server,client}-backup-2.4.0`
before the build so the prior surface can be restored without a rebuild.

PID 4183473 was stopped with `SIGTERM` and exited cleanly. The replacement is PID
219881, started through `dashboard/start-dashboard.sh` under `setsid`, listening
on `100.106.76.108:3101`. It binds the Tailscale address only, not loopback.

Verified against the live process after restart:

| Check | Result |
| --- | --- |
| `/api/trades`, `/api/positions` | 200, existing surface intact |
| `/api/post-close-productivity` | 200, was 404 before restart |
| `/api/post-close-productivity/coverage` | 200, was 404 before restart |
| `/api/post-close-productivity/:id` | 200 |
| List payload | 666 jobs, 0 corrupt, 0 degraded, seven horizons |
| Chart arrays absent from list payload | confirmed |
| `?limit=201`, `?horizon=2h` | 400 |
| `/:id?limit=201` | 400 |
| `%2e%2e%2fsecret` | 400 |
| unknown id | 404 |
| Credential scan over 211KB coverage payload | no `apiKey`, `token=`, wallet or secret substrings |

A sampled detail response returned `horizon_status: due`, an 11-point chart,
`range.original.provenance: reconstructed_original`, and
`estimate_usable: false` with 19 explicit reasons including
`model_manifest_unavailable`, `final_backtest_not_passed`, and
`prediction_observation_binding_mismatch`. The fail-closed path is working on
production data: nothing is presented as usable.

### First measured source contract

After the restart the collector began populating price evidence, which answers
part of Open Question 1 with observation rather than assumption. For 5 pools with
recorded capability:

- `source_timestamp_unit: unix_seconds`, normalized to
  `timestamp_unit: milliseconds`.
- `timestamp_semantics: bucket_start`.
- `interval_ms: 300000`, matching `GRID_MS`.
- Candles `partial`, reasons `provider_range_truncated` and `coverage_gaps`; a
  sampled pool reported 12 of 13 expected intervals, `coverage_ratio` 0.923, with
  the gap enumerated explicitly rather than zero-filled.
- Activity `partial`, reason `source_units_unverified` — the monetary contract is
  still unverified, exactly as Known Limitation 1 predicts.
- Swaps `unavailable`, reason `adapter_unavailable`, as designed.

`mature_price_jobs` and `complete_price_jobs` remain 0 because no job has yet
reached the 25 hour maturation window. Errors remain 0.

## Not Done, Requiring Operator Approval

- **Dashboard rebuild and restart: done.** Completed and verified above. The
  previous `dist` trees are retained for rollback.
- **No deployed-source contract measurement beyond timestamps and coverage.**
  Candle timestamp unit, bucket semantics and interval are now measured. Volume
  currency and gross-versus-net fee scope remain unverified; activity reports
  `source_units_unverified`.
- **No source manifest wired into the scheduled worker.** Until then the
  collector will keep publishing honest abstentions, which is what production is
  doing now.
- **The removed floor ratchet has no rollout record of its own.** Operator
  confirmed the recompute design is intended. It changes exit timing at the 4.9
  to 5 and 9.9 to 10 percent tier boundaries and is already live, so it warrants
  its own documented entry rather than inheriting this release's.

## Rollback

Raw evidence and accounting are retained on rollback. Disable the productivity
worker and the three endpoints, and restore the previous supported model
selection. The `post-close-productivity/` sidecar can remain in place; nothing
reads it for trading. No config, trade record, `lessons.json`, or daily-cap
accounting change needs reverting because none was made.

## Open Questions

Answers require measurement, not estimation.

1. Historical volume currency, bucket timestamp convention, zero versus missing
   behavior, pagination limits, and whether fees are gross, net, protocol
   inclusive, or market-maker inclusive.
2. Installed decoder support for deployed `Swap` and `Swap2Evt` variants, and the
   achievable finalized history depth.
3. Whether legacy original and last-active ranges, claims, and identifiable net
   auto-swap proceeds can be recovered for pre-collection closes.
4. How many independent examples remain per horizon, range state, and peak tier
   after exclusions, and what the actual held-out v3 performance is.
