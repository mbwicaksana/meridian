# Meridian v2.4.0 Dashboard Evidence And Access PRD

## Status

- Owner: Meridian
- Target version: 2.4.0
- Created: 2026-09-12
- Status: approved for implementation and release verification
- Release type: additive minor release
- Scope: dashboard server read model, HTTP surface, client presentation, units,
  accessibility, and release documentation
- Agent trading behavior: unchanged
- Config migration: none
- Persistent schema migration: none
- New persistent artifacts: none

## Versioning Decision

The target is **v2.4.0**, not v2.3.8 and not v3.0.0.

- v2.3.7 is the current package and runtime release.
- This change adds two new HTTP endpoints and one new read-model accessor. It
  therefore grows a public interface rather than only correcting behavior.
- The v2.3.1 versioning decision states that a change qualifies as a patch
  because it "adds no public API, config key, persistent schema, or transaction
  authority". This release adds public API, so the inverse applies.
- `docs/CHANGELOG.md` declares SemVer. An additive, backward-compatible
  interface expansion is a MINOR release.
- No existing endpoint, response field, config key, or persistent schema is
  removed or renamed, so it is not a MAJOR release.
- The v2.1.12 operations dashboard release shipped an entire dashboard inside a
  PATCH version. That precedent is inconsistent with the stated SemVer rule and
  is not followed here.
- The implementation must update all six package manifests, the runtime version
  test, and the changelog together.

## Problem

v2.3.7 corrected the post-close LP estimator and produced the evidence an
operator needs to judge whether an estimate is trustworthy. The dashboard does
not show that evidence, and in several places presents estimates with the same
visual authority as on-chain settlement.

### P1. Every v2.3.7 field is invisible

`compactEstimate` (`dashboard/server/src/post-close-shadow.ts:81-96`) forwards
only `model_version`, `status`, `latest_horizon`,
`actual_close_settled_pnl_usd`, `actual_close_settled_pnl_pct`, `estimate`, and
`coverage`. It drops `presentation`, `basis_calibration_status`,
`basis_calibration`, `anchor_gap_ms`, `feature_grid_ms`, `backtest_passed`, and
`reasons`. The estimate detail payload carries `validation`, `backtest`,
`anchor_gap_ms`, `lp_state_anchor`, `price_path_anchor`, and `generated_at` at
the artifact root, and the client reads none of them.

A grep of `dashboard/client/src/pages.tsx` returns zero matches for
`presentation`, `basis_calibration`, `anchor_gap`, `validation`, `backtest`,
`p2_5`, and `research_only`. The single most decision-relevant fact produced by
v2.3.7, namely that only `30m` currently passes its backtest while `15m` and
`1h` are labeled `research_only`, cannot be seen anywhere in the UI.

### P2. The client still ranks retired horizons first

`pages.tsx:232` selects the headline estimate with
`["1h", "30m", "15m", "5m", "1m"]`. `5m` and `1m` became coverage-only in
v2.3.7 and can no longer return `status: "ok"`, so the list is stale. The same
stale order appears in `compactEstimate` at `post-close-shadow.ts:84`.

### P3. Estimates are styled exactly like settlements

At `pages.tsx:248` the actual settled PnL and the estimated LP delta are
rendered in the same `<strong>` element with the same `positive`/`negative`
colour semantics. An estimate whose interval spans zero is typographically
indistinguishable from an authoritative settlement.

### P4. Uncertainty is shown at the wrong altitude

The 80 percent interval appears only inside the small `LpEstimateCard`
(`pages.tsx:266-268`), and only for `estimated_delta_vs_actual_close_usd`. The
two most prominent numbers, the list column at `pages.tsx:210` and the drawer
comparison at `pages.tsx:248`, are bare point estimates.
`prediction_intervals.p10_p90.estimated_hold_pnl_usd` is present in the same
object and unused. `p2_5_p97_5` and `p2_5_p97_5_status` are never read, so the
v2.3.7 decision to withhold the 95 percent interval below effective sample size
40 is invisible.

