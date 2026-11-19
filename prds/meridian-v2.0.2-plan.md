# Meridian v2.0.2 Plan

## Title

Shared candidate cache + shared discovery lock for `screening cycle` and `opportunity poller`, with entry lock to reduce GMGN hammering, overlap, and duplicate deploy races.

## Status

Draft PRD

## Background

Meridian now runs two independent discovery consumers:

1. fixed screening cycle every `screeningIntervalMin`
2. fast `opportunity poller` every `opportunityPollIntervalSec`

Both consumers currently call `getTopCandidates()` independently.

In GMGN mode this means both paths can trigger upstream discovery and enrichment separately, close in time, or even overlap. Current production symptoms:

1. repeated GMGN rate limiting
2. temporary GMGN IP bans
3. `opportunity poller` duplicate summary lines at same timestamp
4. `opportunity poller` often skipping because screening is busy
5. risk of two paths evaluating same candidate set and racing toward deploy

Observed examples from current logs:

1. `Opportunity poller — best ...` line duplicated at same timestamp
2. `Opportunity poller failed: IP is temporarily banned due to repeated rate limit violations`
3. screening cron and opportunity poller both active while using `screeningSource = gmgn`

## Problem Statement

Meridian currently lacks a shared candidate discovery coordination layer. `screening cycle` and `opportunity poller` each perform fresh candidate discovery, causing unnecessary duplicate GMGN load and creating concurrency risk near deploy time.

This creates four failures:

1. Upstream pressure
   - duplicate GMGN discovery bursts increase 429 / temporary ban risk

2. Poller overlap
   - `runOpportunityPollerCycle()` has no dedicated busy lock, so one poller cycle can overlap another under slow upstream conditions

3. Duplicate candidate processing
   - screening and poller can consume effectively same candidate universe through separate fresh fetches

4. Entry race risk
   - two discovery consumers can approach deploy path close together, relying on downstream safety blocks instead of preventing contention earlier

## Goals

1. Keep `screening cycle` and `opportunity poller` both enabled.
2. Ensure only one fresh candidate discovery fetch is in-flight at a time.
3. Allow both consumers to reuse same fresh candidate set safely.
4. Prevent poller self-overlap.
5. Reduce duplicate entry/deploy races.
6. Add enough logging to prove cache hits, lock joins, and skips.

## Non-Goals

1. Replacing GMGN as discovery source.
2. Changing trading rules, TP/SL behavior, or deploy sizing.
3. Rewriting screener prompt or deploy executor.
4. Solving all upstream GMGN ban cases if the IP is already blocked externally.

## Proposed Version

`v2.0.2`

Reasoning:

1. This is runtime concurrency + reliability hardening.
2. No strategy surface expansion.
3. No protocol change.
4. User-facing behavior should remain same except fewer upstream collisions and better stability.

## Root Cause Summary

### Confirmed current behavior

1. `runOpportunityPollerCycle()` calls `getTopCandidates({ limit })` directly.
2. `runScreeningCycle()` calls `getTopCandidates({ limit: 10 })` directly.
3. `getTopCandidates()` enters GMGN discovery when `screeningSource = gmgn`.
4. `runOpportunityPollerCycle()` has no dedicated `_opportunityBusy` guard.
5. Screening has `_screeningBusy`, but that does not prevent poller discovery overlap before / outside screening path.
6. Deploy safety exists downstream, but duplicate discovery pressure happens earlier.

### Confirmed weakness

Current code lacks:

1. shared top-candidate cache
2. shared discovery fetch lock / promise coalescing
3. dedicated opportunity busy guard
4. shared entry/deploy lock
5. explicit cache invalidation on deploy / close / config changes

## Product Requirements

### R1. Shared candidate cache

Meridian must maintain one shared in-memory cache for top candidate discovery results.

Minimum fields:

1. `key`
2. `fetchedAt`
3. `expiresAt`
4. `result`

`result` should preserve enough output to serve both poller and screening, including when present:

1. `candidates` or `pools`
2. `filtered_examples`
3. `stage_counts`
4. `all_filtered`

### R2. Shared discovery lock / inflight fetch coalescing

If screening and poller request top candidates while cache is stale, Meridian must perform at most one fresh upstream discovery fetch.

Preferred implementation:

1. one shared inflight promise for candidate discovery
2. second caller awaits same promise instead of launching a second fetch

### R3. Dedicated opportunity busy guard

`runOpportunityPollerCycle()` must not overlap with itself.

Minimum requirement:

1. one dedicated `_opportunityBusy` flag
2. cycle must skip if previous poller run is still active

### R4. Shared entry lock

Meridian must prevent screening and opportunity-triggered screening from entering deploy-capable phase concurrently.

Minimum requirement:

1. shared `_entryBusy` guard
2. lock held during final entry evaluation / deploy-capable phase
3. discovery itself must remain separate from entry lock
4. if `_entryBusy = true`, second consumer must `skip immediately`

### R5. Shared cache must support multiple consumers with different limits

Poller may request `limit=3` while screening requests `limit=10`.

v2.0.2 must avoid bug where a smaller cached shortlist starves a larger consumer.

Preferred implementation:

1. cache stores candidate set large enough for largest active consumer
2. consumers slice locally after cache read

### R6. Cache invalidation rules

Shared top-candidate cache must be invalidated when candidate occupancy assumptions may be stale.

Minimum invalidation events:

1. successful deploy
2. successful close that changes open positions universe
3. config reload for discovery-relevant thresholds

### R7. Failure handling and backoff

Do not cache explicit discovery failures as valid candidate results.

Minimum behavior:

1. valid empty result may be cached
2. failed fetch must not poison cache as success
3. inflight promise must always clear on failure
4. repeated GMGN `429`, `rate limit`, or `temporarily banned` responses must activate shared discovery backoff
5. selected initial shared backoff: `60s`
6. if fresh fetch fails and stale cache exists, stale cache may be reused up to `180s` old
7. if stale cache is older than `180s`, fail fast instead of reusing it

### R8. Logging requirements

v2.0.2 must make shared-discovery behavior observable in logs.

Minimum useful log outcomes:

1. cache hit
2. joined inflight fetch
3. fresh discovery fetch
4. poller skipped due to `_opportunityBusy`
5. screening skipped or deferred due to `_entryBusy`
6. entry lock acquired / released only if this can be logged without noise
7. logging should remain minimal: one summary line per path outcome, no per-candidate cache logs

### R9. Keep both periodic systems enabled

v2.0.2 must preserve:

1. scheduled screening cron every `screeningIntervalMin`
2. opportunity poller interval every `opportunityPollIntervalSec`

No design in this patch should disable either system by default.

## Technical Design

### New shared runtime state

Planned internal state in `tools/screening.js`:

1. `_opportunityBusy`
2. `_entryBusy`
3. `_topCandidatesCache`
4. `_topCandidatesFetchPromise`
5. optional `_topCandidatesBackoffUntil`

### Runtime state ownership

Selected ownership split for v2.0.2:

1. `tools/screening.js` owns shared discovery coordination state:
   - `_topCandidatesCache`
   - `_topCandidatesFetchPromise`
   - `_topCandidatesBackoffUntil`

2. `index.js` owns orchestration locks:
   - `_opportunityBusy`
   - `_entryBusy`

Reasoning:

1. shared candidate discovery belongs to screening/discovery layer
2. poller-cycle and deploy-phase coordination belong to runtime orchestration layer
3. this separation reduces lock lifecycle confusion and keeps cache invalidation closer to discovery source logic

### New shared helper

Preferred helper contract:

1. `getTopCandidatesShared({ limit, consumer, forceFresh = false })`

Responsibilities:

1. build cache key from active config
2. return fresh cache when valid
3. coalesce stale-cache concurrent fetches into one inflight promise
4. avoid caching explicit failures as success
5. log source of result
6. own shared discovery backoff state

### Cache key inputs

Minimum cache key inputs:

1. `screening.source`
2. `screening.minTvl`
3. `screening.maxTvl`
4. `screening.minFeeActiveTvlRatio`
5. `screening.maxFeeActiveTvlRatio`
6. `screening.minVolatility`
7. `screening.maxVolatility`
8. `screening.minBinStep`
9. `screening.maxBinStep`
10. `screening.allowedLaunchpads`
11. `screening.blockedLaunchpads`
12. `gmgn.interval`
13. `gmgn.limit`
14. `gmgn.enrichLimit`
15. requested consumer limit bucket

### TTL

Selected initial TTL:

1. `60s`

Reasoning:

1. enough to cut duplicate GMGN pressure materially
2. short enough to stay useful for fast poller

### Stale fallback policy

Selected initial stale fallback:

1. stale cache may be reused when fresh fetch fails
2. maximum stale age: `180s`
3. if cache age exceeds `180s`, do not reuse it

### Backoff behavior during active ban / rate limit

Selected shared discovery backoff behavior for v2.0.2:

1. if upstream discovery fails with:
   - HTTP `429`
   - message containing `rate limit`
   - message containing `temporarily banned`
   shared discovery backoff must activate for `60s`

2. while backoff is active:
   - if shared cache exists and cache age <= `180s`, reuse stale cache and log stale fallback
   - if shared cache is absent, fail fast
   - if shared cache age > `180s`, fail fast
   - do not launch fresh upstream discovery fetch during active backoff window

3. once backoff expires:
   - normal fresh discovery attempts may resume

Reasoning:

1. this prevents repeated upstream hammering during known ban window
2. this gives poller and screening a deterministic fallback path
3. this avoids poisoning the system with over-stale discovery data

### Manual force-fresh policy

Selected policy:

1. `forceFresh` is allowed for manual / admin-triggered paths only
2. periodic screening cron and opportunity poller must not bypass shared cache by default
3. periodic screening cron must use `forceFresh = false`
4. opportunity poller must use `forceFresh = false`
5. automatic management-triggered screening must use `forceFresh = false`
6. startup automatic screening must use `forceFresh = false`
7. manual CLI-triggered screening may use `forceFresh = true`
8. explicit admin / operator-triggered screening path may use `forceFresh = true` if such path already exists
9. no background autonomous path may bypass shared discovery cache by default

Reasoning:

1. `forceFresh` exists for deliberate operator intent, not autonomous loops
2. this preserves shared-cache benefits under normal runtime conditions
3. this prevents accidental regression back into duplicate GMGN fetch behavior

### Cache layer decision

Selected v2.0.2 cache layer:

1. cache raw discovery result from source discovery path
2. do not cache final fully filtered `getTopCandidates()` shortlist as primary shared artifact

Reasoning:

1. raw discovery is safer to reuse across consumers
2. occupied pool / occupied mint / cooldown state changes faster than raw discovery universe
3. this reduces staleness risk for final entry gating

### Raw discovery cache boundary

Selected raw discovery cache boundary for v2.0.2:

1. cache stores direct source discovery result from `discoverGmgnPools()` or `discoverPools()`
2. cache may include source metadata returned at that same layer, such as:
   - `filtered_examples`
   - `stage_counts`
   - `all_filtered`
3. cache must not treat open-position-sensitive filtering as part of the primary shared artifact
4. occupied pool / occupied mint exclusion, cooldown-aware exclusion, and other fast-changing portfolio-sensitive checks must be recomputed after cache read and before deploy-capable phase

Reasoning:

1. raw discovery universe changes slower than live portfolio occupancy
2. this minimizes stale shortlist bugs after deploy / close events
3. this keeps shared cache reusable across consumers while preserving final safety checks

### Occupancy re-check policy

Selected policy:

1. occupied pool / occupied mint assumptions must be re-checked before deploy-capable phase even when discovery came from cache
2. cache must still be invalidated immediately after successful deploy or close

### One outcome log per poller run

Selected logging rule for `runOpportunityPollerCycle()`:

1. each poller invocation should emit exactly one summary outcome line unless the process crashes before outcome can be determined
2. valid summary outcomes include:
   - skipped due to `_opportunityBusy`
   - skipped due to `_managementBusy`
   - skipped due to `_screeningBusy`
   - no candidates
   - best candidate below threshold
   - hit / triggering screening
   - failed due to upstream error / backoff condition
3. poller should not emit separate `start` and `result` lines for same successful invocation
4. duplicate same-timestamp summary lines for one poller run are considered regression behavior

Reasoning:

1. one-line outcome logging is easier to monitor in production
2. it reduces log spam while preserving auditability
3. it makes overlap bugs more visible when they occur

### Entry lock acquisition point

Selected `_entryBusy` acquisition point for v2.0.2:

1. do not acquire `_entryBusy` during shared discovery phase
2. do not acquire `_entryBusy` at start of `runScreeningCycle()`
3. acquire `_entryBusy` only after:
   - shared discovery result is available
   - cheap local filtering / recon needed for candidate handoff is complete
4. `_entryBusy` must be held before deploy-capable decision path begins
5. if `_entryBusy = true`, second consumer must skip immediately and must not wait

Implementation intent:

1. shared discovery remains concurrent-safe through shared cache + inflight promise
2. deploy-capable path remains single-owner at a time
3. this minimizes unnecessary serialization while still preventing duplicate entry races

## Bug Risks And Mitigations

### B1. Cache reused after config change

Risk:

1. stale shortlist survives threshold edits

