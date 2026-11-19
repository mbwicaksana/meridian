# Meridian v2.1.20 Positive-Exit Cross-Source Observability PRD

## Status

- Owner: Meridian
- Target version: 2.1.20
- Created: 2026-08-08
- Status: implemented
- Scope: make positive-exit cross-source blocks diagnosable and refresh stale
  Meteora-reported PnL without weakening v2.1.15 positive-exit authority

## Intent

When Meridian sees a plausible new live PnL peak, the operator must be able to
tell exactly why it was accepted, queued, confirmed, or blocked. If the candidate
is blocked because the cached Meteora-reported PnL does not yet support the fresh
RPC-derived PnL, Meridian must perform one bounded refresh and re-evaluate future
observations rather than silently comparing real-time data with a cache that can
be five minutes old.

The release preserves the v2.1.15 safety rule:

```text
positive-exit authority requires:
  structurally complete observation
  AND derived PnL > 0
  AND reported PnL > 0
  AND abs(derived PnL - reported PnL) <= pnlSanityMaxDiffPct
  AND distinct coherent confirmation observations
```

There is no RPC-only positive-exit fallback.

## Implementation Review Notes

- `getMyPositions({ force: true })` bypasses the outer positions cache but not the
  Meteora PnL cache. Forced refresh is therefore implemented at the cache owner
  in `tools/pnl.js`, not as a second full position scan.
- The former fetcher collapsed failures into an empty object. v2.1.20 uses a
  status-aware internal fetch result so a failed refresh cannot overwrite valid
  cached evidence or be labeled successful.
- Refresh in-flight and cooldown authority are keyed by pool because the upstream
  endpoint and cache are pool-scoped; position identity remains trigger metadata.
- Replayability in this patch applies to durable `pnl_tick` JSONL snapshots.
  Pool-memory snapshots remain intentionally unchanged.

## Problem

The current positive-exit log reports only the candidate and a broad reason:

```text
Position H4g... peak candidate 3.61% blocked — cross-source: cross_source_not_comparable
```

That message does not expose:

1. the RPC-derived PnL;
2. the Meteora-reported PnL;
3. the raw difference between the sources;
4. whether the reported value was fresh or cached;
5. the cache age and configured TTL;
6. whether a forced refresh was attempted;
7. whether the refresh changed the classification; or
8. whether the observation changed pending peak state.

The durable PnL tick snapshot has the same gap. It records `pnl_pct` and peak
state but omits `pnl_pct_derived`, `reported_pnl_pct`, `pnl_pct_diff`, the
positive-exit classification, and cache provenance. The operator therefore
cannot reconstruct the decision from the snapshot file.

The valuation sources also have materially different freshness:

- RPC DLMM amounts and Jupiter prices are refreshed during the fast poll.
- Meteora PnL/deposit data is cached per pool for up to
  `pnlDepositCacheTtlSec`, currently `300` seconds.

Comparing a fresh derived value with an old reported value is safe because the
gate fails closed, but it can miss a real short-lived peak. Repeated fast polls do
not resolve the disagreement because each poll can reuse the same Meteora cache.

## Incident Evidence

Affected position:

```text
pair:             goon-SOL
position:         H4GxGXj58YAbwNma1oVT7dBjyxuna8AfrcvDPpeQf63U
pool:             7JanuD9k3XmnUeKyGMqzRVibTrHxXv7izmYhHpWyHzgc
confirmed peak:   2.33%
```

At `2026-08-08 23:12:49-23:12:57 Asia/Jakarta`, Meridian observed the same
plausible derived peak on four distinct scans:

| Jakarta time | Derived PnL | Observation identity | Pending count | Result |
|---|---:|---|---:|---|
| 23:12:49 | `3.61%` | distinct | `0` | `cross_source_not_comparable` |
| 23:12:51 | `3.61%` | `obs_694b42ff` | `0` | `cross_source_not_comparable` |
| 23:12:54 | `3.61%` | `obs_1c2f4ff5` | `0` | `cross_source_not_comparable` |
| 23:12:57 | `3.61%` | `obs_34cf74fc` | `0` | `cross_source_not_comparable` |

