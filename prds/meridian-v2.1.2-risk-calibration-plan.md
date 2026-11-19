# Meridian v2.1.2 Risk Calibration Plan

## Status

Proposed executable PRD. This document specifies a future patch only. It does
not change runtime code, configuration, process state, or on-chain behavior.

## Intent

Reduce catastrophic downside while preserving observed rebound room by:

1. changing the live global stop loss from `-50%` to `-30%`; and
2. evaluating a normalized OOR-below distance of `25%` from existing shadow
   telemetry, with no runtime or transaction authority.

The `-30%` stop loss is a live policy change. The `25%` candidate is a read-only
analytical classification, not a second runtime policy.

## Decision Summary

| Policy | v2.1.2 decision | Authority |
|---|---|---|
| Global fixed PnL stop loss | Change from `-50%` to `-30%` | Existing live close authority |
| OOR-above distance/time exits | No change | Existing live authority |
| Generic OOR-below timeout | Do not add | None |
| Raw OOR-below bin limit | Do not add | None |
| Normalized OOR-below `25%` | Derive from existing accepted shadow snapshots | Analysis only |
| Existing continuing-deterioration branches | Preserve v2.1.1 behavior | Shadow only |
| Guard `live` mode | Remains invalid and release-blocked | None |

## Evidence Basis

The review covered trades intersecting 17-24 July 2026:

- 189 real positions intersected the period;
- 185 closes had settled PnL;
- 160 positions had dense snapshots from 19 July onward;
- approximately 384,000 PnL ticks were available;
- 27 dense-snapshot positions entered OOR-below; and
- 7 positions settled at or below `-30%`.

The fixed-SL replay required two distinct trustworthy observations at or below
the candidate threshold. Suspicious, missing-price, and missing-deposit ticks
were excluded from calibration.

| Candidate SL | Trades crossing | Eventual winners crossed | Catastrophes captured |
|---:|---:|---:|---:|
| `-15%` | 16 | 7 | 7/7 |
| `-20%` | 10 | 3 | 7/7 |
| `-25%` | 9 | 2 | 7/7 |
| `-30%` | 7 | 0 | 7/7 |
| `-35%` | 7 | 0 | 7/7 |
| `-40%` | 4 | 0 | 4/7 |
| `-50%` | 4 | 0 | 4/7 |

`-30%` was the earliest tested threshold that captured all seven catastrophic
outcomes without crossing an eventual winner. This is an in-sample result, not a
guarantee of future separation or execution at exactly `-30%`.

Normalized OOR-below distance uses the existing exact DLMM formula:

```text
below_move_pct = 100 * (1 - (1 + bin_step / 10000) ^
                              (active_bin - lower_bin))
```

Observed dense-snapshot boundaries were:

```text
maximum eventual-winner distance: 21.243%
minimum catastrophic distance:     29.409%
```

| Normalized distance | Eventual winners crossed | Catastrophes captured |
|---:|---:|---:|
| `20%` | 1 | 7/7 |
| `22.5%` | 0 | 7/7 |
| `25%` | 0 | 7/7 |
| `27.5%` | 0 | 7/7 |
| `30%` | 0 | 6/7 |

`25%` is selected for forward analysis because it is inside the clean historical
interval and has more buffer above the deepest observed winner than `22.5%`.
It is not a validated live threshold.

The evidence also shows:

- eventual winners recovered from observed PnL troughs as deep as `-27.14%`;
- no dense-snapshot winner crossed `-30%`;
- PnL-only rebounds occurred in both winners and catastrophic losers;
- successful recoveries showed upward active-bin movement and eventually
  returned in range; and
- no persisted evidence proves that any closed SL position would have returned
  to profitable original-position PnL if held.

## Goals

1. Reduce tail-loss exposure created by the current `-50%` stop loss.
2. Preserve rebound room observed between approximately `-10%` and `-27%`.
3. Make both automatic management callers use the same two-observation stop-loss
   confirmation contract used by the calibration.
