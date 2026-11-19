# Meridian v2.1.0 Plan

## Title

Close persistently deteriorating OOR-below positions before the emergency stop
loss while preserving credible rebound opportunities.

## Status

Re-reviewed for failure handling and implementation simplicity. Ready for
operator approval, but not implemented.

## Version

`v2.1.0`

This is a minor release because it introduces a new deterministic on-chain exit
policy. A position may close before `stopLossPct` when its post-range price path
shows continuing deterioration without observable recovery. The release does
not change the configured `stopLossPct` value.

## Background

Meridian currently deploys single-sided SOL into a `bid_ask` range below the
active bin. In the supported token-X/SOL orientation:

```text
OOR above -> position is normally almost entirely SOL
OOR below -> position is normally almost entirely token X
```

Once a position is below its lower bin and token-only, it no longer earns LP
fees unless price returns to the range. Waiting below range is therefore a
directional mean-reversion bet, not active fee farming.

The operator wants Meridian to preserve valid rebound opportunities but close
without waiting for the `-50%` stop loss when the token keeps falling and there
is no observable recovery in its trajectory.

An unconditional close at a fixed distance such as 12 bins is not acceptable.
The distance must begin an evaluation period, not immediately liquidate the
position.

## Evidence

Tick-level data available for July 19-20 contains:

```text
132,478 PnL ticks
61 distinct positions
8 positions observed OOR below
6 positions reached at least lower_bin - 12
```

All six sufficiently evidenced positions used bin step 100 and were token-only
at their first lower-12 observation.

| Position | PnL at first lower-12 | Actual settled PnL | Outcome |
|---|---:|---:|---|
| Mouse-SOL | -13.28% | -35.68% | No recovery |
| MrSue-SOL | -10.33% | +2.38% | Recovered |
| Benny-SOL | -20.10% | -51.42% | No recovery |
| BULLCAT-SOL | -17.41% | +4.21% | Recovered |
| POB-SOL | -13.39% | +3.82% | Recovered |
| nice-SOL | -14.49% | -48.96% | No recovery |

The observed frequency was evenly split, but outcome magnitude was not:

```text
Three recovered positions: approximately +$5.55 combined settlement
Three failed positions:    approximately -$73.00 combined settlement
```

The first lower-12 PnL did not separate eventual rebounds from failures. A
one-tick lower-12 rule would have closed all three eventual winners. Conversely,
waiting for `-50%` allowed severe additional damage:

```text
Benny: -20.10% at lower-12 -> -51.42% settled in about 4.3 minutes
nice:  -14.49% at lower-12 -> -48.96% settled in about 81.7 minutes
Mouse: -13.28% at lower-12 -> -35.68% settled via timed OOR
```

The guard must therefore evaluate the path after a far-below observation. It
must not infer inevitable failure from distance or PnL at one instant.

## Problem Statement

The current downside policy presents an undesirable binary choice:

1. Close immediately at a fixed far-below distance and lose documented rebound
   opportunities.
2. Rely on the `-50%` emergency stop and permit a token-only position to lose a
   large part of its value while producing no additional LP fees.

Meridian needs an intermediate deterministic exit that distinguishes a
temporary downside excursion from an ongoing collapse using reliable,
time-ordered observations.

## Goals

1. Preserve temporary and recovering OOR-below positions.
2. Detect rapid and sustained continuing deterioration after price moves
   materially below the position range.
3. Close a deteriorating position before the `-50%` emergency stop where the
   configured evidence requirements are satisfied.
4. Never close solely because a single tick crossed a bin-distance threshold.
5. Normalize distance by bin step so the risk boundary has comparable economic
   meaning across supported pools.
6. Keep stop loss, confirmed protocol emergencies, and explicit operator closes
   higher priority than this guard.
7. Use one decision function and one per-position close path from both the fast
   PnL poller and scheduled management.
8. Persist enough state and telemetry to replay every guard decision.
9. Revalidate the guard at the executor boundary before sending a close
   transaction.
10. Run the guard in shadow mode before enabling live closes.

## Non-Goals

