# Meridian v2.6.0 Post-Close Insights PRD

## Status

- Owner: Meridian
- Target version: 2.6.0
- Current package version at drafting: 2.5.0
- Created: 2026-09-13
- Status: proposed specification; implementation and rollout not yet performed
- Release type: interface-narrowing minor release
- Scope: dashboard server read model, HTTP surface, client presentation, removal
  of the superseded v2.3.7 shadow surface, and release documentation
- Agent trading behavior: unchanged
- Config migration: none
- Config value changes: none
- Persistent schema migration: none
- New persistent artifacts: none

Parent contracts:

- `prds/meridian-v2.4.0-dashboard-evidence-and-access-prd.md`
- `prds/meridian-v2.5.0-post-close-range-productivity-prd.md`

This PRD authorizes dashboard read-surface changes only. It grants no trading
authority. Live parameter changes and service restarts require separate operator
approval.

## Versioning Decision

The target is **v2.6.0**, not v2.5.1 and not v3.0.0.

- v2.5.0 is the current package and runtime release.
- This release **removes** four HTTP endpoints and one response field, which is
  normally a MAJOR signal. It is treated as MINOR for two specific reasons:
  1. The only consumer of `/api/post-close-shadow*` and of the `shadow` field on
     `/api/trades` rows is this dashboard's own client, which is versioned and
     shipped in the same lockstep workspace. There is no external consumer.
  2. v2.5.0 already declared `post-close-lp-knn-v2` superseded for the W4
     research path and shipped `post-close-lp-productivity-v3` as its successor.
     Retiring the superseded read surface completes a migration that release
     already announced.
- The v2.3.1 versioning decision defines a patch as adding "no public API, config
  key, persistent schema, or transaction authority". This release changes public
  API, so it is not a patch.
- No config key, persistent schema, accounting contract, or transaction authority
  changes, so it is not a major release under Meridian's own stated criteria.
- The implementation must update all six package manifests, both lockfile
  workspace entries, the runtime version test, the changelog, and a rollout
  record together.

The estimator files themselves (`post-close-lp-estimator.js`,
`post-close-lp-backtest.js`, `post-close-lp-pipeline.js`,
`post-close-lp-features.js`, `post-close-shadow*.js`) and the persisted
`post-close-shadow/` sidecar are **retained on disk**. Only the dashboard read
surface is removed. This keeps the v2.3.7 artifacts auditable and keeps rollback
cheap.

## Problem

v2.5.0 shipped the research capable of answering the operator's actual question,
and shipped a dashboard page that exposes it. Three problems remain.

### P1. Two competing surfaces answer the same question differently

`/post-close-shadow` currently renders a tab switch between "Trailing shadow"
(v2.3.7, `post-close-lp-knn-v2`, trailing closes only, price-continuation
returns) and "Range productivity" (v2.5.0, `post-close-lp-productivity-v3`, all
close classes, net hold-versus-close economics).

The two disagree by construction:

| Dimension | Trailing shadow (v2.3.7) | Range productivity (v2.5.0) |
|---|---|---|
| Cohort | `TRAILING_TP` only | every close class |
| Headline number | observed pool price continuation | net hold value versus close value |
| Fee treatment | none; price path only | fees from executed swaps in owned bins |
| Cost treatment | none | claims, gas, slippage counted once |
| Verdict | none; operator infers from percentages | explicit `supports_hold` / `supports_close` / `inconclusive` |

Measured on 2026-09-13: of the five most recent trades, exactly one carried a
`shadow_job_id`. The other four were not trailing closes, so the older surface
is structurally blind to them. Presenting both invites the operator to read a
price-continuation percentage as if it were an economic verdict.

### P2. The surviving surface asks the operator to do the reasoning

The v2.5.0 productivity page is a dense evidence table. It exposes
`horizon_status`, `range.original.provenance`, `estimate_usable`, 19 distinct
withholding reasons, chart arrays, path bindings, and fingerprints. Every one of
those fields exists for a good reason and must remain auditable.

None of them answer the two questions the operator actually asks:

1. For this trade, should I have held longer?
2. Across all analyzed trades, how should I adjust `trailingTriggerPct` and the
   tiered `trailingDropPct` values?