All recorded observations were complete and structurally eligible:

```text
scan_complete:       true
pnl_pct_suspicious:  false
deposits_missing:    false
price_missing:       false
```

For this classifier, `cross_source_not_comparable` after a finite positive
derived candidate means the explicit reported PnL was finite but at or below
zero. The precise reported value cannot be recovered from the durable snapshot
because it was not logged.

At `23:13:00`, derived PnL fell to `1.03%`, below the confirmed `2.33%` peak.
The `3.61%` candidate therefore disappeared before the reported source supported
it. This incident does not prove that `3.61%` should have received exit
authority, but it proves that the current telemetry is insufficient and that the
normal five-minute cache can outlive a valid short-lived candidate.

## Root Cause

### 1. Cross-source block telemetry omits its operands

`isCrossSourceEligible()` returns a reason and returns `diff` only for selected
outcomes. The caller logs the reason without the two PnL values. A reason code
cannot show whether the reported source was `0%`, `-8%`, missing, stale, or far
from the derived source.

### 2. Snapshot telemetry cannot replay positive-exit classification

`buildPnlTickSnapshot()` does not retain reported PnL, derived PnL, raw source
difference, positive-exit classification, or cache provenance. The authoritative
runtime input exists transiently but is discarded from the audit record.

### 3. The fast path reuses slow-source data

Meteora data is cached per pool and invalidated by transaction signature or TTL.
A market-price move does not invalidate it. Repeating the RPC poll every three
seconds therefore generates new derived observations while reusing one reported
observation.

### 4. Repeated blocks do not improve evidence

Blocked observations correctly do not increment the peak confirmation count.
However, the runtime emits substantially identical logs on every poll without
requesting better reported evidence or summarizing the duration of the block.

## Decision Summary

| Area | v2.1.20 decision |
|---|---|
| Positive-exit authority | Preserve v2.1.15 fail-closed cross-source rules |
| RPC-only peak confirmation | Prohibited |
| First comparable observation | May seed count `1`, never confirm alone |
| Block log | Include bounded derived/reported values, difference, cache provenance, and state effect |
| PnL snapshot | Persist all fields needed to replay cross-source classification |
| Forced refresh trigger | Structurally eligible candidate above confirmed peak blocked by reported-source comparability |
| Refresh frequency | At most once per position/pool refresh cooldown episode |
| Refresh execution | Asynchronous read-only fetch; no on-chain mutation |
| Refresh result | Used only by a newly shaped observation with a new source identity |
| Confirmation after refresh | Still requires configured distinct coherent eligible observations |
| Log noise | Emit transition/summary events; do not repeat the full block every three seconds |
| Stop loss | Unchanged and independent of positive-exit gate |
| Configuration | Reuse existing TTL and confirmation thresholds; no LLM-mutable safety bypass |
| Dependencies | Do not add |

## Goals

1. Make every positive-exit block understandable from one bounded log event.
2. Make every PnL tick independently replayable through the cross-source
   classifier using durable snapshot fields.
3. Distinguish unavailable, non-positive, divergent, and stale/cached reported
   PnL without exposing credentials or unbounded upstream payloads.
4. Refresh Meteora data once when a plausible above-peak candidate is blocked by
   the reported source and cached data may be responsible.
5. Prevent a three-second poller from issuing a Meteora refresh on every tick.
6. Preserve two-source, distinct-observation, coherence, freshness, and
   configured-count requirements after refresh.
7. Preserve all stop-loss and unrelated management authority.
8. Add deterministic incident replay coverage for the `3.61%` goon-SOL sequence.

## Non-Goals

1. Treating repeated RPC-derived observations as cross-source confirmation.
2. Confirming `3.61%` retroactively or modifying the current position state.
3. Lowering `pnlSanityMaxDiffPct`, `pnlConfirmTicks`, or the positivity boundary.
4. Allowing a stale, unavailable, zero, or negative reported value to authorize a
   positive exit.
