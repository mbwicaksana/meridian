# Meridian v2.0.5 Plan

## Title

Post-claim trailing TP guard: extend cooldown to 30s + 15s trailing TP grace period to prevent false exit from stale PnL after fee claim.

## Status

Draft PRD

## Background

On 2026-07-07 at 12:10 UTC (19:10 WIB), Meridian claimed `$5.07` fees from Balloon-SOL position (`6Dq82XjV...`), then closed the same position 20 seconds later via trailing TP with `peak 6.69% → current -0.45% (dropped 7.14% >= 1.5%)`.

Timeline from logs:

1. `12:09:52.156` — peak PnL confirmed at `6.69%`
2. `12:10:02.202` — `claim_fees` start (management cycle)
3. `12:10:03.930` — `claim_fees` success (tx confirmed, claimed `$5.07`)
4. `12:10:07.114` — PnL poller skip (cooldown 12s remaining)
5. `12:10:10.109` — PnL poller skip (cooldown 9s remaining)
6. `12:10:13.179` — PnL poller skip (cooldown 6s remaining)
7. `12:10:16.157` — PnL poller skip (cooldown 3s remaining)
8. `12:10:22.217` — `TRAILING_TP` confirmed (2 ticks) — cooldown expired, PnL still stale
9. `12:10:34.128` — position closed

Root cause: v2.0.3 cooldown (`15s`) is too short. Meteora API took `>20s` to propagate `collected_fees_usd` after claim. Cooldown expired at `~12:10:17`, but PnL poller tick at `12:10:22` still read stale data:

```
trigger_pnl_pct: -0.45
trigger_pnl_pct_diff: 6.83
trigger_pnl_pct_suspicious: false    ← NOT flagged
trigger_unclaimed_fees_usd: 0        ← fee already claimed
trigger_collected_fees_usd: 0        ← API NOT yet propagated
```

The `pnl_pct_suspicious` flag did NOT fire because both `reportedPnlPct` and `derivedPnlPct` are computed from the same API response — both stale together, so `pnlPctDiff` stays small.

Close result confirmed the position was profitable: `pnl_pct: +5.91%` (`+$4.32`), `fees_earned_usd: $5.03`. The v2.0.4 fee reconciliation correctly computed final PnL, but the position should never have been closed.

Secondary bug found during investigation: `recordClaim(position_address)` in `dlmm.js:2077` is called WITHOUT the `fees_usd` argument. The `claimedAmountUsd` variable is computed on line 2076 but never passed. As a result, `total_fees_claimed_usd` in state.json stays `0` for all positions. This does not affect exit logic but produces incorrect state summaries and pool-memory records.

## Problem Statement

Meridian's PnL poller can trigger trailing TP from an artificial PnL drop caused by stale API data after the v2.0.3 cooldown expires but before the API fully propagates `collected_fees_usd`. This creates:

1. **False trailing TP close**
   - Position closed at `triggered at -0.45%` but `settled at +5.91%`
   - Real PnL was strongly positive, but bot closed anyway

2. **Profitable position killed prematurely**
   - Balloon-SOL had `59% fee/TVL` APY, was still accumulating fees
   - Closed 20s after claiming fees — operator loses future yield

3. **Incorrect `total_fees_claimed_usd`**
   - State summary shows `0` for all positions
   - Pool-memory and lessons data incomplete

## Goals

1. Prevent false trailing TP trigger within `45s` window after successful fee claim (`30s` cooldown + `15s` grace).
2. Allow Meteora API adequate time to propagate `collected_fees_usd`.
3. Keep SL fail-safe behavior intact — SL still allowed after cooldown expires (only trailing TP gated by grace).
4. Fix `recordClaim` to pass `fees_usd` so `total_fees_claimed_usd` is accurate.
5. Do not affect management cycle, screening cycle, or deploy path.

## Non-Goals