4. Preserve v2.0.8 transaction-boundary config reload and PnL revalidation.
5. Measure the `25%` OOR-below hypothesis from accepted v2.1.1 shadow snapshots.
6. Reuse existing observation, episode, range, revision, action, and settlement
   records; add telemetry only if replay proves an essential field is absent.
7. Keep the analytical candidate outside every management and transaction path.
8. Require a separate PRD and operator approval for any future live OOR-below
   authority.

## Non-Goals

1. Enabling `continuingDeteriorationMode="live"`.
2. Removing or bypassing `continuingDeteriorationClose: false`.
3. Sending a transaction because normalized distance reaches `25%`.
4. Adding candidate-specific runtime config, state, events, or action types.
5. Adding a raw OOR-below bin close or generic OOR-below timer.
6. Changing OOR-above, TP, trailing TP, low-yield, claim, or manual-close policy.
7. Changing PnL accounting or suspicious-data production.
8. Automatically tuning thresholds from future outcomes.
9. Treating trigger PnL as guaranteed settlement PnL.
10. Treating a later same-pool deployment as proof that an earlier closed LP
    position would have recovered.
11. Adding a database, queue, service, dependency, or generalized policy engine.

## Authoritative Contracts

### A. Stop-loss configuration

The approved production values are:

```json
{
  "stopLossPct": -30,
  "emergencyPriceDropPct": -30
}
```

Both keys must remain aligned because current startup and hot reload resolve
`stopLossPct ?? emergencyPriceDropPct`.

The future implementation must make the pair safe and unambiguous:

1. rollout and rollback write the complete `user-config.json` through one
   temp-file plus atomic-rename operation;
2. both values must be finite and equal;
3. a missing, malformed, non-finite, or unequal pair rejects the new stop-loss
   candidate and preserves the last valid in-memory threshold;
4. startup may migrate a legacy single-key config by populating the missing alias
   once, but it must not silently accept unequal values;
5. `config.js` is the single validator for this pair;
6. `reloadManagementConfig()` returns an explicit accepted/rejected result and
   never partially applies the pair; and
7. the LLM, `update_config`, `/setcfg`, and generic CLI config mutation do not
   gain authority over the stop loss.

The approved mutation path is an operator-controlled atomic file update. If
`setup.js` remains an approved production path, it must update both fields in the
same atomic write and reject unequal values.

This patch changes production policy to `-30`; it does not need to make every
package preset use that production-specific value. However, examples and setup
must not ship an internally inconsistent pair. Product defaults and production
policy must be labeled separately.

### B. Shared stop-loss confirmation

The calibration assumed two distinct observations. Current scheduled management
can execute a stop loss from one observation while the PnL poller uses
`registerExitSignal()`. v2.1.2 must remove that caller divergence.

Requirements:

1. scheduled management and the PnL poller use one shared per-position stop-loss
   confirmer;
2. exactly two distinct source observations are required in this release;
3. each observation has a non-empty source ID and source timestamp;
4. the second timestamp is strictly later than the first;
5. one source observation counts at most once across both callers;
6. a reliable observation with `pnl_pct > stopLossPct` clears pending SL
   confirmation;
7. an observation with the same source ID or an older/equal timestamp neither
   increments nor clears confirmation;
8. neither caller may put an SL action in the executable map before confirmation;
9. a confirmed SL remains higher priority than analytical OOR telemetry; and
10. per-position confirmation is cleared after close, re-track, or position
    identity replacement.

This requirement may reuse the existing pending-exit fields only if doing so does
not mix SL with trailing/OOR/low-yield signals or allow one caller to double-count
the other. Add the minimum identity fields needed; do not build a generalized
rule engine.

### C. Stop-loss data quality and executor preflight

Live stop loss preserves the v2.1.1 policy that
`pnl_pct_suspicious=true` alone does not suppress a finite SL signal. This differs
from the stricter normalized-distance analysis, which excludes suspicious data.