1. Predicting with certainty whether a token will rebound.
2. Changing `stopLossPct` from `-50`.
3. Adding a generic OOR-below timeout.
4. Adding an unconditional `outOfRangeBinsToCloseBelow` liquidation.
5. Changing OOR-above policy.
6. Repositioning or rebalancing an OOR-below position.
7. Buying additional token while below range.
8. Treating fee USD velocity as authoritative while token-denominated fee
   quantities are unavailable.
9. Allowing an LLM to decide or veto the deterministic guard.
10. Backfilling reliable counterfactual settlements where only trigger-time
    snapshots exist.
11. Adding a new queue, database, worker, network service, or generalized rule
    engine.

## Policy Summary

The continuing-deterioration guard has only two persisted states:

```text
INACTIVE
  -> WATCHING_FAR_BELOW
  -> CLOSE_CANDIDATE or CLEARED
```

`CLOSE_CANDIDATE` is an evaluator result, not a third persisted state. Recovery
is an event that resets the deterioration baseline while remaining `WATCHING`.
This avoids parallel state machines for fast, sustained, and recovery paths.

Crossing the watch boundary only enters `WATCHING_FAR_BELOW`. It does not close
the position.

Two independent close branches are supported:

1. Fast collapse: catches Benny-like acceleration over a short interval.
2. Sustained deterioration: catches nice/Mouse-like declines that remain
   token-only and continue worsening over a longer interval.

Both branches require reliable observations, continuing adverse movement, no
meaningful recovery, and normal exit-signal confirmation.

## Baseline Configuration

The initial reviewed values are:

```json
{
  "continuingDeteriorationMode": "shadow",
  "farBelowWatchMovePct": 11.5,
  "farBelowMeaningfulRecoveryPctPoints": 4,
  "farBelowConfirmTicks": 2,
  "farBelowFastWindowMinutes": 5,
  "farBelowFastAdditionalMovePctPoints": 8,
  "farBelowFastPnlDropPctPoints": 10,
  "farBelowSustainedWindowMinutes": 30,
  "farBelowSustainedAdditionalMovePctPoints": 15,
  "farBelowSustainedPnlDropPctPoints": 15,
  "farBelowMinTokenInventoryPct": 95
}
```

`continuingDeteriorationMode` is exactly one of `off`, `shadow`, or `live`.
There are no separate enable/shadow booleans whose contradictory combinations
need precedence rules. Initial rollout uses `shadow`.

The baseline thresholds are calibration candidates derived from the available
step-100 incidents. They must not become live defaults until shadow replay and
acceptance criteria are satisfied.

## Definitions

### OOR below

```text
active_bin < lower_bin
```

Equality with `lower_bin` is in range.

### Price below lower boundary

Distance must be represented as a percentage rather than raw bins:

```text
below_move_pct =
  100 * (1 - active_price / lower_boundary_price)
```

If only bin IDs and bin step are available, use the exact multiplicative DLMM
relationship:

```text
below_move_pct =
  100 * (1 - (1 + bin_step / 10000) ^ (active_bin - lower_bin))
```

For negative `active_bin - lower_bin`, the result is positive.

Approximate equivalents for an 11.5% watch boundary are:

```text
bin step 50  -> about 24 bins below lower
bin step 80  -> about 15 bins below lower
bin step 100 -> about 12 bins below lower
```

Raw `12 bins` must not be used as a universal economic threshold.

### Additional adverse price movement

Changes in normalized distance are percentage-point differences:

```text
additional_move_pct_points =
  current_below_move_pct - baseline_below_move_pct
```

For example, movement from 12% below to 21% below is 9 percentage points of
additional adverse movement, not a 75% relative change.

### Token inventory percentage

```text
token_inventory_pct =
  token_value_usd / (token_value_usd + sol_value_usd) * 100
```

The guard can execute only when token and SOL values are finite and total value
is positive.

### PnL deterioration

```text
pnl_drop_pct_points = baseline_pnl_pct - current_pnl_pct
```

Example:

```text
baseline PnL = -20%
current PnL  = -32%
drop         = 12 percentage points
```

This is a percentage-point difference, not a relative percentage change.

### Meaningful recovery

A meaningful recovery occurs when `below_move_pct` improves toward the lower
boundary by at least `farBelowMeaningfulRecoveryPctPoints` percentage points
from the worst reliable price observation since the current deterioration
baseline. The improvement must persist for `farBelowConfirmTicks` distinct
reliable observations.