5. Changing stop-loss, emergency close, OOR, low-yield, claim, swap, screening,
   deployment, or sizing behavior.
6. Replacing Meteora as the reported source or Jupiter as the live price source.
7. Adding a database, queue, worker service, dependency, or broad PnL rewrite.
8. Logging raw upstream responses, wallet holdings, RPC URLs, API keys, private
   keys, or authentication headers.
9. Sending a Telegram message for every blocked fast-poller observation.
10. Restarting the production agent or mutating production configuration as part
    of PRD implementation.

## Safety Invariants

1. A forced refresh is read-only and cannot submit a Solana transaction.
2. Refresh success does not itself confirm a peak or authorize a close.
3. A newly refreshed observation must independently pass structural,
   cross-source, identity, freshness, and coherence checks.
4. At least `pnlConfirmTicks` distinct eligible observations are still required.
5. A refresh response must not reuse the blocked observation identity.
6. Refresh failure, timeout, malformed data, or missing position data leaves the
   candidate blocked.
7. A refresh cannot overwrite a newer cache entry with older source evidence.
8. Stop-loss evaluation remains independent and must not wait for a positive-exit
   refresh.
9. The fast poller must remain non-overlapping; refresh work cannot create a
   second concurrent poll for the same process.
10. Logs and snapshots are diagnostic evidence, not transaction authority.
11. Logging failure must not interrupt position management.
12. No telemetry field may contain secrets or an unbounded upstream payload.

## Required Classification Contract

The shared cross-source classifier must return a normalized audit object for
every outcome, not only divergence:

```text
eligible
block_code
derived_pnl_pct
reported_pnl_pct
diff_pct_points
sanity_max_diff_pct
derived_positive
reported_positive
reported_available
```

Stable `block_code` values remain:

```text
cross_source_not_comparable
cross_source_divergence
reported_pnl_unavailable
invalid_positive_exit_config
```

Semantics:

| Condition | Block code |
|---|---|
| Derived or reported operand missing/non-finite | `reported_pnl_unavailable` when reported is missing; otherwise `cross_source_not_comparable` |
| Derived or reported PnL is `<= 0` | `cross_source_not_comparable` |
| Both positive, absolute difference above threshold | `cross_source_divergence` |
| Invalid configured threshold | `invalid_positive_exit_config` |
| Both positive and within threshold | no block |

The implementation must use one classifier contract for peak, trailing, and
direct-TP paths. It must not maintain two variants with different fallback rules
for `reported_pnl_pct`.

## PnL Source Provenance Contract

Each shaped RPC position observation must include bounded provenance for the
Meteora component:

```text
reported_pnl_pct
reported_pnl_observed_at
reported_pnl_cache_status       fresh_fetch | cache_hit | forced_refresh
reported_pnl_cache_age_ms
reported_pnl_cache_ttl_ms
reported_pnl_source             meteora_pnl_api
```

Rules:

1. `reported_pnl_observed_at` is the time the Meteora payload was fetched, not
   the current RPC scan time.
2. `reported_pnl_cache_age_ms` is computed at shaping time and is never negative.
3. `fresh_fetch` means the ordinary cache path fetched upstream during this
   scan.
4. `cache_hit` means the scan reused an existing cache entry.
5. `forced_refresh` means an explicit candidate-driven refresh fetched upstream.
6. Upstream timestamps may be retained separately if trustworthy, but they must
   not replace the local fetch timestamp.
7. Missing provenance is explicit `null`; it must not be silently reported as
   fresh.

## Forced Refresh Contract

### Eligibility

A candidate may request a forced refresh only when all conditions hold:

1. the position is open and belongs to the active wallet;
2. no close intent is active;
3. the scan is complete and structurally eligible;
4. candidate derived PnL is finite and above the confirmed peak;
5. the cross-source block code is `cross_source_not_comparable`,
   `reported_pnl_unavailable`, or `cross_source_divergence`;
6. the candidate is positive;
7. no refresh for the same position/pool is in flight; and
8. the refresh cooldown permits another attempt.

