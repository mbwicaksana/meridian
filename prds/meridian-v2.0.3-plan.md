# Meridian v2.0.3 Plan

## Title

Post-claim cooldown: prevent false stop-loss trigger when PnL engine reads stale balances immediately after fee claim.

## Status

Draft PRD

## Background

On 2026-07-06 at 12:40 UTC (19:40 WIB), Meridian claimed `$5.14` fees from ACM-SOL position (`7Hg2oQKW...`), then closed the same position 8 seconds later with `Stop loss: PnL -5.81% <= -5%`.

Timeline from logs:

1. `12:40:01.700` — `claim_fees` start
2. `12:40:03.814` — `claim_fees` success (tx confirmed on-chain)
3. `12:40:09.813` — PnL poller tick reads `pnl_pct = -5.81%`
4. `12:40:09.813` — `STOP_LOSS` confirmed (2 ticks)
5. `12:40:18.651` — `close_position` executed

Root cause: after fee claim, `balances_usd` drops because fees have been withdrawn from the position. But `collected_fees_usd` in the PnL API response has not yet propagated the claim transaction. The PnL formula effectively sees:

```
balances_usd (dropped) + collected_fees_usd (stale 0) - deposits_usd (unchanged)
= artificial PnL drop
```

This caused PnL to swing from `~0%` to `-5.81%` in a single tick, triggering stop-loss.

Key evidence from trigger snapshot:

```json
{
  "trigger_pnl_pct": -5.81,
  "trigger_pnl_pct_diff": 7.17,
  "trigger_pnl_pct_suspicious": false,
  "trigger_unclaimed_fees_usd": 0,
  "trigger_collected_fees_usd": 0
}
```

- `pnl_pct_diff: 7.17` — massive single-tick swing
- `pnl_pct_suspicious: false` — not flagged because deposits and price were present
- `collected_fees_usd: 0` — claim not yet reflected in API

## Problem Statement

Meridian's PnL poller can trigger stop-loss (and potentially trailing TP) from an artificial PnL drop caused by stale API data immediately after a successful fee claim. This creates two failures:

1. **False stop-loss close**
   - Position closed at `triggered at -5.81%` but `settled at +0.76%`
   - Real PnL was positive, but bot closed anyway

2. **Premature exit after claim**
   - Fees just claimed, then position immediately closed
   - Operator loses the position that was still profitable

## Goals

1. Prevent false SL/TP/OOR exit triggers within a short grace period after successful fee claim.
2. Allow PnL engine time to propagate claim transaction data.
3. Keep SL fail-safe behavior intact after cooldown expires.
4. Do not affect management cycle, screening cycle, or deploy path.

## Non-Goals

1. Changing PnL calculation formula.
2. Changing claim logic.
3. Adding SL spike guard (separate future patch).
4. Changing `minClaimAmount` or claim thresholds.
5. Affecting management cycle cron exit checks (only PnL poller is affected).

## Proposed Version

`v2.0.3`

Reasoning:

1. This is a targeted bugfix for a confirmed false-close incident.
2. No strategy or product surface change.
3. No new config knobs required for initial patch.
4. Behavior change is minimal: 15-second pause on exit checks after claim only.

## Product Requirements

### R1. Post-claim cooldown state

Meridian must maintain a cooldown timestamp that activates after any successful `claim_fees` execution.

Minimum state:

1. `_claimCooldownUntil` — epoch ms timestamp
2. initialized to `0` (no cooldown active)

### R2. Cooldown activation

When `claim_fees` tool succeeds, Meridian must set:

```
_claimCooldownUntil = Date.now() + 15000
```

Selected cooldown duration: `15s`

Reasoning:

1. Meteora portfolio API typically takes `10-15s` to propagate on-chain changes.
2. Observed incident had `6s` between claim success and false SL trigger.
3. `15s` provides adequate margin without excessive delay.
4. `10s` is too tight — API may still return stale data.

### R3. Cooldown scope

The cooldown must only affect:

1. PnL poller exit signal checks (`_pnlPollBusy` interval path in `index.js`)

The cooldown must NOT affect:

1. Management cycle cron
2. Screening cycle cron
3. Opportunity poller
4. Deploy path
5. Any other tool execution

### R4. Cooldown behavior in PnL poller

When `_claimCooldownUntil > Date.now()`, the PnL poller must:

1. Still fetch positions (for logging and state visibility)
2. Skip peak confirmation (`confirmPeak`) and exit signal evaluation (`updatePnlAndCheckExits`, `getDeterministicCloseRule`, `registerExitSignal`)
3. Log one summary line per skipped poller tick:
   - `[PnL poll] Skipping exit check — claim cooldown (Xs remaining)`

When cooldown expires:

1. Normal exit signal evaluation resumes
2. If PnL is genuinely below SL threshold, SL fires normally
3. No catch-up or retroactive evaluation of skipped ticks

### R5. Cooldown applies to all positions

The cooldown is global, not per-position. During cooldown:

1. Exit checks are skipped for ALL positions, not just the claimed one.
2. Reason: PnL engine returns all positions in one batch, and claim may affect `balances_usd` for the claimed pool's position only. But skipping all is safer and simpler.
3. 15 seconds is short enough that skipping all positions is acceptable.

### R6. Multiple claims in quick succession

If a second `claim_fees` succeeds while cooldown is already active:

1. Cooldown timestamp must be refreshed to `Date.now() + 15000`
2. This extends the cooldown from the latest claim

### R7. Logging requirements

Minimum useful log outcomes:

1. Cooldown activated:
   - `[PnL poll] Claim cooldown activated for 15s`
2. Cooldown skip (per tick):
   - `[PnL poll] Skipping exit check — claim cooldown (12s remaining)`
3. Cooldown expired (first normal tick after cooldown):
   - no explicit log needed — normal exit check resume is implicit

### R8. Management cycle claim also sets cooldown

If `claim_fees` is executed from management cycle (not PnL poller), the cooldown must still be set. This ensures:

1. The next PnL poller tick after a management-cycle claim also respects the cooldown.
2. All claim paths set the same `_claimCooldownUntil`.

Management cycle evaluates exits **before** executing claim actions (code at `index.js:412-414` runs `updatePnlAndCheckExits` during position data preparation, before `executeManagementActions` at `index.js:474`). Therefore, management cycle cannot be affected by stale PnL from a claim executed in the same cycle.

### R9. Cooldown state ownership

Selected approach: put `_claimCooldownUntil` state and `setClaimCooldown()` in `state.js`, not `index.js`.

Reasoning:

1. `state.js` is already imported by both `index.js` and `tools/executor.js`
2. No circular dependency risk
3. `state.js` already owns position-level mutable runtime state
4. Cleanest separation

### R10. close_position internal claim

`close_position` in executor performs an internal fee claim before removing liquidity. This internal claim does NOT set cooldown. Reason: after `close_position` succeeds, the position is gone and no further exit checks will run. If `close_position` fails after internal claim, the position remains open with stale PnL — this is a rare edge case and is out-of-scope for v2.0.3.

### R11. Cooldown reset on restart

`_claimCooldownUntil` is a module-level variable initialized to `0`. On process restart, it resets automatically. No persistence is needed. A restart during cooldown simply means the next PnL poller tick will evaluate exits normally — acceptable because the claim transaction will have fully propagated by then.

### R12. PnL poller return safety

The `return` statement inside the cooldown check is within the `try` block of the PnL poller interval callback. The `finally { _pnlPollBusy = false; }` block will always execute, ensuring the busy flag is released even when cooldown causes an early return.

## Technical Design

### New runtime state

Location: `state.js` (module-level, exported functions)

```js
let _claimCooldownUntil = 0;
```

### Cooldown activation point

In `tools/executor.js` post-tool-success callback:

- after `name === "claim_fees"` and `result.success`
- call `setClaimCooldown()` from `state.js`

All `claim_fees` executions go through `executeTool()` in `tools/executor.js`. The post-success callback catches all claim paths regardless of caller (management cycle or PnL poller). Both paths set the same cooldown.