`coverage.minimums` is dropped, so `ESS 19.9` is printed without the threshold
of 10 that makes it meaningful. `coverage.unique_mints` and
`coverage.gate_counts` are dropped, so donor concentration and the donor funnel
cannot be inspected.

### P5. Unitless quantities are rendered as percentages

`pages.tsx:253` renders `pct(Number(item.original.normalized_weight) * 100)`
under a header labelled `Weight`. A normalized kNN weight of `0.0591` is
displayed as `+5.91%`. `pages.tsx:254` applies the same treatment with a signed
`+` prefix to `continuation_rate` under `Actual continuation`.

`DetailList` (`pages.tsx:271-275`) passes scalars through bare `text()`, so
`execution_anchor.price` renders as `1.3638706793716e-5`: exponential notation,
14 significant figures, no unit. `pages.tsx:240` caps price at 10 decimals via
`number(value, 10)`, which destroys roughly four significant figures on
small-cap pools.

### P6. No trade is joined to its shadow job

`TradesPage` (`pages.tsx:140-164`) and `TradeDrawer` (`pages.tsx:166-176`)
contain no shadow reference. `/api/trades` (`app.ts:127-148`) merges only
historical extrema and tracked state. `/api/trades/:position`
(`app.ts:149-153`) returns only `{summary, record}`.
`PostCloseShadowReadModel` exposes only `list()` and `detail(id)`, and the
`safeId` regex at `post-close-shadow.ts:16` forbids resolution by position. The
join key already exists as `job.position` and `job.trade_id`.

### P7. Coverage and decision-gate aggregates have no endpoint

`computeCoverage` and `evaluateDecisionGate` in `post-close-shadow.js` are not
reachable from `app.ts`. The client hand-rolls approximations at
`pages.tsx:199-201`, including a third non-equivalent definition of
`has_valid_24h`, while the authoritative value in
`post-close-shadow/index.json` is never read because the read model scans only
`summaries`, `jobs`, `observations`, and `lp-estimator/estimates`
(`post-close-shadow.ts:32-36`). The metric note at `pages.tsx:214` reads
"Decision gate requires at least 30" while labelling a count that is not the
gated quantity.

### P8. Rows and drawers are unreachable without a mouse

`<tr className="clickable" onClick=...>` at `components.tsx:106` has no
`tabIndex`, no `role`, and no key handler. Since the drawer is the only path to
LP estimates, intervals, analogs, and the observation timeline, the entire
detail surface of this feature is unreachable by keyboard and by screen reader.

`Drawer` (`components.tsx:129-136`) is an `<aside>` with no `role="dialog"`, no
`aria-modal`, no `aria-labelledby`, no focus move on open, no focus trap, and no
focus restoration. The scrim is a full-viewport focusable button placed before
the panel in DOM order, so it is the first tab stop and focus escapes to the
page behind the overlay.

### P9. Server capability is unreachable from the UI

`/api/trades` accepts `settlementStatus`, `minPnl`, `maxPnl`, `sort`, and
`order` (`app.ts:129-140`, `read-model.ts:99-120`) with no UI control.
`DataTable` builds with `getCoreRowModel()` only (`components.tsx:104`), so the
ledger is permanently `recorded_at desc` and cannot be sorted by PnL.

The outcome dropdown hardcodes four codes while the ledger contains
`TRAILING_TP 297`, `PUMPED_ABOVE_RANGE 148`, `LOW_YIELD 125`, `UNKNOWN 62`,
`STOP_LOSS 4`, `OUT_OF_RANGE 2`, `MANUAL 1` as measured on 2026-09-12. 335 of
639 trades, roughly 52 percent, belong to codes absent from the dropdown, even
though `/api/performance` already returns the true histogram. The absolute
counts grow as the agent closes positions; the proportion is the stable fact.

The shadow status dropdown (`pages.tsx:215`) offers 4 of the 9 statuses defined
at `post-close-shadow.js:23-33`, so the one `cancelled_not_submitted` job on
disk is unfilterable. `terminal_reason` is never rendered as a labelled field
and appears only inside the raw `JsonEvidence` job dump (`pages.tsx:259`).