Immediately before close, executor must:

1. reload the atomic stop-loss pair;
2. require an accepted finite current threshold;
3. perform a force-fresh position scan;
4. use matching fresh finite PnL when available;
5. block automatic SL when the scan is failed, partial, stale, or malformed;
6. treat a position absent from a complete authoritative scan as already closed,
   not as permission to use stale trigger text;
7. block automatic SL when a matching open position lacks fresh finite PnL;
8. never authorize from trigger snapshots or free-text reason alone; and
9. block when fresh PnL is above the current `-30%` threshold.

This intentionally tightens ambiguity in the current v2.0.8 fallback contract.
Manual non-SL close remains unaffected.

Trigger and settlement must remain separate machine concepts:

```text
trigger_pnl_pct
trigger_pnl_usd
trigger_observation_id
trigger_observed_at
settled_pnl_pct
settled_pnl_usd
settlement_status
settlement_source
```

Do not expand the durable performance schema for this patch. At minimum, the
durable action record must retain the machine-readable trigger/settlement
distinction, and the report joins that record to `lessons.json` by position and
time. Cached open-position fallback is `settlement_status=provisional`, not
authoritative settled PnL.

### D. Analytical `25%` candidate

The candidate is a versioned read-only classification:

```text
policy_id: OOR_BELOW_NORMALIZED_DISTANCE_25_V1
threshold_pct: 25
comparison: unrounded below_move_pct >= 25
confirmation: 2 distinct accepted observations
authority: analysis_only
```

It is a report constant, not a runtime config key. Changing the threshold or
algorithm requires a new policy ID and replay expectation.

The forward report consumes accepted shadow snapshots produced by the v2.1.1
canonical production observation path and must not implement another production
adapter or reliability validator. A qualifying forward observation requires:

1. existing `oor_side == OOR_BELOW`;
2. existing finite, unrounded `below_move_pct >= 25`;
3. no adapter/guard block for that source observation;
4. `pnl_pct_suspicious == false`;
5. `price_missing == false`;
6. `deposits_missing == false`; and
7. an existing non-empty source observation ID and valid source timestamp.

The exact v2.1.1 safe-integer, range ordering, bin-step, overflow, scan
completeness, freshness, source ordering, and content-fingerprint rules remain
authoritative. Raw bins are diagnostic only:

```text
raw_bins_below = lower_bin - active_bin
```

No rounding or epsilon affects the `>=25` comparison.

### E. Analytical episode and confirmation

The report does not add `state.json` fields. It derives confirmation by sorting
accepted snapshots using source time within this identity:

```text
position
far_below_episode_id
range_signature
far_below_config_revision
```

Only snapshots with a non-empty existing far-below episode ID are eligible. This
keeps the report scoped to production observations already accepted by the
v2.1.1 shadow guard. If the existing guard is `off`, no new candidate data are
expected.

Terminology:

- A qualifying observation is one accepted observation satisfying the `25%`
  predicate.
- The first qualifying observation starts pending analytical confirmation.
- The next qualifying observation confirms only when its source ID differs, its
  source time is strictly later, and its v2.1.1 content fingerprint differs.
- A reliable non-qualifying observation before confirmation clears pending
  confirmation.
- Unreliable, duplicate-fingerprint, stale, or out-of-order observations neither
  increment nor clear pending confirmation.
- At most one candidate row is emitted per identity tuple above.
- Existing episode clear/reset/range/revision/close boundaries end eligibility;
  observations may never be paired across a boundary.

This intentionally reuses existing episode semantics. It does not add a second
runtime episode, reset contract, config revision, or durable event.

### F. Existing storage contracts

No new database or candidate event stream is required.