The data to answer (1) already exists. `assessHoldVersusClose`
(`post-close-productivity-model.js:686-777`) returns exactly four verdicts at
line 765:

```js
output.verdict = delta[0] > 0 ? 'supports_hold'
  : delta[1] < 0 ? 'supports_close'
  : 'inconclusive';
```

with `insufficient_data` as the fail-closed default at line 689. The dashboard
must read and translate that field, not recompute it.

### P3. Nothing connects evidence to the tuning decision

The operator's end goal is a configuration decision. Three simulators already
exist for that purpose:

- `scripts/simulate-trailing-trigger.js`
- `scripts/simulate-tiered-trailing-drop.js`
- `scripts/report-trailing-productivity.js`

They are correct, bounded, manifest-driven, and write to isolated output roots.
No dashboard surface mentions them, so a reader who reaches a conclusion has no
declared next step, and may instead act on an eyeballed average.

## Goals And Non-Goals

Goals:

- Retire the superseded v2.3.7 dashboard surface so one question has one answer.
- Present the existing `verdict` as a plain-language conclusion per trade.
- Aggregate verdict distribution across analyzed trades, split by peak tier.
- Emit qualitative tuning signals and route the operator to the existing
  simulators for any specific number.
- Keep every v2.5.0 evidence field reachable for audit, one interaction away.
- Preserve the v2.4.0 honesty gate exactly: an estimate is usable only when
  `presentation === "presentable"` and `backtest_passed === true`.

Non-goals:

- Changing live trigger, drop, tier, floor, stop-loss, sizing, entry filters, or
  transaction authority.
- Computing recommended trigger or drop values in the dashboard.
- Executing simulators from the dashboard process.
- Relaxing, bypassing, or recomputing any model validation gate.
- Deleting `post-close-shadow/` sidecar data, the v2.3.7 estimator modules, or
  their agent-side tests.
- Adding new persistent artifacts or new collection behavior.

## Verdict Contract

The dashboard reads `verdict` from the producer and translates it. It never
derives a verdict from percentages, medians, or price paths.

| Producer value | UI label | Meaning | Colour |
|---|---|---|---|
| `supports_hold` | "Holding would likely have paid" | Net delta interval lies entirely above zero across all bounded scenarios | amber |
| `supports_close` | "Closing was right" | Net delta interval lies entirely below zero across all bounded scenarios | green |
| `inconclusive` | "Too close to call" | Interval or a sensitivity scenario spans zero | grey |
| `insufficient_data` | not shown as a verdict | Evidence incomplete or gates unmet | counted as "not yet assessable" |

Rationale for the colour choice: `supports_close` is green because the agent did
the right thing. `supports_hold` is amber, not red, because a missed gain is not
a loss and not a fault. No verdict is red; nothing here is an error state.

Every verdict carries its interval and its level. `verdict_interval_level` is
`0.8` in the current manifest, and `assessHoldVersusClose` refuses to substitute
the 80 percent band for a requested 95 percent band: line 705 pushes
`required_95_interval_unavailable_k20` instead. The UI must print the level next
to the interval and must not describe it as a confidence guarantee.

## Server Changes

### Removed

From `dashboard/server/src/`:

| Removal | Location |
|---|---|
| `GET /api/post-close-shadow` | `app.ts:175-189` |
| `GET /api/post-close-shadow/coverage` | `app.ts:190-199` |
| `GET /api/post-close-shadow/:id` | `app.ts:200-206` |
| `GET /api/trades/:position/shadow` | `app.ts:168-174` |
| `shadow` badge field on `/api/trades` rows | trade list builder |
| `post-close-shadow.ts` | whole file |
| `shadow-coverage.ts` | whole file |
| `SHADOW_HORIZONS`, `SHADOW_STATUSES`, `LP_ESTIMATION_HORIZONS`, `LP_COVERAGE_ONLY_HORIZONS`, `LP_HEADLINE_HORIZON_ORDER` imports | `app.ts:11-12` |

The `productivity` join on `/api/trades/:position` (`app.ts:163-166`) is
**retained**. That is the v2.5.0 join and remains the supported path from a trade
to its analysis.

`/api/post-close-productivity`, `/coverage`, and `/:id` are **retained
unchanged**. They are the audit surface.

### Added

