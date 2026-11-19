# Changelog

> Historical release log, not current setup instructions. Version numbers and
> policies below belong to their respective releases. Start at [README.md](README.md).

Meridian DLMM LP Agent — riwayat perubahan per versi.
Versi mengikuti SemVer: MAJOR.MINOR.PATCH.

---

## 2.9.4 - Disable Daily Profit Cap Gate

- **Added `dailyProfitCapEnabled` config flag.** When set to `false` in
  `user-config.json`, the daily realized profit cap gate is fully bypassed.
  `authorizeDailyCap()` returns `allow_entry: true` immediately after reading
  config, without reading the lessons ledger. This disables both the
  `daily_profit_accounting_invalid` block (pending close markers) and the
  `daily_realized_profit_cap_reached` block ($1000 cap). All 7 gate points
  are affected (index.js screening + opportunity + reconciliation, executor.js
  deploy dispatch, dlmm.js outer + inner + submit-time). Pending close
  reconciliation continues to run (scans on-chain every 5 min) and telemetry
  is still logged, but screening and deploys are no longer blocked. Default
  is `true` (existing behavior) when the flag is absent.

## 2.9.3 - Multi-Interval Indicator Filter

- **Added 15-minute interval to screening indicator confirmation.** The
  `chartIndicators.intervals` config array now includes both `5_MINUTE` and
  `15_MINUTE`. Because `requireAllIntervals` is `false`, a candidate that
  confirms the `supertrend_break` preset on either interval passes the
  screening-layer indicator filter. Previously, only the 5-minute interval
  was checked, causing tokens that were bullish on the 15-minute timeframe
  but bearish on the 5-minute to be rejected (99 rejections on 2026-09-20).
  This is a config-only change — the `confirmIndicatorPreset` function
  already supported multiple intervals with OR semantics.

## 2.9.2 - PnL Resilience

- **Dynamic reported PnL cache TTL.** The Meteora `/pnl` deposit-history cache
  default TTL is reduced from 300 s to 60 s. When bins move ≥ `pnlDynamicCacheTtlMoveThresholdPct`
  (default 3 %) between polls, the effective TTL shrinks to
  `pnlDynamicCacheTtlMinSec` (default 15 s) so the agent receives fresher
  reported PnL during volatility spikes. Toggle: `pnlDynamicCacheTtlEnabled`
  (default true). All keys live-tunable via `update_config`.
- **Deposits-missing fallback PnL.** When `depositsMissing = true` for a freshly
  deployed position (age ≤ `pnlDepositsMissingFallbackMaxAgeMin`, default 10 min),
  a price-proxy PnL is computed from the deploy-time token price
  (`state.json deploy_price_x_usd`) vs current `priceX`. The fallback clears
  `pnl_pct_suspicious`, allowing TP/trailing to evaluate; SL still runs because
  a negative fallback PnL can still trigger it. Floor:
  `pnlDepositsMissingFallbackFloorPct` (default 0). Toggle:
  `pnlDepositsMissingFallbackEnabled` (default true). Deploy-time prices are
  captured automatically on the first PnL observation after deploy via
  `repairTrackedDeployMetadata`.
- **Positive-exit grace period.** When `cross_source_divergence` or
  `cross_source_not_comparable` blocks a positive exit and derived PnL stays
  ≥ `pnlPositiveExitGraceMinDerivedPct` (default 3 %) for
  `pnlPositiveExitGraceTicks` (default 3) consecutive ticks, the agent forces
  a Meteora PnL refresh (bypassing the 30 s cooldown) and overrides the block
  so the peak can be confirmed and TP/trailing can fire. SL is unaffected — it
  is not routed through positive-exit authority. The override is tagged
  `grace_period_derived_sustained` in logs and the tick snapshot.
- **Observability.** Snapshot fields `pnl_fallback`,
  `positive_exit_override`, and `positive_exit_grace_count` are added to
  `buildPnlTickSnapshot()`. Startup log line reports all new feature states.
- **Roadmap (not shipped):** Bin-jump spike filter — when derived PnL jumps
  > threshold in a single tick while token price is unchanged, require
  multi-tick confirmation before the spike is treated as a valid exit signal.
  Deferred to a follow-up release after the three changes above are validated.
- **Bin-jump spike filter (implemented, default off).** When
  `pnlBinSpikeFilterEnabled` is true and derived PnL jumps >
  `pnlBinSpikeJumpThresholdPct` (default 5 %) in a single tick while token
  price changed < `pnlBinSpikeMinPriceChangePct` (default 1 %), the tick is
  flagged `bin_driven_spike`. Such ticks are structurally ineligible for
  positive exit (`block_code: "bin_driven_spike"`) until the spike persists
  for `pnlBinSpikeConfirmTicks` (default 3) consecutive ticks. SL is
  unaffected. Shipped disabled by default; operator can enable via
  `update_config`.

---

## 2.9.1 - Configurable deploy minimum base-mint age

- The deploy-time base-mint minimum-age floor inside `BASE_MINT_AGE_AWARE_SIZING_V1`
  now comes from the **same `gmgn-config.json` `minTokenAgeHours`** the GMGN
  screener already uses, so the screening and deploy floors cannot disagree. No
  new `user-config.json` key is introduced. Previously the floor was hardcoded to
  six hours and applied regardless of `ageAwareSizingEnabled`, blocking 2–6h
  tokens the screener had already admitted.
- The age-tier matrix (`6_to_lt_12h` / `12_to_lt_24h` / `gte_24h`) and the first/repeat
  amount multiplier are removed. Admitted tokens deploy at full canonical size
  (`age_tier: null`, `multiplier: 1`); `exposure_classification` (first/repeat) is
  retained as telemetry only.
- `maxTokenAgeHours` validation now keys off the configured floor rather than a fixed 6,
  so a lowered floor also lowers the smallest admissible ceiling.
- `tools/dlmm.js` pre-sign recomputation inherits the configured value. The key is
  derived (read-only at runtime); operators change it via `gmgn-config.json`. The
  "mandatory six hour minimum" runtime guard is unchanged and still covers
  `minTokenAgeHours` / `gmgnMinTokenAgeHours`.
- Tests updated: `test-base-mint-age-sizing.js`, `test-v220-final-deploy-integration.js`,
  `test-v220-executor-provenance.js`, `test-v220-current-version.js`. Full `npm test`
  passes in the isolated runner.

---

## 2.9.0 - GMGN Free request reliability (implementation certified, not deployed)

- Approved implementation only. All six shipped manifests and the current-version contract identify 2.9.0; this is not evidence of the running version or deployment authorization.
- Persistent, cross-process weighted admission starts empty at 4 units/second, capacity 5, with one active GMGN request. Every retry reserves again; configured minimum spacing remains additional to weights. Omitted delay now defaults to 2500 ms while installed numeric values remain unchanged.
- Reset-aware shared cooldown covers direct, CLI, discovery, force-fresh and deployment-age reads. One ordinary request probes recovery; cancellation, restart, body settlement and auth errors cannot reopen optimistically.
- Compatible reads/scans share work with independent subscriber deadlines, bounded coverage and generation/config/provider identity. Deferred or incomplete scans never masquerade as a successfully smaller candidate set.
- Exact-opportunity revalidation retains `full_discovery_fallback`, not an unproved target-only optimization. One complete fresh scan runs outside entry/wallet locks when full evaluation completion is older than 60 seconds; original fallback order and final shortlist membership checks remain intact.
- Actual `requested_at`/`received_at`, raw completion and immutable full evaluation `completed_at` are distinct. Cache delivery cannot renew authority; existing TTLs and separate token-age, identity, wallet, cap and pre-sign gates remain. Completion does not imply all observations are younger than 60 seconds.
- Redirects and cleartext GMGN origins fail closed, auth survives body failures, captured/current credentials are screened before error truncation, and GMGN/OKX body occupancy persists until confirmed settlement. Missing risk fields/lists cannot become zero-risk evidence; CLI and audit diagnostics redact credentials recursively.
- Synthetic 20/40/60 cold/warm parity retains stage IDs, order, scores, exclusions and limits. At 2500 ms, full-survivor cold scans still require 61/121/181 GMGN requests; no candidate reduction, eliminated full-rescan, production zero-429 or profit claim is made.
- `test:v290` runs durable admission/process/transport/security/coverage/workflow/config tests, standalone VM parity and the current-version contract. Default isolated verification retains `test:v280` alongside v2.9, full root, dashboard and build checks.

Independent final review findings were repaired and the final rereviews report no
remaining finding. Final isolated evidence `/tmp/opencode/meridian-v280-release-8sHfFo`
passes v2.8 (167/167 plus 50/50 stress rounds), v2.9 (147/147 plus 24/24 parity),
the full root suite, state-atomic, PM2 mocks, dashboard tests, typecheck, build and
benchmark with no source drift. Earlier failed config, review, fixture and benchmark
checkpoints remain disclosed in the acceptance record. Deployment was **NOT performed**. The
historical 2.8.0 migration/cutover remains subject to fresh position/accounting and
storage preflight, not silently included in this implementation approval.

## 2.8.0 - Runtime and accounting reliability (implementation verified, cutover pending)

- Exact finalized position verification and lifecycle-bound protection scans prevent portfolio omissions from silently removing monitoring or authorizing entry.
- Strict bounded settlement validation and completed-close idempotence prevent cached PnL promotion and stranded replay markers.
- State descriptors close on all paths; unreadable registries fail closed; ledger contention retries with owner-safe cleanup.
- Armed trailing excludes stagnation consistently; confirmation evidence cannot span different trailing policies.
- Versioned SQLite observation storage supports bounded windows, historical snapshot import, resumable offline migration and current refresh/invalidation evidence. Node >=22.13 is required.
- Insights shares one generation-bound assessment, moves heavy work to workers, and reads schema-3 event windows without writing storage.
- Durable source-only sandbox harness, 167 release tests, 50 eight-worker stress rounds, full root suite, 92 dashboard tests, 28 PM2 tests, typechecks and build pass.
- Offline migration reconciles all 548,858 rows across 124 pools; originals preserved. No live selection yet.
- Sensitive backup permissions restricted to 0600 without content access. Trading configuration, numeric thresholds, entry sizing and daily cap unchanged.

Fresh cutover preflight found one open position on-chain and locally, so deployment
was aborted before stopping services. See `prds/meridian-v2.8.0-rollout-record.md`
for the complete acceptance matrix, evidence, benchmark limitations, historical
fixture caveats and remaining cutover steps. This entry does not claim v2.8.0 is
already running in the agent or dashboard.

## Unreleased - Why Insights says nothing, in plain language

Dashboard-only change. No trading behavior, exit rule, threshold, or persisted
trading field was touched. The agent was not restarted.

### The complaint and the honest answer

The operator asked whether Insights can advise adjusting trailing, and said the
page was too technical. The answer to the first question is **no, and currently
it could not even if it were designed to**. This release makes that answer
legible instead of hiding it behind one opaque code.

A correction to an earlier claim made in conversation: the prior exit-filter
replay work did **not** evaluate trailing trigger/drop candidates. It tested
stagnation windows, stop losses, sharp-drop and rebound exits. It is therefore
not evidence that every trailing alternative is worse, and it cannot be used to
pick a trailing number.

### Diagnosis: the blockers were real and were being discarded

All closes reported `insufficient_data`. Measured against the live sidecar at the
time of writing — 721 jobs, 721 summaries, 0 failed reads:

| Finding | Value |
|---|---|
| Prepared horizon evidence (15m/30m/1h) | 721 each |
| Predictions present | **0** |
| Model targets on jobs | **0** |
| Targets inside manifests (510 manifests) | **0** |
| `models/` directory | **absent** |
| `unknown_anchor` | 667 |
| `model_target_unavailable` | ~50 |
| Source units verified | **0** |
| Last-active range verified | **0** |

So the corpus is not merely thin. The comparison inputs, the model, and two
evidence preconditions are absent. **Collecting more closes does not fix this**,
which is why the page now says so explicitly.

The dashboard was also losing the detail. `PostCloseProductivityReadModel.list`
computed per-job reasons and then published only a verdict, so Insights fell back
to the literal string `insufficient_data` for every row.

### Changes

- `post-close-productivity.ts` now publishes bounded, sanitized
  `assessment_reasons` per row and a top-level `model_status`
  (`training`, `backtest`, `manifest_scan_truncated`). New specific codes:
  `training_artifact_*`, `backtest_artifact_*`, `prediction_unavailable`, and
  `source_units_unverified` / `last_active_state_unverified` split out from the
  previous combined code, which is retained for compatibility.
  **No gate was relaxed and no monetary field is published unverified.**
- `post-close-insights.ts` aggregates those reasons instead of one placeholder,
  and adds `assessment_scope`, `readiness` (status, model, ranked blockers with
  plain-language titles), and `trailing_advice`.