PnL improvement is recorded but is not a separate recovery veto. Reusing one
number as both a price percentage and a PnL percentage-point threshold creates
ambiguous semantics, and fee/accounting changes can improve PnL without a price
rebound. Price recovery is the smaller and more deterministic rule.

Returning to `active_bin >= lower_bin` fully clears the watch state.

## Product Requirements

### R1. Directional OOR classification

Every evaluated position must be classified as one of:

```text
IN_RANGE
OOR_ABOVE
OOR_BELOW
UNKNOWN
```

Classification requires finite active, lower, and upper bins. `UNKNOWN` must
not receive continuing-deterioration close authority.

### R2. Enter far-below watch state

Enter `WATCHING_FAR_BELOW` only when all conditions are true:

1. Position is `OOR_BELOW`.
2. `below_move_pct >= farBelowWatchMovePct`.
3. `token_inventory_pct >= farBelowMinTokenInventoryPct`.
4. Active/lower/upper bins, token price, SOL price, deposits, PnL, and inventory
   are finite and reliable.
5. The condition persists for `farBelowConfirmTicks` distinct observations.

Entering watch state records an observation baseline but must not generate a
live close decision.

### R3. Persist watch state

Tracked position state must retain:

```text
far_below_state
far_below_episode_id
far_below_range_signature
far_below_config_revision
far_below_started_at
far_below_entry_tick_id
far_below_entry_move_pct
far_below_entry_pnl_pct
far_below_baseline_at
far_below_baseline_tick_id
far_below_baseline_move_pct
far_below_baseline_pnl_pct
far_below_baseline_worst_tick_id
far_below_baseline_worst_move_pct
far_below_baseline_worst_pnl_pct
far_below_worst_tick_id
far_below_worst_move_pct
far_below_worst_pnl_pct
far_below_last_meaningful_recovery_at
far_below_recovery_confirm_count
far_below_adverse_update_count
far_below_baseline_adverse_update_count
far_below_last_observation_fingerprint
```

The episode worst is immutable except when a new historical low occurs. The
baseline worst resets to the confirmed recovery observation and tracks only the
new continuous-deterioration segment. Recovery evaluation must use the baseline
worst, not the historical episode worst; otherwise one recovery can repeatedly
reset the baseline. These are the minimum values needed for decisions and audit;
duplicate derived values are not persisted. State writes occur on transitions,
baseline resets, confirmation-count changes, and material extrema, not every
three-second tick. A live guard decision is not authorized if its required
state update cannot be persisted.

### R4. Track distinct adverse observations

An adverse update is counted only when a reliable observation has a strictly
later timestamp and tick ID and establishes, from the last counted adverse
observation, at least one of:

1. A lower `active_bin`.
2. At least 0.25 percentage points more `below_move_pct`.
3. At least 1.0 percentage point worse PnL.

The fixed noise floors are implementation constants, not new operator config.
Each accepted observation has a deterministic fingerprint of the raw active
bin, token/SOL prices, token/SOL amounts, and PnL inputs used by the evaluator.
A new local loop tick or fetch timestamp alone is not evidence. An unchanged
fingerprint, duplicate tick ID, or out-of-order observation does not increment
any watch, recovery, adverse, or exit-confirmation count.

### R5. Recovery handling

When meaningful recovery is confirmed:

1. Record `far_below_last_meaningful_recovery_at`.
2. Reset the single continuous-deterioration baseline to the confirmed recovery
   observation.
3. Reset the baseline adverse-update count to zero while retaining the episode
   adverse-update count for audit.
4. Clear pending continuing-deterioration exit confirmations.
5. Keep the position in watch state while it remains beyond the watch boundary.
6. Fully clear watch state when `below_move_pct < farBelowWatchMovePct` for the
   configured distinct-observation confirmation count.
7. Fully clear all state when price returns in range.

Recovery must never move the historical worst observation backward.

### R6. Fast-collapse branch

The fast branch creates a close candidate only when all conditions first become
true within `farBelowFastWindowMinutes` from the current deterioration baseline:

1. Price moves an additional `farBelowFastAdditionalMovePctPoints` percentage
   points or more below the baseline.
2. PnL deteriorates by at least `farBelowFastPnlDropPctPoints` percentage
   points from the baseline.