One new file, `dashboard/server/src/post-close-insights.ts`, exporting
`PostCloseInsightsReadModel` with two accessors. It composes the existing
`PostCloseProductivityReadModel` rather than re-reading sidecars, so gate logic
exists in exactly one place.

#### `GET /api/insights/summary`

No parameters. Response shape:

```json
{
  "generated_at": "2026-09-13T12:00:00.000Z",
  "model_version": "post-close-lp-productivity-v3",
  "authority": "analysis_only_no_config_mutation",
  "verdict_interval_level": 0.8,
  "counts": {
    "supports_hold": 11,
    "supports_close": 28,
    "inconclusive": 3,
    "assessable": 42,
    "not_yet_assessable": 617,
    "total": 659
  },
  "not_yet_assessable_reasons": [
    { "reason": "model_manifest_unavailable", "jobs": 617 },
    { "reason": "unknown_close_time", "jobs": 604 }
  ],
  "by_peak_tier": {
    "sub5":   { "supports_hold": 2, "supports_close": 19, "inconclusive": 1, "assessable": 22 },
    "5_to_10":{ "supports_hold": 4, "supports_close": 7,  "inconclusive": 1, "assessable": 12 },
    "gte_10": { "supports_hold": 5, "supports_close": 2,  "inconclusive": 1, "assessable": 8 },
    "unknown":{ "supports_hold": 0, "supports_close": 0,  "inconclusive": 0, "assessable": 0 }
  },
  "signals": [
    {
      "kind": "hold_bias_in_tier",
      "peak_tier": "gte_10",
      "share": 0.625,
      "assessable": 8,
      "below_minimum_sample": true
    }
  ],
  "current_config": {
    "trailing_trigger_pct": 1,
    "trailing_drop_pct_by_tier": { "sub5": 0.5, "5_to_10": 2, "gte_10": 2.5 },
    "floor_semantics": "recomputed_peak_minus_drop",
    "source": "user-config.example.json"
  },
  "simulators": [
    {
      "id": "trailing_productivity",
      "npm_script": "report:trailing-productivity",
      "requires_manifest": true,
      "requires_output_root": true
    },
    { "id": "trailing_trigger", "npm_script": "report:trailing-trigger", "requires_manifest": false, "requires_output_root": false },
    { "id": "tiered_trailing_drop", "npm_script": "report:tiered-trailing-drop", "requires_manifest": false, "requires_output_root": false }
  ]
}
```

Contract requirements:

1. `assessable` counts only jobs whose selected horizon passed the full v2.5.0
   gate. `not_yet_assessable` counts everything else. The two must sum to
   `total`; a test asserts this.
2. `not_yet_assessable_reasons` is a bounded, descending-count list capped at ten
   entries, derived from the existing `reasons` arrays. Reasons may overlap across
   jobs, so counts are per-reason and must not be presented as a partition.
3. `by_peak_tier` keys are fixed: `sub5`, `5_to_10`, `gte_10`, `unknown`. A
   missing or unrecognized `peak_tier` maps to `unknown`, never to a numeric tier.
4. `signals` is emitted only from the rules in the next section, and each signal
   carries `assessable` and `below_minimum_sample` so the client can never render
   a share without its sample size.
5. `current_config` is read from `user-config.example.json`, never from the live
   `user-config.json`. The dashboard has no authority to read live secrets, and
   the example file is the shipped contract. `source` states which file was read.
6. `floor_semantics` is the literal string `recomputed_peak_minus_drop`, matching
   live `getTrailingStopFloorPct` behavior in `state.js:1704-1710`, which
   recomputes rather than ratchets and can therefore fall at a tier boundary.
7. `simulators` lists metadata only. No path, no command string with interpolated
   arguments, and never an executable invocation.

#### `GET /api/insights/trades`

Parameters, all optional, all validated:

| Parameter | Type | Default | Bounds |
|---|---|---|---|
| `limit` | integer | 20 | 1..100 |
| `offset` | integer | 0 | 0..1_000_000 |
| `verdict` | enum | none | `supports_hold`, `supports_close`, `inconclusive` |
| `peakTier` | enum | none | `sub5`, `5_to_10`, `gte_10`, `unknown` |
| `window` | enum | `30d` | `7d`, `30d`, `all` |

Out-of-range, malformed, repeated, or unknown values return `400`. This mirrors
the v2.5.0 productivity endpoint, which already rejects `limit=201`,
`horizon=2h`, and duplicated `q`.

