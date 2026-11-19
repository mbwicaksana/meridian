# Meridian v2.1.1 Remediation Plan

## Status

Proposed executable remediation PRD. Implementation is restricted to shadow
mode. This release must not enable or authorize live continuing-deterioration
closes.

## Version And Intent

`v2.1.1`

Repair the v2.1.0 continuing-deterioration OOR-below implementation so that its
shadow evaluator receives real production data, maintains coherent persisted
episodes, behaves identically from both management paths, and emits replayable
evidence. This is a correctness and observability patch, not a policy change.

The policy, thresholds, terminology, formulas, and priority order remain those
defined in `prds/meridian-v2.1.0-plan.md` unless this document explicitly
clarifies an implementation contract.

## Current Audit Failures

The v2.1.0 implementation is not eligible for live use. The following failures
must be treated as reproduced defects, not optional cleanup.

| ID | Current failure | Operational consequence |
|---|---|---|
| A1 | The production PnL position shape does not expose the evaluator's assumed `bin_step`, `token_value_usd`, or `sol_value_usd` fields. The evaluator's fallback expects `pnl_inputs_raw.x_usd` and `y_usd`, which production does not provide. | Reliability and inventory checks fail, so real positions cannot consistently start or progress a watch. |
| A2 | Far-below persistence helpers reference `_FAR_BELOW_FIELDS` and `_FAR_BELOW_DEFAULTS`, but no authoritative definitions exist in `state.js`. New-position initialization also duplicates a partial state shape. | Watch update/clear/read paths can throw or silently diverge, and restart behavior is undefined. |
| A3 | Poll-loop IDs and local evaluation timestamps are used as if they were source-observation identity and freshness. Fingerprints omit required prices and raw amounts, and no last accepted observation timestamp/tick is persisted. | Repeated upstream data can count as new evidence; stale and out-of-order data cannot be rejected correctly. |
| A4 | Recovery is evaluated before the watch-boundary clear rule, boundary exit lacks distinct-observation confirmation, recovery confirmation does not enforce distinctness, and `far_below_last_meaningful_recovery_at` permanently vetoes both close branches after a baseline reset. | Watches can remain stuck or be reset incorrectly; a recovered episode may never detect a later collapse. |
| A5 | Branch identity is inconsistent. The evaluator emits full decision codes, while executor preflight expects `fast` or `sustained`. | A hypothetical valid guard request cannot pass preflight. |
| A6 | Scheduled management does not invoke the guard. The PnL poller invokes it with the numeric general confirmation count in place of tracked position state. | v2.1.0 R10 parity is absent and the active caller evaluates invalid state. |
| A7 | The poller reconstructs a generic close action and discards guard branch, episode, range, revision, normalized move, and inventory metadata. Guard confirmation is also split between guard code and the outer poller. | Trigger snapshots are incomplete and confirmation can be double-counted or attributed to the wrong signal. |
| A8 | Shadow close logging occurs on candidate observations rather than only after branch confirmation, and shadow events are plain logs rather than durable structured events. | Shadow trigger counts are inflated and cannot be reliably replayed or linked to outcomes. |
| A9 | Executor preflight uses optional identity comparisons, mismatched branch values, and baseline-worst values for branch deltas. It does not enforce the complete production freshness contract or prove scan completeness. | Preflight either blocks every valid request or can accept an incompletely verified one. |
| A10 | `closePosition` automatically retries retryable errors without reconciling transaction signature or position-account state first. | An ambiguous submission can produce a second destructive transaction attempt. |
| A11 | Config validation is duplicated and inconsistent. Invalid modes are coerced to `off`, confirm ticks can be `1`, required upper bounds/order constraints are missing, and accepted revision changes do not clear watch/confirmation state. | Runtime policy can differ by call site and combine old evidence with new thresholds. |
| A12 | Guard telemetry is not attached to production position snapshots, the trigger snapshot uses names inconsistent with v2.1.0 R12, and downstream records retain at most a loosely shaped `guard_branch`. | Decisions cannot be audited end to end or attributed consistently in lessons and pool memory. |
| A13 | `test/test-continuing-deterioration.js` is not run by `npm test`; its fixture shape does not prove production compatibility and its assertions permit ambiguous behavior. | The shipped test command can pass while the feature is disconnected or broken. |

## Scope

1. Repair the production observation adapter and define one canonical guard
   observation contract.
2. Repair and version the persisted far-below state contract.
3. Make observation distinctness, ordering, and freshness explicit.
4. Correct watch entry, recovery, boundary clear, and branch confirmation.
5. Route scheduled management and the fast poller through one orchestration
   function and one authoritative evaluator.