3. At least two distinct adverse updates are observed.
4. No meaningful recovery is confirmed after the baseline.
5. Position remains OOR below and token inventory remains at or above the
   configured minimum.
6. Current observation is reliable.

This branch is intended to detect Benny-like acceleration. Time alone is not a
trigger. Once created within the window, the candidate may finish normal exit
confirmation just after the window; it is not discarded solely because the
confirmation ticks crossed the deadline. Every confirmation observation and
executor preflight must still satisfy the branch's current-state conditions.

### R7. Sustained-deterioration branch

The sustained branch becomes eligible only when all conditions are true:

1. The current continuous deterioration period lasts at least
   `farBelowSustainedWindowMinutes`.
2. Price moves an additional `farBelowSustainedAdditionalMovePctPoints`
   percentage points or more below the deterioration baseline.
3. PnL deteriorates by at least `farBelowSustainedPnlDropPctPoints` percentage
   points from the baseline.
4. `far_below_baseline_adverse_update_count >= farBelowConfirmTicks`.
5. No meaningful recovery is confirmed after the baseline.
6. Position remains OOR below and token inventory remains at or above the
   configured minimum.
7. Current observation is reliable.

This branch is intended to detect nice/Mouse-like deterioration. Duration alone
must never close a position.

### R8. Canonical decision code and reason

The guard emits one of:

```text
CONTINUING_DETERIORATION_BELOW_FAST
CONTINUING_DETERIORATION_BELOW_SUSTAINED
```

Canonical reason example:

```text
Continuing deterioration below range (fast): price moved 21.4 percentage points farther below
the watch baseline and PnL fell 18.7 percentage points in 3.8m with no
confirmed recovery; token inventory 100%.
```

The close reason must include:

```text
branch
watch duration
entry and current normalized move
entry and current PnL
PnL percentage-point deterioration
token inventory percentage
last meaningful recovery timestamp or none
trigger tick ID
```

### R9. Exit priority and existing OOR-below timeout

The canonical priority is:

```text
1. Confirmed protocol/rug emergency
2. Hard portfolio/inventory safety limit
3. Stop loss
4. Confirmed trailing take profit
5. Continuing-deterioration guard
6. OOR-above distance/timeout policy
7. Low yield
8. Stay/claim
```

The guard must not delay or override stop loss. If stop loss and the guard are
both true on the same tick, close reason remains `STOP_LOSS`.

No OOR-below timeout or unconditional far-below close is added by this release.
The existing generic `outOfRangeWaitMinutes` close must be scoped to OOR above;
otherwise it can close OOR-below positions independently of this guard and
contradict the stated policy. OOR-below positions remain governed by protocol
emergency, hard safety, stop loss, trailing TP, this guard, low yield, and
manual close. This scope change must be covered in regression tests.

### R10. Shared authoritative evaluator

The fast PnL poller and scheduled management cycle must call the same pure guard
evaluator. Duplicate implementations with different thresholds or priority are
not allowed. Both callers must reuse the existing position-management exclusion
mechanism and a per-position close-in-flight reservation so only one caller can
submit a close. All automatic closes continue through
`executeTool("close_position", ...)`; callers must not invoke `closePosition()`
directly.

The LLM manager may receive the decision for reporting but must not approve,
reject, or rewrite it.

### R11. Existing exit confirmation

A guard decision must pass the existing persistent exit-signal confirmation
mechanism using the exact branch decision code as its signal. Confirmation count
equals `farBelowConfirmTicks`; a second confirmation setting is not introduced.

Confirmation is cancelled if branch conditions cease to hold or meaningful
recovery is confirmed. An invalid, unreliable, duplicate, or out-of-order tick
pauses confirmation without incrementing it; it does not erase already valid
evidence unless the reliable-data maximum age is exceeded.

### R12. Trigger snapshot

The close request must carry an immutable trigger snapshot containing:

```text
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
trigger_below_move_pct
trigger_token_inventory_pct
watch_started_at
watch_entry_tick_id
watch_entry_pnl_pct
watch_entry_move_pct
baseline_tick_id
baseline_pnl_pct
baseline_move_pct
baseline_worst_move_pct
baseline_worst_pnl_pct
worst_tick_id
worst_pnl_pct
worst_move_pct
last_meaningful_recovery_at
adverse_update_count
```