Response item shape:

```json
{
  "id": "e70cdcbf1d2f...",
  "pair": "DOGGO-SOL",
  "closed_at": "2026-09-13T09:12:00.000Z",
  "close_class": "TRAILING_TP",
  "peak_tier": "gte_10",
  "horizon": "1h",
  "verdict": "supports_hold",
  "close_value_usd": 12.4,
  "hold_value_interval_usd": [34.1, 61.8],
  "delta_interval_usd": [21.7, 49.4],
  "verdict_interval_level": 0.8,
  "range_state": "IN_RANGE",
  "evidence_href": "/post-close-shadow?view=productivity&id=e70cdcbf1d2f..."
}
```

Contract requirements:

1. Only jobs with `verdict !== "insufficient_data"` appear. A job that fails any
   gate is absent from this list and is visible only in the summary counts and on
   the audit page.
2. No point estimate is emitted for hold value or delta. Both are intervals. The
   client may render a midpoint for scanning only if the interval is printed
   beside it.
3. No chart array, observation array, path binding, fingerprint, analog evidence,
   or raw job dump appears. Total payload for `limit=100` must stay under 64KB; a
   test asserts the absence of `chart`, `observations`, and `analog_evidence`.
4. `window` filters on `closed_at`, inclusive of the whole starting day, matching
   the v2.4.0 inclusive-day fix for the trades `to` filter.
5. `evidence_href` points at the retained v2.5.0 productivity detail. It is the
   only navigation contract between the two pages.
6. Redaction runs on the payload exactly as it does for the productivity
   endpoints. A test asserts no `apiKey`-shaped or credential-shaped key survives.

### Signal Rules

Signals are qualitative and rule-based. The dashboard emits no recommended number.

| Signal `kind` | Condition | Client sentence |
|---|---|---|
| `insufficient_sample` | `assessable < 20` overall | "Not enough assessed trades yet to read a pattern." |
| `close_timing_looks_right` | `supports_close / assessable >= 0.6` and `assessable >= 20` | "Most closes look correctly timed." |
| `hold_bias_overall` | `supports_hold / assessable >= 0.3` and `assessable >= 20` | "A meaningful share of closes may have been early." |
| `hold_bias_in_tier` | for a tier: `supports_hold / assessable >= 0.4` and tier `assessable >= 10` | "Closes in the {tier} band lean toward having been early." |
| `mostly_inconclusive` | `inconclusive / assessable >= 0.5` and `assessable >= 20` | "Most comparisons are too close to call." |

Rules:

- Thresholds are declared constants in `post-close-insights.ts`, not literals
  scattered in the client.
- `insufficient_sample` suppresses every other signal. Below 20 assessed trades
  the page states that plainly and shows nothing else in the guidance section.
- `hold_bias_in_tier` requires 10 assessable trades **in that tier**. Below that
  the signal is withheld entirely rather than emitted with a caveat.
- No signal names a candidate trigger or drop value. No signal says "increase" or
  "decrease". The wording describes the observation and stops.
- The tier label rendered to the operator is the human band, for example
  "10% and above", not the key `gte_10`.

## Client Changes

### Removed

From `dashboard/client/src/`:

| Removal | Location |
|---|---|
| `PostCloseShadowPage`, `ShadowLedgerView`, `PostCloseShadowDrawer` | `pages.tsx:249-428` |
| `TradeShadowCell` | `pages.tsx:177-184` |
| `ShadowReturn`, `shadowReturn`, `trustedShadow` | `pages.tsx:236-241, 430-432` |
| `shadow` column and its header hint on the trades table | `pages.tsx:161, 168` |
| "Post-close shadow" block in the trade drawer | `pages.tsx:210-217` |
| Nav item "Post-close shadow" | `components.tsx:19` |
| Route `/post-close-shadow` | `router.tsx:12` |
| `.shadow-*`, `.horizon-strip`, `.post-close-views` rules that lose all callers | `styles.css` |

`EvidenceBadge` (`components.tsx:114-119`) is **retained unchanged**. It is the
`presentable` / `research_only` / `unverified` distinction and is still correct.

### Added