An invalid positive-exit configuration must never trigger refresh because new
source data cannot repair configuration.

### Cooldown And Deduplication

The implementation must use an in-process per-position/pool refresh state:

```text
in_flight
last_attempt_at
last_success_at
last_trigger_block_code
last_trigger_observation_id
```

The default refresh cooldown is `30` seconds and is a release constant for this
patch. It is not LLM-mutable. A successful ordinary cache refresh may satisfy the
cooldown and suppress an immediate forced refresh.

Only one refresh may be active for a pool. Positions in the same pool must share
the result rather than issue duplicate upstream requests.

### Cache Update

Forced refresh must use the existing Meteora PnL fetcher and validate the same
wallet, pool, and position identities used by the ordinary cache path. On
success, it atomically replaces the pool cache only when its fetch timestamp is
newer than the cached entry.

On failure, the old cache may remain available for diagnostics but cannot be
relabeled as refreshed.

### Re-Evaluation

The blocked observation that triggered refresh remains blocked. The runtime must
not mutate it in place or count it after the asynchronous request completes.

The next scan must shape a new observation with:

- a new `source_observation_id`;
- updated reported PnL and provenance;
- a newly computed cross-source classification; and
- normal confirmation semantics.

If the next two distinct observations are positive, within the cross-source
threshold, coherent, and within the confirmation window, they may confirm the
new peak. If the candidate disappears before then, no peak is confirmed.

## Logging Requirements

### Full Block Event

On the first block in an episode, or whenever the block code or material operands
change, emit one bounded human-readable log:

```text
[POSITIVE_EXIT] position=H4GxGXj pair=goon-SOL stage=peak_candidate outcome=blocked block_code=cross_source_not_comparable derived=3.61% reported=-8.27% diff=11.88pp limit=5.00pp reported_cache=hit age=247s/300s refresh=requested pending=0/2 confirmed_peak=2.33% obs=obs_34cf74fc
```

Required fields:

```text
position_short
pair
stage
outcome
block_code
derived_pnl_pct
reported_pnl_pct
diff_pct_points
sanity_max_diff_pct
reported_cache_status
reported_cache_age_ms
reported_cache_ttl_ms
refresh_status
pending_confirm_count
required_confirm_count
confirmed_peak_pnl_pct
source_observation_id_short
```

Allowed `stage` values:

```text
peak_candidate
trailing_activation
trailing_drop
direct_take_profit
```

Allowed `refresh_status` values:

```text
not_applicable
requested
in_flight
cooldown
succeeded
failed
```

Unknown numeric values must render as `n/a`, never `NaN`, `undefined`, or a
misleading zero.

### Refresh Completion Event

Emit one event when a forced refresh completes:

```text
[POSITIVE_EXIT_REFRESH] position=H4GxGXj pool=7JanuD9 status=succeeded duration_ms=184 reported_before=-8.27% reported_after=3.48% cache_age_before=247s trigger=cross_source_not_comparable
```

On failure:

```text
[POSITIVE_EXIT_REFRESH] position=H4GxGXj pool=7JanuD9 status=failed duration_ms=15001 error_code=timeout trigger=cross_source_not_comparable
```

Error telemetry must use a bounded stable code and sanitized message. It must not
include URLs, query parameters, headers, response bodies, or credentials.

### Episode Summary And Noise Control

The full block log must not repeat every poll when all of these remain unchanged:

- position lifecycle;
- stage;
- block code;
- rounded derived and reported PnL bucket;
- refresh status; and
- pending count.

During an unchanged episode, emit at most one summary every `60` seconds:

```text
[POSITIVE_EXIT] position=H4GxGXj stage=peak_candidate still_blocked=cross_source_not_comparable observations=19 duration_s=60 derived_range=2.45..3.69% reported=-8.27% refreshes=1
```

Emit a transition event immediately when:

1. the block code changes;
2. refresh starts or completes;
3. the candidate becomes eligible;
4. count `1/N` is queued;
5. the peak is confirmed;
6. the candidate falls at or below the confirmed peak; or
7. the position lifecycle closes or changes.