6. Preserve complete immutable guard metadata through close request construction.
7. Make executor preflight fail closed with exact branch and episode matching.
8. Add ambiguous-result reconciliation before any close retry.
9. Consolidate config validation and reset guard evidence on semantic revision.
10. Add structured shadow telemetry and downstream attribution.
11. Add production-shape, state, parity, preflight, retry, and regression tests to
    the default test suite.

## Non-Goals

1. Enabling `continuingDeteriorationMode="live"` in any environment.
2. Sending a close transaction because of this guard.
3. Changing the baseline thresholds or calibrating them from new outcomes.
4. Changing stop loss, trailing take profit, emergency, manual-close, low-yield,
   or OOR-above semantics except where needed to preserve v2.1.0 priority.
5. Adding an OOR-below timeout or unconditional distance close.
6. Adding a queue, database, worker, service, dependency, or generalized rule
   engine.
7. Reconstructing reliable historical observations from incomplete state.
8. Allowing the LLM, position notes, or free-text reasons to approve, veto, or
   classify a guard decision.
9. Claiming a counterfactual settlement from trigger-time PnL.

## Release Invariants

These are hard constraints for implementation and acceptance.

1. The effective guard mode in v2.1.1 is only `off` or `shadow`.
2. A configured value of `live` must be rejected for this release, leave the last
   valid effective config unchanged, emit a structured config rejection, and
   never be silently downgraded or accepted.
3. No guard path may call `executeTool("close_position", ...)`, `closePosition`,
   a relay close, or any transaction builder in shadow mode.
4. Existing live exit policies continue to operate with their current authority.
5. Stop loss and every higher-priority v2.1.0 R9 exit remain independent of
   guard state, guard persistence, unreliable guard data, and preflight blocks.
6. One observation, one state transition, and one confirmed hypothetical trigger
   must have stable IDs that are preserved downstream.
7. Missing, malformed, stale, duplicated, out-of-order, partial, or mismatched
   data fails closed for guard authority and never fabricates evidence.
8. No single observation, elapsed time alone, distance alone, or PnL alone can
   produce a confirmed hypothetical close.
9. Every behavior change in v2.1.1 must trace to an audit failure in this PRD or
   an explicit v2.1.0 requirement.

## Canonical Contracts

### Production Guard Observation

Add one adapter at the boundary between `getMyPositions()` output and the pure
guard evaluator. Both management callers must use it. The evaluator must not
read aliases or infer missing fields itself.

The adapter returns either `{ ok: true, observation }` or
`{ ok: false, block_code, missing_or_invalid_fields }`. The canonical
observation is:

```text
schema_version                  integer, exactly 1
position_address                non-empty base58 string
pool_address                    non-empty base58 string
range_signature                 "<lower_bin>:<upper_bin>:<bin_step>"
source_observation_id           non-empty stable upstream/sample ID
source_observed_at              valid ISO-8601 timestamp from data acquisition
fetched_at                      valid ISO-8601 local completion timestamp
active_bin                      safe integer
lower_bin                       safe integer
upper_bin                       safe integer
bin_step                        finite number > 0
pnl_pct                         finite number
pnl_usd                         finite number or null; telemetry only
position_value_usd              finite number >= 0
unclaimed_fees_usd              finite number >= 0
token_price_usd                 finite number > 0 when token amount > 0
sol_price_usd                   finite number > 0 when SOL amount > 0
token_amount                    finite number >= 0
sol_amount                      finite number >= 0
token_value_usd                 finite number >= 0
sol_value_usd                   finite number >= 0
pnl_pct_suspicious              boolean
price_missing                   boolean
deposits_missing                boolean
scan_id                         non-empty ID shared by one position scan
scan_complete                   boolean
scan_error                      string or null
```

Production mapping is exact:

1. `bin_step` must be carried from the live DLMM pair into every PnL position;
   tracked deployment metadata is allowed only when it equals a freshly derived
   pair value. A missing or conflicting value blocks the observation.
2. `token_amount = pnl_inputs_raw.x_human` and
   `sol_amount = pnl_inputs_raw.y_human`.
3. `token_price_usd = pnl_inputs_raw.price_x_usd` and
   `sol_price_usd = pnl_inputs_raw.sol_usd`.
4. `token_value_usd = token_amount * token_price_usd` and
   `sol_value_usd = sol_amount * sol_price_usd`. Values must be calculated from
   unrounded raw inputs. Fees are excluded from inventory composition unless the
   production PnL contract explicitly makes them withdrawable principal; the
   selected treatment must be identical in evaluator and preflight.
5. `position_value_usd` maps to the true USD position balance used by PnL, not
   SOL-mode display values.