| Addition | Location |
|---|---|
| `Insights.tsx` | new file |
| Route `/insights` | `router.tsx` |
| Nav item "Insights", hint "Should positions have been held longer" | `components.tsx` |
| `VerdictBadge` component | `components.tsx` |
| `.insights-*` rules | `styles.css` |

### Moved

The v2.5.0 `ProductivityView` moves from a tab on `/post-close-shadow` to a
standalone route `/productivity`, labelled "Evidence" in the nav with hint
"Full post-close evidence and quality". Its content is unchanged. It remains the
audit surface and the target of every `evidence_href`.

Because the `?view=productivity` query parameter disappears with the tab switch,
`post-close-productivity.ts:279` and `:291` must emit `/productivity?id=...`
instead of `/post-close-shadow?view=productivity&id=...`. This is the only server
change outside the new file and the removals.

## Page Specification

Route `/insights`. Header: eyebrow "After every close", title "Insights", intro
"Whether holding longer would have paid, and what that suggests about trailing
settings."

Three sections, in this order, single column, no tabs.

### Section 1 — Outcome summary

A panel with four metrics and one caveat line.

```
┌──────────────────────────────────────────────────────────┐
│  42 of 659 closes assessed                               │
│                                                          │
│   Closing was right          28        67%               │
│   Holding would have paid    11        26%               │
│   Too close to call           3         7%               │
│                                                          │
│  617 closes are not yet assessable.                      │
│  Top reason: model manifest unavailable (617)   [why ▾]  │
└──────────────────────────────────────────────────────────┘
```

Requirements:

- The denominator `assessable` is printed beside every share. A percentage never
  appears alone.
- The three verdict rows use `VerdictBadge` colours from the verdict contract.
- `[why]` expands `not_yet_assessable_reasons` as a plain list with counts. It is
  collapsed by default and must state that reasons overlap and do not sum to the
  total.
- When `assessable === 0` the section renders an empty state: "No closes have
  been assessed yet." and Sections 2 and 3 render their own empty states rather
  than disappearing.

### Section 2 — Tuning guidance

A panel containing the signal sentences, a tier breakdown table, the live
configuration, and the simulator block.

```
┌──────────────────────────────────────────────────────────┐
│  What this suggests                                      │
│                                                          │
│  • Most closes look correctly timed.                     │
│  • Closes in the 10% and above band lean toward          │
│    having been early.  (5 of 8 assessed)                 │
│                                                          │
│  By peak tier                                            │
│  ┌────────────────┬──────┬──────┬──────┬──────────┐      │
│  │ Peak band      │ Right│ Early│ Close│ Assessed │      │
│  ├────────────────┼──────┼──────┼──────┼──────────┤      │
│  │ Under 5%       │  19  │   2  │   1  │    22    │      │
│  │ 5% to 10%      │   7  │   4  │   1  │    12    │      │
│  │ 10% and above  │   2  │   5  │   1  │     8    │      │
│  └────────────────┴──────┴──────┴──────┴──────────┘      │
│                                                          │
│  Live trailing configuration                             │
│  Trigger 1%  ·  Drop 0.5pp / 2pp / 2.5pp by band         │
│  Floor is recomputed as peak minus drop, so it can        │
│  fall when a position crosses a band boundary.            │
│                                                          │
│  ── Next step ──────────────────────────────────────     │
│  This page does not recommend values. To test a           │
│  specific trigger or drop, run a simulator:               │
│                                                          │
│  npm run report:trailing-trigger                          │
│  npm run report:tiered-trailing-drop                      │
│  npm run report:trailing-productivity                     │
│    (requires --manifest and --output-root)                │
│                                                          │
│  Each writes a JSON report you review yourself.           │
│  Nothing here changes live settings.                      │
└──────────────────────────────────────────────────────────┘
```

Requirements:

- Every signal sentence that carries a share also carries its sample, rendered as
  "(5 of 8 assessed)".
- The tier table column headers are "Right", "Early", "Close" as short forms of
  the three verdicts, with `scope="col"` and a screen-reader hint giving the full
  label.
- The floor sentence is mandatory. The recompute behavior is counter-intuitive and
  directly relevant to any drop-tuning decision.
- The simulator block prints copyable script names as static text. It contains no
  button that executes anything, no interpolated path, and no manifest content.
  `requires_manifest` renders as the parenthetical note shown above.