- `trailing-advice.ts` (new) reads one fixed replay artifact, descriptor-relative
  with `O_NOFOLLOW`, 2MB bound, and a re-stat check against concurrent growth.
  It **always** returns `decision: "WITHHOLD"` and `recommended_settings: null`,
  because the replay producer itself never validates alternative-policy
  settlements. A hostile report claiming a recommendation is ignored.
- `Insights.tsx` leads with one question, *"Perlukah trailing diubah?"*, the
  verdict *"Jangan ubah trailing dulu"*, `Saran angka: Belum tersedia`, the
  usable-comparison count with its explicit scope, and at most four ranked
  blockers. Every fingerprint, raw reason code, simulator command and tier table
  moved into one collapsed section. The mislabelled "Live trailing
  configuration" heading is corrected: it reads the shipped template, not live
  settings.

### Deliberately not done

- **No numeric trailing recommendation.** Nothing in the repository validates
  candidate trailing economics on untouched holdout data, so any number would be
  invented. Only candidates present in a real replay artifact are ever displayed,
  labelled as tested settings rather than advice.
- **A hold-bias share is not a recommendation.** A fixed-horizon
  `supports_hold` verdict does not identify which trigger or drop to change.
- **No live config read and no mutation.** The page still cannot change settings.

### Verification

Isolated snapshot run, 0 drift across 288 files: `npm test` **442 pass**,
dashboard **82 pass** (up from 66), PM2 **28 pass**, typecheck and production
build clean. An earlier run in the same session reproduced the already-documented
flaky lessons-ledger lock failure; a rerun passed, and it is unrelated to this
change.

Browser check of the deployed build, desktop 1440x1000 and mobile 390x844: no
horizontal overflow, zero console errors, four readable blockers surfaced,
technical detail collapsed by default, and no non-GET request issued.

Only the dashboard was restarted (PID 437761). The agent process was untouched.

---

## v2.7.0 - Out-of-range accounting and the shape of a close

Additive minor release. One new HTTP endpoint and five new persisted settlement
fields grow the public interface, so this is MINOR rather than PATCH. No live
trading behavior changes: no trigger, drop, tier, floor, stop-loss, sizing, or
entry-filter value moved, and no exit rule was altered. No existing field
changed meaning, and no existing record was rewritten.

### The defect: time out of range was under-counted

`markInRange` (`state.js`) cleared `out_of_range_since` without accumulating the
excursion that had just ended. Every return to range therefore erased its own
duration. A position that left range three times and was in range at close
persisted zero minutes out of range, and only an excursion still open at the
moment of close was ever visible.

Measured against the current ledger, **446 of 700 records claim 100% in-range
efficiency**. That figure is an artifact of the lost accumulation, not a
description of the pool.

### Accurate accounting, added alongside the old field

The fix is deliberately additive. Two consumers read the existing numbers to
make decisions — exit rule 4 (`index.js:2675`) reads `minutes_out_of_range`, and
the learning engine (`lessons.js:388,617-621`) reads `minutes_in_range` and
`range_efficiency`. Correcting those values in place would have changed live
exit timing and rewritten the basis of every evolved threshold in one step.

So the correct total is published as a **new** field and the old ones are left
byte-identical:

- `out_of_range_minutes_total` — every excursion summed, including one still
  open at close.
- `out_of_range_excursions` — how many times the position left range.
- `range_time_source` — `"accumulated"` for positions tracked under this
  release, `"legacy_single_timestamp"` for records that predate it. A reader can
  therefore tell an accurate zero from an unknown one, which the old field alone
  never permitted.

`totalMinutesOutOfRange()` and `summariseOutOfRange()` are exported from
`state.js`; `outOfRangeObservability()` in `tools/dlmm.js` attaches the result at
all three settlement paths, so a normal close, a reconciled close and a
crash-recovery close all persist the same shape.

### The shape of the journey, not just its endpoint

A closed record stated the peak and the trough but not *when* either happened,
how long the position sat underwater, or whether it recovered. Answering that
for a single close previously meant replaying the snapshot logs by hand.

Closes now persist a `path_summary` (`schema_version: 1`) built from the ticks
the management cycle already performs: `peak_at_minute`, `trough_at_minute`,
`minutes_below_5pct`, `minutes_below_10pct`, `max_drop_5min_pp`,
`recovery_from_trough_pp`, `ticks_observed`, and
`ticks_rejected_suspicious`.

Four properties are deliberate:

- **Recovery is measured at close, not at the trough.** A position that never
  came back reports zero rather than a flattering interpolation.
- **The interval between two readings belongs to the earlier one.** The position
  held that value until the next reading arrived. An initial implementation
  credited each interval to the *current* tick and misdated every span by one
  observation; a test caught it before release.
- **A restart gap is not evidence.** An hour between readings is clamped to ten
  minutes rather than counted in full.
- **Suspicious ticks are counted but never measured.** A feed failure reads as a
  total loss and would otherwise dominate every field, so it is disclosed in
  `ticks_rejected_suspicious` and excluded from the numbers. The sample ring is
  bounded to 200 entries.

A summary is `null` for an unobserved position rather than a zero-filled object,
and a thin summary discloses its own evidence base through `ticks_observed`.

### Visible in the dashboard

- Added `GET /api/trades/:position/path`. The reader is bounded on every axis:
  200 points, 64MB, 256KB per line, a span of at most 36 hours, and it refuses a
  symlink via `O_NOFOLLOW` plus an `nlink` check.
- The trade drawer gained a close-path section with a sparkline, the timing of
  the peak and trough, and the recovery measured at close.
- The live positions table now shows accumulated out-of-range time in its State
  column, so a position currently outside its bins reads as such without
  opening it.
- Five fields are carried into `trade-history/index.json` for list views:
  `minutes_held`, `out_of_range_minutes_total`, `range_time_source`,
  `path_trough_at_minute`, `path_recovery_from_trough_pp`.

### No exit rule was changed, and that was the finding

The investigation that preceded this release replayed **680 trades across
632,791 ticks** against more than thirty candidate exit filters. Every variant
lost money: sharp-drop exits −$85 to −$560, rebound exits −$134 to −$367,
tighter stop-losses −$133 to −$242, and the best stagnation window +$23, which
is noise.

The reason is measurable: **94% of dips recover**, by an average of 6.2
percentage points. A DLMM drawdown is usually impermanent, so cutting on price
action converts a temporary divergence into a realized loss. The decision was
therefore to change no exit rule and to ship the measurement instead.

### Evidence

Sandbox run (`/tmp/opencode/meridian-safe-harness.mjs`): unshared namespaces, no
network, no access to the real `.env`, live config, wallet backup, logs, or
process environment.

- Source fingerprint: `97c0cc36c52fa57a8705253173d35adaeda86fe103d80b81bba81e685827c806`
- Status: **PASS**, 5 of 5 commands
- `npm test`: **442 tests, 442 pass, 0 fail**
- Dashboard: **49 tests, 49 pass, 0 fail**
- Drift check: 276 files re-hashed against the working tree, **0 differences**

Three new suites, all wired into `npm test`: `test/test-oor-accounting.js` (9
tests, including a mechanical proof that the learning path is untouched),
`test/test-close-path-summary.js` (10 tests), and
`dashboard/server/test/trade-path.test.ts` (7 tests).

### Known limitations

1. **The learning path still reads the wrong numbers.** `minutes_in_range`,
   `range_efficiency` and exit rule 4 continue to use the old single-timestamp
   values, so the 446 records claiming 100% in-range efficiency still inform
   evolved thresholds. This was chosen over correcting them in place, which
   would have moved live exit timing and re-based every threshold at once. It is
   a deliberate deferral, not an oversight.
2. **Accurate accounting only starts now.** `range_time_source` marks every
   pre-release record `legacy_single_timestamp`. Nothing was backfilled;
   historical excursion durations are unrecoverable.
3. **Parts A and B require an agent restart to take effect.** The dashboard work
   is live on read, but no new record carries the accurate total until the agent
   process is restarted, which is a separate operator decision.
4. **`test/test-lessons-pending-accounting.js` is flaky under concurrency.** It
   spawns eight workers against the ledger lock and fails roughly one run in
   eight with `Ledger lock reclamation in progress` or an `ENOENT` on the lock
   directory. The lock code (`lessons.js:123-154`) is unchanged since v2.1.6 and
   is unrelated to this release; a reverted-tree run reproduced the same class
   of failure. Diagnosed, not fixed.

---

## v2.6.2 - Daily P&L calendar and a native Android shell

Additive minor release. Two new HTTP endpoints grow the public interface, so this
is MINOR rather than PATCH. No live trading behavior changes: no trigger, drop,
tier, floor, stop-loss, sizing, or entry-filter value moved, and no exit rule was
altered. No persisted schema changed.

### Daily realized P&L calendar

- Added `GET /api/performance/calendar` and
  `GET /api/performance/calendar/:date`, grouping closes by the operator's local
  day in Western Indonesian Time. WIB is a fixed UTC+7 offset with no daylight
  saving, so the grouping is a constant offset rather than a timezone database
  lookup.
- The grouping is deliberate, not cosmetic: a close at 23:59 local time and one
  at 00:15 local time both read as the previous date in UTC. Measured against the
  current ledger, **177 of 684 trades** fall on a different day under UTC than
  under WIB. For 2026-09-05 the month cell reads `+24.43` in WIB against `-2.22`
  in UTC.
- Added the calendar to the Performance page. Each day shows its net P&L and
  close count, and a day with closes can be tapped to reveal every close on that
  date with its result, outcome and local timestamp. Direction is carried by the
  signed value, not by colour alone.
- Wins and losses are counted on realized USD in the calendar, the day panel and
  the existing performance summary, so the three agree.
- An average over no closes reports `null`, never `0`. An empty month and an
  empty day are legitimate read states rather than errors.
- Six server tests cover both sides of local midnight, the exact
  `23:59:59.999` / `00:00:00.000` boundary, month boundaries that cross in local
  time, aggregate agreement between the grid and the day panel, empty states, and
  query validation.

### Android app rebuilt as a native shell

The app was a WebView that loaded the full desktop dashboard, so all ten
navigation surfaces appeared on a phone. It now renders natively and carries only
the five surfaces used for monitoring: overview, live positions, trade history,
performance, and the live CLI.

- Replaced the WebView with a native shell and a five-tab bottom navigation bar,
  each tab at least 48dp tall. The tailnet-only connection gate, URL validation
  and Tailscale checks are unchanged.
- Rebuilt Overview around monitoring questions: agent state, open positions,
  unrealized and realized P&L, win rate, and a one-line live book.
- Rebuilt Positions as cards. The headline is whether a position is in range and
  whether it is up or down; bins, live yield, deposit and deploy time sit behind
  a per-card toggle.
- Rebuilt Trades without the desktop ledger's eleven columns. Each entry shows
  the pool, the result, the outcome and when it closed, with pagination and
  outcome filters including the new `STAGNATION` code. Details are one tap away.
- Rebuilt Performance with the daily calendar as its first section, followed by
  the headline metrics and the realized-profit curve.
- Replaced the polled log page with a live CLI that reads the same server-sent
  event stream as the web dashboard. The stream is closed when the tab is left or
  the app is paused, so an idle socket cannot keep the phone awake.
- Removed `LogsPage`, `ErrorsPage` and `SimpleAdapter`, which were unreachable
  from the WebView build and had no caller after this change. Verified absent
  from the shipped dex.
- Kept the existing Meridian palette and card styling; no colour, radius or type
  scale was redefined.
- App version `2.6.2`, versionCode 6. Seven JVM tests cover the month grid
  layout, month shifting across year boundaries, WIB month derivation, compact
  cell formatting and outcome-code humanization.

---

## v2.6.1 - Stagnation close classification

Defect fix. No live trading behavior changes: no trigger, drop, tier, floor,
stop-loss, sizing, or entry-filter value moved, and no exit rule was altered.
The only persisted change is a classification repair on 60 historical records;
every settlement, P&L and evidence field is byte-identical afterwards.

The dashboard reported 69 closes as `UNKNOWN`. Investigation found this was a
real defect, not missing data. 60 of them were stagnation exits.

- Fixed the trigger snapshot dropping the structured classification.
  `buildTriggerSnapshot` wrote `trigger_exit_action` and `trigger_branch` but had
  no `close_class` or `decision_code` key, while `buildCloseSettlementTelemetry`
  reads exactly those two. The stagnation rule is the only deterministic rule
  that carries `close_class`, so its classification was discarded between the
  decision and the persisted record.
- Fixed `normalizeOutcomeCode` having no stagnation branch. Even had the value
  survived, `classifyStructured` would have returned `null` for it and none of
  the eight text patterns matched "Stagnation exit: peak 0.54% < 1% ...". Two
  independent defects had to align for the value to be lost; both are fixed.
- Added a bounded `close_class` enum to the `close_position` tool schema, and
  wired it through `closePosition` into the snapshot the telemetry reads. An
  operator- or chat-requested close can now state its classification instead of
  relying on free text. A machine-supplied classification always wins over a
  supplied one, and the parameter stays optional.