### R13. Executor preflight

`close_position` requests carrying either continuing-deterioration decision code
must be revalidated immediately before transaction execution.

Executor must reload the last valid guard config, then fetch a fresh matching
position with cache bypassed. It must require:

1. The fresh position scan completed without an error or partial-result marker.
2. Position still exists and remains OOR below.
3. Current active/lower/upper bins are finite and match the trigger's range
   signature.
4. Current prices, deposits, PnL, and inventory are reliable and fresh.
5. Current normalized move remains beyond the watch boundary.
6. Token inventory remains at or above the configured minimum.
7. Position has not achieved meaningful recovery relative to the persisted
   trigger/worst state.
8. The selected branch's additional price-move and PnL-drop conditions still
   hold against the persisted baseline.
9. Trigger snapshot and tracked watch state refer to the same position, range
   signature, watch episode, and config revision.

If any condition fails or cannot be verified, block the guard close. This block
must not affect independent stop-loss eligibility. A successful complete scan
that does not contain the position is treated as already closed and must not
submit a transaction. A failed or partial scan is `unverifiable`, not `already
closed`.

Preflight returns structured outcomes rather than relying on reason parsing:

```text
pass
blocked_recovered
blocked_conditions_changed
blocked_stale_or_unreliable
blocked_episode_mismatch
already_closed
error
```

Only `pass` can submit. After an ambiguous transaction result, the close path
must reconcile the position account/transaction status before retrying; it must
not blindly submit a second close.

### R14. Shadow mode

When `continuingDeteriorationMode="shadow"`:

1. Evaluate the complete state machine.
2. Persist hypothetical watch, recovery, and close events.
3. Never call `close_position` because of the guard.
4. Continue applying existing live exit policies.
5. Link hypothetical decisions to later actual settlement or recovery where
   available.

Shadow event types:

```text
FAR_BELOW_WATCH_STARTED
FAR_BELOW_RECOVERY_OBSERVED
FAR_BELOW_FAST_CLOSE_WOULD_TRIGGER
FAR_BELOW_SUSTAINED_CLOSE_WOULD_TRIGGER
FAR_BELOW_WATCH_CLEARED
```

### R15. Observability

Each PnL forensic snapshot must include:

```text
oor_side
below_move_pct
token_inventory_pct
far_below_state
far_below_watch_age_seconds
far_below_entry_pnl_pct
far_below_entry_move_pct
far_below_worst_pnl_pct
far_below_worst_move_pct
far_below_baseline_worst_pnl_pct
far_below_baseline_worst_move_pct
far_below_last_meaningful_recovery_at
far_below_adverse_update_count
far_below_baseline_adverse_update_count
far_below_observation_fingerprint
far_below_fast_condition
far_below_sustained_condition
far_below_shadow_only
```

Structured decision logs and close performance records must retain the guard
branch and trigger snapshot. Telemetry writes remain best-effort and cannot
delay an otherwise validated live close. State required to authorize that close
is not telemetry and must have been persisted successfully.

### R16. Cooldown classification

Add a distinct close class:

```text
CONTINUING_DETERIORATION_BELOW
```

It must not be collapsed into `OOR_ABOVE`, generic OOR, low yield, or stop loss.
This release records the class but does not add a new cooldown duration or alter
existing cooldown eligibility. A later reviewed release may consume it.

### R17. Hot reload and safety

Guard settings must participate in management config reload. Safety-critical
guard thresholds cannot be modified by an LLM tool call. The complete guard
config is validated and applied atomically; one invalid field rejects the new
guard config and preserves the last valid in-memory values. On startup with no
valid guard config, mode is `off`.

Validation requires:

```text
mode in {off, shadow, live}
confirm ticks is an integer >= 2
all windows and move/PnL thresholds are finite and > 0
watch/recovery/additional move percentages are < 100
token inventory percentage is within [0, 100]
fast window is shorter than sustained window
```

Only a validated semantic change to a guard setting creates a new stable
revision ID; repeatedly reloading identical content must retain the same ID.
Existing watch state from another revision is cleared, pending guard
confirmation is cancelled, and a new episode may start only from observations
collected after the reload. It must not fabricate historical observations under
new thresholds. Switching to `off` clears pending guard signals and watch state
but does not affect other exit policies.