### P10. Silent truncation and an off-by-one date filter

The shadow page requests `limit: 200` with no offset control and discards
`total` (`pages.tsx:196`, `216`), while the server caps at 200
(`post-close-shadow.ts:50`). Past 200 jobs the page truncates silently and the
panel header misreports the count.

`from` and `to` are `<input type="date">` compared as strings against ISO
`recorded_at` (`read-model.ts:107-108`), so `to=2026-09-12` excludes all of
12 September.

### P11. Layout defects

`.shadow-table table { min-width: 1320px }` (`styles.css:235`) is never relaxed
by a media query and has no sticky first column, so on a narrow viewport the
pool identity is lost while scrolling to reach `+24h` or the estimate columns.
The legend that defines MFE, MAE, and Pending sits below the table that uses
them (`pages.tsx:216-217`). `.filters` declares six grid tracks
(`styles.css:173`) for the four controls that remain on the Trades page after
the uncommitted strategy-filter removal, leaving two empty tracks.

## Goal

Make the dashboard show the evidence that already exists, at the altitude where
the decision is made, with units that match the quantity, and reachable without
a mouse. An operator must be able to answer "can I trust this estimated hold
PnL" and "which trade produced this shadow job" without reading a JSON dump.

## Non-Goals

1. Changing any agent behavior, config value, exit rule, sizing rule, entry
   filter, or transaction authority.
2. Changing the LP estimator, its features, its horizons, its intervals, its
   model version, the backtest, or any persisted artifact schema.
3. Recomputing, re-deriving, or adjusting any financial quantity in the
   dashboard. The dashboard presents values produced by the agent.
4. Adding authentication, authorization, sessions, or CSRF protection. The
   tailnet-only posture is unchanged and remains documented as the security
   model.
5. Resolving the tmux-versus-systemd lifecycle divergence. `lifecycle.ts`
   executes tmux while the shipped unit files and READMEs declare systemd
   ownership, `systemdRuntimeStatus` at `status.ts:102` is dead relative to the
   HTTP surface, and `MERIDIAN_SYSTEMD_UNIT` is never read by `config.ts`. With
   `MERIDIAN_LIFECYCLE_ENABLED=true` a systemd-owned agent reads as not running
   to the tmux probe, which enables Start and risks a second concurrent agent on
   the same wallet. This is a safety defect, not a presentation defect, and
   requires its own PRD. It must not be bundled into this release.
6. Adding client-side test infrastructure. Server tests are extended; a client
   test harness is out of scope.
7. Adding websockets. The existing SSE and polling model is retained.
8. Writing to any agent file. The dashboard remains read-mostly, with SQLite
   under `dashboard/server/data` as its only writable path.
9. Redesigning the visual language, typography scale, or navigation.
10. Backfilling or repairing historical estimate artifacts.

## Server Policy

### Estimate pass-through

`compactEstimate` must forward, in addition to its current fields:
`presentation`, `basis_calibration_status`, `backtest_passed`, `anchor_gap_ms`,
`feature_grid_ms`, and `reasons`. Its horizon preference order must be derived
from the estimator's enabled-horizon set rather than a local literal, and must
not include coverage-only horizons.

`detail()` must continue to return the full uncompacted estimate. It must
additionally surface the artifact-root `validation`, `backtest`,
`basis_calibration`, `anchor_gap_ms`, `lp_state_anchor`, `price_path_anchor`,
`model_version`, `feature_grid_ms`, and `generated_at` in a stable place the
client can read without traversing the raw dump.

The server must not invent or default any of these fields. A missing field is
forwarded as `null` so a stale artifact is visible as stale.

### Coverage endpoint