- Repaired 60 historical records with `scripts/repair-stagnation-outcomes.js`.
  A record is rewritten only when `trigger_rule === 6`, an identifier no other
  rule uses, **and** the reason text matches the stagnation shape. Only
  `outcome_code`, `close_class` and `decision_code` change, plus an
  `outcome_repair` provenance marker. The script is dry-run by default, refuses
  to overwrite an existing classification, backs up every file it touches, and
  is idempotent.
- Left the remaining 9 `UNKNOWN` records untouched: 7 crash-recovery
  reconciliations and 2 chat-requested closes whose classification was never
  captured. Guessing from reason text alone would have been fabrication.

Known, not fixed in this release: `PUMPED_ABOVE_RANGE`, `LOW_YIELD` and
`OUT_OF_RANGE` (296 records) also persist `close_class: null` and
`decision_code: null`. They are labelled correctly only because their reason
text happens to match a regex fallback. They are structurally as fragile as
stagnation was and warrant the same treatment in a later change.

---

## v2.6.0 - Post-close insights

Interface-narrowing minor release. Four HTTP endpoints and one response field are
removed, two endpoints and one page are added. This release changes no live
trading behavior: no trigger, drop, tier, floor, stop-loss, sizing, or
entry-filter value moved, and every new module declares
`analysis_only_no_config_mutation`.

MINOR rather than MAJOR because the only consumer of the removed surface is this
dashboard's own client, shipped in the same lockstep workspace, and because
v2.5.0 already declared `post-close-lp-knn-v2` superseded by
`post-close-lp-productivity-v3`. Retiring the superseded read surface completes a
migration that release announced.

- Removed the v2.3.7 shadow read surface: `GET /api/post-close-shadow`,
  `/coverage`, `/:id`, `GET /api/trades/:position/shadow`, the `shadow` badge on
  every `/api/trades` row, and the server modules `post-close-shadow.ts` and
  `shadow-coverage.ts`. The `post-close-shadow/` sidecar, the agent estimator
  modules, and their agent-side tests are untouched on disk, so the evidence
  stays auditable and rollback needs no recomputation.
- Two surfaces previously answered the same question with different arithmetic.
  The trailing shadow view reported observed pool price continuation for
  `TRAILING_TP` closes only, with no fees and no costs; the productivity view
  reports net hold value versus close value across every close class. Measured on
  2026-09-13, only one of the five most recent trades carried a shadow job, so
  the older view was structurally blind to the rest. Presenting both invited a
  price-continuation percentage to be read as an economic verdict.
- Added `GET /api/insights/summary` and `GET /api/insights/trades`, backed by a
  new `post-close-insights.ts` read model that composes the existing productivity
  read model rather than re-reading sidecars, so the honesty gate lives in one
  place.
- The dashboard computes no verdict. It reads the producer's `verdict` field,
  which `assessHoldVersusClose` derives from the net delta interval, and
  translates it: `supports_close` renders as "Closing was right",
  `supports_hold` as "Holding would likely have paid", `inconclusive` as "Too
  close to call". `insufficient_data` is never rendered as a conclusion, and an
  unrecognized verdict from a future producer fails closed rather than appearing
  as an answer.
- Kept the v2.4.0 honesty gate exactly: a close becomes assessable only when the
  productivity read model already judged its comparison usable, which requires
  `presentation === "presentable"`, a passing final backtest, matching
  fingerprints, a verified observation binding and an authoritative settlement.
- Added a new `/insights` page with three sections: an outcome summary, tuning
  guidance, and structured per-trade cards. Every rendered share carries its
  denominator, so a percentage never appears alone.
- Guidance is descriptive and never prescriptive. Five rules emit sentences such
  as "Closes in the 10% and above band lean toward having been early"; no rule
  names a trigger or drop value, and none says increase or decrease. Below 20
  assessed closes every signal is suppressed in favour of one honest sentence,
  and a per-tier signal is withheld below 10 assessed closes in that tier.
- Surfaced the live trailing configuration beside the evidence, distinguishing
  the configurable sub-5% drop from the 5-10% and >=10% drops, which are
  constants inside `getDynamicTrailingDrop` rather than settings. The
  configuration is read from `user-config.example.json`; the live operator file
  is never opened.
- Stated the floor semantics on the page: the floor is recomputed as peak minus
  drop rather than ratcheted, so it can fall when a position crosses a band
  boundary such as 4.9% to 5% or 9.9% to 10%. That behaviour is directly relevant
  to any drop-tuning decision and is otherwise counter-intuitive.
- Routed tuning decisions to the existing simulators rather than inventing a
  recommendation. The page prints `report:trailing-trigger`,
  `report:tiered-trailing-drop` and `report:trailing-productivity` as copyable
  text with their argument requirements. The dashboard executes nothing.
- Moved the v2.5.0 productivity evidence view from a tab to its own `/productivity`
  route, labelled "Evidence", and updated both `href` emitters accordingly. It
  remains the audit surface and the target of every evidence link.
- Made per-trade cards structured label-value rows rather than prose, so the same
  row position compares across cards. Hold value and difference are always
  intervals with their level stated; only the settlement value is a single
  number, and it never carries estimate styling. Each card exposes one explicit
  keyboard-reachable link instead of making the whole card clickable.
- Verdict is never conveyed by colour alone: each badge carries a glyph and its
  full text label. No verdict renders red, because a missed gain is not a loss.
- Added 15 server tests covering count partitioning, gate preservation, verdict
  passthrough and rogue-verdict rejection, total tier bucketing, each signal
  threshold, config sourcing, window filtering, payload bounds, query guardrails,
  redaction, interval integrity and the navigation contract. The verdicts in
  those fixtures are produced by the real assessor rather than written into the
  fixture, so the gate is exercised rather than bypassed.

---

## v2.5.0 - Post-close range productivity research

Additive minor release. Three new HTTP endpoints, one new dashboard page, and a
new research model generation grow the public interface, so this is MINOR rather
than PATCH. This release changes no live trading behavior: no trigger, drop,
tier, floor, stop-loss, sizing, or entry-filter value moved as part of it, and
every new module declares `analysis_only_no_config_mutation`. The v2.3.7
`post-close-lp-knn-v2` estimator artifacts remain intact and keep serving the
existing shadow surface; they are marked superseded only for the new W4 research
path.

Separate concurrent work removed the trailing floor ratchet from
`getTrailingStopFloorPct`, so the floor is now recomputed as `peak - drop` and can
fall at a tier boundary. That change is not part of this release and is recorded
in `prds/meridian-v2.5.0-rollout-record.md` only because the W6 replay baseline
depends on the live floor semantics. It needs its own changelog entry.

The question this release answers is narrow and deliberately so: after a
position closes, was the original deployed range still economically productive,
and would holding have beaten closing? Because DLMM fees accrue only from swaps
executed inside owned bins, that question cannot be answered from candle colour
or price movement alone.

- Added `post-close-productivity-analysis.js`, a pure calculation module with no
  I/O and no application imports. It reconstructs the original deployed range,
  measures in-range versus out-of-range time on a single 300000ms grid across
  seven horizons, and separates out-of-range-above from out-of-range-below
  instead of collapsing both into one "out of range" state.
- Made missingness explicit rather than imputed. Expected and covered intervals
  are reported separately, an observed zero is distinguishable from an absent
  observation, and a gap yields `unknown` instead of a zero that would silently
  understate activity. An unsupported `schema_version` is refused as
  `unavailable` with `unsupported_schema` rather than normalized into schema 1.
- Recorded bin prices as an explicit float64 proxy and kept authoritative SDK
  endpoint prices in a separate field, so a rounded proxy can never be presented
  as the authoritative range boundary.
- Added `post-close-productivity-sources.js` with a bounded collector: one
  request per pool, two globally, a 10 second timeout, at most three attempts,
  ten event pages per pool per pass, and history windows capped at 25 hours in
  chunks of at most 6 hours. An unverified source contract defaults to
  `verified: false`, which disables all monetary interpretation.
- Kept pool fees and position fees strictly distinct. Pool-level fees are never
  attributed to a position, per-bin reconstruction reports `unavailable` when the
  evidence cannot support it, and activity observed outside the owned range is
  recorded as outside rather than credited.
- Added `post-close-productivity-model.js` as model generation
  `post-close-lp-productivity-v3` with sidecar schema 1. Labels are horizon
  matched at `T = anchor + horizon`, the denominator is the anchor capital
  `C_A`, and prediction intervals are reported at 80 percent. The 95 percent
  interval is withheld as `unavailable` below an effective sample of 20 instead
  of falling back to the 80 percent band.
- Added `assessHoldVersusClose`, which prices the hold baseline net of claims and
  costs, counts each cost exactly once, and reports `unavailable` when realized
  proceeds cannot be identified rather than assuming them.
- Bound every estimate to the observations it was actually computed from through
  `buildProductivityPathBinding`, and added `verifyProductivityArtifacts` so a
  stored fingerprint string cannot certify a report whose numerical gates fail.
- Added `post-close-productivity-store.js` and
  `post-close-productivity-pipeline.js`. `collection-start.json` is immutable
  once written, so a later pass cannot retroactively claim earlier coverage.
  Repair work is bounded to 4 windows per pool per pass, 10 history calls per
  source, 20 total, 1 event window, and 10 event pages, with backoff from 5
  minutes to 1 hour.
- Added `post-close-productivity-runtime.js` and hooked it into the existing
  deploy and close paths to capture the original range at deploy time and the
  allocation state before close, across every close class rather than only
  trailing exits. The worker spawns without a shell under an environment
  allowlist, runs on a 5 minute cadence, and is killed at 4 minutes.
- Added a `Productivity` dashboard page and `GET /api/post-close-productivity`,
  `/coverage`, and `/:id`. Detail payloads are bounded, chart series are capped,
  sidecar paths are traversal-checked, symlinked evidence is refused as
  `corrupt_or_unsafe`, and credential-shaped fields are redacted. A
  `research_only` estimate is suppressed from the headline rather than shown at
  settlement weight.
- Added `post-close-productivity-replay.js` and
  `report:trailing-productivity` to study trailing trigger and tiered-drop
  behavior against the deployed configuration. The replay baseline reproduces the
  live floor semantics exactly: the floor is recomputed as `peak - drop`, not
  ratcheted, so it can legitimately fall when a position crosses a tier boundary
  such as 4.9 to 5 percent or 9.9 to 10 percent. A ratcheting floor is available
  only as an explicitly named experiment and is never presented as current
  behavior.
- Declined to claim any two-tick or 15 second exit conclusion from 5 minute
  candles, and kept price-path, LP-continuation, and policy-comparison gates on
  separate denominators so an available price path cannot imply an available
  economic comparison.
- Wired the new suites into `npm test` through `test:post-close-productivity`
  and `test:v250`, and added `post-close-productivity:build`,
  `post-close-productivity:collect`, `report:post-close-productivity`, and
  `report:trailing-productivity`.
- Corrected two stale source-inspection assertions and one incomplete test
  double that had been failing against current code:
  `test-v220-final-deploy-integration.js` and `test-bugfixes-2026-06-13.js`
  searched for `projectConfirmedPosition();` after the call gained its
  `finalizedPosition` argument, the shutdown assertion read a fixed 600
  character window that no longer reached `process.exit(0)`, and the dashboard
  pipeline test double lacked `readCollectionStart()`. Ordering and containment
  are still verified, now against the current signatures.

---

## v2.4.0 - Dashboard evidence and access

Additive minor release. Two new HTTP endpoints and one new read-model accessor
grow the public interface, so this is MINOR rather than PATCH. Agent trading
behavior, config values, exit rules, estimator artifacts, immutable trade
records, and persistent schemas are unchanged. The tmux-versus-systemd lifecycle
divergence is deliberately untouched and remains an open defect requiring its own
PRD.

- Forwarded every v2.3.7 estimate evidence field to the client. `compactEstimate`
  previously dropped `presentation`, `basis_calibration_status`,
  `backtest_passed`, `anchor_gap_ms`, `feature_grid_ms`, and `reasons`, and the
  client read none of them, so the fact that only `30m` currently passes its
  backtest while `15m` and `1h` are research-only was invisible.
- Added a `lp_provenance` block to the shadow detail payload exposing
  artifact-root `validation`, `backtest`, `basis_calibration`, `anchor_gap_ms`,
  `lp_state_anchor`, `price_path_anchor`, `model_version`, `feature_grid_ms`,
  `authority`, `status`, and `generated_at` without traversing the raw JSON dump.
- A missing estimator field is forwarded as `null` rather than defaulted, so a
  stale artifact stays visible as stale.
- Derived horizon membership and the headline-selection order from one shared
  source and shipped them in the payload. Both the client and the server
  previously carried the stale literal `["1h","30m","15m","5m","1m"]`, which
  ranked the retired `5m` and `1m` horizons ahead of live ones.