1. Implementing Layer 3 stale-data detection (compare PnL drop vs fee claimed). Deferred to v2.0.6 if Layer 1+2 insufficient.
2. Changing PnL calculation formula.
3. Changing claim logic or thresholds.
4. Making cooldown duration configurable via `user-config.json` (hardcode for now, add config key later if tuning needed).
5. Affecting management cycle cron exit checks (only PnL poller affected).

## Proposed Version

`v2.0.5`

Reasoning:

1. Targeted bugfix for confirmed false-close incident (Balloon-SOL).
2. Extends v2.0.3 cooldown mechanism — no new architectural pattern.
3. Adds grace period specifically for trailing TP (SL still fail-safe).
4. Fixes secondary `recordClaim` bug discovered during investigation.
5. No strategy or product surface change.

## Product Requirements

### R1. Extend cooldown duration 15s → 30s

The `_claimCooldownUntil` timestamp in `state.js` must be set to `Date.now() + 30000` (was `15000`).

During cooldown, PnL poller skips ALL exit checks (SL, TP, trailing TP, OOR) — same behavior as v2.0.3, just longer.

Reasoning:

1. Observed Balloon-SOL incident: API still stale at `20s` after claim.
2. `30s` provides margin for slow API propagation.
3. SL delayed by max `30s` is acceptable — at `-5%` SL, additional loss in 30s is typically `< 2%`.
4. Management cycle (every 10m) still evaluates SL independently.

### R2. Trailing TP grace period (15s after cooldown expires)

After cooldown expires, trailing TP must observe an additional `15s` grace period during which trailing TP exits are suppressed. SL and OOR checks resume normally after cooldown expires — only trailing TP is gated.

New state in `state.js`:

```js
let _claimCooldownUntil = 0;
let _trailingTpGraceUntil = 0;
```

When `setClaimCooldown()` is called:

```js
export function setClaimCooldown(ms = 30000) {
  _claimCooldownUntil = Date.now() + ms;
  _trailingTpGraceUntil = _claimCooldownUntil + 15000; // 15s grace after cooldown
}
```

New export:

```js
export function isTrailingTpGraceActive() {
  return Date.now() < _trailingTpGraceUntil;
}
```

Reasoning:

1. After cooldown expires, PnL data may still be settling for a few more seconds.
2. Trailing TP is most sensitive to artificial PnL drops (compares peak vs current).
3. SL is fail-safe — must not be delayed beyond cooldown.
4. OOR checks are position-state-based, not PnL-based — not affected by stale fee data.
5. `15s` grace = ~5 PnL poller ticks (3s interval) — enough for API to fully settle.

### R3. Grace period scope

The grace period only affects:

1. Trailing TP exit signal in `updatePnlAndCheckExits` (`state.js:655`)

The grace period does NOT affect:

1. Stop loss (SL) — fires immediately after cooldown expires
2. Take profit (TP) — fires immediately after cooldown expires
3. OOR close rules — fire immediately after cooldown expires
4. Management cycle cron
5. Screening cycle cron
6. Deploy path

### R4. Grace period in state.js trailing TP check

In `updatePnlAndCheckExits` (`state.js:655`), the trailing TP condition must include grace check:

```js
// ── Trailing TP ────────────────────────────────────────────────
if (
  !pnl_pct_suspicious &&
  pos.trailing_active &&
  !isTrailingTpGraceActive() &&    // ← NEW: skip during post-claim grace
  currentPnlPct != null &&
  Number.isFinite(Number(currentPnlPct))
) {
  // ... existing trailing TP logic ...
}
```

When grace is active and trailing TP would have fired:

1. Do NOT return exit signal.
2. Do NOT log (avoid spam — grace is expected behavior).
3. Trailing TP will re-evaluate on next tick after grace expires.

### R5. Grace period applies to all positions

Like cooldown, grace is global (not per-position). During grace:

1. Trailing TP suppressed for ALL positions with `trailing_active = true`.
2. SL, TP, OOR checks resume normally for all positions.
3. Reason: `isTrailingTpGraceActive()` is a global timestamp check — simpler and safer.

### R6. Fix recordClaim to pass fees_usd

In `tools/dlmm.js:2077`, change:

```js
// BEFORE (bug):
recordClaim(position_address);

// AFTER (fix):
recordClaim(position_address, claimedAmountUsd);
```

The `claimedAmountUsd` variable is already computed on line 2076 (`const claimedAmountUsd = claimableUsd`). It just needs to be passed as the second argument.

`recordClaim` in `state.js:237` already accepts `fees_usd` and adds it to `total_fees_claimed_usd`:

```js
export function recordClaim(position_address, fees_usd) {
  // ...
  pos.total_fees_claimed_usd = (pos.total_fees_claimed_usd || 0) + (fees_usd || 0);
  // ...
}
```

### R7. Grace period reset on restart

`_trailingTpGraceUntil` is a module-level variable initialized to `0`. On process restart, it resets automatically. No persistence needed. A restart during grace simply means the next PnL poller tick will evaluate trailing TP normally — acceptable because the claim transaction will have fully propagated by then.

### R8. Multiple claims extend grace

If a second `claim_fees` succeeds while grace is already active:

1. `setClaimCooldown()` refreshes both `_claimCooldownUntil` and `_trailingTpGraceUntil`.
2. Grace extends from the latest claim.
3. Same behavior as v2.0.3 cooldown extension.

### R9. Logging requirements

Minimum useful log outcomes:

1. Cooldown skip (per tick) — same as v2.0.3:
   - `[PnL poll] Skipping exit check — claim cooldown (Xs remaining)`
2. Grace period active — no explicit log needed (trailing TP simply does not fire).
3. Grace period expire — no explicit log needed (trailing TP resumes implicitly).
4. `recordClaim` fix — no new log needed (existing claim log already shows amount).

### R10. close_position internal claim

`close_position` in executor performs an internal fee claim before removing liquidity. This internal claim does NOT set cooldown or grace (same as v2.0.3 R10). After `close_position` succeeds, the position is gone and no further exit checks run.

## Technical Design

### State changes (state.js)

```js
// Existing (v2.0.3)
let _claimCooldownUntil = 0;

// New (v2.0.5)
let _trailingTpGraceUntil = 0;

// Modified
export function setClaimCooldown(ms = 30000) {  // was 15000
  _claimCooldownUntil = Date.now() + ms;
  _trailingTpGraceUntil = _claimCooldownUntil + 15000;
}

// Existing (unchanged)
export function isClaimCooldownActive() {
  return Date.now() < _claimCooldownUntil;
}

// Existing (unchanged)
export function claimCooldownRemaining() {
  return Math.max(0, Math.ceil((_claimCooldownUntil - Date.now()) / 1000));
}

// New
export function isTrailingTpGraceActive() {
  return Date.now() < _trailingTpGraceUntil;
}
```

### Trailing TP check (state.js:655)

```js
// ── Trailing TP ────────────────────────────────────────────────
if (
  !pnl_pct_suspicious &&
  pos.trailing_active &&
  !isTrailingTpGraceActive() &&
  currentPnlPct != null &&
  Number.isFinite(Number(currentPnlPct))
) {
  const peakPnlPct = Number(pos.peak_pnl_pct ?? 0);
  const safePeakPnlPct = Number.isFinite(peakPnlPct) ? peakPnlPct : 0;
  const safeCurrentPnlPct = Number(currentPnlPct);
  const dropFromPeak = safePeakPnlPct - safeCurrentPnlPct;
  const dropThreshold = getDynamicTrailingDrop(safePeakPnlPct, mgmtConfig);
  if (dropFromPeak >= dropThreshold) {
    return {
      action: "TRAILING_TP",
      reason: `Trailing TP: peak ${safePeakPnlPct.toFixed(2)}% → current ${safeCurrentPnlPct.toFixed(2)}% (dropped ${dropFromPeak.toFixed(2)}% >= ${dropThreshold}%)`,
      needs_confirmation: true,
      peak_pnl_pct: safePeakPnlPct,
      current_pnl_pct: safeCurrentPnlPct,
      drop_from_peak_pct: dropFromPeak,
      drop_threshold_pct: dropThreshold,
    };
  }
}
```

