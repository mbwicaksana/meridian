# Meridian v2.7.0 Rollout Record

## Release

- Version: `2.7.0`
- Release type: additive feature (MINOR)
- Date: 2026-09-14
- PRD: `prds/meridian-v2.7.0-close-path-observability-prd.md`
- Trigger: a dashboard reader could not tell how long a position had actually
  spent out of range, nor what shape its P&L took between deploy and close.
- Agent trading behavior: unchanged
- Exit rules: unchanged
- Config migration: none
- Config value changes: none
- Existing persisted fields: unchanged, none rewritten
- New persisted fields: 5 on the settlement object, plus a `path_summary` object
- New HTTP endpoints: 1 (`GET /api/trades/:position/path`)

MINOR rather than PATCH: a new endpoint and new persisted fields grow the public
interface. MINOR rather than MAJOR: nothing existing changed meaning, and every
reader that ignores unknown keys is unaffected.

## Problem

### Defect A: completed excursions were erased

`markInRange` (`state.js:763`) cleared `out_of_range_since` without first
accumulating the excursion that had just ended. Each return to range therefore
destroyed its own duration.

The consequence is not subtle. A position that left range three times and
happened to be in range at the moment of close persisted **zero** minutes out of
range. Only an excursion still open at close was ever visible.

Measured against the current ledger: **446 of 700 records claim 100% in-range
efficiency**. That is an artifact of the lost accumulation, not a property of
the pools.

### Gap B: a close recorded its endpoint, not its journey

A closed record carried `peak_pnl_pct` and `lowest_pnl_pct` but not when either
occurred, how long the position sat underwater, how fast it fell, or whether it
recovered. Establishing that for a single close meant replaying snapshot logs by
hand.

## Design Decision: additive, not corrective

Two live consumers read the existing range numbers to make decisions:

| Consumer | Reads | Location |
|---|---|---|
| Exit rule 4 | `minutes_out_of_range` | `index.js:2675` |
| Learning engine | `minutes_in_range`, `range_efficiency` | `lessons.js:388,617-621` |

Correcting those values in place would have changed live exit timing and
simultaneously re-based every evolved threshold on a different history. Two
behavioural changes, entangled, with no way to attribute a later outcome to
either.

The chosen option publishes the correct total as a **new** field and leaves the
old ones byte-identical. The cost is stated plainly in Known Limitations: the
learning path keeps reading the wrong numbers.

`test/test-oor-accounting.js` T09 is a mechanical proof of this contract, not a
comment: it asserts the learning path's inputs are unchanged.

## Implemented Changes

### A. Accurate out-of-range accounting (`state.js`, `tools/dlmm.js`)

`markInRange` now folds the elapsed excursion into a running total before
clearing the timestamp. Three fields are added:

| Field | Meaning |
|---|---|
| `out_of_range_minutes_total` | every excursion summed, including one still open at close |
| `out_of_range_excursions` | how many times the position left range |
| `range_time_source` | `accumulated` or `legacy_single_timestamp` |

`range_time_source` exists so a reader can distinguish an accurate zero from an
unknown one — a distinction the old field never permitted.

`totalMinutesOutOfRange()` and `summariseOutOfRange()` are exported from
`state.js`. `outOfRangeObservability()` (`tools/dlmm.js:252`) attaches the result
at all three settlement paths — `dlmm.js:640`, `4409`, `4808` — so a normal
close, a reconciled close and a crash-recovery close persist the same shape.

Initialisation happens in `trackPosition` (`state.js:586`); the redeploy branch
resets the accumulator (`state.js:522`).

### B. The path summary (`state.js`)

`observePathSample()` (`state.js:142`) folds one observation into a running
summary and is called once per management tick from `updatePnlAndCheckExits`
(`state.js:1956`). `buildPathSummary()` (`state.js:199`) emits the persisted
shape at close, `schema_version: 1`:

`peak_at_minute`, `trough_at_minute`, `minutes_below_5pct`,
`minutes_below_10pct`, `max_drop_5min_pp`, `recovery_from_trough_pp`,
`ticks_observed`, `ticks_rejected_suspicious`.

Four properties are deliberate:

1. **Recovery is measured at close, not at the trough.** A position that never
   came back reports zero rather than a flattering interpolation.
2. **An interval belongs to the earlier reading.** The position held that value
   until the next reading arrived. The first implementation credited each
   interval to the *current* tick, misdating every span by one observation.
   `test/test-close-path-summary.js` caught it before release; this is the one
   real defect the suite found in its own subject.
