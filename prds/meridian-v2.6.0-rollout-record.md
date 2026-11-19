# Meridian v2.6.0 Rollout Record

## Release

- Version: `2.6.0`
- Release type: interface-narrowing minor release
- Date: 2026-09-14
- PRD: `prds/meridian-v2.6.0-post-close-insights-prd.md`
- Agent trading behavior: unchanged
- Config migration: none
- Config value changes: none
- Persistent schema migration: none
- New persistent artifacts: none
- Removed HTTP endpoints: `GET /api/post-close-shadow`,
  `GET /api/post-close-shadow/coverage`, `GET /api/post-close-shadow/:id`,
  `GET /api/trades/:position/shadow`
- Removed response field: `shadow` on every `/api/trades` row
- New HTTP endpoints: `GET /api/insights/summary`, `GET /api/insights/trades`
- New client routes: `/insights`, `/productivity`
- Removed client route: `/post-close-shadow`

MINOR rather than MAJOR because the only consumer of the removed surface is this
dashboard's own client, shipped in the same lockstep workspace, and because
v2.5.0 already declared `post-close-lp-knn-v2` superseded by
`post-close-lp-productivity-v3`. No config key, persistent schema, accounting
contract, or transaction authority changed.

## Scope Boundary

Every new module declares `analysis_only_no_config_mutation`. No trigger, drop,
tier, floor, stop-loss, sizing, or entry-filter value moved. The dashboard reads
`user-config.example.json` and never opens the live `user-config.json`.

Deliberately retained on disk and untouched:

- the `post-close-shadow/` sidecar and all its evidence
- `post-close-lp-estimator.js`, `post-close-lp-backtest.js`,
  `post-close-lp-pipeline.js`, `post-close-lp-features.js`,
  `post-close-shadow*.js`
- every agent-side test for those modules

Only the dashboard read surface was removed, so the v2.3.7 evidence stays
auditable and rollback needs no recomputation.

## Implemented Contract

### Verdict translation, not computation

`post-close-insights.ts` computes no verdict. It reads the producer's `verdict`,
which `assessHoldVersusClose` derives from the net delta interval
(`post-close-productivity-model.js:765`), and maps it:

| Producer value | UI label | Tone |
|---|---|---|
| `supports_close` | "Closing was right" | green |
| `supports_hold` | "Holding would likely have paid" | amber |
| `inconclusive` | "Too close to call" | grey |
| `insufficient_data` | never rendered as a verdict | counted as not yet assessable |

No verdict renders red. A missed gain is not a loss and not a fault.

An unrecognized verdict from a future producer fails closed: it is counted as
unassessable and never appears in the trade list.

### Gate preserved exactly

A close becomes `assessable` only when the v2.5.0 productivity read model has
already judged its comparison usable, which requires `presentation ===
"presentable"`, a passing final backtest, matching model/dataset/manifest/source
fingerprints, a verified observation binding, complete provider coverage and an
authoritative settlement. This release relaxed nothing.

### Descriptive signals, never prescriptive

Five rules with thresholds declared as constants in the server module:

| Rule | Condition |
|---|---|
| `insufficient_sample` | fewer than 20 assessed; suppresses every other signal |
| `close_timing_looks_right` | close share at least 0.6, with at least 20 assessed |
| `hold_bias_overall` | hold share at least 0.3, with at least 20 assessed |
| `hold_bias_in_tier` | tier hold share at least 0.4, with at least 10 assessed in that tier |
| `mostly_inconclusive` | inconclusive share at least 0.5, with at least 20 assessed |

No signal names a trigger or drop value, and none says increase or decrease. Each
signal carries its own `assessable` count so a share can never render without its
denominator.

### Honest configuration sourcing

The page separates the configurable sub-5% drop from the 5-10% and >=10% drops,
which are constants inside `getDynamicTrailingDrop` (`state.js:1700-1710`) rather
than settings. It also states that the floor is recomputed as peak minus drop
rather than ratcheted, so it can fall at a band boundary such as 4.9% to 5% or
9.9% to 10%.

### Simulators referenced, never executed

The page prints `report:trailing-trigger`, `report:tiered-trailing-drop` and
`report:trailing-productivity` as copyable text with their argument
requirements. There is no control that runs anything, no interpolated path, and
no manifest content in the payload.

## Defect Found On Production Data

The first deployed build reported `not_yet_assessable: 200` against
`total: 685`. Those numbers do not add up, and the error was visible only against
the real corpus.