### Queue And Confirmation Logs

Eligible peak logs must include both PnL sources:

```text
[POSITIVE_EXIT] position=H4GxGXj pair=goon-SOL stage=peak_candidate outcome=queued derived=3.61% reported=3.48% diff=0.13pp pending=1/2 confirmed_peak=2.33% obs=obs_a1b2c3d4
```

```text
[POSITIVE_EXIT] position=H4GxGXj pair=goon-SOL stage=peak_candidate outcome=confirmed peak=3.58% derived=3.58% reported=3.51% diff=0.07pp observations=2 authority=2.1.15
```

The log must say `observed` or `candidate`, not `valid peak`, before confirmation.

## Snapshot Requirements

Every `pnl_tick` snapshot must add:

```text
pnl_pct_derived
reported_pnl_pct
pnl_pct_diff
positive_exit_eligible
positive_exit_block_code
positive_exit_stage
positive_exit_sanity_max_diff_pct
reported_pnl_observed_at
reported_pnl_cache_status
reported_pnl_cache_age_ms
reported_pnl_cache_ttl_ms
positive_exit_refresh_status
peak_authority_version
pending_peak_started_at
pending_peak_observation_id
```

The snapshot must be written after peak classification so its classification and
pending state describe the same tick. If one observation is evaluated for more
than one positive-exit stage, the snapshot may retain a bounded object keyed by
stage rather than overwriting one result.

Snapshot additions are telemetry schema evolution only. Historical lines remain
valid and readers must treat absent fields as unknown.

## State Requirements

1. Cross-source-ineligible observations must not increment confirmation count.
2. Ineligible, duplicate, stale, out-of-order, or lifecycle-mismatched
   observations must clear obsolete pending peak confirmation as required by the
   v2.1.15 PRD.
3. Clearing pending state must be included in the audit result as
   `pending_state_effect=cleared`.
4. A block with no pending sequence reports `pending_state_effect=unchanged`.
5. Refresh coordination state is ephemeral and must not be written into
   `state.json` in this patch.
6. Confirmed peak state must never decrease.

## Implementation Surface

Expected files, subject to implementation review:

| File | Required responsibility |
|---|---|
| `positive-exit-authority.js` | Return one normalized cross-source audit contract |
| `tools/pnl.js` | Attach cache provenance and expose bounded forced refresh |
| `state.js` | Return classification/state effects and emit structured peak transitions |
| `index.js` | Coordinate refresh requests and pass classification into snapshots |
| `logger.js` | Persist replayable cross-source and refresh telemetry |
| `test/test-v215-positive-exit-valuation-integrity.js` | Preserve authority regression coverage |
| New focused test file if needed | Incident replay, refresh dedupe, and logging contracts |
| `docs/meridian-docs-human.md` | Document operator-facing meanings and examples |
| `docs/meridian-docs.md` | Document complete runtime and telemetry contract |
| `docs/CHANGELOG.md` | Record release behavior |

The implementation should make the smallest changes that satisfy these
contracts. It must not refactor unrelated management or PnL code.

## Acceptance Criteria

### Classification And Logs

1. Given `derived=3.61` and `reported=-8.27`, the classifier returns
   `cross_source_not_comparable` with both operands and `diff=11.88`.
2. The first block log includes derived, reported, diff, limit, cache age,
   refresh status, pending count, confirmed peak, and observation identity.
3. Missing reported PnL renders `reported=n/a` and
   `reported_pnl_unavailable`; it never renders zero.
4. Divergent positive values report `cross_source_divergence` and the exact raw
   percentage-point difference before display rounding.
5. Invalid config reports `invalid_positive_exit_config` and does not request a
   refresh.
6. Unchanged three-second blocks do not emit a full log on every poll.
7. One 60-second summary accurately reports observation count, duration, value
   range, and refresh attempts.

### Refresh

8. A structurally eligible above-peak candidate blocked against a cache hit
   requests one forced refresh.
9. Twenty further polls inside the cooldown do not issue another upstream
   request.