- Added `GET /api/post-close-shadow/coverage`, returning the authoritative
  `computeCoverage` result and `evaluateDecisionGate` verdict computed by the
  agent's own evaluator with the persisted backtest artifact as gate evidence.
  The dashboard supplies no candidate evidence, so the verdict remains
  `INSUFFICIENT_EVIDENCE` and the gate is unreachable from the UI.
- Added `GET /api/trades/:position/shadow` and a `byPosition` read-model
  accessor, and added a bounded `shadow` badge to every `/api/trades` row. No
  analog evidence, observation, interval array, or coverage object may appear in
  the list payload.
- Made the `to` date filter an inclusive day bound. Comparing a full ISO
  `recorded_at` against a bare `YYYY-MM-DD` previously excluded the whole of the
  selected day.
- Fixed a latent defect in `redact`: a single traversal-wide visited set reported
  *shared* acyclic references as `[CIRCULAR]`, silently corrupting any
  DAG-shaped payload. Cycle detection now tracks only the current ancestor path.
  True cycles, including array and nested cycles, are still caught.
- Distinguished estimates from settlements in the UI. Estimated values carry an
  `est.` marker derived from `presentation`, render in a visibly withheld state
  when research-only, and no longer reuse the settlement gain/loss treatment at
  the same weight.
- Surfaced uncertainty at headline altitude. The 80 percent interval accompanies
  every headline estimate, a withheld 95 percent interval states its reason from
  `p2_5_p97_5_status`, and `ESS` is shown with its minimum alongside
  `unique_mints` and the donor funnel from `coverage.gate_counts`.
- Surfaced model trust as labelled fields: backtest pass state, model versus
  baseline MAE, improvement over baseline, holdout size, and basis calibration
  with its sample count and standard deviation.
- Surfaced `terminal_reason` as a labelled field instead of only inside the raw
  job dump, and humanized machine reason codes for display.
- Corrected units. `normalized_weight` renders as a unitless share instead of
  `+5.91%` under a header labelled `Weight`, `continuation_rate` renders as a
  rate without a signed prefix, percentage-point deltas are labelled `pp`,
  prices render with significant digits instead of a 10-decimal cap or raw
  exponential notation, and millisecond durations render at human scale.
- Replaced the client-side page metrics with the coverage endpoint, so the
  reported counts are the gated quantities.
- Added an estimated-hold comparison and a shadow link to the trade drawer, plus
  an error state the drawer previously lacked.
- Added server-backed column sorting for `recorded_at`, `pnl_pct`, `pnl_usd`,
  and `pair`, which the API already accepted but no control reached. Outcome
  filter options are now derived from the performance histogram; the previous
  hardcoded four codes omitted roughly 52 percent of the ledger. The shadow
  status filter now offers all nine statuses, and the shadow ledger paginates
  instead of silently truncating at 200.
- Made table rows keyboard operable with `role="button"` and Enter and Space
  activation, and made the drawer a labelled modal dialog with focus moved in on
  open, focus trapped while open, focus restored on close, and the scrim ordered
  after the panel. The drawer is the only path to shadow evidence, so this
  surface was previously unreachable without a mouse.
- Added column scope and screen-reader header hints, and made gain and loss
  carry a directional glyph and explicit text rather than colour alone.
- Kept row identity visible while scrolling wide tables, moved the shadow legend
  above the table it explains, and matched filter grid tracks to their control
  count.
- Removed the duplicated `extremaUsd` derivation from the client. The dashboard
  performs no financial derivation; the server remains the single source.

## v2.3.7 - Post-close LP estimator integrity

Research-instrumentation correction. Production trading behavior, config values,
live exit rules, immutable trade records, `lessons.json`, daily-cap accounting,
and the shadow job, summary, and observation schemas are unchanged. No dashboard
client or server behavior changes apart from the release version.

- Unified post-close LP path features onto one 300000ms grid shared by training
  and inference through a new `post-close-lp-features.js` module. Training
  previously accumulated a path from 3-second PnL ticks while inference used
  5-minute candles, which understated `prefix_realized_variation` by a measured
  2.3x to 2.9x and biased kNN neighbor selection toward the low-variation region
  of the donor cloud.
- Replaced the two divergent definitions of `prefix_in_range_fraction`, which
  read a boolean position-state flag during training and reconstructed a bin from
  a log return during inference, with one shared bin-containment estimator.
- Restricted LP continuation estimation to `15m`, `30m`, and `1h`. `1m` and `5m`
  become coverage-only and report `insufficient_path_resolution` because the
  5-minute candle cadence yields 0 and 1 candles respectively inside those
  windows. `4h` and `24h` retain `horizon_not_enabled_for_estimation`. Observed
  price continuation continues to be sampled and reported for all seven horizons.
- Added a two-bucket minimum so no estimate is produced from a collapsed path
  that falls back to a single terminal return.
- Added a calibrated basis-variance component to every reported interval,
  derived from the tick-versus-settlement residual across authoritative
  settlements and persisted as `basis_calibration` in the training artifact.
  Missing calibration is declared as `basis_calibration_status: "unavailable"`
  rather than silently omitted.
- Replaced the step-function weighted quantile with an interpolating,
  probability-monotonic implementation, and withheld the 95 percent interval
  below an effective sample size of 40 with an explicit
  `p2_5_p97_5_status: "insufficient_effective_sample"`.
- Required a finite, non-negative `anchor_gap_ms` on every per-horizon estimate
  and blocked estimation with `anchor_provenance_unavailable` otherwise. The LP
  state anchor remains the trigger observation and the price path anchor remains
  the execution anchor.
- Advanced `model_version` to `post-close-lp-knn-v2`, stamped
  `feature_grid_ms` and the enabled-horizon set onto training and estimate
  artifacts, and refused generation from a mismatched training artifact with
  `training_artifact_version_mismatch`.
- Rescoped the LP-estimate decision gate from `24h` to the longest enabled
  horizon `1h`, and added `backtest_passed`,
  `interval_coverage_within_tolerance`, and `basis_calibrated` conditions. The
  prior gate was unsatisfiable because `4h` and `24h` are permanently
  coverage-only. Observed-price continuation coverage gates, including 24h
  coverage, are unchanged, and the operator gate remains unsatisfiable
  programmatically.
- Added `post-close-lp-backtest.js` and
  `scripts/report-post-close-lp-backtest.js`, a settlement-denominated
  chronological walk-forward evaluation reporting USD and rate MAE against a
  zero-continuation baseline, signed bias, and empirical interval coverage per
  enabled horizon. The module is analysis-only and imports no
  transaction-capable module.
- Made estimator refresh observable. `refreshShadowLpEstimates` now returns
  `{ ok, jobs, error, error_code, failed_at }` and persists
  `lp-estimator/refresh-status.json` instead of swallowing every failure via
  `catch { return null }`. Estimator failures still cannot affect close
  remediation, deploy, or any cron cycle.
- Labeled estimates without a passing backtest as
  `presentation: "research_only"` so a consumer can withhold presentation of the
  number. `authority: "statistical_estimate_only"` and
  `status: "experimental_estimate"` remain on every artifact.

## v2.3.6 - Upstream and screener reliability follow-up

- Changed LPAgent top-LPer study to sequential endpoint requests with one initial
  attempt plus four bounded retries for 5xx, timeout, and network failures using
  exact 2s/5s/12s/25s waits. Ordinary 4xx and 429 responses remain terminal.
- Added one smart-wallet failed-pool second pass. Successful first-pass pools are
  not repeated, recovered pools contribute once, and report counters distinguish
  first-pass failures, recoveries, and final failures.
- Increased installed, example, and compiled smart-wallet inter-call delay from
  1200ms to 2500ms.
- Added structured normal-screener deploy outcomes: `local_correctable`,
  `confirmation_pending`, `permanent`, and `transient`. A confirmation-pending
  submission stops all further deploy attempts in that agent session.
- Preserved entry, sizing, range, exit, transaction replacement, exposure
  reconciliation, smart-wallet qualification, and opportunity policies.

## v2.3.6 - Two-position aggressive allocation

- Added `maxPositions: 2` to remaining-slots mode while retaining max 3, max 4,
  and the separate active-tier `true + 8` contract.
- Defined max-2 allocation as divisor `2` with no active positions and divisor
  `1` for the final slot; the third position is blocked.
- Selected max 2 for installed production and the safe example. Existing
  positions are not resized or rebalanced.
- Full-history equal-allocation replay over 457 trades produced `+$736.64` for
  max 2 versus `+$648.13` for max 3 per `$1,000`, but max-2 drawdown was higher
  (`14.45%` versus `9.12%`). The recent max-3 production cohort favored max 3;
  this release explicitly follows the operator-selected full-history objective.
- Preserved reserve, cap, floor, identity, duplicate exposure, final-boundary,
  transaction, screening, trailing, stop-loss, and exit invariants.

## v2.3.5 - Shared read RPC and bounded GMGN rank recovery

- Centralized Solana connection ownership and shared connection instances by
  endpoint to reduce duplicate transport pools.
- Added one bounded, non-authoritative fallback for PnL reads on 429, timeout,
  network, and transient 502/503/504 failures. Fallback scans are explicitly
  incomplete and cannot authorize deploy, close, or reconciliation. Wallet
  reads share the primary connection without fallback.
- Preserved valid empty/null read results without fallback and kept application,
  program, ownership, and parameter errors primary-only.
- Added one semantic GMGN rank retry when the first response contains fewer than
  20 unique mints. The larger response wins; ties retain the first, and the
  second request has no nested transport retry budget.
- Preserved all screening thresholds, sizing, range, exit policy, sniper shadow
  evidence, and deploy transaction safety invariants.

## v2.3.4 - Flexible three- or four-position allocation

- Allowed remaining-slots sizing to use either `maxPositions: 3` or
  `maxPositions: 4` while keeping `activePositionTierSizingEnabled: false`.
- Defined max-3 divisors as `3`, `2`, and `1`, and preserved max-4 divisors as
  `4`, `3`, `2`, and `1`.
- Kept the release/compiled default at max 4. Current production subsequently
  selected the supported max-3 mode through config and restart without changing
  sizing code.
- Synchronized the safe example and active documentation with current production:
  max three, entry fee/active-TVL floor `0.4%`, low yield `5%` after `60m`, and
  trailing trigger/base `1%/0.5 pp` with v2.3.3 tiers.
- Preserved the separate active-tier contract: enabling it still requires
  `maxPositions: 8`.
- Added deterministic sizing, final-deploy integration, and historical
  max-3-versus-max-4 simulation coverage.
- Added analysis-only first-base-mint sizing evidence for hypothetical
  `25%/50%/75%` nominal sizes. Actual v2.3.4 deploy sizing remains unchanged;
  authoritative closes record linearly scaled outcomes for a 30-50 exposure
  review cohort through `report:first-base-mint-shadow-sizing`.

## v2.3.3 - Profit-locking sub-5% trailing tier

- Restored the configured `0.5 pp` trailing drop for all confirmed peaks from
  `1%` to below `5%`, replacing the v2.3.2 `1.5 pp` drop in that range.
- Kept `2.0 pp` for peaks from `5%` to below `10%` and `2.5 pp` at `>=10%`.
- Preserved the monotonically rising persisted floor and v2.3.2 signed trailing
  execution, including structural, cross-source, identity, freshness, and
  two-observation safety checks.
- Added exhaustive boundary, ratchet, execution, and deterministic policy replay
  tests. The separately reviewed operator cohort reduced negative signal marks
  from 10 to 3 without losing a historical v2.3.2 signal.
- Established a mandatory review after 20-30 new trailing-eligible closes,
  especially for positions reaching peaks of at least `5%`.

## v2.3.2 - Signed trailing-floor execution

- Allowed an already-armed trailing floor to confirm on reliable positive,
  zero, or negative current PnL after the persisted floor is breached.
- Kept peak confirmation and direct take profit positive-only.
- Preserved structural valuation checks, cross-source divergence limits,
  reported-PnL authority, observation identity, and two-observation confirmation.
- Added exact PINK-SOL replay: confirmed peak `+1.61%`, floor `+0.11%`, then two
  reliable `-0.11%` observations confirm `TRAILING_TP`.
- Kept fabricated Jupiter price-failure `-100%` ticks blocked as structurally
  ineligible.
- Added historical v2.3.1 versus v2.3.2 signed-trailing replay and focused tests.

## v2.3.1 - Wider tiered trailing room

- Preserved the confirmed `+1%` trailing activation threshold and configured
  `0.5 pp` exact-trigger drop.
- Widened nominal trailing drops to `1.5 pp` for peaks `>1%` and `<5%`, `2.0 pp`
  for peaks `>=5%` and `<10%`, and `2.5 pp` for peaks `>=10%`.
- Preserved the monotonically rising persisted floor, v2.1.15 confirmed-peak
  authority, cross-source checks, and two-observation trailing confirmation.
- Added deterministic observed-information replay comparing v2.3.0 and v2.3.1,
  including actual activation-floor distribution and positive-exit safety.
- Added focused boundary, ratchet, replay, and release-version tests without a
  config or persistent-schema change.