Mitigation:

1. include discovery-relevant config in cache key
2. clear cache on runtime config reload where practical

### B2. Smaller consumer pollutes larger consumer

Risk:

1. poller caches only 3 items, screening later needs 10

Mitigation:

1. cache larger shared shortlist, not per-consumer truncated shortlist

### B3. Inflight promise leak

Risk:

1. one thrown error leaves discovery permanently stuck

Mitigation:

1. clear inflight promise in `finally`

### B4. Poller busy leak

Risk:

1. `_opportunityBusy` remains true after exception

Mitigation:

1. clear in `finally`

### B5. Entry lock too broad

Risk:

1. consumers become serialized too aggressively

Mitigation:

1. lock only deploy-capable phase, not discovery phase

### B6. Entry lock too narrow

Risk:

1. two screeners choose same candidate before lock

Mitigation:

1. acquire before final deploy-capable path, not only around `deploy_position`

### B7. Caching failed result

Risk:

1. GMGN ban response cached as if “no candidates”

Mitigation:

1. do not cache explicit `_error` fetch failures as success result

### B7b. Stale fallback hides prolonged upstream outage

Risk:

1. system keeps trading from old data too long during upstream outage

Mitigation:

1. hard cap stale fallback at `180s`
2. log stale-cache fallback use with cache age

### B8. Occupied-pool staleness after deploy

Risk:

1. cache still contains pool just deployed into

Mitigation:

1. invalidate cache immediately after successful deploy

### B9. Log spam

Risk:

1. cache/lock logs flood agent log

Mitigation:

1. one summary line per path outcome
2. no per-candidate cache logs

## Acceptance Criteria

### Functional

1. With both screening cron and opportunity poller enabled, fresh GMGN discovery should happen once per TTL window under concurrent demand.
2. Poller must not overlap with itself.
3. Screening and poller must be able to reuse same candidate set safely.
4. Screening cron remains enabled.
5. Opportunity poller remains enabled.
6. Deploy-capable paths must not overlap.
7. If `_entryBusy = true`, second consumer must skip immediately and must not wait.
8. If fresh fetch fails due to rate limit / ban and cache age <= `180s`, stale cache reuse is allowed and logged.
9. If cache age > `180s`, stale reuse must not happen.

### Logging

1. Logs must show at least one cache hit path.
2. Logs must show joined inflight fetch path under forced concurrency test or simulated overlap.
3. Logs must show poller busy skip when overlapping tick is forced.
4. Logs must remain one summary line per discovery outcome.

### Regression Safety

1. Existing deploy behavior must remain unchanged when only one consumer is active.
2. Existing safety checks in executor must remain final protection layer.
3. No loss of current candidate filtering semantics.

## Test Plan

### Logic tests

1. shared cache returns cached result within TTL
2. stale cache triggers single fresh fetch
3. second concurrent caller joins inflight promise instead of refetching
4. failed fetch does not poison cache
5. poller busy guard skips overlapping poller call
6. entry lock prevents concurrent deploy-capable screening paths
7. deploy success invalidates cache
8. config-relevant cache key changes invalidate reuse
9. stale cache is reused only when age <= `180s`
10. stale cache is rejected when age > `180s`
11. `forceFresh` periodic use is disallowed by default

### Integration-style tests

1. screening and poller both request candidates within same short window and only one upstream discovery mock fires
2. poller uses cache populated by screening
3. screening uses cache populated by poller
4. second entry consumer skips immediately when `_entryBusy` is active

### Runtime verification

1. start Meridian with both systems enabled
2. confirm `Cycles started` still shows screening every configured minutes plus opportunity interval
3. watch logs for cache hit / inflight join behavior
4. verify no duplicate poller summaries at same timestamp
5. verify no fixed wait/queue behavior appears when `_entryBusy` is hit

## Rollout Notes

1. Ship behind same runtime config; no new user-facing config required for initial patch.
2. Observe agent logs for cache hit / fetch join behavior before tuning TTL.
3. If GMGN still bans under clean cache-sharing behavior, next step is config tuning or external IP strategy, not more concurrency loosening.
4. Deploy source tagging remains out-of-scope for v2.0.2; this patch must not claim to distinguish poller-origin deploys in notifications.

## Naming / Folder Policy

From this patch onward, Meridian PRDs should live under:

1. `/home/ubuntu/meridian/prds/`

Naming pattern:

1. `meridian-vX.Y.Z-plan.md`

This includes both:

1. major behavior updates
2. small reliability / bugfix patches