### recordClaim fix (dlmm.js:2077)

```js
// BEFORE:
recordClaim(position_address);

// AFTER:
recordClaim(position_address, claimedAmountUsd);
```

### index.js PnL poller (no change)

The PnL poller in `index.js` already checks `isClaimCooldownActive()` and skips all exit checks during cooldown. No change needed — the grace period is enforced inside `updatePnlAndCheckExits` in `state.js`.

### executor.js (no change)

The `setClaimCooldown()` call in `executor.js:1018` already happens on `claim_fees` success. No change needed — the new grace period is set automatically inside `setClaimCooldown()`.

## Bug Risks And Mitigations

### B1. Grace period blocks real trailing TP during genuine crash

Risk:
1. Market crashes right after claim, trailing TP delayed by up to 15s (grace period).

Mitigation:
1. 15s delay is acceptable — trailing TP drop threshold is `1.5%`, additional drop in 15s is typically `< 1%`.
2. SL still fires immediately after cooldown expires (grace only affects trailing TP).
3. Management cycle (every 10m) still evaluates exits independently.
4. After grace expires, trailing TP fires immediately if PnL genuinely dropped.

### B2. Cooldown 30s blocks real SL during genuine crash

Risk:
1. Market crashes right after claim, SL delayed by up to 30s.

Mitigation:
1. 30s delay at `-5%` SL — additional loss typically `< 2%`.
2. Management cycle (every 10m) still evaluates SL independently.
3. After cooldown expires, SL fires immediately if PnL genuinely below threshold.
4. v2.0.3 accepted 15s SL delay — 30s is a modest extension with much better stale-data coverage.

### B3. Grace period never expires

Risk:
1. Bug in grace logic leaves `_trailingTpGraceUntil` stuck.

Mitigation:
1. Grace is a simple timestamp comparison — no timer to clear.
2. `Date.now()` always advances.
3. No `finally` or cleanup needed.

### B4. recordClaim fix breaks existing behavior

Risk:
1. Passing `claimedAmountUsd` changes state.json format or breaks downstream consumers.

Mitigation:
1. `recordClaim` already accepts `fees_usd` as second arg — function signature unchanged.
2. `total_fees_claimed_usd` was always `0` before (bug) — fixing it only makes data more accurate.
3. State summary (`getStateSummary`) already reads `total_fees_claimed_usd` — will now show correct value.

### B5. Multiple claims extend grace indefinitely

Risk:
1. Rapid successive claims keep extending grace period.

Mitigation:
1. Unlikely in practice — claims require `$5` minimum unclaimed fees per position.
2. Even if extended, each extension is only `45s` (30s cooldown + 15s grace).
3. Acceptable behavior for v2.0.5.

### B6. Peak confirmation during grace

Risk:
1. Legitimate peak during grace not recorded.
2. Trailing TP may not arm correctly later.

Mitigation:
1. Peak confirmation (`confirmPeak`) runs normally during grace — only trailing TP exit is suppressed.
2. Grace is `15s` = ~5 PnL poller ticks — minor gap.

### B7. close_position failure after internal claim

Risk:
1. `close_position` fails after its internal fee claim succeeds, position remains open with stale PnL.

Mitigation:
1. Same as v2.0.3 R10 — out-of-scope, rare edge case.
2. `close_position` internal claim does NOT set cooldown/grace.

## Acceptance Criteria

### Functional

1. After successful `claim_fees`, PnL poller must skip ALL exit checks for `30s` (cooldown).
2. After cooldown expires, SL/TP/OOR checks must resume normally.
3. After cooldown expires, trailing TP must be suppressed for additional `15s` (grace).
4. After grace expires, trailing TP must resume normally.
5. Management cycle must not be affected by cooldown or grace.
6. Screening cycle must not be affected.
7. Deploy path must not be affected.
8. `recordClaim` must pass `claimedAmountUsd` to `recordClaim()`.
9. `total_fees_claimed_usd` in state.json must accumulate correctly across claims.

