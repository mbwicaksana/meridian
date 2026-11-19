# Meridian v2.7.0 Close Path Observability PRD

## Status

- Owner: Meridian
- Target version: 2.7.0
- Current package version at drafting: 2.6.2
- Created: 2026-09-14
- Status: proposed specification; implementation and rollout not yet performed
- Release type: additive minor release
- Scope: out-of-range time accounting, close-path shape recording, dashboard presentation
- Agent trading behavior: unchanged
- Exit rules: unchanged
- Learning inputs: unchanged (see Option 2 below)
- Config migration: none
- Config value changes: none
- Persistent schema migration: none, additive fields only

Parent context: this release follows the MIZO-SOL investigation, which found a
stagnation close settling at −9.78% and required scanning 1.83 GB of snapshot
logs to establish what had actually happened. It also found that
`minutes_in_range` is wrong for the majority of the ledger.

This PRD authorizes the write-up only. Implementation approval, when given, does
not authorize changes to exit rules, config values, or the learning path.

## Versioning Decision

The target is **v2.7.0**, not v2.6.3.

- One new HTTP endpoint and new persisted settlement fields grow public
  interfaces, which the v2.3.1 versioning decision treats as MINOR rather than
  PATCH.
- No existing field is removed, renamed, or given a new meaning, so this is not
  MAJOR.
- All six package manifests, both lockfile workspace entries, the runtime version
  test, the changelog, and a rollout record must be updated together.

## Problem

### P1. Out-of-range time is wrong for most of the ledger

`tools/dlmm.js` derives out-of-range minutes at settlement from a single
timestamp:

```js
// tools/dlmm.js:4643-4646, and the same shape at :4291 and :605
let minutesOOR = 0;
if (tracked.out_of_range_since) {
  minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
}
```

`out_of_range_since` is set by `markOutOfRange` (`state.js:620`) and **cleared**
by `markInRange` (`state.js:634`) with no accumulation. A position that leaves
its range and returns before closing therefore settles with `minutesOOR = 0`.

Measured on the current ledger: **446 of 700 settlements claim 100% in-range**.
The set includes outcomes that cannot be 100% in-range by definition, such as
`PUMPED_ABOVE_RANGE` closes, which fire precisely because price left the range.

Cross-checked against the tick stream: 17 of the first 400 trades recorded zero
out-of-range minutes while their own P&L dipped to −5% or worse.

MIZO-SOL recorded `minutes_in_range: 105` of 105 minutes held. The tick stream
shows roughly 16 minutes below its lower bin.

`range_efficiency` is derived from this number in `lessons.js:388-389` and is
read at `lessons.js:617-621` to emit `AVOID` and `PREFER` lessons, which reach
the agent prompt. The inflated value biases that branch toward `PREFER`.

### P2. The shape of a close is not recorded

`peak_pnl_pct` and `lowest_pnl_pct` are persisted correctly. MIZO recorded
`-18.56` accurately. What is absent is everything about *when* and *how*:

| Question about MIZO | Answerable from the record |
|---|---|
| Peak was +0.43%, trough −18.56% | yes |
| When did the trough occur? | no, required a log scan |
| How long was it below −10%? | no |
| Did it recover before closing? | no |
| Was the fall gradual or sudden? | no |

Establishing that MIZO sat at −2.5% ten minutes before it was closed at −8.42%
required reading 632,791 ticks across 26 snapshot files. That cost is paid again
for every future investigation.

Snapshot logs are 1.9 GB and are not pruned, so this is a growing dependency on
data that exists for a different purpose.

## Goals And Non-Goals

Goals:

- Record out-of-range time accurately, as a new field, without changing any
  existing field or its consumers.
- Persist the shape of each close so the MIZO question is answerable from the
  trade record alone.
- Surface both in the dashboard where an operator already looks.
- Make the unreliability of historical range data explicit rather than silent.

Non-goals:

- Changing any exit rule. Rules 3, 4, 5, 6, stop loss, and trailing are untouched.
- Changing `minutes_out_of_range`, which is the live value rule 4 reads.
- Changing `minutes_in_range` or `range_efficiency`, which feed the learning path.
- Changing any config value, including `outOfRangeWaitMinutes` and
  `outOfRangeBinsToClose`.
- Backfilling historical records with reconstructed values.
- Introducing a new persistent store or a new collection process.

## Option 2: New Fields, Existing Consumers Untouched

The operator selected Option 2. This is the controlling constraint for the whole
release.

Two separate quantities exist and must stay separate:

| Field | Purpose | Read by | This release |
|---|---|---|---|
| `minutes_out_of_range` | close decision | rule 4, `index.js:2675` | **untouched** |
| `minutes_in_range` / `range_efficiency` | learning input | `lessons.js:388,617-621` | **untouched** |
| `out_of_range_minutes_total` | observability | dashboard only | **new** |

Writing a corrected value into `range_efficiency` would change which lessons the
agent is given, and therefore its future pool selection. That is a behavioural
change, and Option 2 declines it.

The consequence is stated plainly: **the learning path keeps receiving the
inflated value**. This release makes the true value visible and labels the old
one as unreliable; it does not repair the learning input. That remains an open
defect, recorded in Open Questions.

## Part A: Accurate Out-Of-Range Accounting

### A1. Accumulate, do not infer from one timestamp

`state.js` gains one accumulator per position, maintained by the two functions
that already own this transition:

- `markOutOfRange` records the entry instant, as today, and additionally leaves
  the accumulator unchanged.
- `markInRange` adds the elapsed excursion to `out_of_range_minutes_total`
  before clearing `out_of_range_since`.

Both already load, mutate, and save state, so no new write path is introduced.

New position fields, both defaulting to `0`:

```
out_of_range_minutes_total   accumulated completed excursions
out_of_range_excursions      count of completed excursions
```

`trackPosition` initialises both at `state.js:465` alongside
`out_of_range_since`. The redeploy branch at `state.js:404` resets both, matching
how it already resets peak and trailing state for a new range.

### A2. Settlement reads the accumulator plus any open excursion

At settlement, total out-of-range time is the accumulated completed excursions
plus the currently open one, if any. All three settlement paths compute it
identically:

- `tools/dlmm.js:605-612`, the restart reconciliation payload
- `tools/dlmm.js:4371-4379`, the relay close path
- `tools/dlmm.js:4768-4776`, the standard close path

Each gains `out_of_range_minutes_total` and `out_of_range_excursions` alongside
the existing `minutes_in_range`, which keeps its current, unchanged derivation.

### A3. Historical records are labelled, not rewritten

Existing records carry no accumulator and cannot be repaired honestly. Rather
than leave that ambiguous, `trade-history.js` records a provenance flag:

```
range_time_source: "accumulated" | "legacy_single_timestamp"
```

Records written before this release are `legacy_single_timestamp` by absence.
The dashboard renders legacy range figures with an explicit caveat rather than
presenting them as measured.

No historical file is rewritten by this release.

## Part B: Close Path Shape

### B1. What is recorded

`state.js` already sees every tick through `updatePnlAndCheckExits`
(`state.js:1773`) and `updateLowestPnlObservation` (`state.js:1745`). Those
functions gain a bounded running summary, written to existing position state:

| Field | Meaning |
|---|---|
| `peak_at_minute` | minutes from deploy to the confirmed peak |
| `trough_at_minute` | minutes from deploy to the lowest observation |
| `minutes_below_5pct` | cumulative minutes at or below −5% |
| `minutes_below_10pct` | cumulative minutes at or below −10% |
| `max_drop_5min_pp` | largest observed fall within any five-minute span |
| `recovery_from_trough_pp` | current P&L minus the trough, at close |

All six are derived from ticks the agent already processes. No new network call,
no new file, no new cadence.