6. `unclaimed_fees_usd` maps to true USD fees and remains telemetry only under
   v2.1.0.
7. `source_observed_at` is captured when the RPC/pool/price sample is assembled;
   it must not be replaced by the later evaluator invocation time.
8. Null, empty string, `NaN`, `Infinity`, unsafe bins, `lower_bin > upper_bin`,
   negative amounts/values, non-positive required prices, or non-positive total
   inventory value blocks the observation.
9. Equality `active_bin == lower_bin` is in range. `lower_bin <= upper_bin` is
   valid; range-signature validation must match the actual protocol contract and
   be applied identically everywhere.

### Observation Identity, Ordering, And Freshness

1. `source_observation_id` identifies the acquired market/position sample, not
   the management loop. If no upstream ID exists, derive it deterministically
   from `scan_id`, source acquisition timestamp, position address, bins, raw
   prices, raw amounts, PnL inputs, and source reliability flags.
2. Persist both `far_below_last_observation_id` and
   `far_below_last_observed_at` for every accepted guard observation.
3. Accept an observation only when its timestamp is strictly later than the last
   accepted timestamp and its ID differs. Equal timestamps, duplicate IDs, and
   older timestamps are non-distinct and do not change any confirmation count,
   extrema, baseline, or pending branch signal.
4. The deterministic content fingerprint must include active/lower/upper bins,
   bin step, token/SOL prices, token/SOL amounts, PnL, and reliability flags.
   `fetched_at`, loop sequence, and log timestamps are excluded.
5. A content-identical sample with a new fetch time is not adverse or recovery
   evidence. It may update a `last_seen_at` telemetry field only.
6. Freshness at evaluation is:

```text
max_age_ms = max(15_000, 3 * effective_pnl_poll_interval_ms)
0 <= evaluated_at - source_observed_at <= max_age_ms
```

7. Future timestamps beyond a documented 2-second clock-skew tolerance are
   invalid. Freshness uses the effective validated poll interval and the same
   helper in evaluator and executor preflight.
8. Watch-entry, boundary-clear, recovery, adverse, and branch confirmation all
   consume the same distinct-observation predicate.

### State Constants And Persistence

Define and export one `FAR_BELOW_STATE_DEFAULTS` object and derive the allowed
field set from `Object.keys(FAR_BELOW_STATE_DEFAULTS)`. No second handwritten
field list or new-position copy is allowed.

The defaults must include every v2.1.0 R3 field plus the remediation fields:

```text
far_below_schema_version = 1
far_below_state = "INACTIVE"
far_below_episode_id = null
far_below_range_signature = null
far_below_config_revision = null
far_below_started_at = null
far_below_entry_tick_id = null
far_below_entry_move_pct = null
far_below_entry_pnl_pct = null
far_below_baseline_at = null
far_below_baseline_tick_id = null
far_below_baseline_move_pct = null
far_below_baseline_pnl_pct = null
far_below_baseline_worst_tick_id = null
far_below_baseline_worst_move_pct = null
far_below_baseline_worst_pnl_pct = null
far_below_worst_tick_id = null
far_below_worst_move_pct = null
far_below_worst_pnl_pct = null
far_below_last_meaningful_recovery_at = null
far_below_recovery_confirm_count = 0
far_below_boundary_clear_confirm_count = 0
far_below_adverse_update_count = 0
far_below_baseline_adverse_update_count = 0
far_below_last_observation_id = null
far_below_last_observed_at = null
far_below_last_observation_fingerprint = null
far_below_last_adverse_observation_id = null
far_below_pending_branch = null
far_below_pending_branch_confirm_count = 0
far_below_pending_branch_started_at = null
far_below_fast_candidate_created_at = null
```

Persistence requirements:

1. New positions initialize by spreading the authoritative defaults.
2. Rebalance/retrack with a changed position address or range signature clears
   all far-below state and pending guard confirmation before new observations.
3. State patches reject unknown keys and validate the complete resulting guard
   state before atomic save.
4. A save returns an explicit result: `persisted`, `unchanged`, or `error`.
   `unchanged` is success only when the requested post-state already exists.
5. State writes occur for transitions, confirmation changes, accepted-observation
   identity, baseline resets, and material extrema. They must not occur merely
   because a loop ran.
6. On startup, malformed, unknown-version, wrong-range, wrong-revision, closed,
   or orphaned guard state is cleared for that guard only and emits a structured
   reset event. Historical observations are not reconstructed.
7. Concurrent management/poller mutations must be serialized per position or
   implemented as an atomic read-modify-write operation. A stale caller must not
   overwrite a newer observation or confirmation count.
8. Shadow telemetry failure does not block other policies. Guard-state
   persistence failure pauses the guard episode and emits an alert.