3. **A restart gap is not evidence.** An hour between readings is clamped to ten
   minutes rather than counted in full.
4. **Suspicious ticks are counted but never measured.** A feed failure reads as
   a total loss and would otherwise dominate every field, so it is disclosed
   through `ticks_rejected_suspicious` and excluded from the numbers. This
   matches the existing refusal in `updateLowestPnlObservation`
   (`state.js:1914`). The sample ring is bounded to 200 entries.

An unobserved position yields `null`, not a zero-filled object. A thin summary
discloses its own evidence base through `ticks_observed`.

### C. Persistence and read model (`trade-history.js`)

The settlement object stores all five new fields plus `path_summary`. Five are
carried into `trade-history/index.json` for list views: `minutes_held`,
`out_of_range_minutes_total`, `range_time_source`, `path_trough_at_minute`,
`path_recovery_from_trough_pp`.

Every field defaults to `null`, except `range_time_source`, which defaults to
`legacy_single_timestamp`. No existing record was read or rewritten.

### D. Dashboard (`dashboard/server`, `dashboard/client`)

`dashboard/server/src/trade-path.ts` adds `readTradePath`, bounded on every
axis: 200 points, 64MB total, 256KB per line, a span of at most 36 hours. It
refuses a symlink through `O_NOFOLLOW` plus an `nlink !== 1` check
(`trade-path.ts:51-53`), so a crafted path cannot be used to read an arbitrary
file.

`GET /api/trades/:position/path` is registered at `app.ts:157`.

`dashboard/client/src/ClosePath.tsx` adds `ClosePathSection`, `PathSparkline`
and `LiveRangeBadge`. The section is mounted in the trade drawer
(`pages.tsx:196`); the badge is mounted in the positions table's State column
(`pages.tsx:98`), so a position currently outside its bins reads as such without
being opened.

## Measured Evidence

Sandbox run (`/tmp/opencode/meridian-safe-harness.mjs`): unshared namespaces, no
network, no access to the real `.env`, live config, wallet backup, logs, or
process environment. The isolation probe asserts all of this before any test
runs.

- Source fingerprint: `97c0cc36c52fa57a8705253173d35adaeda86fe103d80b81bba81e685827c806`
- Run: `/tmp/opencode/meridian-safe-harness-28Bde1`
- Status: **PASS**, 5 of 5 commands
- `npm test`: **442 tests, 442 pass, 0 fail**
- Dashboard: **49 tests, 49 pass, 0 fail**
- Drift check: **276 files** re-hashed against the working tree, **0 differences**,
  0 missing

### `test/test-oor-accounting.js` — 9 tests

| Test | Covers |
|---|---|
| T01 | a single completed excursion accumulates its duration |
| T02 | three excursions accumulate to their sum with a count of three |
| T03 | an excursion still open at close is counted exactly once |
| T04 | a position that never leaves range records zero |
| T05 | `markInRange` on an in-range position is a no-op |
| T06 | `minutesOutOfRange` keeps its original meaning |
| T07 | a legacy position without the accumulator is summarised safely |
| T08 | the settlement helper labels legacy and accumulated records |
| T09 | **the learning path is untouched** |

### `test/test-close-path-summary.js` — 10 tests

| Test | Covers |
|---|---|
| T10 | peak and trough minutes match the observed path |
| T11 | a suspicious tick is counted but never measured |
| T12 | minutes below a threshold count only qualifying spans |
| T13 | a gap in observation does not inflate a span |
| T14 | the largest five-minute fall is found |
| T15 | recovery is measured at close, not at the trough |
| T16 | an unobserved position has no summary at all |
| T17 | a thin summary discloses its own evidence base |
| T18 | the sample ring stays bounded |
| T19 | the summary reaches all three settlement paths |

`dashboard/server/test/trade-path.test.ts` adds 7 tests covering the bounds and
the symlink refusal.

## Why no exit rule was changed

The investigation preceding this release replayed **680 trades across 632,791
ticks** (`/tmp/opencode/stagnation-window-replay.json`) against more than thirty
candidate exit filters. Every variant lost money:

| Filter family | Result |
|---|---|
| Sharp-drop exits | −$85 to −$560 |
| Rebound exits | −$134 to −$367 |
| Tighter stop-loss | −$133 to −$242 |
| Best stagnation window | +$23 (noise) |

The cause is measurable: **94% of dips recover**, by an average of 6.2
percentage points. A DLMM drawdown is usually impermanent, so cutting on price
action converts a temporary divergence into a realized loss.