`GET /api/post-close-shadow/coverage` must return the authoritative
`computeCoverage` result and the `evaluateDecisionGate` verdict, computed from
the same jobs and summaries the list endpoint reads, with the persisted backtest
artifact supplied as the gate's `backtest` input. It must include the per-gate
booleans, the coverage counters, `lp_decision_horizon`, and the `decision`
string. It must not accept operator-supplied candidate evidence, so the verdict
it reports is always `INSUFFICIENT_EVIDENCE` until real candidate evidence is
produced by an analysis run.

### Trade-to-shadow join

`PostCloseShadowReadModel` must gain a `byPosition(position)` accessor returning
the compacted shadow summary and estimate for a position, or `null`.

`GET /api/trades/:position/shadow` must return that record under the existing
position regex validation, with 404 when absent.

`GET /api/trades` must include a bounded `shadow` field per row, carrying at
most `shadow_job_id`, `status`, `presentation`, `latest_horizon`,
`estimated_delta_vs_actual_close_usd`, and `backtest_passed`. The field is
`null` when no shadow job exists. Row payload growth must stay bounded; no
analog evidence, observation, or interval array may appear in the list payload.

### Preserved server invariants

Recursive redaction, the `resolveInside` path jail, the 16 KiB body limit,
numeric and enum query validation, the opaque 5xx message, the SQLite read model
as a disposable projection, and the eight-route removal contract asserted at
`dashboard/server/test/app.test.ts:76-79` are unchanged.

## Client Policy

### Presentation of estimates

An estimated quantity must be visually distinguishable from an authoritative
settlement. Estimates must carry an explicit marker derived from
`presentation`, must not reuse the settlement gain/loss colour treatment at the
same weight, and must render a `research_only` estimate in a visibly withheld
state.

Every headline estimate must be accompanied by its 80 percent interval. Where
`p2_5_p97_5` is null, the reason from `p2_5_p97_5_status` must be shown rather
than an empty slot.

`ESS` must be displayed with its minimum from `coverage.minimums`.
`unique_mints` must be displayed. The donor funnel from `coverage.gate_counts`
must be reachable in the drawer.

`validation` and `backtest` must be surfaced as labelled fields, including
whether the horizon passed, the model MAE against the baseline, and the holdout
size. `anchor_gap_ms`, `lp_state_anchor`, `price_path_anchor`, `model_version`,
`feature_grid_ms`, and `generated_at` must be surfaced as labelled provenance
fields.

`terminal_reason` must be a labelled field, not only a JSON dump entry.

Coverage-only horizons must be presented with their distinct reason:
`insufficient_path_resolution` for `1m` and `5m`, and
`horizon_not_enabled_for_estimation` for `4h` and `24h`. Machine reason codes
must be humanized for display while remaining recoverable verbatim.

### Units

A unitless quantity must not be rendered with a percent sign. `normalized_weight`
must render as a decimal share or a proportional bar. `continuation_rate` must
be labelled as a rate when shown as a percentage and must not carry a signed
`+` prefix implying a return.

Prices must render with significant digits appropriate to their magnitude rather
than a fixed decimal cap or raw exponential notation. Percentage-point
quantities must be labelled distinctly from percentage returns.

### Horizon ordering

The client must derive both the horizon display list and the headline-selection
order from the server payload or a single shared constant. It must not carry a
local literal that can drift from the estimator's enabled set.

### Aggregates

The page must consume `/api/post-close-shadow/coverage` for its metrics rather
than deriving approximations from the loaded page of rows. Metric notes must
label the quantity they actually gate.

### Trades surface

The Trades page must expose an estimated-hold comparison alongside settled PnL,
sourced from the `shadow` field, and must link a trade to its shadow detail. The
`TradeDrawer` must gain an error state.

Column sorting must be available for the server-supported keys. Outcome filter
options must be derived from the performance histogram rather than hardcoded.
The shadow status filter must offer all nine statuses. The `to` date filter must
be inclusive of the selected day. The shadow page must either paginate or
disclose truncation using the `total` the server already returns.

### Accessibility

Interactive table rows must be keyboard operable with an appropriate role and
Enter and Space activation.

The drawer must be a labelled modal dialog with focus moved into it on open,
focus trapped while open, focus restored to the invoking element on close, and
the scrim ordered after the panel in the DOM. Escape must continue to close it.