## State Machine Requirements

### Watch Entry

Implement v2.1.0 R2 exactly. `WATCH_ENTRY` is confirmed by
`farBelowConfirmTicks` distinct reliable observations that each still satisfy
all entry predicates. A non-qualifying reliable observation clears pending
entry confirmation. An unreliable observation pauses it until max age is
exceeded, at which point pending entry confirmation is cleared.

Entering `WATCHING_FAR_BELOW` records the final confirming observation as entry
and baseline, creates one episode ID, and emits one durable
`FAR_BELOW_WATCH_STARTED` event. Entry never creates a close candidate.

### Recovery And Boundary Clear

The following ordering is authoritative for each accepted observation:

1. Validate episode, range, config revision, distinctness, ordering, freshness,
   and reliability.
2. If `active_bin >= lower_bin`, clear the watch immediately and emit
   `FAR_BELOW_WATCH_CLEARED` with `clear_reason="in_range"`.
3. If still OOR below but `below_move_pct < farBelowWatchMovePct`, increment the
   dedicated boundary-clear count. Clear only after `farBelowConfirmTicks`
   distinct qualifying observations. A reliable observation back at or beyond
   the boundary resets this count.
4. If still beyond the watch boundary, evaluate meaningful recovery from the
   current baseline worst and update its dedicated count.
5. On confirmed meaningful recovery, retain episode entry and episode worst,
   reset the continuous-deterioration baseline to the confirming observation,
   reset baseline adverse count, boundary count, recovery count, and pending
   branch confirmation, then emit one `FAR_BELOW_RECOVERY_OBSERVED` event.
6. `far_below_last_meaningful_recovery_at` is audit metadata only. It must not
   veto branch evaluation after the baseline reset. “No recovery” means no
   confirmed recovery after the current baseline.
7. A new episode worst never moves backward. Baseline worst may reset only on a
   confirmed recovery.
8. An unreliable/duplicate/out-of-order observation neither confirms nor
   cancels recovery or boundary clear unless evidence has aged out.

### Adverse Evidence

Implement v2.1.0 R4 materiality exactly:

```text
active_bin is lower than the last counted adverse observation
OR below_move_pct worsens by at least 0.25 percentage points
OR pnl_pct worsens by at least 1.0 percentage point
```

The comparison is against the last counted adverse observation, not the current
baseline worst. The fixed constants are shared by evaluator, telemetry, and
tests. A qualifying accepted observation increments episode and baseline counts
once, even if all three predicates are true.

### Branch Confirmation

1. Emit only the canonical values
   `CONTINUING_DETERIORATION_BELOW_FAST` and
   `CONTINUING_DETERIORATION_BELOW_SUSTAINED`.
2. Do not use `fast`, `sustained`, free text, or reason parsing as identity.
3. Evaluate branch predicates against `far_below_baseline_move_pct` and
   `far_below_baseline_pnl_pct`; baseline-worst fields are recovery/extrema
   evidence and must not replace the baseline in delta formulas.
4. Fast and sustained conditions remain those in v2.1.0 R6 and R7.
5. A fast candidate first formed within the fast window records
   `far_below_fast_candidate_created_at`. It may complete confirmation after the
   window only while all current-state branch predicates continue to hold.
6. One pending branch and count are persisted. Each distinct reliable
   observation satisfying the same branch increments once. A different branch
   replaces the pending branch and restarts at one; a reliable observation that
   no longer satisfies it cancels it; unreliable data pauses until evidence
   ages out.
7. A confirmed branch emits exactly one durable `*_CLOSE_WOULD_TRIGGER` event per
   episode/baseline/branch trigger ID. Subsequent qualifying ticks do not emit
   duplicate trigger events unless a confirmed recovery creates a new baseline.
8. In v2.1.1 a confirmed branch returns a hypothetical action only. The action
   type must make transaction dispatch impossible by construction, for example
   `SHADOW_CLOSE_CANDIDATE`, not `CLOSE` plus a later mode check.

## Caller Parity And Isolation

### Shared Orchestration

Create one side-effect coordinator, separate from the pure evaluator, with this
contract:

```text
evaluateAndPersistGuard({ productionPosition, caller, scanContext, evaluatedAt })
  -> { state_result, hypothetical_action, telemetry, events, block_code }
```

Requirements:

1. `caller` is exactly `scheduled_management` or `pnl_poller` and is telemetry,
   not policy input.
2. Both callers pass the same production position shape through the same adapter,
   evaluator, persistence transition code, and branch confirmer.
3. Scheduled management invokes the coordinator for every position after
   higher-priority exits are classified and before claim/stay classification.