Cause: `PostCloseProductivityReadModel.list` caps at 200 rows per request, and
the insights model read a single page while reporting the full `total`. On the
synthetic fixtures, which hold two to forty jobs, one page covered everything, so
no test caught it.

Fix: the model now pages through the corpus in 200-row pages up to a 5000-job
bound, and reports `scanned` alongside `total` plus a `scan_complete` flag, so a
corpus beyond the bound is declared rather than silently truncated.

Regression test `T01b` builds a 242-job corpus, larger than one page, and asserts
`scanned === total` and that the counts partition the whole corpus.

Verified live after redeploy:

```
counts: {"supports_hold":0,"supports_close":0,"inconclusive":0,
         "assessable":0,"not_yet_assessable":686,"scanned":686,"total":686}
partition holds: true · scan_complete: true · scanned == total: true
```

## Measured Evidence

All verification ran inside an isolated sandbox
(`/tmp/opencode/meridian-safe-harness.mjs`): unshared namespaces, no network, no
access to the real `.env`, `user-config.json`, `gmgn-config.json`, wallet backup,
logs, or process environment. `node_modules` is mounted read-only. Synthetic
config is generated per command from the shipped `*.example.json` templates.

- Run: `/tmp/opencode/meridian-safe-harness-qivwfL`
- Source fingerprint: `65f1ebec1027a757a2ecd5dbf891d024f235436078d6f3768529ac3800d8a853`
- Status: **PASS**, 5 of 5 commands, 0 failed

| Command | Result | Counts |
| --- | --- | --- |
| `node --version` | pass | runtime probe |
| isolation probe | pass | filesystem, env, mounts, network isolation verified |
| `node --check` over all JS | pass | 0 failures |
| `npm test` | pass | 431 tests, 431 pass, 0 fail |
| `npm test` (dashboard) | pass | 36 tests, 36 pass, 0 fail |

Dashboard coverage rose from 28 to 36 tests. The 16 insights tests are:

| Test | Covers |
| --- | --- |
| T01 | counts partition; an empty corpus never divides by zero |
| T01b | a corpus larger than one page is counted in full |
| T02 | research-only, failed backtest, tampered fingerprint and missing manifest each fail closed |
| T03 | real verdict passthrough; a stored verdict is not trusted; a rogue verdict is rejected |
| T04 | total tier bucketing; unknown labels never become a numeric band |
| T05 | each signal threshold; no signal names a value |
| T05b | a thin sample suppresses all guidance |
| T05c | a thin tier withholds its signal while overall signals stand |
| T06 | config from the template, never the live file; honest tier sourcing |
| T06b | a missing template degrades without inventing a trigger |
| T07 | gating, verdict and tier filters, window bounds, pagination |
| T08 | no chart, observations, analogs or fingerprints; payload under 64KB |
| T09 | 19 malformed queries rejected; 7 valid queries accepted |
| T10 | redaction on both endpoints |
| T11 | ordered interval pairs at the validated level; no 95% substitution |
| T12 | the `/productivity?id=` navigation contract round-trips |

The verdicts in those fixtures are produced by the real `assessHoldVersusClose`
and steered only through the close-to-SOL baseline, so the gate is exercised
rather than bypassed.

Drift check: all 266 snapshot files re-hashed against the working tree,
**0 differences**.

## Deployment

Typecheck and build clean at `2.6.0` for both workspaces. Previous `dist` trees
backed up to `/tmp/opencode/dist-backup-2.5.0/` before the build. Both `dist`
directories were removed before rebuilding, because `tsc` does not delete output
for removed sources and stale `post-close-shadow.js` and `shadow-coverage.js`
artifacts survived the first build.

Dashboard restarted. Verified against the live process:

| Check | Result |
| --- | --- |
| `/api/insights/summary` | 200, was 404 before |
| `/api/insights/trades` | 200, was 404 before |
| `/api/post-close-shadow` | 404, was 200 before |
| `/api/post-close-shadow/coverage` | 404, was 200 before |
| `/api/trades`, `/api/positions` | 200, existing surface intact |
| `/api/post-close-productivity` | 200, retained |
| `limit=101`, `limit=0`, `offset=-1`, `verdict=bogus`, `peakTier=bogus`, `window=1y`, `unknownParam=1` | 400 |
| default, `window=all`, `verdict=supports_hold`, `limit=100` | 200 |
| credential scan over both payloads | no `apiKey`, `token=`, wallet or secret substrings |