1. `logs/snapshots-YYYY-MM-DD.jsonl`
   - primary trajectory source;
   - contains position/pool, PnL, bins, normalized distance, reliability flags,
     episode/revision, and existing branch telemetry;
   - historical files may lack explicit bin step, range signature, or canonical
     source observation ID; the frozen historical manifest supplies those values;
   - forward v2.1.2 snapshots must add generic `bin_step`, range signature, source
     observation ID/time, and content fingerprint fields if they are absent;
   - best effort, so gaps must be reported rather than interpolated.
2. `logs/guard-events.jsonl`
   - existing durable watch, recovery, branch, and block events;
   - no new normalized-candidate event is required.
3. `logs/actions-YYYY-MM-DD.jsonl`
   - actual close request, trigger snapshot, transactions, and close result.
4. `lessons.json`
   - durable terminal performance keyed by position.
5. `state.json`
   - current/recent existing guard state only; not the analytical ledger.
6. `pool-memory.json`
   - optional corroboration only because snapshots are capped and terminal rows
     may not have position identity.

The primary join key is position address. Pool address alone is never trade
identity. The report may join a candidate to actual close/settlement by position
and time; it must not mutate historical terminal records solely to persist a
hypothetical classification.

## Read-Only Outcome Report

Implement one deterministic read-only script with explicit input paths, JSON
output schema, and stable sorting. It must import no executor, DLMM transaction,
relay, or wallet modules.

For each confirmed candidate, report:

```text
position
pool/pair
policy_id
first confirming source observation ID/time
final confirming source observation ID/time
final-confirming observation `below_move_pct`
final-confirming observation raw bins and bin step
final-confirming observation PnL
existing fast/sustained conditions
maximum later `below_move_pct` and minimum later `pnl_pct`
maximum `pnl_pct` observed after the post-candidate minimum and their difference
first later observation with `active_bin >= candidate_active_bin + 3`
first return in range
actual close reason/class
actual trigger PnL
actual settled or provisional PnL
lead time versus actual close
complete/partial/unavailable/censored flags
```

Recovery duration, `-5%` crossing, inventory conversion, and repeated lower-low
cycles may be optional exploratory columns. They are derived from snapshots, not
persisted in runtime state.

The report must:

1. sort deterministically;
2. deduplicate by source observation ID;
3. never pair observations across identity boundaries;
4. mark open positions as censored and retention/data gaps as partial or
   unavailable;
5. distinguish provisional from authoritative settlement;
6. never claim hypothetical savings are guaranteed realized savings; and
7. return non-zero for malformed required input or schema violations.

## Historical Replay Fixture

Freeze a deterministic manifest of the 19-24 July calibration inputs. The
manifest must identify each trade by position address or stable redacted ID, not
symbol alone. This disambiguates repeated pools such as POB.

Historical replay is retrospective calibration, not accepted-shadow replay. It
derives OOR side, normalized distance, range signature, and two-observation
confirmation from frozen reliable snapshots plus manifest metadata by importing
the v2.1.1 pure functions. Historical rows are labeled
`historical_retrospective`. Only forward reporting requires existing accepted
shadow episode, revision, source-observation identity, and content fingerprint.
For historical rows, the script derives a deterministic observation ID from
position, snapshot timestamp, signed bins, PnL, and reliability flags; it never
mixes positions or range signatures.

The manifest records:

- position identity;
- pool identity;
- bin step and expected range signature;
- UTC open/close timestamps;
- outcome class;
- input snapshot file names and checksums; and
- expected candidate result.

Expected results for that frozen fixture:

1. all seven catastrophic positions confirm the `25%` classification;
2. no settled winner confirms it;
3. retrospective pairing is position/range/manifest scoped and never depends on
   absent historical episode or revision fields;
4. replay output is deterministic; and
5. no report path imports or calls transaction code.

These are regression expectations for a fixed dataset, not future-performance
guarantees.

## Required Tests

### Stop-loss behavior

1. Atomic pair accepts finite equal `-30/-30`.
2. Missing, unequal, malformed, or non-finite pair preserves the last valid
   threshold in all callers.