- When `insufficient_sample` fires, the signal list is replaced by the single
  sentence "Not enough assessed trades yet to read a pattern." and the tier table
  is still shown, because raw counts remain honest at any sample size.

### Section 3 — Per-trade cards

A filter row, then structured cards, then pagination.

Filters: verdict (all / right / early / close), peak band (all / three bands),
window. Window options are `7d`, `30d`, `all`, defaulting to **`30d`**.

The 30-day default is chosen deliberately: `collection_start_at` is
2026-09-13T03:31:40Z, so prospective evidence is currently days old, and a
30-day window shows everything available today while remaining stable as history
accumulates. `7d` becomes the useful recency view once the corpus is larger.
`all` is always available and never truncates silently.

Card shape:

```
┌──────────────────────────────────────────────────────────┐
│  DOGGO-SOL                          Trailing · 2h ago    │
│  ● Holding would likely have paid                        │
│                                                          │
│  Closed at            $12.40                             │
│  Holding to +1h       $34.10 – $61.80                    │
│  Difference           +$21.70 – +$49.40   (80% interval) │
│                                                          │
│  Range at +1h: in range                                  │
│  [ Open full evidence → ]                                │
└──────────────────────────────────────────────────────────┘
```

Requirements:

- Cards are `structured`, not free prose: fixed label-value rows in a definition
  list, so a reader compares the same row position across cards.
- Interval rows print both bounds and the level. A single number is never shown
  for hold value or difference.
- "Closed at" is the authoritative settlement value and must not carry estimate
  styling. The other two rows are estimates and carry the estimate treatment
  established in v2.4.0.
- Card header shows close class in short form and a relative timestamp with the
  absolute ISO value in a `title` attribute.
- "Open full evidence" navigates to `evidence_href`. It is a link, keyboard
  reachable, with a discernible name that includes the pair.
- Cards are not clickable as a whole. The only action is the explicit link, which
  removes the v2.4.0 problem where a whole row was the only path to evidence.
- Empty state when filters match nothing: "No assessed closes match these
  filters." with a control to reset filters.

## Accessibility And Units

Carried forward from v2.4.0 and mandatory here:

- Verdict is conveyed by badge text, not colour alone. Each badge includes a
  glyph and a text label.
- The tier table uses `scope="col"` headers and a `<caption>`.
- Interval bounds are read as separate values, not a single string with an en
  dash only; the accessible text says "from X to Y".
- Percentage-point values are labelled `pp`. Percentages are labelled `%`. USD
  values carry the currency symbol. Durations render at human scale.
- Focus is visible on every control, the filter row is keyboard operable, and the
  `[why]` disclosure is a real `<details>` or an `aria-expanded` button.
- The page is verified at desktop width and at 390px. Cards stack, the tier table
  scrolls horizontally within its container rather than overflowing the viewport,
  and no content is clipped.

## Test Plan

### Removed tests

- `dashboard/server/test/post-close-shadow.test.ts` — deleted with the module.
- Shadow assertions inside `dashboard/server/test/app.test.ts` — the endpoints no
  longer exist. Replaced by explicit `404` assertions proving removal.

### New file `dashboard/server/test/post-close-insights.test.ts`