The agent was not restarted and was not touched by this release.

## Current Production State

The page correctly reports that it has nothing to show:

- 686 jobs, 0 assessable, 686 not yet assessable
- the only signal is `insufficient_sample`
- the dominant reason is `insufficient_data`

This is the fail-closed path working on real data, not a defect. Usable output
requires the v2.5.0 limitations to be resolved first: a source manifest wired
into the collector, and a v3 backtest that passes for at least one horizon.

## Rollback

Restore `/tmp/opencode/dist-backup-2.5.0/{server,client}` into
`dashboard/{server,client}/dist` and restart the dashboard. The removed endpoints
return with them, because no persisted data changed. No config, trade record,
`lessons.json`, accounting entry, or sidecar needs reverting.

## Known Limitations

1. **The page shows no verdicts today**, and will continue to until a v3 backtest
   passes. Every gate reason list currently contains `final_backtest_not_passed`.
2. **Signals are descriptive, not causal.** A hold-bias signal means the assessed
   sample leaned one way. It is not evidence that changing a drop would have
   improved the portfolio, because closing earlier also frees capital that was
   redeployed elsewhere. The producer records `opportunity_cost_usd: null` and
   this release does not model it.
3. **Peak tier is the tier recorded at close**, not a per-observation path. A
   position that briefly crossed a higher band and fell back is bucketed by its
   recorded tier only.
4. **Price continuation is no longer visible anywhere in the UI.** MFE, MAE and
   per-horizon return percentages were removed with the shadow surface. That is
   intentional: they were being read as economic outcomes. The data remains in
   `post-close-shadow/`.
5. **The scan is bounded at 5000 jobs.** Beyond that the payload reports
   `scan_complete: false` rather than silently truncating, but the counts would
   then describe a prefix.
6. **One pre-existing browser assertion fails, unrelated to this release.** See
   the browser section below.
7. **The 30-day default will eventually hide history.** The active window is
   printed in the section header to make this visible.

## Browser Verification

The Playwright harness was run against a real Chromium build. All six v2.6.0
checks required by the PRD passed:

| Check | Result |
| --- | --- |
| 1. All three insights sections render with live data | pass |
| 2. Verdict badges are distinguishable without colour | pass, glyph and text present |
| 3. The tier table is reachable and readable at 390px | pass, no horizontal overflow |
| 4. The reasons disclosure expands and collapses by keyboard | pass |
| 5. Evidence link reaches the productivity page for the same job id | pass |
| 6. `/post-close-shadow` no longer resolves and is absent from nav | pass, renders the 404 page |

Additional assertions that passed in the same run: no signal text proposes a
value, the floor-recompute caveat is present, the configurable-versus-constant
tier distinction is shown, the simulator names are printed with no executing
control, and every rendered share carries its denominator.

Screenshots: `insights-desktop.png`, `insights-mobile.png` in the harness
artifact directory.

The harness then fails at `productivity-browser.py:131`, a **pre-existing**
assertion in the retained productivity drawer that expects a "Supports hold"
verdict on the `attempt-b` fixture. This was verified not to be a v2.6.0
regression: reverting every change made to `productivity-fixture.ts` in this
release and re-running produced the identical failure at the identical line.

Root cause, recorded for a separate fix: the browser fixture assigns
`verified.assessment` onto a summary whose job identity is `attempt-b`, but the
verified artifacts are generated against a different anchor and identity, so the
read model's `prediction_identity_mismatch` and fingerprint gates reject the
comparison and the verdict falls back to `insufficient_data`. A direct probe
confirmed `comparison_usable: false` with `model_manifest_unavailable`,
`prediction_identity_mismatch` and four fingerprint mismatches.

This is the honesty gate behaving correctly against an inconsistent fixture. It
does not affect the shipped code path, and the harness is optional: the server
`npm test` script is `tsx --test test/**/*.test.ts` and does not include it.

## Not Done

- **The pre-existing browser fixture defect is not fixed.** It predates this
  release and warrants its own change, not an opportunistic edit inside a
  release that removed an unrelated surface.
- **No source manifest wired into the collector.** Carried over from v2.5.0.
- **The removed floor ratchet still has no rollout record of its own.** Operator
  confirmed the recompute design is intended; it remains documented only inside
  the v2.5.0 record and now on the insights page.