10. Two positions in the same pool share one in-flight refresh.
11. Refresh failure leaves peak and pending count unchanged and emits one bounded
    failure event.
12. Refresh success does not count the triggering observation.
13. The next newly shaped observation carries `forced_refresh` provenance and a
    distinct identity.
14. Two subsequent distinct coherent eligible observations can confirm a peak.
15. If the candidate falls below the confirmed peak after refresh, no new peak
    is confirmed.

### Snapshot Replay

16. A durable snapshot contains enough fields to reproduce the same cross-source
    eligibility result without reading the human log.
17. The snapshot's pending count reflects state after that tick's peak
    classification.
18. Historical snapshots without the new fields remain consumable.

### Safety Regression

19. The HORSE-SOL `52.16%` divergence replay still creates no positive close
    intent.
20. Repeating an RPC-only `3.61%` observation never confirms a peak while
    reported PnL remains non-positive.
21. Stop-loss tests pass unchanged and stop loss does not wait for refresh.
22. Claim cooldown, close intent, duplicate observation, stale window, and
    incoherent jump behavior remain fail-closed.
23. No test or production log contains a secret, raw upstream payload, or full
    RPC URL.

## Required Test Matrix

| Scenario | Expected result |
|---|---|
| Derived positive, reported negative, cache hit | Block, log operands, request one refresh |
| Derived positive, reported zero | Block as not comparable |
| Reported missing | Block as unavailable |
| Both positive within threshold | Eligible; no refresh |
| Both positive exactly at threshold | Eligible |
| Both positive above threshold | Divergence block; bounded refresh eligible |
| Invalid threshold | Config block; no refresh |
| Refresh succeeds with reported positive | Future observations may start confirmation |
| Refresh succeeds but reported remains negative | Continue blocked |
| Refresh times out | Continue blocked; preserve old cache provenance |
| Candidate disappears during refresh | Do not seed pending state |
| Same pool, multiple positions | One refresh request |
| Repeated block for 60 seconds | One initial log plus bounded summary |
| Block code changes | Immediate transition log |
| Position closes during refresh | Ignore result for lifecycle authority |
| Stop loss during refresh | Stop-loss path continues independently |

## Verification Commands

Implementation is not complete until the focused and full test suites pass. The
expected verification commands are:

```bash
node --test test/test-v215-positive-exit-valuation-integrity.js
node --test test/test-reliability-simulations.js
npm test
```

If implementation adds a focused v2.1.20 test file, run it explicitly before
`npm test`.

Verification must also inspect representative generated log and snapshot records
to confirm that:

- values are bounded and readable;
- unknown values render as unknown;
- full block logs are deduplicated;
- summaries retain counts and ranges;
- refresh completion is visible; and
- no sensitive URL or credential is present.

## Rollout And Monitoring

1. Deploy code without changing positive-exit thresholds.
2. Restart only through the separately approved production procedure.
3. Confirm the startup log reports the unchanged poll interval, confirmation
   count, sanity threshold, cache TTL, and the fixed refresh cooldown.
4. During the first live cross-source block, verify one detailed block event and
   at most one refresh request.
5. Verify the next snapshots contain both PnL operands and cache provenance.
6. Monitor Meteora request volume for unexpected multiplication by poll rate or
   position count.
7. Verify stop-loss and management cycles continue while refresh is in flight.
8. If refresh volume or latency is unsafe, disable the candidate-driven refresh
   path by rolling back the release; do not weaken the cross-source gate.

## Definition Of Done

Meridian v2.1.20 is complete when:

1. an operator can explain a cross-source block from one log line;
2. the same decision can be replayed from one durable PnL snapshot;
3. cache age and refresh outcome are explicit;
4. a plausible above-peak candidate receives one bounded attempt to refresh
   Meteora evidence;
5. repeated blocked ticks do not flood logs or upstream requests;
6. refreshed evidence still requires normal distinct coherent confirmation;
7. RPC-only positive exits remain impossible;
8. the goon-SOL and HORSE-SOL incident replays pass; and
9. the full regression suite passes without changing unrelated authority.
