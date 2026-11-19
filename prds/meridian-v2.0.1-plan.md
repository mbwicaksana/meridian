# Meridian v2.0.1 Plan

## Title

Stabilize take-profit / stop-loss trigger correctness, preserve trigger evidence, and separate trigger-time PnL from settled close PnL.

## Status

Draft PRD

## Background

Recent production incidents show Meridian can close positions with `reason: take profit` even when final settled PnL is far below configured take-profit threshold, and in some cases negative.

Observed examples:

1. `JELLYCAT-SOL` on 2026-07-03 19:49 GMT+7
   - Telegram reported `take profit` at `+2.00%`
   - Active config `takeProfitPct = 7`
   - Internal logs recorded a sudden peak jump to `7.84%`
   - Operator verified this peak did not happen on Meteora / onchain view

2. `SEMAN-SOL` on 2026-07-03 20:26 GMT+7
   - Telegram reported `take profit`
   - Final settled PnL `-3.81%`
   - Internal state showed only `peak_pnl_pct = 0.17`, but a pending spike `pending_peak_pnl_pct = 8.02`
   - Rule 2 still fired

3. `Tsunami-SOL` on 2026-07-02 20:10 GMT+7
   - Telegram reported `take profit`
   - Final settled PnL `-5.03%`
   - Internal state showed `peak_pnl_pct = 0.29`, but `pending_peak_pnl_pct = 11.5`
   - Rule 2 still fired

Separate issue also confirmed:

4. `SEMAN-SOL` on 2026-07-03 19:55 GMT+7-ish stop-loss case
   - Stop loss triggered correctly at `-5.42%`
   - Final settled PnL improved to `-2.17%` after claim/close settlement

This proves Meridian currently mixes two different realities:

1. trigger-time PnL snapshot used to decide exit
2. settled close PnL computed after claim fees + withdrawal settle

## Problem Statement

Meridian currently allows `Rule 2: take profit` to fire from raw live `position.pnl_pct` ticks before that value is proven stable. A single or short-lived bogus spike can trigger a real close. After close completes, final settled PnL may differ materially, but Telegram and stored close reason still report the original trigger reason without enough evidence attached.

This creates three failures:

1. Incorrect closes
   - TP can trigger from bogus spikes that never existed onchain / in Meteora UI.

2. Misleading operator visibility
   - Telegram close message shows final settled PnL with original trigger reason, but no trigger snapshot.

3. Weak forensic trail
   - Logs do not preserve enough trigger-time fields to fully explain why `RULE_2` or `STOP_LOSS` fired.

## Goals

1. Prevent bogus TP closes caused by unstable `pnl_pct` spikes.
2. Preserve exact trigger-time evidence for every close.
3. Make close reason distinguish trigger-time state from final settled outcome.
4. Keep stop-loss fail-safe behavior intact.
5. Add regression coverage for all confirmed failure patterns.

## Non-Goals

1. Rewriting whole PnL engine.
2. Replacing Meteora or Jupiter data sources.
3. Changing deploy logic.
4. Redesigning Telegram UX beyond close-message clarity.

## Root Cause Summary

### Confirmed current behavior

1. `getMyPositions()` returns `position.pnl_pct` from current computed tick.
2. `confirmPeak(position, p.pnl_pct, confirmTicks)` uses that same raw tick.
3. `getDeterministicCloseRule()` uses `position.pnl_pct >= takeProfitPct` directly for Rule 2.
4. `RULE_2` does not depend on `peak_pnl_pct` being confirmed.
5. `closePosition()` persists original trigger reason, then later fetches settled closed PnL.
6. Telegram close message uses final settled PnL values together with stored close reason.

### Confirmed weakness

`pnl_pct_suspicious` in RPC path only guards:

1. missing price
2. missing deposits

It does **not** guard:

1. impossible one-tick PnL jumps
2. large mismatch between raw trigger tick and recent confirmed peak
3. large mismatch between trigger tick and settled closed PnL

## Proposed Version

`v2.0.1`

Reasoning:

1. This is bugfix / correctness hardening.
2. No protocol or product-surface expansion.
3. Behavior changes are targeted to prevent false positives, not introduce new strategy classes.

## Product Requirements

### R1. Capture trigger snapshot for every close

Before executing `close_position`, Meridian must capture and persist trigger-time evidence.

Minimum fields:

1. `trigger_ts`
2. `trigger_reason`
3. `trigger_action`
4. `trigger_rule`
5. `trigger_pnl_pct`
6. `trigger_pnl_usd`
7. `trigger_pnl_pct_derived`
8. `trigger_pnl_pct_diff`
9. `trigger_pnl_pct_suspicious`
10. `trigger_total_value_usd`
11. `trigger_unclaimed_fees_usd`
12. `trigger_collected_fees_usd`
13. `trigger_peak_pnl_pct`
14. `trigger_pending_peak_pnl_pct`
15. `trigger_pending_peak_confirm_count`
16. `trigger_trailing_active`
17. `trigger_trailing_stop_pnl_pct`
18. `trigger_active_bin`
19. `trigger_lower_bin`
20. `trigger_upper_bin`