## v2.3.0 - Entry quality, yield evidence, and age authority

- Raised the installed and example minimum fee/active-TVL entry floor from
  `0.3` to `0.5`; the low-yield exit remains unchanged at 5% after 45 minutes.
- Added paired entry `fee_tvl_ratio` and close-time
  `actual_fee_per_tvl_24h` evidence to immutable trade records and rebuildable
  index/CSV views, with nullable compatibility for legacy records.
- Added fresh GMGN `/v1/token/info` as a secondary token-age authority bound to
  the exact on-chain token-X mint. Meteora remains primary; rank-list and
  candidate `token_age_hours` are never authoritative.
- Added fail-closed mint/timestamp conflict handling and refreshed both age
  sources before every deploy transaction signature.
- Added Total Unrealized, Total Peak Unrealized, and Total Lowest Unrealized
  P&L summaries to the live positions dashboard and API.
- Added bounded dashboard hints for operational controls, navigation, table
  headers, and filters.
- Preserved all existing persistent schema versions and transaction authority.

## v2.2.8 - Price-failure SL suppression

- Added `stopLossSuppressPriceFailure` config key (default `true`) that
  suppresses automatic stop-loss closes when the PnL engine reports
  `priceMissing=true` and `pnl_pct <= -90%` — a fabricated loss caused by
  Jupiter price-feed failure for low-liquidity tokens, not a real token
  collapse.
- Motivated by the Z500-SOL incident (2026-08-21): position closed at
  trigger `pnl_pct = -100%` (SL threshold -20%) with actual settled loss
  only `-1.70%` ($-4.44). Jupiter returned `null` for the token price,
  zeroing the token value and producing an exact `-100%` PnL artifact.
- Suppression applies to all three SL evaluation paths:
  `updatePnlAndCheckExits` (state.js), `confirmAutomaticStopLoss`
  (index.js — prevents two-tick confirmation accumulation), and
  `getDeterministicCloseRule` (index.js — `pnlSuspect` flag).
- NOT suppressed: SL when `priceMissing=false` (real loss with valid
  price), SL when `depositsMissing=true` without `priceMissing`
  (different root cause), SL when `pnl_pct` is between -90% and -20%.
- Suppressed positions remain subject to low-yield, OOR, stagnation, and
  manual close — suppression only blocks the fabricated SL.
- New log channel `sl_suppress` for suppressed ticks; config key is
  LLM-blocked (operator file edits only), hot-reloadable.
- 11 new contract tests in `test/test-price-failure-sl-suppression.js`.

## v2.2.7 - Stagnation exit

- Added a configurable stagnation exit that closes positions whose confirmed
  peak PnL never armed trailing and which survived every earlier exit rule
  for the configured minimum age.
- Motivated by the stop-loss `-20` era replay: three slow-dump stop losses
  (K-HOME 122m, KNEWIT 398m, SISYPUSS 573m — all flat with peak below 1.5%
  and high fee yield) were uncatchable by low yield, trailing, or OOR rules.
  Conservative simulation: `+$104.83` saved versus `-$7.24` false-positive
  profit cut.
- New flat user keys: `stagnationExitEnabled` (compiled default `false`),
  `stagnationPeakPct` (`1.5`), `stagnationMinAgeMinutes` (`120`), and
  optional `stagnationMaxAgeMinutes` (`null`) for a last-resort hard age
  ceiling that fires even without usable peak data.
- Evaluation order: scheduled management and the fast PnL poller evaluate
  stagnation last (rule 6), after priority exits, low yield, and OOR, so it
  can never preempt a profitable or protective close.
- Never fires once trailing armed; requires v2.1.15 peak authority on the
  normal path; suppressed during claim cooldown by the shared exit pipeline.
- Cooldown attribution maps `close_class: STAGNATION` to `OTHER` — a flat
  token is not evidence of a bad pool and places no pool/token cooldown.
- All four keys are blocked from LLM `update_config` (operator file edits
  only), validated fail-closed at startup and on hot reload, and exposed in
  `user-config.example.json`.
- Version identifiers across root, dashboard, and lockfiles moved to 2.2.7,
  and the previously stale v2.2.5 version assertions were aligned.

## v2.2.5 - Configurable deploy sizing policy

- Added `activePositionTierSizingEnabled` so operators can switch between the
  eight-position active-tier policy and the four-position remaining-slots policy.
- Restored legacy divisors `4`, `3`, `2`, and `1` when active-tier sizing is
  disabled, with fail-closed validation against `maxPositions`.
- Disabled age-aware first/repeat amount multipliers in legacy mode while
  preserving token-age eligibility, exposure integrity, and pre-sign checks.
- Set the installed production policy to legacy mode with `maxPositions: 4`.

## v2.2.4 - Raw-unit auto-swap remediation

- Preserved exact RPC token balances as raw integer strings for automatic
  token-to-SOL swaps instead of reusing six-decimal display balances.
- Refreshed raw token balance before every retry and retained a one-atomic-unit
  buffer to prevent rounded or stale sell-all orders.
- Made close auto-swap reporting truthful: success now requires a transaction
  signature, while exhausted retries retain an explicit failure reason.
- Added deterministic regression coverage for both MANLET incident balances.

## v2.2.3 - Active-position-tier deploy sizing

- Increased the installed concurrent-position limit from four to eight.
- Added active-position-tier sizing: divisor `4` for active counts `0-3`, divisor
  `1` for counts `4-7`, and fail-closed admission at count `8`.
- Preserved age-aware first/repeat multipliers, reserve, cap, minimum, explicit
  override, and live reservation authority.
- Added tier/divisor telemetry, deterministic sizing-decision correlation, and
  coverage for every active count, tier reversal, stale scans, and reservations.

## v2.2.2 - Remaining-slot deploy sizing

- Replaced portfolio SOL-equivalent sizing with authoritative free-SOL sizing.
- Divided deployable free SOL across remaining position slots before applying the
  unchanged age-aware policy.

## v2.2.1 - Opportunity Poller activation

- Added guarded Opportunity Poller candidate handoff and durable entry
  provenance while preserving the normal screening and deploy path.

## v2.2.0 - Age-aware sizing and exposure integrity

- Added base-mint age-aware position sizing with deterministic provenance carried
  through authorization and final deployment checks.
- Added a durable wallet-scoped base-mint exposure ledger and fail-closed
  reconciliation against authoritative open-position observations.
- Added finality-aware exposure reservations and deployment integration so
  ambiguous outcomes cannot silently release duplicate-exposure protection.
- Expanded replayable provenance, reconciliation telemetry, and focused tests for
  sizing, ledger integrity, executor propagation, and final deployment behavior.

## v2.1.20 - Positive-exit cross-source observability

- Added normalized derived/reported PnL audit operands to positive-exit blocks
  and replayable fast-poller snapshots without weakening v2.1.15 authority.
- Added Meteora cache provenance and one pool-deduplicated, read-only refresh for
  plausible above-peak candidates, with a fixed 30-second cooldown.
- Deduplicated repeated block logs, added bounded refresh completion events, and
  cleared obsolete peak/trailing confirmation evidence on ineligible ticks.

## v2.1.19 - Claim threshold alignment

- Raised the compiled and example minimum claimable fee threshold from `$2` to
  `$100 USD`, matching the installed production policy.
- Kept automatic and manual claims on the same known claimable-USD gate, avoiding
  dust claims while preserving close-time fee collection behavior.
- Added regression coverage so runtime defaults and the tracked example cannot
  silently diverge from the release threshold.

## v2.1.18 - Coverage-based automatic deploy ranges

- Replaced direct volatility-to-bin scaling with a target downside curve from
  `30%` at the configured minimum volatility to `50%` at the configured maximum.
- Converted target coverage through each pool's fresh DLMM `bin_step`, then
  clamped automatic ranges to the installed `35-69` bin policy; the cap remains
  best effort when a small bin step cannot reach the target coverage.
- Made protected executor volatility and bin-step observations authoritative for
  automatic range selection and persisted deploy metadata.
- Preserved explicit operator bin and percentage intent, while keeping automatic
  ranges classified as automatic for downstream downside-cap enforcement.
- Delegated Telegram candidate deploys to the same protected automatic range path
  and added regression coverage for boundaries, clamping, stale metadata, and
  explicit overrides.

## v2.1.17 - Screening blackout

- Added a recurring `Asia/Jakarta` entry blackout for the half-open window
  `[01:00, 04:00)`, covering scheduled, startup, management-triggered,
  opportunity, Telegram, TTY, CLI, executor, and lower-level entry paths.
- Blocked candidate discovery, entry-oriented enrichment, screener LLM tools,
  and deployment during the blackout while preserving cached reads.
- Added executor, lower-level deploy, pre-transaction-build, and per-submission
  checks so work admitted before 01:00 cannot mutate on-chain after the boundary.
- Preserved scheduled management, fast PnL polling, stop loss, take profit,
  trailing TP, OOR, low-yield, manual close, claim, swap, settlement, and
  pending-close reconciliation throughout the blackout.
- Added exact WIB boundary, host-timezone independence, fail-closed admission,
  mixed close-and-screen intent, direct deploy, and management-tool regression
  coverage.

## v2.1.16 - Obsolete feature removal

- Removed the abandoned Sisyphus workspace and broken manual `/evolve` command;
  automatic post-close threshold evolution remains active.
- Removed all local and remote Discord candidate integration, configuration,
  metadata, UI, and documentation while preserving non-Discord Agent Meridian
  services.
- Removed the advisory strategy library, its CRUD tools and dashboard endpoint;
  actual deployment strategy remains controlled by `config.strategy.strategy`.
- Removed the obsolete filter monitor, underscored legacy trade report, and
  unenforced legacy deployer blacklist without changing active trade history or
  canonical token/developer blocklists.
- Added regression coverage that protects the active accounting, auto-evolve,
  trade-history, and DLMM strategy contracts during cleanup.

## v2.1.15 - Positive exit valuation integrity

- Added shared fail-closed authority for executable peak updates, trailing
  activation/drop confirmation, and direct take-profit exits.
- Required structurally complete observations, positive comparable RPC-derived
  and Meteora-reported PnL, configured cross-source tolerance, coherent
  confirmation, and at-most-15-second freshness.
- Marked legacy peaks unverified and preserved stop-loss authority outside the
  positive-exit gate.
- Hardened GMGN with fresh per-attempt timestamps, timestamp-expired retry,
  serial Stage 3 requests, and shared discovery backoff for rate limits/bans.
- Blocked unavailable wallet-balance snapshots before insufficient-SOL
  classification and added focused regression coverage.

## v2.1.14 - Pending close accounting recovery

- Raised the installed fixed Asia/Jakarta daily realized-profit entry cap from
  `$30` to `$100`; the config remains safety-critical and runtime immutable.
- Added authoritative restart recovery for close accounting interrupted after a
  successful on-chain close and before performance commit.
- Required fresh definitive RPC absence and exact Meteora closed settlement;
  recovery never resubmits a close transaction.
- Added pending-aware state retention, startup ordering, bounded single-flight
  retries, and atomic idempotent settlement through the canonical lessons ledger.
- Preserved fail-closed daily-profit authorization until accounting is valid.

## v2.1.13 - Opportunity score calibration

- Added a strict structured Opportunity Poller score normalized to a 30-minute
  reference window with volume/active-TVL expressed in percentage points.
- Distinguished unavailable evidence from observed zero activity and selected
  one LP metric without double-counting overlapping fields.
- Added bounded component telemetry and shadow-only migration for legacy target
  keys; revised scoring cannot trigger screening without explicit operator-owned
  unit-qualified configuration.
- Preserved normal screening and executor safety gates, with no direct deploy
  authority added to the poller.

## v2.1.12 - Operations dashboard release

- Added the Meridian dashboard v1 with systemd lifecycle controls, indexed trade
  history, performance analytics, redacted configuration, and tailnet-only access.
- Fixed the Overview Live Book to show only active deployments.
- Added semantic Live CLI highlighting, buffered history, auto-scroll, and
  explicit Asia/Jakarta (`WIB`) timestamps.
- Exposed Meridian and dashboard version metadata in the web shell.

## v2.1.11 - Final-slot liquidity cap

- Preserves portfolio-wide equal allocation across four configured positions.
- Allows only the fourth/final position to use downward-rounded free SOL minus
  configured gas reserve when the full equal target is not liquid.
- Retains minimum/maximum, scan identity, duplicate exposure, daily cap, entry
  lock, and fresh pre-submission wallet guards.
- Adds structured final-slot liquidity-cap diagnostics and regression coverage.

## v2.1.10 - Equal-allocation position sizing

- New default deploys target one equal share of the complete wallet portfolio
  according to `maxPositions`, counting free wallet assets, LP balances, and
  unclaimed fees exactly once.
- Equal sizing is capped at `2 SOL`, keeps `0.1 SOL` reserved for gas, rounds
  down to cents, and is recalculated from definitive wallet and position data.