Table headers must carry column scope. Header hints must be available on the
shadow and trades tables, not only on positions.

Gain and loss must not be conveyed by colour alone.

### Layout

The shadow and trades tables must keep the row identity visible while scrolling
horizontally. The legend must precede the table it explains. Filter grids must
match their control count.

### Preserved client invariants

The schema-tolerant `asRows` and `find` coercion, the Asia/Jakarta `WIB`
timestamp treatment, the SSE terminal, the existing polling intervals, the
existing route set, and the existing loading, empty, and error components are
retained.

## Duplicated Math

`extremaUsd` (`pages.tsx:44-52`) and `withPnlExtrema` (`app.ts:81-100`) both
derive USD extrema from a percentage and an initial value. This duplication must
be resolved in favour of the server, with the client consuming the derived
value. The client must not perform financial derivation.

## Implementation Scope

Modified:

1. `dashboard/server/src/post-close-shadow.ts` — estimate pass-through,
   horizon-order source, `byPosition`, detail provenance block.
2. `dashboard/server/src/read-model.ts` — inclusive `to` bound; removal of the
   client-duplicated extrema derivation gap.
3. `dashboard/server/src/app.ts` — coverage endpoint, trade shadow endpoint,
   `shadow` field on `/api/trades`, outcome histogram exposure if not already
   sufficient.
4. `dashboard/client/src/components.tsx` — keyboard-operable rows, dialog
   semantics and focus management, sortable headers, header scope, sticky
   identity column support.
5. `dashboard/client/src/pages.tsx` — evidence surfacing, presentation
   distinction, intervals at headline altitude, units, horizon ordering,
   coverage metrics, trades join and sorting and filters, legend placement,
   drawer error state.
6. `dashboard/client/src/api.ts` — formatters for significant-digit prices,
   unitless shares, percentage points, and reason humanization.
7. `dashboard/client/src/styles.css` — estimate treatment, sticky column,
   responsive relaxation, filter grid correction, non-colour gain and loss
   affordance.
8. `dashboard/server/test/app.test.ts` — coverage endpoint, trade shadow
   endpoint, `shadow` field, inclusive date bound, and the preserved removal
   contract.
9. `dashboard/server/test/post-close-shadow.test.ts` — pass-through fields,
   horizon ordering, `byPosition`.
10. `test/test-v220-current-version.js` — assert `2.4.0`.
11. All six package manifests — advance to `2.4.0`.
12. `docs/CHANGELOG.md` — `v2.4.0` entry.

Added:

13. `prds/meridian-v2.4.0-rollout-record.md`.

## Test Matrix

1. `compactEstimate` forwards `presentation`, `basis_calibration_status`,
   `backtest_passed`, `anchor_gap_ms`, `feature_grid_ms`, and `reasons`, and
   forwards `null` rather than inventing a value when a field is absent.
2. Headline horizon selection never chooses a coverage-only horizon, and is
   derived from the enabled set rather than a literal.
3. `detail()` exposes the artifact-root provenance and validation block in a
   stable location, in addition to the full uncompacted estimate.
4. `GET /api/post-close-shadow/coverage` returns the authoritative coverage
   counters, `lp_decision_horizon`, per-gate booleans, and a `decision` that
   remains `INSUFFICIENT_EVIDENCE` without candidate evidence.
5. The coverage endpoint supplies the persisted backtest artifact to the gate, so
   `backtest_passed` and `basis_calibrated` reflect the artifact on disk.
6. `byPosition` returns the compacted record for a known position and `null`
   otherwise.
7. `GET /api/trades/:position/shadow` returns the record, 404 when absent, and
   rejects a malformed position.
8. `GET /api/trades` includes a bounded `shadow` field, `null` when no job
   exists, and contains no analog, observation, or interval array.
9. The `to` date filter includes trades recorded on the selected day.
10. Redaction, the path jail, the body limit, query validation, and the
    eight-route removal contract are unchanged.