4. The PnL poller passes `getTrackedPosition(p.position)`, never a confirmation
   number or config object in its place.
5. For identical observation, persisted pre-state, config revision, and time,
   both callers produce byte-equivalent policy results excluding `caller`.
6. A duplicate observation seen by the second caller is a no-op, not a second
   confirmation.
7. Existing per-position management exclusion must cover state transition and
   hypothetical action recording. The coordinator itself never executes tools.
8. Exceptions are contained per position and reported without interrupting
   other position monitoring.

### Shadow Isolation

1. Guard hypothetical actions are stored separately from executable management
   actions and are never inserted into `executeManagementActions` input.
2. `executeManagementActions` rejects any guard decision code while the release
   capability constant is shadow-only, even if a malformed caller labels it
   `CLOSE`.
3. Executor safety checks independently reject guard-coded close requests in
   v2.1.1 before calling DLMM code.
4. Direct LLM/manual closes remain manual closes and may not claim a guard code
   unless they carry a valid machine-generated snapshot. They are otherwise
   unaffected.
5. Add a test spy at every close boundary proving zero calls for watch, recovery,
   candidate, confirmed hypothetical trigger, config reload, and restart flows.

## Metadata And Trigger Snapshot

When a branch becomes a confirmed hypothetical trigger, build one immutable
snapshot before later state changes. It must contain all v2.1.0 R12 fields with
these canonical names and additions:

```text
snapshot_schema_version
trigger_id
trigger_tick_id
trigger_ts
trigger_action
trigger_rule
trigger_reason
trigger_branch
trigger_episode_id
trigger_range_signature
trigger_config_revision
trigger_pnl_pct
trigger_pnl_usd
trigger_position_value_usd
trigger_unclaimed_fees_usd
trigger_token_amount
trigger_sol_amount
trigger_token_value_usd
trigger_sol_value_usd
trigger_active_bin
trigger_lower_bin
trigger_upper_bin
trigger_bin_step
trigger_below_move_pct
trigger_token_inventory_pct
trigger_source_observation_id
trigger_source_observed_at
trigger_scan_id
watch_started_at
watch_entry_tick_id
watch_entry_pnl_pct
watch_entry_move_pct
baseline_at
baseline_tick_id
baseline_pnl_pct
baseline_move_pct
baseline_worst_tick_id
baseline_worst_move_pct
baseline_worst_pnl_pct
worst_tick_id
worst_pnl_pct
worst_move_pct
last_meaningful_recovery_at
adverse_update_count
baseline_adverse_update_count
branch_confirm_count
caller
shadow_only
```

`trigger_action` is `SHADOW_CLOSE_CANDIDATE`, `trigger_rule` is
`continuing_deterioration_below`, `trigger_branch` is a canonical full decision
code, and `shadow_only` is `true`. Required fields may not be silently omitted;
snapshot construction returns a structured block if any policy/audit field is
invalid. JSON serialization followed by mutation of source objects must not
change the stored snapshot.

## Executor Preflight Remediation

Preflight is implemented and tested in v2.1.1 but cannot pass to transaction
submission because the release is shadow-only. A test-only/internal preflight
function may return `pass`; the public executor must then return
`blocked_release_shadow_only` for a guard-coded request.

The internal preflight contract retains v2.1.0 R13 outcomes and adds
`blocked_release_shadow_only` at the public boundary. It must:

1. Identify guard requests only from an exact machine field/decision code, never
   regexes over reason text.
2. Require the complete snapshot schema; identity fields are mandatory rather
   than conditionally compared when present.
3. Load the last valid effective config and require exact config revision match.
4. Perform a cache-bypassed scan carrying `scan_complete`, `scan_error`,
   `scan_id`, and source timestamps. Missing completeness metadata is
   unverifiable, not complete.
5. Return `already_closed` only after a successful complete scan or definitive
   position-account check proves absence. A failed/partial scan cannot mark local
   state closed.
6. Adapt the fresh position through the same production observation adapter and
   freshness helper used by evaluation.
7. Require exact position, episode, range signature, branch code, config
   revision, and persisted baseline identity matches.
8. Re-evaluate OOR-below, watch boundary, inventory, no recovery since baseline,
   adverse count, duration/window, additional movement from baseline entry, PnL
   drop from baseline entry, and branch confirmation.
9. Return `blocked_recovered` for in-range, boundary-clear, or confirmed recovery;
   `blocked_conditions_changed` for a no-longer-true branch;
   `blocked_stale_or_unreliable` for bad data; and
   `blocked_episode_mismatch` for identity mismatch.
10. Never use a `0.01` tolerance unless the policy defines it. Threshold equality
    uses the v2.1.0 documented `>=` behavior.