- Technical valuation failures use the unchanged v2.1.9 static formula with
  its frozen `0.7 SOL` ceiling; incomplete identity scans and safety failures
  remain fail-closed without fallback.
- Executor and direct DLMM deployment paths now share process-level entry locks,
  definitive preflight, and a final free-SOL check before transaction submission.

## v2.1.9 - Daily wallet portfolio report

- Added a separate Daily Wallet Report at 23:55 `Asia/Jakarta` that combines
  free wallet holdings, definitive open-position balances, and unclaimed fees.
- Reports estimated total value in USD and SOL-equivalent terms, with changes
  since the preceding delivered report and SOL price movement shown separately.
- Persists atomic, wallet-scoped comparison snapshots only after Telegram
  confirms delivery; incomplete or unpriced data remains fail-closed.

## v2.1.8 - Wallet-aware position reconciliation

- Persist the owner wallet with newly deployed and auto-tracked positions.
- Require definitive position scans to include wallet identity before missing
  positions can enter close accounting reconciliation.
- Skip foreign-wallet positions after wallet rotation instead of falsely
  auto-closing them and leaving `performance_pending` markers that block entry.
- Adopt legacy ownerless positions only when they are observed in the active
  wallet scan; missing ownerless positions remain deferred rather than guessed
  closed.

## v2.1.7 - Human-readable trade history

- Added `trade-history/records/YYYY/MM/<position>.json`: one immutable,
  human-readable document per authoritative closed position, containing deploy
  parameters, filter/config snapshot, close outcome, trigger evidence, and
  settled PnL.
- Added rebuildable `trade-history/index.json` and `trade-history/trades.csv`
  views for filtering and spreadsheet analysis.
- Added idempotent legacy backfill. Historical facts are copied without
  fabricating deploy filters; recoverable close outcomes are normalized from the
  stored close telemetry and missing snapshots are marked `unavailable_legacy`.
- `lessons.json` remains the accounting authority during the transition. Trade
  history is an immutable human/audit projection and can be repaired from the
  ledger with `npm run trade-history:backfill`.

## v2.1.6 - Deploy filter and outcome recording

- Successful screened deployments now retain a versioned, allowlisted filter
  snapshot containing deploy-time pool/token observations and selected effective
  screening and GMGN thresholds. Provider-specific metrics remain separate.
- Snapshots are captured independently of Darwin, expire in staging, persist
  write-once with the position, and flow into authoritative performance records.
- Closed performance includes a deterministic `outcome_code` while preserving
  raw trigger, close reason, and authoritative settlement fields.
- Pool-memory projections include position/attempt identity, filter and signal
  snapshots, and outcome code with idempotent upsert behavior.
- Historical trades are not backfilled; legacy and unscreened records retain a
  null/missing snapshot and must be excluded from affected analytics.

Analytics fields are stored under `performance[].filter_snapshot`,
`performance[].signal_snapshot`, and `performance[].outcome_code`. Trigger PnL
remains separate from authoritative settled PnL. Jupiter bot holders, GMGN
bot-degen, and OKX bundle holdings are intentionally different fields and must
not be merged during analysis. Staging is process-local and pool-keyed with a
ten-minute TTL, so an unrelated same-pool manual deploy can consume staged
evidence; filter analyses should treat source ownership accordingly. Closed
positions whose accounting is still pending remain excluded until authoritative
settlement creates a performance row.

## v2.1.5 - Close reconciliation remediation

- Separated fee-claim and position-close submission lifecycles and signatures;
  close reconciliation can no longer use a successful claim transaction as
  close evidence.
- Expired/failed closes resolve their exact pending marker only when every close
  signature has finalized failure and a later fresh, complete RPC scan proves
  the position remains open. Unknown, partial, stale, or conflicting evidence
  remains fail-closed without resubmission.
- Relay close signatures are derived from signed close-phase transactions before
  submit, independent of mixed close/swap response ordering; relay idempotency is
  scoped by close attempt.
- Position-account preflight RPC errors now stop before claim or close
  submission. Cached pre-close PnL remains diagnostic only and cannot become a
  durable realized-performance row.
- Pending close results render a bounded `close BLOCKED` cause and attempt ID,
  while the fast poller suppresses repeated close calls and alerts for that
  process-known unresolved attempt.
- Daily-profit telemetry now includes bounded accounting status/pending count
  and suppresses activation identity while accounting is pending.

Production note: the legacy RAKO-SOL attempt was reconciled as authentically
expired-unlanded using its canonical web3.js expiry signature, null archival
status/transaction, and a later definitive still-open RPC scan. Its exact marker
was resolved without fabricated PnL. A new attempt then closed the position and
recorded authoritative settled PnL of `+$9.02` (`+17.64%`).

## v2.1.4 - Daily realized profit cap

### Exact-cent entry policy
- Added policy `DAILY_REALIZED_PROFIT_CAP_USD_30_ASIA_JAKARTA_V1`: new entries
  pause after any cumulative prefix of the current `Asia/Jakarta` calendar day's
  realized net reaches exact integer cents `>= 3000`. Activation is reconstructed
  from the complete ledger and remains sticky through the next Jakarta midnight,
  even if later closes reduce current net below `$30.00`.
- Accounting uses `lessons.json.performance[].pnl_usd` and strict RFC 3339
  `recorded_at` instants over the Jakarta half-open day interval. It counts each
  current-day position once, sorts equal timestamps by original ledger order,
  rejects real sub-cent values and unsafe sums, and never adds
  `fees_earned_usd` again because recorded `pnl_usd` already includes LP fees.
- Open/trigger PnL, `pnl_pct`, gross winners, wallet balance changes, transfers,
  and non-performance snapshots do not contribute. The policy is an entry
  circuit breaker observed after durable settlement, not an exact take-profit;
  closes can overshoot the cap and pre-existing positions can later lose.

### Configuration and enforcement
- Production requires exact finite numeric `dailyRealizedProfitCapUsd: 30` in the
  canonical `user-config.json`. Missing, string, non-finite, non-positive, or any
  non-`30` value fails closed under `daily_profit_config_invalid`.
- The cap is safety-critical and runtime immutable. `update_config`, CLI config
  mutation, LLM/prompt instructions, deploy arguments, roles, manual calls, and
  dry-run mode cannot change or bypass it; runtime performance deletion is also
  rejected so sticky activation evidence cannot be erased.
- Screening authorizes before wallet/RPC discovery, enrichment, Telegram live
  output, or LLM invocation. Protected executor deployment and exported low-level
  `deployPosition()` each perform a fresh independent authorization before
  expensive or transactional side effects. This covers scheduled, opportunity,
  management-triggered, LLM, Telegram/general, CLI, direct executor, low-level,
  and dry-run deployment paths.
- Blocked deployment has the bounded contract `success=false`, `blocked=true`,
  `reason`, and one named `block_code`:
  `daily_realized_profit_cap_reached`, `daily_profit_accounting_invalid`, or
  `daily_profit_config_invalid`.
- The policy blocks `deploy_position` only. PnL polling, stop loss, take profit,
  OOR/yield management, claims, closes, swaps, state synchronization,
  reconciliation, health checks, performance persistence, and notifications for
  existing positions continue.

### Close accounting and external closes
- Added top-level `performance_pending` markers with the exact identity tuple
  `(close_attempt_id, position)` and explicit `created_at`. One marker is durably
  created before close submission; concurrent/retried closes for a position reuse
  the active attempt rather than creating orphan evidence.
- A valid exact-cent performance record and matching marker removal commit in one
  serialized mutation. Definitive non-submission can resolve the marker;
  ambiguous submission, suspicious or incomplete settlement, invalid numeric
  inputs, persistence failure, untracked success, or `already_closed` without
  matching performance preserves it. Pending markers contribute no fabricated
  PnL, never expire by age, and block entry as
  `daily_profit_accounting_invalid` until definitively reconciled.
- Canonical ledger readers/writers are independent of process CWD. All
  read-modify-write operations use a bounded cross-process owner lock plus
  same-directory unique temporary files, file flush, atomic rename, directory
  flush, and post-rename verification where durability is ambiguous.
- Definitive complete on-chain synchronization of a previously tracked but absent
  position creates or preserves a pending marker before local state is marked
  externally closed. Failed, stale, malformed, partial, or incomplete scans and
  ownership mismatches are not closure proof and do not resolve accounting.

### Telemetry
- Added bounded transition/action events `DAILY_PROFIT_CAP_REACHED`,
  `DAILY_PROFIT_ENTRY_BLOCKED`, `DAILY_PROFIT_ACCOUNTING_BLOCKED`, and
  `DAILY_PROFIT_DAY_RESET` with policy ID, Jakarta day, cap, current/peak net,
  activation time/position, resume time, caller, and block code where applicable.
- Cap-reached and day-reset transitions are deduplicated in memory per process/day;
  attempted entry blocks remain auditable. Telemetry excludes complete ledger
  contents and secrets, and logging failure can neither authorize entry nor stop
  management.

### Replay, tests, and rollout
- Corrected the frozen observed-ledger acceptance replay to use the complete 184
  successful-deployment stream. A `$30` cap activates on Jakarta 19, 20, and 23
  July and identifies exactly **31** later deployments, split **8/12/11**. This
  supersedes the incomplete **23** count, which omitted eight valid action rows.
- The replay identifies Benny-SOL, Stork-SOL, and 旺旺-SOL as later blocked-entry
  counterfactuals, does not claim nice-SOL was prevented, and records the maximum
  observed daily peak as `$45.54` on 2026-07-20. It is deterministic
  observed-ledger acceptance evidence, not path-dependent wallet-PnL proof.
- Added focused coverage in `test-daily-realized-profit-cap.js`,
  `test-daily-realized-profit-cap-replay.js`,
  `test-lessons-pending-accounting.js`, `test-external-close-sync.js`,
  `test-daily-profit-transition-telemetry.js`, `test-v214-enforcement-gaps.js`,
  and executor safety tests. Coverage includes Jakarta boundaries, exact cents,
  sticky reset/restart, malformed accounting/config, all deployment boundaries,
  dry run, concurrent writers/closes, pending lifecycle, external-close proof,
  blocked-result shape, telemetry isolation, and canonical paths.
- Production rollout completed on **2026-07-26**: the ledger schema was migrated,
  numeric `dailyRealizedProfitCapUsd: 30` was installed and strictly verified,
  the existing runtime was gracefully stopped and restarted once, and exactly one
  live process, zero open positions, and zero unresolved markers were verified.
  No on-chain or synthetic deployment was submitted for rollout verification.

---

## v2.1.3 - GMGN upstream error hardening

### Upstream safety
- GMGN responses now require valid JSON for successful HTTP responses. HTML,
  malformed JSON, network failures, and timeouts produce concise endpoint-aware
  errors without exposing response bodies, credentials, headers, or cookies.
- Each GMGN attempt has a 30-second timeout. HTTP `408`, `425`, `429`, `500`,
  `502`, `503`, `504`, invalid `2xx` responses, network failures, and timeouts
  retry within the existing `1 + maxRetries` budget.
- Existing `Retry-After` handling and the 60-second temporary-ban delay remain
  intact; ordinary non-transient `4xx` responses are not retried.

### Pipeline and reporting
- Stage 2, 3, and 5 caught failures now emit one-line bounded names and reasons,
  while Stage 1 exhaustion still rejects discovery.
- The GMGN funnel renderer independently bounds names to 80 characters and
  reasons to 240 characters, and replaces HTML-like input with a generic safe
  fallback.
- Added mocked behavioral coverage for parsing, retry/backoff, timeout/network
  handling, cache eviction, per-token Stage 2/3 isolation, and funnel injection.

---

## v2.1.2 - Risk calibration and stop-loss hardening

### Live stop loss
- Added atomic validation for the equal `stopLossPct` and
  `emergencyPriceDropPct` pair, with rejected reloads preserving the last valid
  threshold.
- Scheduled management and the PnL poller now share one source-aware,
  two-observation stop-loss confirmer.
- Automatic stop-loss execution now requires a complete fresh scan and fresh
  finite PnL; stale trigger text and snapshots have no transaction authority.

### Analysis
- Added generic accepted-shadow snapshot identity fields and a deterministic,
  read-only normalized OOR-below `25%` report.
- Added a frozen 19-24 July retrospective fixture that reproduces 7/7
  catastrophic confirmations and zero settled-winner confirmations.
- The analytical policy remains `analysis_only`; guard mode remains
  `off|shadow` and its live release capability remains disabled.

### Audit
- Close records retain machine-readable trigger, authoritative/provisional
  settlement, status, and source fields.
- Added focused v2.1.2 config, caller, preflight, settlement, and replay tests.

---

## v2.1.1 — Continuing-deterioration remediation

### Config safety
- Consolidated startup and hot reload on one atomic R17 validator.
- Guard mode is restricted to `off` or `shadow`; invalid and `live` candidates
  preserve the last valid effective config, with compiled `off` defaults at startup.
- Semantic revisions are stable, and reload results expose revision/mode changes
  plus `reset_required` so orchestration can clear prior watch and pending evidence.