## Technical Design

### Pure evaluation result

The evaluator should return a structured object:

```json
{
  "state": "WATCHING_FAR_BELOW",
  "should_close": false,
  "branch": null,
  "reason": null,
  "metrics": {
    "below_move_pct": 18.2,
    "token_inventory_pct": 100,
    "pnl_pct": -23.4,
    "pnl_drop_pct_points": 9.1,
    "watch_age_seconds": 184
  },
  "state_updates": {}
}
```

The function must not perform network requests, write state, send Telegram
messages, or execute tools. Callers apply state updates and actions.

The evaluator must never throw for malformed position/state input. It returns
`UNKNOWN` with a machine-readable block reason. Unexpected caller, persistence,
or executor exceptions are caught per position so monitoring of other positions
continues; they are logged and alerted without authorizing this guard.

### Baseline reset model

The watch entry is retained for audit. A meaningful recovery creates a new
continuous-deterioration baseline without deleting the original entry or worst
history. This prevents a prior recovery from permanently protecting a later
collapse while preserving the full episode timeline.

### Reliable tick contract

The guard must not use a tick when:

```text
pnl_pct_suspicious is true
price_missing is true
deposits_missing is true
active/lower/upper bin is missing
token or SOL inventory valuation is unavailable
tick ID or observation timestamp is missing, duplicated, or out of order
observation age exceeds max(15 seconds, 3 * configured PnL poll interval)
```

All numeric checks use `Number.isFinite` after explicit conversion and reject
negative raw inventory amounts or a non-positive total inventory value. Bin IDs
must be safe integers, `lower_bin <= upper_bin`, and `bin_step` must be finite
and positive. Exponentiation that yields a non-finite or out-of-range move is
`UNKNOWN`, never a close signal.

An unreliable tick pauses guard confirmation. It does not clear the watch and
does not block stop loss, protocol emergency handling, or manual close. On
restart, malformed, incomplete, wrong-version, wrong-range, or orphaned watch
state is discarded for this guard only; no historical evidence is reconstructed.

### Fee treatment

Fee USD velocity is telemetry only in v2.1.0. It must not authorize or veto a
guard close because token-denominated fees can lose USD value as token price
falls, and claims can reset unclaimed values.

### No future-knowledge claim

Reason text and notifications must say `no confirmed recovery observed`, not
`no rebound potential`. Meridian can evaluate observed trajectory but cannot
prove that a future rebound is impossible.

## Historical Calibration Expectations

The baseline design should be replayed against all six evidenced lower-12
positions before live activation.

Desired calibration direction, not guaranteed acceptance by itself:

| Position | Desired guard behavior |
|---|---|
| MrSue-SOL | Preserve recovery; no premature close |
| BULLCAT-SOL | Preserve recovery where thresholds are not fully met |
| POB-SOL | Preserve recovery where additional adverse move/PnL gates are not both met |
| Benny-SOL | Trigger fast deterioration before stop loss |
| nice-SOL | Trigger sustained deterioration before stop loss |
| Mouse-SOL | Trigger sustained deterioration before timed OOR close |

The initial thresholds were selected so the documented first-crossing data
alone cannot close any position and so additional price movement plus PnL
deterioration is required. Replay results may require threshold adjustment.

## Test Plan

### Unit tests

1. Correct OOR side classification at and around boundaries.
2. Exact bin-step-normalized move calculation for steps 50, 80, and 100.
3. Invalid bin ordering, non-positive bin step, unsafe bin IDs, NaN, Infinity,
   and exponent overflow return `UNKNOWN` without throwing.
4. Watch starts only after confirmed reliable threshold crossings.
5. Exact threshold equality follows the documented `>=` comparisons.
6. A single far-below tick never closes.
7. Repeated identical, duplicate-ID, stale, or out-of-order observations do not count as multiple adverse
   updates.
8. Numerical noise below the fixed materiality floors does not count as adverse
   evidence.
9. Price-based meaningful recovery resets the deterioration baseline; PnL-only
   improvement does not.
10. Returning above the watch boundary clears pending guard confirmation.
11. Returning in range clears the entire watch state.
12. Fast branch requires move, PnL, adverse updates, inventory, reliability, and
   no recovery together.
13. A fast candidate created within its window may complete valid confirmation
    just after the deadline; a candidate first created after it cannot.