The conclusion was to change no exit rule and ship the measurement instead. That
is what this release is.

## Deployment Status

**Not yet deployed. Nothing has been restarted.**

| Component | Status |
|---|---|
| Agent (parts A, B) | **not active** — requires an agent restart |
| Dashboard server (part C) | **not active** — requires a rebuild and restart |
| Dashboard client (part C) | **not built** — `dist/` predates `ClosePath.tsx` |
| Persisted records | untouched; no new record carries the new fields yet |

Observed at the time of writing:

- The agent process is **not running**. PID 92321, recorded earlier in this
  work, no longer exists and the `meridian` tmux session is gone. `state.json`
  last changed `17:29:40Z`; all 184 entries carry `out_of_range_minutes_total:
  undefined` and `path_ticks_observed: undefined`, confirming no tick has been
  observed under this release.
- The dashboard server is running as PID 227936 from `/home/bayu/meridian`,
  listening on `100.106.76.108:3101`, uptime ~9h22m. It is serving the **old**
  build: `dashboard/client/dist/index.html` is dated `09:41`, while
  `ClosePath.tsx` is dated `17:20`.

Restarting the agent is a separate operator decision and has not been requested
in this session. Browser verification of part C has not been performed, because
the built asset does not yet contain it.

## Rollback

- **Code**: parts A, B, C and D are independent and individually revertible. The
  working-tree changes are confined to `state.js`, `tools/dlmm.js`,
  `trade-history.js`, `dashboard/server/src/{trade-path.ts,app.ts}`,
  `dashboard/client/src/{ClosePath.tsx,pages.tsx,styles.css}` plus the two new
  agent test files and the version manifests.
- **Records**: nothing to roll back. No existing record was modified. Records
  written after a restart would carry additive keys that any reader ignoring
  unknown keys will not notice.
- **Endpoint**: `GET /api/trades/:position/path` is read-only and additive;
  removing the route is sufficient.

## Known Limitations

1. **The learning path still reads the wrong numbers.** `minutes_in_range`,
   `range_efficiency` and exit rule 4 continue to use the old single-timestamp
   values. The 446 records claiming 100% in-range efficiency still inform
   evolved thresholds. This was chosen deliberately over correcting them in
   place; see Design Decision. It remains open.
2. **Accurate accounting only begins at restart.** Nothing was backfilled.
   `range_time_source` marks every pre-release record `legacy_single_timestamp`;
   historical excursion durations are unrecoverable because the durations were
   never written, not merely mislabelled.
3. **Part C is invisible until the client is rebuilt.** The server route exists
   in source but is not in the running process, and the served bundle predates
   the UI.
4. **`test/test-lessons-pending-accounting.js` is flaky under concurrency.**
   It spawns eight workers against the ledger lock (line 134-141) and fails
   roughly **1 run in 8** with `Ledger lock reclamation in progress` or an
   `ENOENT` on the lock directory. Evidence that this is unrelated to v2.7.0:
   the test file is unmodified, it imports nothing this release touches, and the
   lock implementation (`lessons.js:123-154`) is committed and unchanged since
   `7995ef3` on 2026-07-29 (v2.1.6). Diagnosed, not fixed.
5. **The path summary depends on tick cadence.** `max_drop_5min_pp` and the
   `minutes_below_*` fields are only as fine-grained as the management interval.
   A ten-minute cadence cannot resolve a two-minute crash.

## Not Done

- **No exit rule was changed.** This is the finding, not an omission; see above.
- **No backfill.** Deliberate — the data does not exist to backfill from.
- **The learning path was not migrated** to the accurate fields. This is the
  main open question the PRD leaves behind, and it should be decided explicitly
  rather than drifting.
- **The Android app was not updated.** It stays at `2.6.2`, versionCode 6. The
  new fields are not surfaced there.
- **Browser verification of part C** has not been run, pending a build and an
  operator-approved restart.

## Verification Note

Midway through this work, parts A and B were stashed to test whether the sandbox
failure predated the release. That test was **contaminated** and its result was
discarded: `git stash` also removed unrelated uncommitted work in `state.js`,
which made `test/test-v233-profit-locking-execution.js` fail with `4.49 !== 3` —
a different failure from the one under investigation. The changes were restored
and verified byte-identical by MD5 against the copies held in
`/tmp/opencode/{state-mine.js,dlmm-mine.js,th-mine.js}`. The flakiness was then
established directly instead, by running the suspect test eight times on the
complete tree: 7 passes, 1 failure.