- Guard settings remain outside the LLM `update_config` schema.

### Attribution
- Lessons and pool-memory records preserve canonical close class, decision code,
  guard branch/episode/trigger/revision, and immutable trigger snapshots.
- Cooldown classification now gives structured class and branch fields precedence
  over legacy free-text reasons.

### Tests
- Added focused guard config, reload, attribution, and cooldown remediation tests
  to the default `npm test` command together with guard/preflight suites.

---

## v2.1.0 — Continuing-deterioration OOR-below guard

**Fokus: Close persistently deteriorating OOR-below positions before the
emergency stop loss while preserving credible rebound opportunities.**

### Guard evaluator (`tools/continuing-deterioration.js`)
- Pure-function evaluator dengan R1–R8 state machine:
  - `INACTIVE → WATCHING_FAR_BELOW → CLOSE_CANDIDATE / CLEARED`
  - Fast-collapse branch (Benny-like, 5-minute window)
  - Sustained-deterioration branch (nice/Mouse-like, 30-minute window)
- Bin-step-normalized price distance; raw bin count tidak digunakan sebagai
  threshold universal
- Price-based meaningful recovery; PnL-only improvement bukan recovery veto
- Distinct adverse observation tracking dengan fingerprint dedup
- Materiality floors untuk numerical noise
- Structured config validation dengan atomic reload dan revision ID

### Config (`config.js`)
- `continuingDeteriorationMode`: `off` | `shadow` | `live` (default: `off`)
- Hot-reload participate dalam `reloadManagementConfig`
- Invalid field menolak seluruh guard config dan mempertahankan nilai terakhir
- Config revision ID: identik content menghasilkan identik revision

### State (`state.js`)
- 22 `far_below_*` fields untuk watch episode, baseline, worst, recovery,
  adverse count, dan observation fingerprint
- `clearFarBelowWatch`, `updateFarBelowWatch`, `getFarBelowWatch`
- R9: `outOfRangeWaitMinutes` scoped ke OOR-above only di
  `updatePnlAndCheckExits` dan `getDeterministicCloseRule`

### Index (`index.js`)
- Shared `evaluateGuard` wrapper dipanggil dari PnL poller dan management cycle
- Exit-signal confirmation via `registerExitSignal` dengan branch decision code
- R12 trigger snapshot dengan semua field guard
- Shadow mode: evaluasi penuh, log events, tidak close
- R14 shadow event types: `FAR_BELOW_WATCH_STARTED`, `FAR_BELOW_RECOVERY_OBSERVED`,
  `FAR_BELOW_FAST_CLOSE_WOULD_TRIGGER`, `FAR_BELOW_SUSTAINED_CLOSE_WOULD_TRIGGER`,
  `FAR_BELOW_WATCH_CLEARED`

### Executor (`tools/executor.js`)
- R13 preflight revalidation untuk guard close:
  `pass`, `blocked_recovered`, `blocked_conditions_changed`,
  `blocked_stale_or_unreliable`, `blocked_episode_mismatch`,
  `already_closed`, `error`
- Guard block tidak mempengaruhi independent stop-loss eligibility

### Observability (`logger.js`)
- R15 PnL tick snapshot menambahkan 16 guard fields

### Cooldown (`cooldown-policy.js`)
- R16 `CONTINUING_DETERIORATION_BELOW` close class; tidak alter cooldown eligibility

### Pool memory & lessons
- `guard_branch` dipropagasikan ke `recordPerformance`

### Tests
- 51 unit tests: OOR classification, move calculation, state transitions,
  branches, recovery, unreliable ticks, config validation, shadow/off modes

---

## v2.0.9 — 19 Juli 2026

**Fokus: Screening fail-closed, close accounting, dan PnL per-tick audit trail**

Perubahan ini menerapkan hardening yang aman dari audit strategi LP Evil Panda
tanpa mengubah live shape `bid_ask`, range 40 bins, position size, atau exit
threshold.

### Perbaikan
- Kandidat GMGN dengan creation timestamp tidak tersedia sekarang ditolak saat
  minimum/maximum token age aktif; unknown age tidak lagi fail-open
- `maxSniperHoldRate` sekarang menjadi hard gate Stage 3, bukan config dormant
- Fee fallback close memakai invariant `withdrawal + fees - initial`; fee dari
  trigger snapshot tidak lagi berpotensi dihitung dua kali
- `final_value_usd` tetap berarti principal withdrawal, sedangkan fee tetap
  disimpan terpisah di `fees_earned_usd`

### Observability
- Fast PnL poller menyimpan satu structured JSONL record per position per tick
  ke `logs/snapshots-YYYY-MM-DD.jsonl`
- Snapshot berisi PnL, position/fee value, token dan SOL price, inventory,
  active/lower/upper bin, range state, peak/trailing state, confirmation state,
  dan suspicious input flags
- Setiap poll memiliki `tick_id`; close trigger menyimpan `trigger_tick_id`
  untuk korelasi tick pemicu sampai hasil close
- Pool-memory snapshot kembali direkam dari fast poller

### Dokumentasi
- Mapping audit dan rekomendasi berikutnya:
  `docs/evilpanda-meridian-application.md`
- Live financial thesis sengaja tidak diubah otomatis; Spot versus Bid-Ask,
  realized downside coverage, stop-loss, dan sizing membutuhkan keputusan
  eksplisit berbasis data

### Verifikasi
- Evil Panda hardening: 7 passed, 0 failed
- Close notification/accounting: 9 passed, 0 failed
- Executor safety: 37 passed, 0 failed
- Full suite tidak memiliki failure baru; satu pre-existing reliability failure
  tetap ada: `borderline: smart-wallet bonus can rescue near-miss`

---

## v2.0.8 — 17 Juli 2026

**Fokus: Hot-reload management config dan cegah stale stop-loss close**

Flea-SOL ditutup pada trigger `-13.28%` memakai threshold lama `-12%`,
meskipun `user-config.json` sudah diubah menjadi `stopLossPct: -50` sebelum
transaksi close. Management cycle yang deterministic menilai posisi `STAY`,
tetapi health-check LLM masih memakai config lama di memory dan memiliki akses
ke `close_position`.

### Perbaikan
- Tambah `reloadManagementConfig()` untuk memuat ulang management config dari
  disk sebelum management cycle, PnL poller, agent prompt, dan protected tool
- Stop-loss close sekarang divalidasi ulang tepat sebelum transaksi memakai
  threshold terbaru dan PnL live, trigger snapshot, atau trigger dalam reason
- Stop-loss close diblok jika PnL/threshold tidak dapat diverifikasi
- Health check dipindah ke role read-only `HEALTH`
- `HEALTH_TOOLS` tidak memiliki akses ke close, claim, swap, deploy, atau config
  mutation
- Posisi lama otomatis memakai threshold terbaru; threshold tidak di-snapshot
  saat deploy

### Incident Reference
- Position: Flea-SOL (`FLYADW8i...`)
- Config berubah ke `-50%` sekitar `2026-07-17 14:53 UTC`
- Management cycle `15:00:01 UTC`: `STAY`
- Health check memakai threshold memory lama `-12%`
- Close mulai `15:02:50 UTC` pada PnL trigger `-13.28%`
- Settled PnL: `-10.12%` (`-$6.79`)

### Verifikasi
- Regression Flea: close `-13.28%` terhadap threshold terbaru `-50%` diblok
- Executor safety: 37 passed, 0 failed
- Agent role tests: 13 passed, 0 failed
- Full suite tidak memiliki failure baru; satu reliability simulation failure
  `borderline: smart-wallet bonus can rescue near-miss` sudah ada sebelumnya
- PRD: `prds/meridian-v2.0.8-plan.md`

---

## v2.0.7 — 16 Juli 2026

**Fokus: Expose configured limits in numeric screening rejection reasons**

Screening report sekarang menampilkan nilai aktual, operator, dan batas
config untuk setiap filter numerik. Operator tidak perlu lagi membuka
config file untuk mengetahui kenapa kandidat di-reject.

### Penambahan
- Helpers: `trimPct`, `fmtUsd`, `fmtSol`, `fmtNum` di `tools/gmgn.js`
- Format canonical: `< actual > < min/max > < limit >` untuk semua reason numerik
- S1: mcap, bundler, age, volume
- S2: holders, total fee, top10, dev team, bot degen, fresh wallets, bundler, insider
- S3: TVL minimum floor
- S4: bullish supertrend, already at bottom, above supertrend, RSI min/max, BB position
- S6: TVL, fee/active-TVL, volatility, bin_step
- S7: ATH distance
- S8: indikator konfirmasi dengan detail close vs supertrend value
- R9: deploy safety reasons konsisten dengan S6
- PRD: `prds/meridian-v2.0.7-plan.md`
- Test: `test/test-gmgn-filter-reasons.js`

### Perbaikan
- S3: `no SOL DLMM pool above tvl>N` → `no SOL DLMM pool with TVL >= min $N`
- S4: `BB position ≠ required` → `BB position != required` (ASCII)
- S8: reason tidak lagi generic; deskripsikan kondisi gagal aktual
- Boolean/categorical reasons tetap concise tanpa fabricated limits
- Dormant filters (`analyzeSecurity`, sniper) tidak diaktifkan

---

## v2.0.6 — 11 Juli 2026

**Fokus: Fix deploy gagal karena rounding ke atas di computeDeployAmount**

`computeDeployAmount` memakai `toFixed(2)` yang round nearest. Saat wallet
0.8169 SOL, deployable 0.7169, rounded ke 0.72. Butuh 0.82 (0.72+0.1 gas),
wallet 0.8169 — kekurangan 0.003 SOL. Deploy blocked.

### Perbaikan
- `parseFloat(result.toFixed(2))` → `Math.floor(result * 100) / 100` (round down)
- 0.7169 → 0.71 (bukan 0.72). Butuh 0.81, wallet 0.8169. Cukup.
- Deploy tidak akan pernah exceed wallet karena rounding selalu ke bawah.

### Incident Reference
- 2026-07-11: LEVI-SOL deploy blocked — wallet 0.8169 SOL, need 0.82 SOL
- Short by 0.003 SOL karena rounding 0.7169 → 0.72

---

## v2.0.5 — 7 Juli 2026

**Fokus: Post-claim trailing TP guard — extend cooldown 30s + grace 15s untuk trailing TP**

v2.0.3 cooldown 15s terlalu pendek. API Meteora butuh >20s propagate
`collected_fees_usd` setelah claim. Cooldown expire sebelum API settle,
PnL poller baca stale data, trailing TP fire false.

### Penambahan
- `_trailingTpGraceUntil` state di `state.js`
- `isTrailingTpGraceActive()` export — grace 15s setelah cooldown expire
- Trailing TP check di `updatePnlAndCheckExits` di-gate grace
- `setClaimCooldown(ms = 30000)` — cooldown dinaikkan dari 15s ke 30s
- PRD implementasi: `prds/meridian-v2.0.5-plan.md`

### Perbaikan
- Cooldown 30s: cegah false SL/TP/OOR dari stale data post-claim
- Grace 15s: cegah false trailing TP yang paling sensitif terhadap artificial PnL drop
- SL tetap fail-safe setelah cooldown expire (tidak di-gate grace)
- TP/OOR tetap jalan setelah cooldown expire (tidak di-gate grace)
- `recordClaim(position_address, claimedAmountUsd)` — fix bug `total_fees_claimed_usd` selalu 0

### Incident Reference
- 2026-07-07 12:10 UTC: Balloon-SOL claimed $5.07, trailing TP triggered 20s later
- Trigger PnL -0.45% (artificial drop), settled PnL +5.91%
- v2.0.3 cooldown expired at ~17s, PnL poller tick at 22s read stale data
- Root cause: API `collected_fees_usd` not propagated, both reported & derived PnL stale

---

## v2.0.4 — 7 Juli 2026

**Fokus: Fee reconciliation — fix PnL close salah karena API tidak include claimed fees**

API Meteora `pnl?status=closed` return `allTimeWithdrawals.total.usd` yang tidak
include fee yang diklaim di step 1 close flow (claim_txs terpisah dari
removeLiquidity tx). Fee claim masuk ke wallet SOL balance, bukan ke
`allTimeWithdrawals`. Akibatnya `finalValueUsd` dan `feesUsd` terlalu rendah,
PnL close kelihatan rugi padahal sebenarnya profit.

### Penambahan
- Fee reconciliation block di 3 path close (`local`, `relay`, `fallback cache`)
- Pakai `trigger_snapshot.trigger_unclaimed_fees_usd` + `trigger_collected_fees_usd`
  untuk koreksi `finalValueUsd` dan `feesUsd` saat API report `feesUsd == 0`
- Recompute `pnlUsd` dan `pnlPct` setelah koreksi

### Perbaikan
- PnL close sekarang konsisten dengan PnL trigger (selisih < 0.5pp)
- `lessons.js` `recordPerformance` menyimpan PnL benar
- `pool-memory.js` mencatat PnL benar
- Telegram notif menampilkan PnL benar
- `evolveThresholds()` pakai data PnL benar