14. Sustained branch requires duration plus all non-time conditions.
15. Duration alone never closes.
16. Distance alone never closes.
17. PnL deterioration alone never closes.
18. Mixed, negative, zero-total, or unknown inventory cannot authorize the guard.
19. Unreliable ticks pause the guard but do not block stop loss.
20. Stop loss wins when both stop loss and guard are true.
21. Trailing TP retains priority over the guard.
22. Shadow and off modes never call close execution.

### State tests

1. Watch state persists across process restart.
2. State writes occur only on transitions/material extrema.
3. Side change and re-entry clear or reset the correct fields.
4. Rebalance/new deployment cannot inherit an old watch episode.
5. Config reload does not rewrite historical watch entry values.
6. Restart with malformed, stale-version, wrong-range, or orphaned state clears
   only the guard state and does not authorize a close.
7. A required state-save failure blocks live guard authority but does not block
   stop loss or monitoring of other positions.
8. Accepted config revision changes clear prior watch evidence and pending guard
   confirmation.
9. Reloading semantically identical config does not change revision or clear an
   active watch.

### Executor tests

1. Valid continuing-deterioration close passes fresh preflight.
2. Position recovery before transaction blocks the guard close.
3. Missing position in a complete fresh scan returns `already_closed`; missing
   position in a failed or partial scan returns `blocked_stale_or_unreliable`.
4. Unreliable PnL/inventory blocks the guard close.
5. Trigger/state episode, range, or config-revision mismatch blocks the close.
6. A blocked guard close does not block a separately valid stop-loss close.
7. Manual close remains unaffected.
8. Branch conditions that no longer hold at preflight block the close.
9. Ambiguous transaction submission is reconciled before any retry.

### Historical replay tests

Replay the six documented step-100 positions from tick snapshots. Report:

```text
watch start tick
recovery events
fast branch candidate tick
sustained branch candidate tick
hypothetical trigger PnL
actual close reason
actual settlement
time saved or recovery preserved
```

Replay output is an audit artifact. Snapshot PnL must not be presented as a
guaranteed counterfactual settlement.

### Integration tests

1. Fast poller and scheduled management produce the same guard decision for
   identical state and position data.
2. Persistent exit confirmation works across ticks and restarts.
3. Trigger tick ID propagates through close action and settlement record.
4. Guard reason and class propagate to lessons and pool memory.
5. Telegram or telemetry logging failure cannot delay a validated deterministic
   close; required guard-state persistence failure blocks only this guard.
6. Concurrent fast-poller and scheduled-management candidates create at most one
   on-chain submission for a position.
7. Every automatic guard close goes through `executeTool("close_position", ...)`.
8. Existing OOR-above timeout still closes as before, while elapsed OOR-below
   time alone no longer closes.
9. An exception while evaluating one position does not stop evaluation of other
   positions.
10. Invalid hot reload is rejected atomically and preserves the last valid
    config; startup without valid config uses `off`.

## Acceptance Criteria

### Shadow-mode acceptance

1. Historical replay passes and shadow mode records at least three new complete
   far-below episodes before operator review. If three episodes are not observed
   within 30 days, the operator may accept replay plus the available shadow
   evidence explicitly; there is no silent time-based promotion.
2. Every shadow close is linked to complete reliable trigger evidence.
3. No shadow decision is caused by one tick, time alone, distance alone, or PnL
   alone.
4. Historical replay demonstrates an earlier fast signal for Benny and earlier
   sustained signals for nice and Mouse under the final calibration.
5. Historical replay does not signal before documented meaningful recovery for
   MrSue.
6. BULLCAT and POB outcomes are explicitly reviewed because they represent
   prolonged recovery cases and may expose unavoidable policy trade-offs.
7. False-close and avoided-loss estimates are reported separately and do not
   use snapshot values as guaranteed settlement.

### Live-mode acceptance

1. Operator explicitly changes `continuingDeteriorationMode` from `shadow` to
   `live` after reviewing shadow results.
2. Stop loss remains unchanged at its configured value and higher priority.
3. No generic OOR-below timer or unconditional bin-distance close exists.
4. A valid fast/sustained guard decision can close before stop loss.
5. Executor blocks the close if recovery occurs before transaction execution.
6. All close records contain branch, watch state, normalized distance,
   inventory, PnL trajectory, and trigger tick ID.