```js
// state.js
let _claimCooldownUntil = 0;
export function setClaimCooldown(ms = 15000) {
  _claimCooldownUntil = Date.now() + ms;
}
export function isClaimCooldownActive() {
  return Date.now() < _claimCooldownUntil;
}
export function claimCooldownRemaining() {
  return Math.max(0, Math.ceil((_claimCooldownUntil - Date.now()) / 1000));
}
```

```js
// executor.js
import { setClaimCooldown } from "../state.js";
// in post-success callback:
if (name === "claim_fees" && result.success) {
  setClaimCooldown();
}
```

### Cooldown check in PnL poller

Location: `index.js` PnL poller interval callback, after `getMyPositions` fetch but before exit signal evaluation. Uses `isClaimCooldownActive()` and `claimCooldownRemaining()` from `state.js`.

```js
// after positions fetched, before exit checks:
if (Date.now() < _claimCooldownUntil) {
  const remaining = Math.ceil((_claimCooldownUntil - Date.now()) / 1000);
  log("cron", `[PnL poll] Skipping exit check — claim cooldown (${remaining}s remaining)`);
  return; // skip this tick's exit evaluation
}
```

### Where exactly in PnL poller code

Current PnL poller flow:

```js
const result = await getMyPositions({ force: true, silent: true });
for (const p of result.positions) {
  confirmPeak(p.position, p.pnl_pct, confirmTicks);
  const exit = updatePnlAndCheckExits(p.position, p, config.management);
  // ... exit signal registration ...
}
```

After fix:

```js
const result = await getMyPositions({ force: true, silent: true });

// ── Post-claim cooldown: skip exit checks ──
const inClaimCooldown = Date.now() < _claimCooldownUntil;
if (inClaimCooldown) {
  const remaining = Math.ceil((_claimCooldownUntil - Date.now()) / 1000);
  log("cron", `[PnL poll] Skipping exit check — claim cooldown (${remaining}s remaining)`);
}

for (const p of result.positions) {
  if (!inClaimCooldown) {
    confirmPeak(p.position, p.pnl_pct, confirmTicks);
    const exit = updatePnlAndCheckExits(p.position, p, config.management);
    // ... exit signal registration ...
  }
}
```

Note: `confirmPeak` is also skipped during cooldown because peak confirmation uses the same potentially-stale PnL data.

### Management cycle exit checks

Management cycle (`runManagementCycle`) also evaluates exits. For v2.0.3:

1. Management cycle does NOT check `_claimCooldownUntil`
2. Reason: management cycle runs every 10 minutes, and claim within management is immediately followed by other actions. The 15s window is primarily for PnL poller (3s interval).
3. If management cycle claims fees, it sets the cooldown for the next PnL poller tick.
4. Management cycle itself does not re-evaluate exits in the same tick after claiming.

## Bug Risks And Mitigations

### B1. Cooldown blocks real SL during genuine crash

Risk:

1. Market crashes right after claim, SL delayed by up to 15s

Mitigation:

1. 15s delay is acceptable — at `-5%` SL, additional loss in 15s is typically `< 1%`
2. Management cycle (every 10m) still evaluates SL independently of PnL poller
3. After cooldown expires, SL fires immediately if PnL is genuinely below threshold

### B2. Cooldown never expires

Risk:

1. Bug in cooldown logic leaves `_claimCooldownUntil` stuck

Mitigation:

1. Cooldown is a simple timestamp comparison — no timer to clear
2. `Date.now()` always advances
3. No `finally` or cleanup needed

### B3. Circular import (index.js ↔ executor.js)

Risk:

1. `executor.js` imports from `index.js` which imports from `executor.js`

Mitigation:

1. Cooldown state lives in `state.js` — already imported by both modules
2. No circular dependency risk
3. `state.js` already owns position-level mutable runtime state

### B3b. close_position failure after internal claim

Risk:

1. `close_position` fails after its internal fee claim succeeds, position remains open with stale PnL

Mitigation:

1. Out-of-scope for v2.0.3 — rare edge case
2. Acknowledged for future patch if it occurs

### B4. Claim from management cycle doesn't set cooldown

Risk:

1. Management cycle claims fees, PnL poller immediately reads stale data