11. Row payload size for `/api/trades` remains bounded when a shadow job exists.

## Acceptance Criteria

1. Every v2.3.7 estimate field reaches the client: `presentation`,
   `basis_calibration_status`, `backtest_passed`, `anchor_gap_ms`,
   `feature_grid_ms`, `reasons`, plus artifact-root `validation`, `backtest`,
   `basis_calibration`, `lp_state_anchor`, `price_path_anchor`, `model_version`,
   and `generated_at`.
2. A `research_only` estimate is visibly withheld and never styled as an
   authoritative settlement.
3. Every headline estimate carries its 80 percent interval, and a withheld 95
   percent interval shows its status reason.
4. `ESS` is shown with its minimum, and `unique_mints` and the donor funnel are
   available.
5. `validation` and `backtest` are labelled fields, including pass state, model
   versus baseline MAE, and holdout size.
6. `anchor_gap_ms` and both anchor identities are labelled provenance fields.
7. `terminal_reason` is a labelled field.
8. Coverage-only horizons show their distinct reason, humanized for display.
9. No unitless quantity is rendered with a percent sign; prices render with
   appropriate significant digits; percentage points are labelled distinctly.
10. Horizon lists and headline ordering derive from a single source and exclude
    coverage-only horizons.
11. Page metrics come from the coverage endpoint, and every metric note labels
    the quantity it gates.
12. A trade shows an estimated-hold comparison beside its settled PnL and links
    to its shadow detail; `TradeDrawer` has an error state.
13. Column sorting works for server-supported keys; outcome options are derived
    from real data; all nine shadow statuses are filterable; the `to` filter is
    inclusive; shadow truncation is paginated or disclosed.
14. Table rows are keyboard operable; the drawer is a labelled modal with focus
    move, trap, and restore, and a correctly ordered scrim; headers carry scope;
    hints are present on shadow and trades tables; gain and loss are not
    conveyed by colour alone.
15. Row identity stays visible while scrolling wide tables; legends precede
    their tables; filter grids match their control counts.
16. No financial quantity is derived in the client.
17. Agent behavior, config values, exit rules, estimator artifacts, immutable
    trade records, and persistent schemas are unchanged.
18. The tmux-versus-systemd lifecycle divergence is untouched and remains
    recorded as an open defect.
19. Release version is `2.4.0` across all six package manifests and the runtime
    version test.
20. `npm run test:syntax`, `git diff --check`, dashboard `npm run typecheck`,
    dashboard `npm test`, and full root `npm test` pass.
21. The dashboard serves the new endpoints with one healthy process and no
    startup errors, and the agent continues running unaffected.

## Rollout

1. Land the server read-model and endpoint changes with tests.
2. Land the client presentation, units, accessibility, and layout changes.
3. Run dashboard `typecheck` and `npm test`, then root `test:syntax`,
   `git diff --check`, and full `npm test`.
4. Bump the six manifests and the runtime version test to `2.4.0`.
5. Build the client and server, restart only the dashboard process, and verify
   the new endpoints against live artifacts.
6. Confirm the running agent is untouched and still reports one healthy process.
7. Record measured evidence in the rollout record, including the observed
   `presentation` distribution and coverage verdict on live data.
8. Do not change any agent config. The lifecycle divergence remains open.

## Deliverables

- Full v2.3.7 estimate evidence surfaced through the server to the client.
- Authoritative coverage and decision-gate endpoint.
- Trade-to-shadow join across the read model, the HTTP surface, and the UI.
- Estimate presentation that is visually distinct from settlement, with
  intervals at headline altitude and explicit withholding reasons.
- Correct units for shares, rates, percentage points, and prices.
- Keyboard-operable rows and a conformant modal dialog.
- Server-backed sorting, data-derived filters, inclusive date bounds, and
  disclosed truncation.
- Row-identity retention and legend ordering on wide tables.
- Client financial derivation removed in favour of the server.
- `v2.4.0` across all manifests, a changelog entry, and a rollout record with
  measured evidence.