7. Focused tests pass and the full suite introduces no regression attributable
   to v2.1.0; any pre-existing unrelated failure is reported explicitly.

## Risks And Mitigations

### False close before a future rebound

No trajectory rule can know the future. Mitigate with multi-signal requirements,
meaningful-recovery resets, confirmation ticks, shadow rollout, and explicit
review of BULLCAT/POB-like recoveries.

### Threshold overfitting

The calibration sample contains only six positions and only bin step 100.
Mitigate by using normalized price distance, preserving config-driven
thresholds, collecting new episodes, and avoiding silent automatic tuning.

### Fast market gaps

Price may gap through all guard thresholds and stop loss between polls. The
guard reduces policy latency but cannot guarantee a fill or settlement value.
Keep the fast PnL poller and final executor revalidation.

### Stale repeated PnL observations

Multiple poll ticks may contain the same upstream market observation. Require
distinct adverse updates and timestamps rather than counting raw loop
iterations as independent evidence.

### Price or deposit outages

Fail closed for this new destructive guard when required data is unavailable.
Do not disable emergency stop loss or manual close.

### Token inventory valuation error

Require finite token and SOL prices and persist raw amounts and values in the
trigger snapshot. Block guard execution when inventory consistency cannot be
verified.

### Position-slot opportunity cost

Positions waiting for recovery remain token-only and fee-inactive. Record watch
duration and inactive capital-hours for later policy evaluation.

### Conflicting exit engines

Centralize the guard in one evaluator and enforce a canonical priority order.
Do not duplicate fast-poller and manager logic.

### Duplicate or ambiguous close submission

Concurrent pollers or a transaction timeout can make submission outcome
unclear. Reuse the existing management exclusion, add one per-position
in-flight reservation, and reconcile on-chain state before retry. Never infer
failure from a client timeout alone.

### Corrupt state or invalid hot reload

A damaged episode or partially valid config could combine incompatible
baselines and thresholds. Validate config atomically, revision episodes, discard
invalid guard-only state, and require successful persistence before live guard
authority.

## Rollout

1. Implement state, evaluator, normalized-distance calculation, telemetry, and
   tests with live authority disabled.
2. Deploy `v2.1.0` in shadow-only mode.
3. Replay Benny, nice, Mouse, MrSue, BULLCAT, and POB.
4. Observe new live far-below episodes and review hypothetical decisions.
5. Adjust thresholds only through an explicit reviewed config change.
6. Obtain operator approval for live activation.
7. Set `continuingDeteriorationMode="live"` while retaining the same telemetry.
8. Monitor guard blocks, recoveries, settlements, and false-close
   counterfactuals.
9. Roll back live authority by setting `continuingDeteriorationMode="off"`;
   no process downgrade is required.

## Expected Files Changed During Implementation

This PRD does not change these files. The future implementation is expected to
touch:

1. `config.js`
2. `state.js`
3. `index.js`
4. `logger.js`
5. `cooldown-policy.js`
6. `pool-memory.js`
7. `lessons.js`
8. `tools/executor.js`
9. `tools/dlmm.js` only if needed to expose an explicit complete/partial fresh
   position-scan contract to executor preflight
10. focused new tests under `test/`
11. `package.json`
12. `CHANGELOG.md`
13. `meridian-docs.md`

No new tool schema, dependency, service, or persistence file is expected. If
implementation shows another production file is necessary, its need must be
documented before expanding scope.

## Reviewed Decisions Before Implementation

1. Live activation requires historical replay, at least three new complete
   shadow episodes when available, and explicit operator approval. The 30-day
   exception requires explicit approval and never activates automatically.
2. The initial sustained window remains 30 minutes. Calibration changes require
   an explicit PRD/config review; runtime does not auto-tune it.
3. Meaningful recovery is price-based only in v2.1.0. PnL recovery remains
   telemetry and an executor branch-condition check, not a second recovery
   threshold.
4. The new close class does not create a cooldown in v2.1.0.
5. Stored free-text position instructions and LLM output cannot suppress the
   guard. The operator can suppress it globally by setting mode to `off`, or can
   issue an explicit manual close. Per-position suppression is not added.