| Group | Assertions |
|---|---|
| T01 Counts partition | `supports_hold + supports_close + inconclusive === assessable`; `assessable + not_yet_assessable === total`; a fixture with zero assessable returns all-zero counts and does not divide by zero |
| T02 Gate preserved | A job with `presentation: "research_only"` is `not_yet_assessable`; a job with `backtest_passed: false` is `not_yet_assessable`; a job with a tampered prediction fingerprint is `not_yet_assessable`; only the fully gated fixture is `assessable` |
| T03 Verdict passthrough | Each of the four producer verdicts maps to its declared label; an unknown verdict string is treated as `insufficient_data`, never rendered as a conclusion |
| T04 Tier bucketing | `peak_tier` values `sub5`, `5_to_10`, `gte_10` bucket exactly; `null`, `""`, `"mid"`, and an unexpected string all bucket to `unknown` and never to a numeric band |
| T05 Signal rules | Each rule fires only at its threshold; `insufficient_sample` suppresses all others; `hold_bias_in_tier` is withheld below 10 tier-assessable; no signal payload contains a trigger or drop number |
| T06 Config source | `current_config` is read from `user-config.example.json`; the live `user-config.json` is never opened; `floor_semantics` is `recomputed_peak_minus_drop` |
| T07 Trade list gating | `insufficient_data` jobs are absent; a filter for each verdict returns the right subset; `window` bounds are inclusive of the start day |
| T08 Payload bounds | `limit=100` payload contains no `chart`, `observations`, `analog_evidence`, or fingerprint fields and stays under 64KB |
| T09 Guardrails | `limit=0`, `limit=101`, `offset=-1`, `offset=1.5`, `verdict=bogus`, `peakTier=bogus`, `window=1y`, and repeated parameters each return 400 |
| T10 Redaction | A fixture carrying `apiKey` and a URL with an embedded token yields neither in either endpoint response |
| T11 Interval integrity | `delta_interval_usd` and `hold_value_interval_usd` are two-element ordered arrays; `verdict_interval_level` is `0.8`; a stored 95 percent request does not silently reuse the 80 percent band |
| T12 Navigation contract | `evidence_href` resolves to `/productivity?id=<id>` and the id round-trips through URL encoding |

### Amended tests

- `dashboard/server/test/app.test.ts` — assert the four removed routes return
  `404`, assert `/api/trades` rows carry no `shadow` key, assert the two new
  routes are registered, and assert `/api/post-close-productivity*` still works.
- `dashboard/server/test/post-close-productivity.test.ts` — update the two
  `href` assertions to `/productivity?id=`.
- `test/test-v220-current-version.js` — pin all six manifests and both lockfile
  workspace entries to `2.6.0`.

### Browser verification

Not satisfiable by source inspection. Required at desktop and 390px:

1. All three sections render with live data.
2. Verdict badges are distinguishable without colour.
3. The tier table is reachable and readable at 390px.
4. `[why]` expands and collapses by keyboard.
5. "Open full evidence" reaches the productivity page for the same job id.
6. The nav no longer offers "Post-close shadow" and `/post-close-shadow` does not
   resolve.

## Acceptance Criteria

| AC | Requirement | Evidence |
|---|---|---|
| AC01 | The four v2.3.7 shadow endpoints return 404 and no client route or nav item reaches them | app tests, browser check 6 |
| AC02 | `post-close-shadow.ts` and `shadow-coverage.ts` are removed; the `post-close-shadow/` sidecar, agent estimator modules, and their agent tests remain on disk untouched | file listing, agent suite still green |
| AC03 | `/api/trades` rows carry no `shadow` key, and the `productivity` join on `/api/trades/:position` still resolves | app tests |
| AC04 | Verdict labels are a pure translation of the producer `verdict`; the dashboard computes no verdict | T03 |
| AC05 | The v2.4.0 honesty gate is unchanged: only `presentation === "presentable"` with `backtest_passed === true` becomes assessable | T02 |
| AC06 | Counts partition exactly and never divide by zero | T01 |
| AC07 | Tier bucketing is total; unknown values never become a numeric band | T04 |
| AC08 | Every rendered share is accompanied by its denominator | T05, browser check 1 |
| AC09 | No signal, field, or string in either endpoint proposes a trigger or drop value | T05 |
| AC10 | `current_config` derives from `user-config.example.json`; live config is never read | T06 |
| AC11 | `floor_semantics` states the recompute behavior and the UI prints the tier-boundary caveat | T06, browser check 1 |
| AC12 | Simulator guidance is static metadata; the dashboard executes nothing | T05, code review |
| AC13 | Hold value and difference are always intervals with a stated level | T11, browser check 1 |
| AC14 | Insufficient samples suppress guidance instead of producing weak advice | T05 |
| AC15 | List payloads exclude charts, observations, analog evidence, and fingerprints, and stay bounded | T08 |
| AC16 | Every query guardrail rejects with 400 | T09 |
| AC17 | Redaction holds on both new endpoints | T10 |
| AC18 | `evidence_href` reaches the retained productivity detail for the same job | T12, browser check 5 |
| AC19 | Cards are structured label-value rows, not prose, with one explicit link as the only action | browser checks 1 and 5 |
| AC20 | Verdict is not conveyed by colour alone, and the page works at 390px by keyboard | browser checks 2, 3, 4 |
| AC21 | All six manifests, both lockfile workspace entries, the version test, changelog, and rollout record read 2.6.0 | version test |
| AC22 | Full `npm test` and dashboard tests pass in the isolated sandbox against the deployed tree | recorded harness run |