These fields must be available in at least one durable forensic location. Preferred locations:

1. `close_position` result payload
2. decision log entry
3. optional action log summary

### R2. Separate trigger reason from settled result

Meridian must preserve both:

1. why close was triggered
2. how close settled after claim / withdrawal

Close payload and Telegram message must support wording like:

1. `Triggered by: Take profit at +7.84%`
2. `Settled at: +2.00% after fees/withdrawal settlement`

For stop-loss:

1. `Triggered by: Stop loss at -5.42%`
2. `Settled at: -2.17% after fees/withdrawal settlement`

### R3. TP must not fire from unconfirmed spike alone

`Rule 2: take profit` must no longer fire from raw `position.pnl_pct` tick alone.

Minimum safe rule for v2.0.1:

1. TP may fire only if confirmed evidence exists that threshold was truly reached.

Preferred minimum implementation:

1. `peak_pnl_pct >= takeProfitPct` and peak is already confirmed

Alternative acceptable implementation if needed:

1. current `pnl_pct >= takeProfitPct`
2. and `pending_peak_confirm_count >= confirmTicks`
3. and sanity checks pass

But simplest and safest v2.0.1 path is:

1. TP key off confirmed peak, not raw one-tick current PnL.

### R4. Keep stop-loss fail-safe unchanged

Stop loss must still be allowed even if final settled PnL later improves because fees were claimed.

Reason:

1. stop-loss is protective
2. false negative stop-loss is worse than final settled mismatch

### R5. Add TP sanity guard

Even with confirmed-peak gating, Meridian should reject obviously inconsistent TP triggers when evidence is contradictory.

Candidate guards:

1. raw `pnl_pct` jump too far above recent confirmed peak in one tick
2. raw `pnl_pct_diff` too large
3. raw trigger tick inconsistent with current derived/cached metrics

Selected v2.0.1 minimum guard:

1. `pnl.tpSpikeGuardEnabled = true`
2. `pnl.maxPnlJumpPerTickPct = 2`
3. TP must be blocked if a single-tick `pnl_pct` jump exceeds configured threshold relative to trusted baseline

For v2.0.1, trusted baseline should prefer already-confirmed state over raw current spike. Preferred baseline order:

1. confirmed `peak_pnl_pct`
2. last accepted stable TP-safe tick

v2.0.1 does not require adaptive volatility-scaled spike thresholds.

### R6. Preserve pre-close cached PnL in final close result

`closePosition()` already has access to cached snapshot data. v2.0.1 must expose this data explicitly as trigger evidence, not only as hidden fallback internals.

Fields to expose clearly in close result:

1. `trigger_pnl_pct`
2. `trigger_pnl_usd`
3. `cached_pnl_pct`
4. `cached_pnl_usd`
5. `settled_pnl_pct`
6. `settled_pnl_usd`

If trigger snapshot and cached snapshot are identical in current implementation, keep both naming only if useful. Prefer shortest clear contract.

### R7. TP must be blocked on suspicious RPC ticks by default

If `pnl_pct_suspicious = true`, TP must not fire when:

1. `pnl.tpBlockOnSuspicious = true`

This is selected as default behavior for v2.0.1.

Stop-loss fail-safe remains exempt.

### R8. New config keys and selected defaults

New config keys for v2.0.1:

1. `pnl.tpRequiresConfirmedPeak`
   - type: `boolean`
   - default: `true`

2. `pnl.tpSpikeGuardEnabled`
   - type: `boolean`
   - default: `true`

3. `pnl.maxPnlJumpPerTickPct`
   - type: `number`
   - default: `2`

4. `pnl.tpBlockOnSuspicious`
   - type: `boolean`
   - default: `true`

Optional follow-up key, not required for first rollout:

5. `pnl.maxTpPnlDiffPct`
   - type: `number | null`
   - default candidate: `5`

Backward-compatibility behavior:

1. if new keys are missing from `user-config.json`, runtime must use defaults above
2. no migration script required for initial rollout

## Technical Scope

### Primary files

1. `index.js`
   - poller close path
   - deterministic close rule path
   - management cycle mechanical closes

2. `state.js`
   - peak confirmation interaction
   - optional trigger snapshot persistence helper if needed

3. `tools/pnl.js`
   - expose better forensic data for computed PnL
   - optional suspicious / sanity support

4. `tools/dlmm.js`
   - preserve trigger snapshot into final close payload
   - separate trigger reason from settled close summary

5. `tools/executor.js`
   - feed improved payload into Telegram notify

6. `telegram.js`
   - show `triggered at` vs `settled at`

7. `test/`
   - regression coverage

## Design Direction

### Option A. Confirmed-peak TP gate

Rule 2 fires only when `tracked.peak_pnl_pct >= takeProfitPct`.

Pros:

1. Small diff
2. Directly blocks Tsunami / SEMAN class bugs
3. Naturally aligned with existing `confirmPeak()` mechanism

Cons:

1. TP may trigger slightly later than today

### Option B. Raw current-PnL TP + stronger sanity filters

Keep current trigger source but add guards around spike validity.

Pros:

1. Less strategy drift

Cons:

1. More fragile
2. Harder to reason about
3. More tuning risk

### Option C. Hybrid

Allow TP if either:

1. confirmed peak reached threshold
2. or raw current PnL reached threshold and survives stronger sanity checks for N ticks

Pros:

1. Flexible

Cons:

1. More code
2. More edge cases

### v2.0.1 choice

Pick **Option A**.

Reason:

1. shortest safe diff
2. directly addresses confirmed incidents
3. easiest to test

Selected rollout defaults:

1. `pnl.tpRequiresConfirmedPeak = true`
2. `pnl.tpSpikeGuardEnabled = true`
3. `pnl.maxPnlJumpPerTickPct = 2`
4. `pnl.tpBlockOnSuspicious = true`

Expected operator-visible tradeoff:

1. valid TP exits may close slightly later than before
2. with current poll cadence and confirm-tick model, expected extra delay is usually `3-6s`
3. in noisy cases, TP may be delayed longer until evidence becomes trustworthy

## Detailed Acceptance Criteria

### AC1. JELLYCAT false TP regression blocked

Given:

1. recent confirmed peak <= `1.50%`
2. one later raw tick spikes to `7.84%`
3. final settled PnL ends at `+2.00%`

Meridian must:

1. not fire TP from that spike unless threshold was confirmed by peak-confirm logic
2. preserve trigger snapshot if a close is manually forced anyway

### AC2. Tsunami false TP regression blocked

Given:

1. `peak_pnl_pct = 0.29`
2. `pending_peak_pnl_pct = 11.5`
3. `pending_peak_confirm_count = 1`

Meridian must:

1. not fire Rule 2 TP

### AC3. SEMAN false TP regression blocked

Given:

1. `peak_pnl_pct = 0.17`
2. `pending_peak_pnl_pct = 8.02`
3. `pending_peak_confirm_count = 1`

Meridian must:

1. not fire Rule 2 TP

### AC3b. TP blocked by configured spike guard

Given:

1. trusted baseline `pnl_pct = 1.50%`
2. raw current tick `pnl_pct = 7.84%`
3. `maxPnlJumpPerTickPct = 2`

Meridian must:

1. not fire TP from that tick
2. preserve rejected trigger evidence where forensic payload exists

### AC4. Stop-loss still closes

Given:

1. trigger-time PnL <= stopLossPct
2. settled PnL later improves due to fees

Meridian must:

1. still close
2. report `triggered at` and `settled at`

### AC5. Legit TP still works

Given:

1. confirmed peak >= `takeProfitPct`

Meridian must:

1. still close as TP

### AC6. Operator-visible reason is no longer ambiguous

Telegram close notification must show enough data to distinguish:

1. trigger-time reason
2. final settled PnL

### AC7. TP blocks on suspicious RPC ticks by default

Given:

1. `pnl_pct_suspicious = true`
2. `pnl.tpBlockOnSuspicious = true`
3. current tick otherwise looks like TP

Meridian must:

1. not fire TP

### AC8. Bounded tradeoff for valid TP delay

Given selected defaults and current poll cadence:

1. normal valid TP delay target is `3-6s`
2. longer delay is acceptable only when tick remains untrusted or unconfirmed

## Test Plan

Add regression tests for:

1. TP fired then settled below TP
2. TP fired while confirmed peak never reached threshold
3. SL fired then settled positive / less negative due to fees
4. legit TP with confirmed peak above threshold
5. trailing TP still works
6. suspicious PnL path still suppresses TP where intended
7. TP blocked when single-tick jump exceeds `maxPnlJumpPerTickPct`
8. TP allowed when move is valid under confirmed-peak rule and selected defaults

## Rollout Plan

1. Add forensic fields first
2. Add TP gating change
3. Update notification formatting
4. Add tests
5. Run full unit suite + targeted regression suite

## Risks

1. TP may trigger slightly later than before
2. Some historical lessons may still contain old ambiguous `take profit` reasons
3. If root source spike comes from upstream SDK / Jupiter / Meteora inconsistency, v2.0.1 mitigates closes but does not fully solve source math drift
4. If `maxPnlJumpPerTickPct = 2` is too strict for some highly volatile pools, valid TP may occasionally be delayed until further confirmation

## Future Work

1. Add optional debug mode for raw PnL inputs in `getMyPositions()`
2. Add one-tick spike detector in RPC PnL engine
3. Add structured trigger snapshot storage in state / JSONL for all close types
4. Consider separate `trigger_reason` and `settled_reason` fields across whole analytics pipeline

## Success Metrics

1. No new confirmed false `take profit` closes from one-tick spikes
2. All close notifications preserve trigger-time and settled-time context
3. Regression tests cover all three known incidents
4. Operator can explain each close from stored evidence without re-reading raw logs
5. Selected defaults remain operational with expected TP delay usually bounded to `3-6s`