### Incident Reference
- 2026-07-07 06:02 UTC: Balloon-SOL closed, trigger PnL +4.28% ($3.16),
  close PnL -1.01% (-$0.74). Selisih $3.90 = `trigger_unclaimed_fees_usd`
- Root cause: API `allTimeWithdrawals` tidak include `claim_txs` fee

---

## v2.0.3 — 7 Juli 2026

**Fokus: Post-claim cooldown — prevent false stop-loss from stale PnL after fee claim**

Setelah `claim_fees` sukses, PnL engine butuh waktu 10-15s untuk propagate
transaksi claim. Selama itu, `balances_usd` turun tapi `collected_fees_usd`
belum update, menyebabkan PnL drop artificial yang bisa trigger false SL.

### Penambahan
- `_claimCooldownUntil` state di `state.js`
- `setClaimCooldown(ms)` — set cooldown 15s setelah claim sukses
- `isClaimCooldownActive()` / `claimCooldownRemaining()` exports
- PnL poller skip exit checks (`confirmPeak`, `updatePnlAndCheckExits`,
  `getDeterministicCloseRule`, `registerExitSignal`) selama cooldown
- `claim_fees` success di `executor.js` memanggil `setClaimCooldown()`
- PRD implementasi: `prds/meridian-v2.0.3-plan.md`

### Perbaikan
- False stop-loss setelah claim fee tidak lagi terjadi
- PnL poller tetap fetch positions untuk visibility, tapi skip exit evaluation
- Management cycle, screening, deploy tidak terpengaruh
- Cooldown reset otomatis saat restart (module-level variable)

### Incident Reference
- 2026-07-06 12:40 UTC: ACM-SOL claimed $5.14, SL triggered 6s later at -5.81%
- Settled PnL was +0.76% — position was profitable
- Root cause: stale `collected_fees_usd` in Meteora API after claim

---

## v2.0.2 — 4 Juli 2026

**Fokus: Shared discovery cache + lock, anti-race polling/screening, GMGN ban mitigation**

Screening cycle dan opportunity poller sekarang share satu raw discovery cache
dengan TTL `60s`, stale fallback `180s`, dan backoff `60s` saat GMGN rate-limit/ban.
Inflight fetch coalescing mencegah duplicate GMGN request. Entry lock mencegah
duplicate deploy path. Poller self-overlap dihilangkan dengan `_opportunityBusy`.

### Penambahan
- Shared raw discovery cache di `tools/screening.js` (`getSharedDiscovery`)
- Inflight fetch coalescing: concurrent consumers join same promise
- Discovery backoff `60s` on `429` / `rate limit` / `temporarily banned`
- Stale cache fallback up to `180s` saat upstream error
- `invalidateDiscoveryCache()` export untuk deploy/close invalidation
- `_opportunityBusy` guard di `runOpportunityPollerCycle()`
- `_entryBusy` lock di screening deploy-capable phase (skip immediately)
- `getTopCandidates()` sekarang accept `{ consumer, forceFresh }` params
- Cache invalidation on deploy success dan close success
- PRD implementasi: `prds/meridian-v2.0.2-plan.md`

### Perbaikan
- Opportunity poller tidak lagi overlap dengan dirinya sendiri
- Screening dan poller tidak lagi duplicate-fetch GMGN dalam window yang sama
- Poller summary log sekarang exactly one outcome line per invocation
- Deploy-capable paths tidak overlap antara screening cron dan poller-triggered screening
- GMGN upstream pressure berkurang: satu fresh fetch per TTL window, bukan per consumer

### Verifikasi
- `node --check index.js` pass
- `npm test` pass
- Runtime: `Discovery cache hit` / `Discovery fresh fetch` / `Discovery joined inflight` logs visible
- Runtime: no duplicate poller summary lines at same timestamp
- Runtime: no concurrent deploy-capable paths

---

## v2.0.1 — 4 Juli 2026

**Fokus: TP spike hardening, close forensics, trigger vs settled PnL clarity**

Fix false `take profit` closes dari spike PnL yang belum terkonfirmasi.
TP sekarang butuh peak confirmed, diblok saat tick suspicious, dan punya
spike guard default `2%` per tick. Close payload + Telegram sekarang
bedakan trigger-time reason dari settled close result. Raw forensic PnL
inputs juga ditambahkan untuk replay / audit insiden.

### Penambahan
- `config.pnl.tpRequiresConfirmedPeak` default `true`
- `config.pnl.tpSpikeGuardEnabled` default `true`
- `config.pnl.maxPnlJumpPerTickPct` default `2`
- `config.pnl.tpBlockOnSuspicious` default `true`
- Trigger snapshot diteruskan ke `close_position` untuk forensic close path
- Raw PnL support fields di RPC path: reported / derived pct, balances, claimable, deposits, claimed, dan `pnl_inputs_raw`
- Telegram close message sekarang tampilkan `Triggered` vs `Settled` context
- PRD implementasi: `meridian-v2.0.1-plan.md`

### Perbaikan
- Rule 2 TP tidak lagi percaya raw `position.pnl_pct` spike tanpa peak confirmed
- TP diblok saat lonjakan `pnl_pct` vs confirmed peak melebihi threshold guard
- TP diblok saat tick RPC sudah ditandai suspicious
- `take profit` / `stop loss` final reason sekarang bisa menyimpan `triggered at X, settled at Y`
- Close notification payload menormalkan `triggerReason`, `triggerPnlPct`, dan `settledReason`

### Verifikasi
- Tambah regression tests untuk:
  - false TP spike blocked
  - pending-only spike blocked
  - legit TP tetap lolos
  - close reason trigger vs settled
- `npm test` pass penuh

---

## v2.0.0 — 1 Juli 2026

**Fokus: Comprehensive audit fix — fund-loss bugs, security hardening, dead code removal**

Audit penuh codebase (~18k baris, 42 test file). Fix bug fund-loss kritikal
(premature trailing, swallowed save, TP tidak baca suspicious flag), security
chmod 0600 + swap guard, hapus ~450 baris dead code, collapse 3rd peak
confirmation path, sync doc vs code.

### Breaking changes
- `evolveMaxVolatility` / `evolveMinFeeTvl` / `blendBuckets` dihapus (disabled since June, never called)
- Relay deploy path dihapus (`shouldUseLpAgentRelayForDeploy` always false)
- 3rd peak confirmation path (`schedulePeakConfirmation` / `scheduleTrailingDropConfirmation`) dihapus (never called)
- `BLOCKED_CONFIG_KEYS` sekarang block `lpAgentRelayEnabled` + `solMode`
- MANAGER_TOOLS sekarang include `set_position_note`

### Penambahan
- `utils/atomic-write.js` shared helper (ready for incremental adoption)
- TP rule sekarang baca `pnl_pct_suspicious` dari PnL engine (sebelumnya local heuristic)
- SL tetap fail-safe saat suspicious (doc §5.3)
- Health cron pakai `_healthBusy` flag sendiri (tidak starve management/poller)
- Non-TTY startup kick screening cycle (doc §3.6)
- `swapToken` max-amount guard (cegah drain via auto-swap)
- Tool call dengan unrepairable JSON args skip execution (tidak pass `{}`)
- `setup.js` write config dengan mode 0o600
- `cli.js start` spawn child process (tidak exit langsung)
- `cli.js config set` support nilai negatif
- `clear-cooldowns.cjs` pakai `__dirname` path
- hivemind pull merge sharedLessons by ID (tidak wipe cache saat empty response)
- pnl.js `getLatestSig` return undefined saat fetch fail (tidak serve stale cache)

### Perbaikan
- state.js: re-track reset `peak_pnl_pct` / `trailing_active` / `pending_*` (cegah stale-peak trailing TP)
- state.js: `save()` throw error (sebelumnya swallow → silent data loss)
- state.js: `STATE_FILE` pakai `__dirname` (sebelumnya relative `./state.json`)
- 12 file: hapus `fs.fsyncSync(fs.openSync(TMP,"r"))` — fd leak
- 9 store: `save()` throw (sebelumnya swallow)
- index.js: `getDeterministicCloseRule` baca `pnl_pct_suspicious` field
- index.js: hapus `TP_PCT` + `managementToolStats` dead code
- wallet.js: hapus `/^So1+$/` regex (never match SOL)
- definitions.js: sync GMGN config key names ke executor CONFIG_MAP

### Penghapusan
- ~380 baris dead code: evolveMaxVolatility, evolveMinFeeTvl, blendBuckets, nudgeAsymmetric, relay deploy path, dead vars
- `test-risk-guards.js` (tautological — test `<=` operator, bukan code)
- Hardcoded API key assertion di test-state-sync-and-poolname.js

---

## v1.4.0 — 1 Juli 2026

**Fokus: Reliability & deterministic management**

Siklus manajemen sekarang eksekusi CLOSE/CLAIM langsung tanpa LLM (mekanik).
PnL poller 3 detik dengan konfirmasi 2 tick. Opportunity poller 45 detik
(default mati). Fallback ke OpenRouter instan saat auth gagal (401/403).
Model aktif ditampilkan di Telegram saat screening cycle mulai.

### Penambahan
- Jalur manajemen deterministik — CLOSE dan CLAIM langsung lewat executor, LLM hanya untuk INSTRUCTION
- Opportunity poller 45 detik (default `enabled: false`)
- `confirmTicks=2` untuk konfirmasi peak PnL (ganti timer 15s lama)
- Fallback 401/403 langsung switch ke OpenRouter tanpa retry delay
- Nama model tampil di screening cycle Telegram live message

### Perbaikan
- `getWalletBalances is not defined` di jalur deploy `dlmm.js` — lupa import
- Double-close bookkeeping di `recordClose()` setelah sync auto-close — sekarang idempotent

---

## v1.3.0 — 12 Mei s/d 30 Juni 2026

**Fokus: GMGN screening source & RPC PnL engine**

GMGN jadi sumber screening alternatif dengan funnel 8 tahap (S1-S8).
PnL engine beralih ke RPC native (bukan API lagi). Cooldown dirombak.
Performance gate, copy trading, whale activity sempat ditambah lalu
dihapus permanen akhir Juni karena menambah kompleksitas tanpa value.

### Penambahan
- GMGN sebagai sumber screening (funnel S1 rank → S8 indicator)
- PnL engine RPC-native — tidak lagi tergantung PnL API pihak ketiga
- Smart-wallet refresh pipeline otomatis tiap 6 jam
- Cooldown redesign untuk blok re-entry token ber-outcome buruk
- Fallback model LLM konfigurabel + OpenRouter client terpisah
- Supertrend indicator filter di GMGN Stage4
- Performance gate toggle (sempat ada, lalu dihapus)

### Penghapusan permanen (29 Juni 2026)
- Performance gate — kompleksitas tinggi, value rendah
- Copy trading — tidak sesuai strategi LP
- Whale activity detection — sinyal terlalu noisy
- Emergency drawdown — overlap dengan stop loss
- Late trade guard — memblokir exit saat paling dibutuhkan

---

## v1.2.0 — 3 April s/d 20 April 2026

**Fokus: Operator UX & OKX enrichment**

Telegram kini stream progress real-time (tool start/finish).
Data OKX (bundle, sniper, suspicious) dirutekan via Agent Meridian.
Cooldown OOR closes mencegah deploy berulang di pool yang sama keluar masuk range.

### Penambahan
- Live Telegram progress streaming (tool start/finish icons)
- OKX enrichment via Agent Meridian relay
- Cooldown untuk repeated OOR closes
- LP agent relay untuk live position PnL
- Repeat deploy cost guard
- Telegram settings menu (inline keyboard)

---

## v1.1.0 — 16 Maret s/d 25 Maret 2026

**Fokus: Tooling & operator tools**

Fase ekspansi tool. Smart wallet tracker, token holders, narrative,
CLI, strategy library — semua ditambahkan di sini. self_update
memungkinkan git pull + restart langsung dari Telegram.

### Penambahan
- Morning briefing harian
- `search_pools`, `get_token_info`, `get_token_holders` tools
- Smart wallet tracker (KOL/alpha wallet)
- `self_update` — git pull + auto-restart via Telegram
- Meridian CLI (command-line interface)
- Strategy-aware position management
- Claude Code integration (agents, slash commands)

---

## v1.0.0 — 15 Maret 2026

**Rilis awal.**

Autonomous DLMM LP agent untuk Meteora pools. Siklus screening +
manajemen otomatis. Deploy, close, claim, swap tools. Notifikasi
Telegram. Pool memory + lessons system untuk learning.

### Penambahan
- Screening cycle otomatis (Meteora API source)
- Management cycle otomatis
- Deploy / close / claim / swap tools
- Telegram bot (notifications + commands)
- Pool memory (per-pool deploy history)
- Lessons system (closed-position performance → threshold evolution)
- Strategy: bid_ask dengan bins_below 35-69 berbasis volatility