11. Emit one structured preflight record with trigger ID, fresh scan ID, outcome,
    and machine-readable failed predicates.

## Ambiguous Retry Reconciliation

Refactor close retry behavior for all automatic closes, without changing manual
close semantics beyond duplicate-submission safety.

1. Classify errors as `definite_not_submitted`, `submitted_confirmed_failure`, or
   `ambiguous_submission` based on transaction lifecycle evidence, not message
   text alone.
2. Preserve any transaction signature immediately after submission and return it
   through errors/results.
3. Before retrying an ambiguous result, query signature status and the position
   account with a fresh connection.
4. If the signature is confirmed/finalized successfully or the position account
   is definitively closed, return success/already-closed and do not retry.
5. If the signature is confirmed failed and the position remains open, a retry
   may proceed after normal fresh preflight.
6. If signature status is unknown and position status is unavailable/partial,
   return `reconciliation_pending`; do not submit again.
7. If no signature exists but submission may have reached RPC, require a complete
   fresh position/account reconciliation before retry.
8. Persist/log `close_attempt_id`, attempt number, signature, classification,
   reconciliation result, and next action. Retries retain the original trigger
   snapshot and trigger ID.
9. A per-position close-in-flight reservation spans submission and reconciliation
   and prevents another caller from submitting.

## Config Validation And Hot Reload

1. There is one exported guard schema/validator used at startup, hot reload,
   evaluator setup, and executor preflight. Delete or delegate duplicate logic.
2. Validation is atomic and requires exactly:

```text
mode in {off, shadow}; live is unsupported in v2.1.1
confirm ticks is an integer >= 2
all windows and move/PnL thresholds are finite and > 0
watch, recovery, and additional move percentages are < 100
token inventory percentage is within [0, 100]
fast window is strictly shorter than sustained window
```

3. Invalid mode or field rejects the complete candidate. No coercion, rounding,
   field fallback, or partial application is allowed.
4. Startup without a valid config uses a known compiled `off` config and emits a
   structured rejection. Hot reload preserves the last valid config.
5. Revision is a stable hash or canonical serialization of the validated
   semantic fields. Identical semantic content preserves the revision.
6. On an accepted semantic revision change, atomically install the config, clear
   every position's far-below watch and pending guard signal, and emit one reset
   event per affected episode plus one config event.
7. New evidence can start only from source observations acquired after the reload
   timestamp. No old sample can become the first tick under the new revision.
8. Switching to `off` performs the same guard-only reset and does not alter other
   pending exits. Switching back to `shadow` starts with no prior evidence.
9. If config install succeeds but state reset fails, effective mode becomes
   `off` until reset succeeds; incompatible evidence must never remain active.

## Telemetry And Downstream Attribution

Persist structured JSON events, not only formatted logs. Every event contains:

```text
event_schema_version
event_id
event_type
event_ts
position_address
pool_address
episode_id
range_signature
config_revision
source_observation_id
source_observed_at
caller
shadow_only
state_before
state_after
metrics
block_code
trigger_id
trigger_snapshot
```

Required event types are the five v2.1.0 R14 types plus
`FAR_BELOW_OBSERVATION_BLOCKED`, `FAR_BELOW_CONFIG_REJECTED`,
`FAR_BELOW_CONFIG_APPLIED`, `FAR_BELOW_EPISODE_RESET`, and
`FAR_BELOW_PREFLIGHT_RESULT`.

Requirements:

1. Every PnL forensic snapshot carries all v2.1.0 R15 fields plus observation ID,
   source timestamp, config revision, episode ID, pending branch/count, boundary
   clear count, caller, and block code.
2. Snapshot telemetry must use the coordinator result, not attempt to infer guard
   fields independently from the raw position.
3. Hypothetical trigger records retain the complete immutable trigger snapshot.
4. Lessons, close performance, pool memory, and decision audit accept canonical
   `close_class`, `decision_code`, `guard_branch`, `guard_episode_id`,
   `guard_trigger_id`, and `guard_config_revision` fields. They must not infer
   class from free-text `close_reason`.
5. The canonical close class remains
   `CONTINUING_DETERIORATION_BELOW` as defined by v2.1.0 R16. v2.1.1 records it
   only on hypothetical triggers; it creates no cooldown.
6. Later actual settlement/manual close may be linked to a hypothetical trigger
   by position/episode/trigger IDs without rewriting the original event.
7. Telemetry distinguishes trigger PnL from settlement PnL and never labels the
   former as realized or counterfactual settlement.
8. Event-write failure is visible and retried safely, but cannot block stop loss,
   emergency handling, manual close, or monitoring of other positions.

## Implementation Sequence

Each step is independently reviewable and must leave the guard shadow-only.