3. Existing positions use the reloaded `-30`; no deploy-time value overrides it.
4. One qualifying source observation produces no SL close.
5. Two distinct, strictly later qualifying observations confirm one SL.
6. Poller then management, and management then poller, count one shared source
   observation once.
7. A reliable observation above `-30` clears pending confirmation.
8. Same-ID/equal-time/older observations do not advance SL confirmation.
9. Executor blocks after recovery above `-30`.
10. Failed/partial/stale/malformed fresh scan blocks automatic SL.
11. Complete scan with absent position returns already closed.
12. Missing finite PnL or threshold fails closed.
13. Suspicious-but-finite PnL preserves the documented live SL behavior.
14. Stale `-50`, `-12`, or `-5` text cannot override current `-30`.
15. Trigger and authoritative/provisional settlement remain distinct.
16. Manual non-SL close and all existing non-SL exits remain unaffected.

### Analytical candidate and report

1. Reuse the existing exact formula for bin steps 50, 80, and 100.
2. Compare the unrounded result to literal `25` with `>=` semantics.
3. One accepted qualifying observation does not confirm.
4. Two distinct ordered accepted observations confirm once.
5. Duplicate/equal/older/same-content-fingerprint or blocked observations do not
   confirm.
6. A reliable non-qualifying observation resets pending confirmation.
7. Episode/range/revision boundaries prevent cross-boundary pairing.
8. Raw bins are never threshold authority.
9. Missing joins and snapshot gaps yield explicit partial/unavailable/censored
   output, not fabricated recovery or settlement.
10. Historical replay produces the frozen expected output.
11. Report imports and side-effect spies prove no path to executor, close,
    transaction construction/submission, relay, or wallet swap.

Tests must invoke production functions or the actual report implementation with
isolated config/state/log paths. Source-substring assertions and copied versions
of production logic do not satisfy acceptance. Tests must not read or modify the
live repository config, state, lessons, pool memory, or logs.

## Rollout

### Phase 0. Baseline

1. Freeze the replay manifest and checksums.
2. Record current effective SL, open positions, process/session identity, and
   existing test baseline.
3. Record any pre-existing unrelated test failure without weakening assertions.

### Phase 1. Offline implementation

1. Implement atomic stop-loss pair validation and shared confirmation tests.
2. Implement the read-only report against existing telemetry.
3. Add a runtime telemetry field only if replay proves a required field is absent.
4. Run focused tests, syntax checks, default tests, and the frozen replay.
5. Do not alter the running bot or production config during this phase.

### Phase 2. Live stop-loss rollout

1. Obtain explicit operator approval immediately before rollout.
2. Atomically persist both stop-loss keys as `-30`.
3. Verify management, PnL poller, and executor use the same accepted threshold.
4. Verify open positions use `-30` and no duplicate process was started.
5. Monitor every `-30%` trigger, confirmation, preflight, and settlement drift.

Failure of the analytical report does not roll back a valid live SL rollout.

### Phase 3. Forward shadow review

1. Keep the existing continuing-deterioration guard in `shadow`.
2. Verify snapshots continue to include accepted source identity, normalized
   distance, episode/range/revision identity, and branch telemetry.
3. Run the read-only report periodically; do not add a runtime candidate action.
4. Exclude or censor incomplete episodes rather than filling gaps.

Review after at least:

- 20 new complete OOR-below episodes with at least 5 confirmed `25%`
  classifications; or
- 30 days of collection, followed by an explicit conclusion that evidence is
  sufficient or still insufficient.

Time alone never promotes the candidate. A future live policy needs a separate
PRD, implementation review, tests, and operator approval.

## Rollback

### Stop loss

1. Rollback requires an explicit operator risk decision.
2. Atomically persist the prior approved equal pair.
3. Verify all callers use the rolled-back threshold.
4. Record reason, timestamp, and affected open positions.