### Logging

1. `Skipping exit check — claim cooldown (Xs remaining)` must appear during cooldown (same as v2.0.3).
2. No explicit log for grace period — trailing TP simply does not fire.
3. No log spam.

### Regression Safety

1. SL must still fire after cooldown expires if PnL is genuinely below threshold.
2. Trailing TP must still arm after cooldown if peak is reached.
3. Trailing TP must still fire after grace expires if PnL genuinely dropped.
4. OOR checks must resume after cooldown expires (not gated by grace).
5. Existing TP spike guard (v2.0.1) remains unaffected.
6. Existing shared discovery cache (v2.0.2) remains unaffected.
7. Existing fee reconciliation (v2.0.4) remains unaffected.
8. v2.0.3 cooldown mechanism remains intact — only duration and grace added.

## Test Plan

### Logic tests

1. `setClaimCooldown()` sets `_claimCooldownUntil` to `Date.now() + 30000`.
2. `setClaimCooldown()` sets `_trailingTpGraceUntil` to `Date.now() + 45000`.
3. `isClaimCooldownActive()` returns `true` for 30s after `setClaimCooldown()`.
4. `isTrailingTpGraceActive()` returns `true` for 45s after `setClaimCooldown()`.
5. `isTrailingTpGraceActive()` returns `true` for 15s after `isClaimCooldownActive()` returns `false`.
6. `setClaimCooldown()` called twice extends both timestamps from latest call.
7. `recordClaim(position_address, 5.07)` adds `5.07` to `total_fees_claimed_usd`.

### Integration-style tests

1. Mock `claim_fees` success → verify PnL poller skips for 30s.
2. Wait 31s after claim → verify SL/TP/OOR checks resume, trailing TP still suppressed.
3. Wait 46s after claim → verify trailing TP resumes.
4. Mock `claim_fees` success → verify `total_fees_claimed_usd` increased by claimed amount.

### Runtime verification

1. Start Meridian with open positions.
2. Wait for management cycle to claim fees.
3. Verify log shows `Skipping exit check — claim cooldown (Xs remaining)` for 30s.
4. Verify after 30s, exit checks resume but no trailing TP fires for 15s.
5. Verify after 45s, trailing TP can fire if PnL genuinely dropped.
6. Verify `getStateSummary` shows correct `total_fees_claimed_usd`.

## Rollout Notes

1. No new config key required — cooldown hardcoded at `30s`, grace at `15s`.
2. If tuning needed later, can add `config.pnl.claimCooldownMs` and `config.pnl.trailingTpGraceMs` in future patch.
3. This patch does not change claim frequency or thresholds.
4. This patch does not affect v2.0.1 TP spike guard, v2.0.2 shared discovery cache, v2.0.3 cooldown mechanism, or v2.0.4 fee reconciliation.
5. `recordClaim` fix is a one-line change — no migration needed for state.json (existing `0` values will start accumulating correctly).

## Incident Reference

- Date: 2026-07-07 12:10 UTC (19:10 WIB)
- Position: `6Dq82XjVkyqcFRFAZAcAUhf3wRtmuVGB57Wt14v8SGF7`
- Pool: Balloon-SOL (`FukRRFyMnggH6ZYPLEFZeDrJqGYnLJYuiH1kvywtErhF`)
- Claim tx: `58xcFrPVmyLDYju1kPmZZKbwQdmBxEQzC3UEHrhT9LAugBqWcYVJZeu9krmQsXtqFo5h6X18iqnatywCixrNqJ9b`
- Claim amount: `$5.07`
- Trigger PnL: `-0.45%` (artificial drop after claim, 20s after claim success)
- Settled PnL: `+5.91%` (actual position was profitable)
- Time between claim success and trailing TP trigger: `20 seconds`
- v2.0.3 cooldown expired at `~17s` — PnL poller tick at `22s` read stale data
- `pnl_pct_suspicious: false` — both reported and derived PnL stale together, diff small