1. **Freeze authority.** Add release capability enforcement at coordinator and
   executor boundaries. Verify a synthetic confirmed guard action results in
   zero close calls and `blocked_release_shadow_only` at executor.
2. **Repair production shape.** Add scan metadata and canonical observation
   adapter; carry bin step and raw valuation inputs. Verify a captured production-
   shape fixture adapts successfully without tracked-value substitution.
3. **Repair state.** Add authoritative defaults, schema validation, atomic
   transitions, startup cleanup, and per-position serialization. Verify restart
   and concurrent duplicate-observation tests.
4. **Repair evaluator.** Implement distinctness/freshness, boundary clear,
   recovery reset, exact adverse floors, baseline branch math, and one branch
   confirmer. Verify deterministic table-driven transition tests.
5. **Unify callers.** Invoke the coordinator from scheduled management and PnL
   poller, preserving higher-priority exits. Verify parity and no double count.
6. **Repair evidence.** Add immutable snapshots, structured events, forensic
   fields, and downstream machine attribution. Verify one trigger ID can be
   traced through every output.
7. **Repair preflight/retry.** Implement exact internal preflight and ambiguous
   reconciliation while retaining the public shadow-only block. Verify no retry
   occurs under unknown transaction status.
8. **Consolidate config.** Use one validator and reset episodes on revision.
   Verify invalid/identical/changed reload scenarios.
9. **Integrate tests.** Add all focused tests to `npm test`, run syntax, focused,
   full, production-fixture replay, and shadow soak checks.

## Test Matrix

All rows are required. Tests must assert exact machine outputs and side effects;
source-text substring tests do not satisfy this matrix.

| Area | Required cases | Required assertion |
|---|---|---|
| Production shape | Real captured/redacted PnL object; missing bin step; conflicting tracked step; missing raw price/amount; SOL-only; token-only; mixed inventory; zero total | Adapter either produces the exact canonical object or a named block; no `NaN`/alias fallback |
| OOR/math | Equality at lower; below; above; steps 50/80/100; unsafe bins; invalid order; exponent overflow | Exact classification/formula or `UNKNOWN`; never throws |
| Freshness | Fresh; exactly max age; one ms stale; future within/beyond skew; local refetch of old source timestamp | Only contract-compliant observations are accepted |
| Identity | Duplicate ID; equal timestamp; older timestamp; new ID with identical content; material new content; second caller sees same sample | No count changes for non-distinct data; one count for one accepted observation |
| Watch entry | One threshold tick; confirmed distinct ticks; predicate breaks; unreliable pause; aged-out pending evidence | One start event only after configured confirmation; never a trigger |
| Persistence | New position; patch; unchanged patch; unknown key; save error; restart valid/invalid schema; wrong range/revision; concurrent writes | Valid state survives; invalid guard-only state clears; no lost updates |
| Boundary clear | In-range; below watch boundary for one/confirmed ticks; rebound beyond boundary between ticks; duplicate clear sample | Immediate in-range clear; confirmed boundary clear; one clear event |
| Recovery | Below threshold; confirmed distinct recovery; duplicate recovery tick; PnL-only recovery; later collapse after reset | Correct baseline reset; historical worst retained; later branch remains eligible |
| Adverse count | Lower bin only; 0.24/0.25 move; 0.99/1.0 PnL; all predicates; duplicate/out-of-order | Exact v2.1.0 floors and at most one increment per observation |
| Fast branch | Before/at/after window; all gates; each gate missing; candidate created in window and confirmed after | Canonical fast code only when every condition and confirmation holds |
| Sustained branch | Before/at duration; duration only; all gates; each gate missing | Canonical sustained code only when every condition and confirmation holds |
| Priority | Emergency, hard safety, stop loss, trailing TP, guard candidate, OOR above, low yield combinations | Existing higher-priority reason wins; guard cannot delay it |
| Caller parity | Same fixture through both callers; poller then manager; manager then poller; one caller exception | Equivalent result, one state transition/event, other positions continue |
| Shadow isolation | Entry, recovery, candidate, confirmed trigger, malformed executable guard action, executor guard request | Zero transaction/tool calls; public executor returns shadow-only block |
| Trigger snapshot | Complete snapshot; missing required field; mutate source after build; JSON round trip | Exact schema, canonical branch, immutable retained values |
| Preflight internal | Valid; recovered; changed branch; stale; partial scan; complete absence; episode/range/revision/baseline mismatch | Exact structured v2.1.0 R13 outcome and failed predicates |
| Retry reconciliation | Definite pre-submit fail; signature success; signature failure/open; unknown signature/open; unavailable account; concurrent caller | Retry only after confirmed-safe reconciliation; at most one ambiguous submission |
| Config | Valid off/shadow; live; invalid mode; confirm 1/2; NaN; bounds; equal windows; invalid reload; identical reload; changed reload | Atomic reject/apply, stable revision, required state reset, no inherited evidence |
| Telemetry | Every transition/block; event write failure; hypothetical-to-actual link; downstream serialization | Required IDs/fields survive and failures do not block independent exits |
| Restart | Pending entry, active watch, pending recovery, pending branch, confirmed hypothetical trigger | No duplicate count/trigger; valid state resumes; stale evidence ages out |
| Regression | OOR-above timeout; OOR-below elapsed time; stop loss; trailing TP; claim; manual close | Existing behavior preserved; elapsed OOR-below time alone never closes |
| Historical replay | Benny, nice, Mouse, MrSue, BULLCAT, POB using source timestamps/IDs | Deterministic audit report; no settlement claims from snapshots |