### Shadow analysis

Stop running the report. If underlying guard telemetry itself must stop, set the
existing guard mode to `off`. No candidate-specific state or events require
cleanup. Preserve existing evidence for audit.

## Risks And Mitigations

### Future recoverable trade crosses `-30%`

The separation is in-sample and based on seven catastrophes. Preserve two-source
confirmation and executor revalidation, review every live SL, and do not
automatically tighten further.

### Execution settles below `-30%`

The threshold is eligibility, not a guaranteed fill. Polling, confirmation,
transaction latency, liquidity, and swap execution can overshoot. Always retain
trigger and settlement separately.

### `25%` is overfit

All observed catastrophes had bin step 100. Use normalized distance, retain the
candidate as analysis only, stratify forward review by bin step and range width,
and require new evidence.

### Existing telemetry is incomplete

Snapshots are best effort, state is pruned, and pool snapshots are capped. Freeze
the historical manifest and mark forward gaps/open positions as partial or
censored. Do not add a second runtime state machine solely to compensate.

### Analytical code drifts from production semantics

Import the existing pure normalized-distance function and consume existing
accepted snapshot fields. Do not duplicate the production observation adapter or
formula.

### Shared SL confirmation adds complexity

Keep it per-position and SL-specific. Reuse existing pending-exit storage only if
identity and cross-caller dedup remain explicit; otherwise add only the minimum
source ID/time fields. Do not generalize other exit policies in this patch.

## Acceptance Criteria

1. The implementation diff contains only files listed in an approved
   implementation change manifest.
2. Production config contains a finite equal `-30/-30` pair after rollout.
3. Invalid/mismatched reload preserves the last valid threshold atomically.
4. Scheduled management and PnL poller require the same two distinct SL source
   observations and cannot double-count one observation.
5. Executor blocks recovered, stale, partial, malformed, or unverifiable
   automatic SL requests under the documented preflight contract.
6. Durable action records distinguish trigger PnL from provisional or
   authoritative settlement PnL.
7. The unchanged v2.1.1 non-SL behavioral test suite passes.
8. The report uses existing accepted v2.1.1 observations and exact normalized
   distance, with no duplicated adapter/formula.
9. Forward candidate pairing is scoped by position, episode, range, and guard
   revision; retrospective replay is explicitly labeled and manifest-scoped.
10. Frozen retrospective replay produces 7/7 catastrophic and zero winner
    confirmations.
11. Open/incomplete episodes are labeled censored or unavailable.
12. Report execution has no dependency or call path to management actions,
    executor, DLMM transactions, relay, or wallet swap.
13. Existing guard mode remains `off|shadow` only and release live capability
    remains false.
14. OOR-above is unchanged and elapsed OOR-below time alone never closes.
15. Full test output reports any pre-existing unrelated failure explicitly.
16. Forward shadow evidence is reviewed before any new OOR-below PRD.

## Expected Future Implementation Files

The future implementation should touch the smallest necessary subset:

- `user-config.json` for operator-approved rollout values;
- `config.js` for atomic pair validation/reload result;
- `index.js` and `state.js` only for shared SL confirmation/deduplication;
- `tools/executor.js` only for the clarified automatic-SL preflight;
- `setup.js` and `user-config.example.json` only to prevent an inconsistent pair;
- focused behavioral tests;
- one read-only replay/report script and frozen manifest/expectation;
- docs/changelog after implementation; and
- `logger.js` only if replay proves a required existing field is missing.

Do not add candidate-specific config, state, event schema, executor handling,
lessons fields, pool-memory fields, database, service, or dependency.

## Definition Of Done

The future patch is done when Meridian uses a verified atomic `-30%` stop-loss
pair, both automatic callers require the same two distinct observations, executor
blocks stale or unverifiable automatic closes, and a deterministic read-only
report evaluates normalized `25%` OOR-below crossings from existing shadow
telemetry without any runtime or transaction authority.