Mitigation:

1. All `claim_fees` success paths go through `executor.js` post-success callback
2. Cooldown is set regardless of which cycle triggered the claim

### B5. Claim fails but cooldown still set

Risk:

1. `claim_fees` returns error, but cooldown activates anyway

Mitigation:

1. Only set cooldown when `result.success === true`
2. Failed claims do not change on-chain state, so no stale data risk

### B6. Multiple claims extend cooldown indefinitely

Risk:

1. Rapid successive claims keep extending cooldown

Mitigation:

1. Unlikely in practice — claims require `$5` minimum unclaimed fees per position
2. Even if extended, each extension is only 15s
3. Acceptable behavior for v2.0.3

### B7. Peak confirmation skipped during cooldown

Risk:

1. Legitimate peak during cooldown not recorded
2. Trailing TP may not arm correctly later

Mitigation:

1. 15s is ~5 PnL poller ticks (3s interval)
2. Peak confirmation uses 2-tick confirmation — skipping 5 ticks is minor
3. If price genuinely moved up during cooldown, next tick after cooldown will confirm the new peak

## Acceptance Criteria

### Functional

1. After successful `claim_fees`, PnL poller must skip exit signal checks for `15s`.
2. After cooldown expires, exit signal checks must resume normally.
3. Management cycle must not be affected by cooldown.
4. Screening cycle must not be affected by cooldown.
5. Deploy path must not be affected by cooldown.
6. Multiple claims must refresh cooldown timestamp.

### Logging

1. `Claim cooldown activated for 15s` must appear after successful claim.
2. `Skipping exit check — claim cooldown (Xs remaining)` must appear during cooldown.
3. No log spam — one summary line per skipped tick.

### Regression Safety

1. SL must still fire after cooldown expires if PnL is genuinely below threshold.
2. Trailing TP must still arm after cooldown if peak is reached.
3. OOR checks must resume after cooldown.
4. Existing TP spike guard (v2.0.1) remains unaffected.
5. Existing shared discovery cache (v2.0.2) remains unaffected.

## Test Plan

### Logic tests

1. `setClaimCooldown()` sets `_claimCooldownUntil` to `Date.now() + 15000`
2. PnL poller skips exit checks when `_claimCooldownUntil > Date.now()`
3. PnL poller resumes exit checks when `_claimCooldownUntil <= Date.now()`
4. `setClaimCooldown()` called twice extends cooldown from latest call
5. Cooldown only set on `claim_fees` success, not failure

### Integration-style tests

1. Mock `claim_fees` success → verify PnL poller skips next tick
2. Mock `claim_fees` failure → verify PnL poller does NOT skip
3. Wait 16s after claim → verify PnL poller resumes exit checks

### Runtime verification

1. Start Meridian with open positions
2. Wait for management cycle to claim fees
3. Verify log shows `Claim cooldown activated for 15s`
4. Verify subsequent PnL poller ticks show `Skipping exit check — claim cooldown`
5. Verify after 15s, normal exit checks resume
6. Verify no false SL trigger after claim

## Rollout Notes

1. No new config key required — cooldown is hardcoded at `15s` for v2.0.3.
2. If tuning is needed later, can add `config.pnl.claimCooldownMs` in future patch.
3. This patch does not change claim frequency or thresholds.
4. This patch does not affect v2.0.1 TP spike guard or v2.0.2 shared discovery cache.

## Incident Reference

- Date: 2026-07-06 12:40 UTC (19:40 WIB)
- Position: `7Hg2oQKWZuUmVGS3umwnPwtZNocx8KLig6XJHkXWzqrg`
- Pool: ACM-SOL
- Claim tx: `GHYBZREQ9YAkLvtXdxztjoRwNBupG6fcG69rFQiGUnqTNQmLL5bpLrZwL48XY8VHiEbBdpS6yS3sdz8s1dBxSu5`
- Claim amount: `$5.14`
- Trigger PnL: `-5.81%` (artificial drop after claim)
- Settled PnL: `+0.76%` (actual position was profitable)
- Time between claim success and SL trigger: `6 seconds`