The default `npm test` command must execute the focused v2.1.1 suite. A test that
temporarily accesses repository `state.json` is unacceptable; tests must inject
or isolate all persistence paths and leave the worktree unchanged.

## Rollout

1. Implement behind the v2.1.1 compile-time/release capability
   `guard_live_authority=false`.
2. Deploy with effective `continuingDeteriorationMode="shadow"` only after the
   full test matrix passes.
3. Start a new config revision and discard all v2.1.0 guard evidence because its
   identity and production-shape contracts are not trustworthy.
4. Run the six historical episodes and archive the deterministic replay report.
5. Run shadow observation for at least three complete new far-below episodes or
   30 days, whichever provides reviewable evidence first. Time alone does not
   satisfy acceptance and does not promote mode.
6. Review adapter block rates, duplicate/stale rates, caller parity, state resets,
   recovery/clear behavior, hypothetical triggers, preflight outcomes, and
   reconciliation events.
7. Roll back by setting mode to `off`; this clears guard-only state and requires
   no process downgrade.
8. Live enablement, if desired, requires a separate reviewed PRD/release after
   v2.1.1 acceptance. It must remove the release capability block explicitly;
   changing config alone can never enable live behavior.

## Acceptance Criteria

v2.1.1 is accepted only when all criteria are evidenced.

1. `npm test` includes and passes the v2.1.1 suite; syntax and full existing tests
   pass with no regression attributable to this change.
2. A redacted production-shape fixture reaches watch, recovery, fast, and
   sustained paths without test-only fields or tracked-data substitutions.
3. Both callers use the same adapter/coordinator/evaluator, and parity tests prove
   one production sample is counted once across callers.
4. Every persisted guard field has one authoritative default and schema; restart,
   invalid-state cleanup, save failure, and concurrent update tests pass.
5. Duplicate, stale, out-of-order, and content-identical refetches cannot advance
   entry, recovery, adverse, boundary, or branch counts.
6. In-range clears immediately; crossing inside the watch boundary clears only
   after distinct confirmation; confirmed recovery resets the baseline without
   preventing a later deterioration branch.
7. Branch codes are canonical end to end, branch deltas use baseline entry, and
   internal preflight returns `pass` for a fully valid synthetic case.
8. Public executor and all coordinator paths prove zero guard-caused close/tool/
   transaction calls and return/record shadow-only outcomes.
9. Every confirmed hypothetical trigger has one immutable complete snapshot and
   one trigger ID traceable through structured events, forensic telemetry, and
   downstream attribution fields.
10. Invalid/live config is rejected atomically; identical reload retains state;
    semantic revision clears all guard evidence before accepting new samples.
11. Ambiguous close tests prove no second submission occurs until signature and
    position state establish that retry is safe.
12. OOR-above timeout still behaves as before, elapsed OOR-below time alone does
    not close, and stop loss/manual/emergency paths remain available during every
    guard failure mode.
13. Historical replay is deterministic and reports watch start, recovery,
    boundary clear, branch candidate, confirmed hypothetical trigger, trigger
    PnL, actual close reason, and actual settlement as distinct fields.
14. Shadow review finds no unexplained duplicate triggers, missing required
    snapshot fields, caller divergence, invalid inherited state, or guard-caused
    transaction attempt.
15. Operator approval records acceptance of v2.1.1 shadow remediation only. It
    does not approve live authority.

## Definition Of Done

The remediation is done when Meridian can evaluate the v2.1.0 policy against its
actual production position shape, persist and replay coherent shadow episodes,
produce identical results from both management paths, and prove at every
execution boundary that v2.1.1 cannot submit a guard close. Any inability to
demonstrate those properties keeps the guard `off` or `shadow` and blocks a
future live-enablement review.