## Rollout

1. Implement the server read model and its tests first; keep the old surface live
   so nothing is broken mid-change.
2. Remove the server shadow surface and amend `app.test.ts`.
3. Add the client page, route, and nav; move `ProductivityView` to `/productivity`
   and update the two `href` emitters.
4. Remove the client shadow surface and dead CSS.
5. Bump the six manifests and both lockfile workspace entries; update the version
   test, changelog, and write `prds/meridian-v2.6.0-rollout-record.md`.
6. Run `npm test` and the dashboard suite inside the isolated sandbox
   (`/tmp/opencode/meridian-safe-harness.mjs`) and record the run id, source
   fingerprint, and counts. Re-hash the tree against the snapshot to prove zero
   drift.
7. Typecheck and build both workspaces. Back up the current
   `dashboard/{server,client}/dist` before overwriting.
8. Perform the six browser checks and record the outcome.
9. Restart the dashboard only. **Operator approval is required**, and the agent is
   not restarted by this release.

## Rollback

- Restore the backed-up `dist` trees and restart the dashboard. The removed
  endpoints return with them, because nothing about the persisted data changed.
- No config, trade record, `lessons.json`, accounting entry, or sidecar needs
  reverting; none is written by this release.
- `post-close-shadow/` data and the v2.3.7 estimator artifacts remain valid and
  readable throughout, so a decision to reinstate the old surface stays available
  without recomputation.

## Known Limitations

Stated plainly because they determine how much weight the page can carry today.

1. **The page will show almost nothing on first deploy.** Measured on 2026-09-13,
   all 659 productivity jobs report `verdict: insufficient_data`. The blocking
   reasons are real: no source manifest is wired into the scheduled collector, so
   monetary activity stays `source_units_unverified`; and 656 of 659 jobs have
   only a bracketed close time. `assessable` will be `0` and the page will
   correctly say so.
2. **Usable output depends on an operator decision this release does not make.**
   Wiring a source manifest into the worker is Known Limitation 1 of v2.5.0 and
   remains outside scope here.
3. **No v3 backtest exists yet.** `final_backtest_not_passed` currently appears in
   every gate reason list. Until a v3 backtest passes for at least one horizon,
   `assessable` cannot rise above zero regardless of collection progress. For
   reference, the retained v2 backtest passed only `30m`.
4. **Signals are descriptive, not causal.** A `hold_bias_in_tier` signal means the
   assessed sample leaned one way. It is not evidence that changing the drop for
   that tier would have improved the portfolio, because closing earlier also frees
   capital that was redeployed elsewhere. Opportunity cost is recorded as
   `opportunity_cost_usd: null` by the producer and is not modelled.
5. **Peak tier is the tier recorded at close, not a per-observation path.** A
   position that briefly crossed into a higher band and fell back is bucketed by
   its recorded tier only.
6. **Removing the shadow surface removes the only view of price continuation.**
   MFE, MAE, and per-horizon return percentages will no longer be visible
   anywhere in the UI. That is intentional: they were being read as economic
   outcomes. The underlying data remains in `post-close-shadow/` for anyone who
   needs it.
7. **The 30-day default will eventually hide history.** Once the corpus spans
   months, an operator who forgets to switch to `all` sees a partial picture. The
   active window is therefore printed in the section header, not only inside the
   filter control.

## Open Questions

1. Should `/insights` become the dashboard's default landing route once
   `assessable` is reliably non-zero? Deferred; the overview page remains default
   in this release.
2. Should the tier table expose median delta per tier in addition to counts? It
   would help but requires deciding whether a median of intervals is honest.
   Deferred rather than guessed.
3. Should `insufficient_data` jobs be listed on `/insights` behind an explicit
   "show unassessed" toggle, or stay only on `/productivity`? This release keeps
   them off `/insights` entirely.
4. Once a v3 backtest passes for some horizons and not others, should the page
   select the best passing horizon per job or pin a single horizon across all
   jobs? The producer already prefers `1h`, then `30m`, then `15m`; this release
   inherits that order without re-deciding it.