### B2. Suspicious ticks are excluded

`updateLowestPnlObservation` already refuses ticks flagged
`pnl_pct_suspicious` (`state.js:1747`). The same gate applies here. During the
MIZO investigation, 18 of 1,970 ticks read −100% from a price-feed failure; none
must reach this summary.

### B3. Persisted as one block

At settlement the six fields are written under a single `path_summary` object
inside `close.settlement`, so no existing key changes shape:

```
close.settlement.path_summary = {
  schema_version: 1,
  peak_at_minute, trough_at_minute,
  minutes_below_5pct, minutes_below_10pct,
  max_drop_5min_pp, recovery_from_trough_pp,
  ticks_observed, ticks_rejected_suspicious
}
```

`ticks_observed` and `ticks_rejected_suspicious` state the evidence base, so a
summary built from thin data is visibly thin rather than silently confident.

A position closed before this release has no summary. The field is absent, and
absence is rendered as unavailable, never as zero.

## Part C: Dashboard Presentation

### C1. Trade drawer

`TradeDrawer` (`dashboard/client/src/pages.tsx:176`) gains one section, fed by
the existing `/api/trades/:position` payload, which already returns the whole
record:

- A single sentence stating the shape, for example
  "Fell to −18.6% at minute 84, recovered 8.8pp before closing."
- Minutes spent below −5% and below −10%.
- Accurate out-of-range time when `range_time_source` is `accumulated`; when it
  is legacy, the figure is shown with an explicit "not reliably measured" note.
- Absence renders as "Path summary unavailable for this trade", never as zeros.

### C2. Sparkline

One new endpoint, `GET /api/trades/:position/path`, returns a bounded P&L series
for the trade, read from the snapshot logs on demand:

- At most 200 points, downsampled evenly across the position's life.
- Suspicious ticks excluded, and the count of exclusions returned.
- Bounded by the same log-reading guards the productivity events reader already
  uses: a size ceiling, a line ceiling, and a refusal to follow symlinks.
- Returns `unavailable` with a reason when the snapshot file is absent, which is
  expected for older trades once log retention is addressed.

The client renders it as a small sparkline inside the drawer, not a full chart
page.

### C3. Live positions

`PositionsPage` gains the running out-of-range figure for open positions, so a
position currently outside its range is visible as such without opening a
drawer.

## Acceptance Criteria

| AC | Requirement |
|---|---|
| AC01 | `markInRange` accumulates the completed excursion; `markOutOfRange` starts one; neither loses time across repeated transitions |
| AC02 | A position that leaves and re-enters range three times records three excursions and the sum of their durations |
| AC03 | Settlement total equals accumulated completed excursions plus any open excursion at close |
| AC04 | All three settlement paths write identical values for the same state |
| AC05 | `minutes_out_of_range` is unchanged, and rule 4's behaviour is identical for the same inputs |
| AC06 | `minutes_in_range` and `range_efficiency` retain their current derivation, byte-identical for the same inputs |
| AC07 | `lessons.js` receives exactly the same values it receives today |
| AC08 | New records carry `range_time_source: "accumulated"`; historical records are treated as legacy by absence |
| AC09 | `path_summary` is populated from non-suspicious ticks only |
| AC10 | `path_summary` reports its own evidence base, including rejected tick count |
| AC11 | A trade with no summary renders as unavailable, never as zero |
| AC12 | Redeploy into a new range resets both accumulators, matching the existing peak reset |
| AC13 | `GET /api/trades/:position/path` is bounded in points, bytes and lines, and refuses unsafe paths |
| AC14 | The path endpoint returns a stated reason when logs are unavailable |
| AC15 | The drawer states out-of-range time as unreliable for legacy records |
| AC16 | No config key, exit rule, or threshold changes |
| AC17 | Six manifests, two lockfile entries, version test, changelog and rollout record all read 2.7.0 |
| AC18 | Full `npm test` and dashboard tests pass in the isolated sandbox against the deployed tree |

## Test Plan

New suite `test/test-oor-accounting.js`:

| Test | Covers |
|---|---|
| T01 | A single excursion accumulates its exact duration |
| T02 | Three excursions accumulate to their sum, with a count of three |
| T03 | An excursion open at close is included exactly once, not double counted |
| T04 | A position that never leaves range records zero and zero |
| T05 | Redeploy resets both accumulators |
| T06 | `minutesOutOfRange` returns its current value for the same state, unchanged |
| T07 | The three settlement paths agree for one fixed state |

New suite `test/test-close-path-summary.js`:

| Test | Covers |
|---|---|
| T08 | Peak and trough minutes match a synthetic tick sequence |
| T09 | Suspicious ticks are excluded from every field |
| T10 | `minutes_below_5pct` and `minutes_below_10pct` count only qualifying spans |
| T11 | `max_drop_5min_pp` finds the largest fall within a five-minute span |
| T12 | `recovery_from_trough_pp` is measured at close, not at the trough |
| T13 | A summary built from few ticks reports its thin evidence base |

Amended:

- `test/test-v220-current-version.js` pins 2.7.0 across all six manifests.
- Existing `lessons.js` tests must continue to pass unchanged, which is the
  mechanical proof that AC06 and AC07 hold.

Dashboard: new tests for the path endpoint covering point bounds, suspicious
exclusion, unsafe path refusal, and the unavailable state.

Browser verification: the drawer section renders with a real trade, the legacy
caveat appears for an old record, and the sparkline is reachable at 390px.

## Rollout

1. Part A in `state.js` and the three settlement paths, with its tests.
2. Part B in `state.js` and the settlement payloads, with its tests.
3. Part C server endpoint, then client rendering.
4. Version bump, changelog, rollout record.
5. Isolated sandbox run with a drift check.
6. Dashboard rebuild and restart, operator approved.
7. Agent restart is **required** for Parts A and B to take effect, because both
   run inside the agent process. This needs separate operator approval and is not
   authorized by this PRD.

## Rollback

- Parts A and B add fields and never remove or rewrite one, so reverting the code
  leaves existing records readable. New fields simply stop appearing.
- Part C is read-only; restoring the previous `dist` removes it.
- No config, trade record, `lessons.json`, or accounting entry needs reverting,
  because none is modified.

## Known Limitations

1. **The learning path keeps the inflated value.** This is the deliberate cost of
   Option 2. `range_efficiency` continues to over-report in-range time, so
   `PREFER` lessons remain over-represented. This release makes the correct value
   visible beside it; it does not fix the input.
2. **446 historical records stay wrong.** They are labelled, not repaired.
   Reconstructing them would require replaying 1.9 GB of logs and would still be
   an inference, not a measurement.
3. **Parts A and B only apply to positions opened after the agent restarts.** A
   position already open at restart has no accumulator history, so its first
   settlement after the change may under-report.
4. **The sparkline depends on snapshot logs.** Once log retention is addressed,
   older trades will return `unavailable`. The endpoint states that rather than
   fabricating a series.
5. **`path_summary` is per-position, not per-attempt.** A position closed and
   reopened in the same pool produces two independent summaries.
6. **This changes nothing about outcomes.** It is instrumentation. The MIZO loss
   would still have happened; it would simply have been legible in seconds rather
   than after a 20-minute log scan.

## Open Questions

1. Should a later release correct `range_efficiency` for the learning path? The
   evidence says the current input is wrong; the cost is a change in which
   lessons the agent sees. That is a behavioural decision, not an instrumentation
   one, and belongs in its own PRD with its own replay.
2. Snapshot logs are 1.9 GB with no pruning. Retention policy is out of scope
   here but becomes more pressing once the path endpoint depends on those files.
3. Should `path_summary` also record time spent out of range above versus below
   the range? The two are different inventory exposures, and the productivity
   work already distinguishes them.
