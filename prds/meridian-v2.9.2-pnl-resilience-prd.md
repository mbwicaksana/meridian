# Meridian v2.9.2 PnL Resilience PRD

## Status

- Owner: Meridian (operator-directed)
- Target version: 2.9.2
- Created: 2026-09-20
- Status: approved for implementation
- Scope: fix three PnL evaluation blind-spots revealed by the TIPPED-SOL
  stop-loss event (-40.44% settled), plus a roadmap item for a fourth

## SemVer Decision

This is a SemVer MINOR release, advancing from `2.9.1`.

It is MINOR because it adds new behavioral surface area (fallback PnL path
during `depositsMissing`, dynamic cache TTL, positive-exit divergence grace
period). Existing config files, position records, and trade history remain
readable; no persisted state shape is broken.

## Background: The TIPPED-SOL Event

On 2026-09-19, position `6pALnH2d` (TIPPED-SOL) deployed at 22:57:59 and
closed via stop-loss at 23:14:54, settling at **-40.44%** PnL (triggered at
-33.65%). The 307-tick snapshot analysis (`snapshots-2026-09-19.jsonl`)
revealed four contributing issues:

### Issue #2 — Reported PnL cache TTL too long (5 minutes)

`config.pnl.depositCacheTtlSec` defaults to `300` (5 minutes). The Meteora
`/pnl` API response is cached for this entire window. Throughout the
TIPPED-SOL position:

| Time | Derived PnL (on-chain) | Reported PnL (Meteora) | Diff |
|------|------------------------|----------------------|------|
| 23:06:01 | +0.22% | +0.03% | 0.19pp |
| 23:06:29 | -0.12% | +0.03% | 0.16pp |
| 23:07:04 | -0.35% | +0.03% | 0.38pp |
| 23:07:58 | -0.50% | +0.03% | 0.53pp |
| 23:09:37 | +0.58% | +0.15% | 0.43pp |
| 23:12:19 | +9.35% | +0.16% | 9.19pp |

Reported PnL stayed at +0.03% for ~6 minutes while derived swung from +0.22%
to -0.50%. The 5-minute cache made the reported value stale on every
volatility-sensitive tick.

### Issue #1 — `depositsMissing` blinds the agent for 5 minutes

When a position is freshly deployed, Meteora's `allTimeDeposits.total` is
`0` (deposit history not yet populated). This triggers:

```js
const depositsMissing = (solMode ? depositsSol : depositsUsd) <= 0;
const pnlUsd = depositsMissing ? 0 : /* ... */;
const pctUsd = depositsMissing ? 0 : /* ... */;
```

For 100 ticks (22:57:53 → 23:02:52, ~5 minutes), the agent saw:
- `pnl_pct = 0.00%`
- `pnl_pct_derived = 0.00%`
- `reported_pnl_pct = null`
- `pnl_pct_suspicious = true`

During this window, the token price rose +6.6% (from $0.001339 to $0.001438),
but the agent could not act on any positive signal. TP and trailing were
fully suppressed; only SL ran.

### Issue #3 — Positive-exit divergence blocks the only profitable exit

At 23:12:19, derived PnL suddenly showed +9.35% (caused by a bin-jump from
-459 to -479, see Issue #4). The agent attempted a positive exit but was
blocked:

- **Tick 269** (23:12:19): `cross_source_divergence` — derived=+9.35%,
  reported=+0.16%, diff=9.19pp > 5pp limit. Refresh requested.
- **Tick 270** (23:12:22): `cross_source_not_comparable` — derived=+8.67%,
  reported=-3.32% (after forced refresh, API returned negative).
- **Tick 271** (23:12:25): derived=-4.53%, token price crashed 14%.

The cross-source authority blocked both exit attempts. Three seconds later
the position was underwater, and it never recovered.

### Issue #4 — Bin-jump false spike (roadmap, not in this release)

At tick 269, the derived PnL jumped from -0.67% to +9.35% in 3 seconds
while the token price did not change ($0.0011197 at both ticks). The cause
was the active bin moving from -459 to -479 (20-bin jump), which radically
revalued the position's token inventory. This is a false positive that
should not trigger an exit without multi-tick confirmation.

This issue is complex and is deferred to a follow-up release after #1–#3
are shipped and validated.

---

## Scope

### Change 1: Dynamic Reported PnL Cache TTL (Issue #2)

**Goal:** Make the Meteora PnL cache TTL shorter and configurable, with a
volatility-aware override.

**Config keys** (all in `config.pnl` section, live-tunable via
`update_config`):

| Key | Default | Range | Purpose |
|-----|---------|-------|---------|
| `pnlDepositCacheTtlSec` | 300 → **60** | 15–300 | Base cache TTL (1 min) |
| `pnlDynamicCacheTtlEnabled` | **true** | bool | Enable volatility-scaled TTL |
| `pnlDynamicCacheTtlMinSec` | **15** | 5–60 | Floor when volatility is high |
| `pnlDynamicCacheTtlMoveThresholdPct` | **3** | 1–20 | Bin-move % that triggers shorter TTL |

**Logic:**

In `tools/pnl.js`, when `pnlDynamicCacheTtlEnabled` is true:

1. Compute `binMovePct` = absolute % change in active bin since the
   position was last seen in-range or since last tick.
2. If `binMovePct >= pnlDynamicCacheTtlMoveThresholdPct`, use
   `pnlDynamicCacheTtlMinSec` as the effective TTL instead of
   `pnlDepositCacheTtlSec`.
3. Otherwise use `pnlDepositCacheTtlSec`.

This means: when the pool is volatile (bins moving fast), the cache expires
faster and the agent gets fresher reported PnL. When calm, the longer TTL
saves API calls.

**Files:**
- `config.js`: add `pnl.dynamicCacheTtlEnabled`, `pnl.dynamicCacheTtlMinSec`,
  `pnl.dynamicCacheTtlMoveThresholdPct`; change `depositCacheTtlSec`
  default from 300 to 60; add to `reloadPnlConfig()`.
- `tools/pnl.js`: compute effective TTL dynamically in
  `fetchMeteoraPnlForPositions()`.
- `tools/executor.js`: add `pnlDepositCacheTtlSec`,
  `pnlDynamicCacheTtlEnabled`, `pnlDynamicCacheTtlMinSec`,
  `pnlDynamicCacheTtlMoveThresholdPct` to CONFIG_MAP and
  NUMERIC_CONFIG_KEYS (except the bool).

### Change 2: DepositsMissing Fallback PnL (Issue #1)

**Goal:** When `depositsMissing=true` for a freshly-deployed position,
compute a fallback PnL from deploy-time price data so the agent can see
price movement and run TP/trailing.

**Config keys** (in `config.pnl` section):

| Key | Default | Range | Purpose |
|-----|---------|-------|---------|
| `pnlDepositsMissingFallbackEnabled` | **true** | bool | Enable fallback |
| `pnlDepositsMissingFallbackMaxAgeMin` | **10** | 1–60 | Max position age (minutes) for fallback |
| `pnlDepositsMissingFallbackFloorPct` | **0** | -5–0 | Floor for fallback PnL (don't show false positives below this) |

**Logic:**

In `tools/pnl.js` `buildPosition()`, when `depositsMissing = true`:

1. Check if position age (`ageMinutes`) is within
   `pnlDepositsMissingFallbackMaxAgeMin`.
2. If yes, and both `priceX` (current token price) and the deploy-time
   token price (`tracked.deploy_price_x_usd`) are available:
   - Compute `fallbackPct = ((priceX - deployPriceX) / deployPriceX) * 100`.
   - Clamp to `pnlDepositsMissingFallbackFloorPct` (so fallback never
     shows below 0% — SL still runs from the real path).
   - Set `pnl_pct = fallbackPct`, `pnl_pct_derived = fallbackPct`.
   - Set `deposits_missing = true` (still flagged — it's not real PnL).
   - Set `pnl_pct_suspicious = false` (allow TP/trailing to evaluate).
   - Tag `pnl_fallback = "deposits_missing_price_proxy"`.
3. If position age exceeds `pnlDepositsMissingFallbackMaxAgeMin`, or
   deploy-time price is unavailable, fall back to current behavior
   (pnl_pct = 0, suspicious = true).

**Key constraint:** The fallback path does NOT affect SL. SL runs from
`state.js` `updatePnlAndCheckExits()` which uses the raw PnL value. When
fallback is active and the price drops, `fallbackPct` will be negative,
which SL can still trigger on. The floor only prevents false-negative
suppression; it does not prevent SL.

**Deploy-time price capture:** `state.js` `trackPosition()` must store
`deploy_price_x_usd` and `deploy_sol_usd` at deploy time. These come from
the deploy observation's `price_x_usd_raw` and `sol_usd_raw` fields
already available in the deploy flow.

**Files:**
- `config.js`: add three new keys to `config.pnl` + `reloadPnlConfig()`.
- `tools/pnl.js`: implement fallback in `buildPosition()`.
- `state.js`: store `deploy_price_x_usd` / `deploy_sol_usd` in
  `trackPosition()`.
- `tools/executor.js`: add three keys to CONFIG_MAP +
  NUMERIC_CONFIG_KEYS (except bool).
- `logger.js`: add `pnl_fallback` field to `buildPnlTickSnapshot()`.

### Change 3: Positive-Exit Divergence Grace Period (Issue #3)

**Goal:** When `cross_source_divergence` or `cross_source_not_comparable`
blocks a positive exit, give the agent a short grace period (N ticks) to
re-evaluate with refreshed reported PnL. If derived PnL remains strongly
positive across the grace period, allow the exit.

**Config keys** (in `config.pnl` section):

| Key | Default | Range | Purpose |
|-----|---------|-------|---------|
| `pnlPositiveExitGraceTicks` | **3** | 2–6 | Grace-period ticks after a divergence block |
| `pnlPositiveExitGraceMinDerivedPct` | **3** | 1–10 | Min derived PnL to sustain across grace period |

**Logic:**

In `index.js` `coordinatePositiveExit()`, when the cross-source authority
blocks with `cross_source_divergence` or `cross_source_not_comparable`:

1. Start (or continue) a grace episode keyed by position address.
2. Each subsequent tick where derived PnL ≥
   `pnlPositiveExitGraceMinDerivedPct` increments the grace counter.
3. If the grace counter reaches `pnlPositiveExitGraceTicks`:
   - Force a `requestMeteoraPnlRefresh()` (bypass cooldown).
   - If the refresh succeeds and the new reported PnL is still divergent
     but derived PnL is still ≥ threshold, **override the block** and
     mark the exit as eligible.
   - Tag `positive_exit_override = "grace_period_derived_sustained"`.
4. If at any tick during the grace period the derived PnL drops below
   `pnlPositiveExitGraceMinDerivedPct`, reset the grace counter.
5. If the position goes OOR or SL triggers, the grace episode is abandoned.

**Key constraint:** This override only applies to `peak_candidate` stage
(TP/trailing arming). It does NOT affect SL. SL runs independently and is
not routed through `positive-exit-authority`.

**Files:**
- `config.js`: add two keys to `config.pnl` + `reloadPnlConfig()`.
- `index.js`: implement grace episode in `coordinatePositiveExit()`.
- `tools/pnl.js`: allow `requestMeteoraPnlRefresh()` to bypass cooldown
  when called with `{ force: true }`.
- `tools/executor.js`: add two keys to CONFIG_MAP + NUMERIC_CONFIG_KEYS.
- `logger.js`: add `positive_exit_override` and `positive_exit_grace_count`
  to `buildPnlTickSnapshot()`.

### Change 4: Bin-Jump Spike Filter (Issue #4)

**Status:** implemented, default OFF (`pnlBinSpikeFilterEnabled: false`).

When derived PnL jumps > `pnlBinSpikeJumpThresholdPct` (default 5%) in a single
tick but the token price changed < `pnlBinSpikeMinPriceChangePct` (default 1%),
flag the tick as `bin_driven_spike`. Such ticks are structurally ineligible for
positive exit (`block_code: "bin_driven_spike"`) until the spike persists for
`pnlBinSpikeConfirmTicks` (default 3) consecutive ticks. SL is unaffected — it
is not routed through positive-exit authority.

**Config keys** (in `config.pnl` section):
- `pnlBinSpikeFilterEnabled` (default false)
- `pnlBinSpikeJumpThresholdPct` (default 5)
- `pnlBinSpikeMinPriceChangePct` (default 1)
- `pnlBinSpikeConfirmTicks` (default 3)

**Files:**
- `config.js`: add four keys to `config.pnl` + `reloadPnlConfig()`.
- `tools/pnl.js`: `detectBinSpike()` function + `_spikeTracker` Map, called
  from `buildPosition()`. Returns `bin_driven_spike`, `bin_spike_confirm_count`,
  `bin_spike_detected` fields on the position object.
- `positive-exit-authority.js`: `isStructurallyEligible()` rejects
  `bin_driven_spike` ticks with `block_code: "bin_driven_spike"`.
- `tools/executor.js`: add four keys to CONFIG_MAP + NUMERIC_CONFIG_KEYS
  (except the bool which goes to BOOLEAN_CONFIG_KEYS).
- `logger.js`: add `bin_driven_spike`, `bin_spike_confirm_count`,
  `bin_spike_detected` to `buildPnlTickSnapshot()`.

---

## Non-Goals

- Do not change SL trigger logic or SL percentage threshold.
- Do not change the `pnlSanityMaxDiffPct` default (stays 5pp).
- Do not remove the cross-source authority — it still blocks when
  appropriate, but gains a grace-period escape hatch.
- Do not change `positive-exit-authority.js` core classification logic.
  The grace period lives in `coordinatePositiveExit()` (the orchestrator),
  not in the authority itself.
- Do not change the structural eligibility checks
  (`isStructurallyEligible`).
- Do not persist grace-episode state to `state.json` — it is ephemeral
  (in-memory `_positiveExitEpisodes` map), same as the current episode
  tracking.

---

## Config Summary

All new keys live in the `pnl` section of `config.js`:

| Key | Section | Default | Type | Live-tunable |
|-----|---------|---------|------|-------------|
| `pnlDepositCacheTtlSec` | pnl | 60 | int (15–300) | yes |
| `pnlDynamicCacheTtlEnabled` | pnl | true | bool | yes |
| `pnlDynamicCacheTtlMinSec` | pnl | 15 | int (5–60) | yes |
| `pnlDynamicCacheTtlMoveThresholdPct` | pnl | 3 | int (1–20) | yes |
| `pnlDepositsMissingFallbackEnabled` | pnl | true | bool | yes |
| `pnlDepositsMissingFallbackMaxAgeMin` | pnl | 10 | int (1–60) | yes |
| `pnlDepositsMissingFallbackFloorPct` | pnl | 0 | int (-5–0) | yes |
| `pnlPositiveExitGraceTicks` | pnl | 3 | int (2–6) | yes |
| `pnlPositiveExitGraceMinDerivedPct` | pnl | 3 | int (1–10) | yes |
| `pnlBinSpikeFilterEnabled` | pnl | false | bool | yes |
| `pnlBinSpikeJumpThresholdPct` | pnl | 5 | int (1–20) | yes |
| `pnlBinSpikeMinPriceChangePct` | pnl | 1 | int (0–5) | yes |
| `pnlBinSpikeConfirmTicks` | pnl | 3 | int (1–6) | yes |

No new keys in `user-config.json` by default (all have programmatic
defaults). Operator can add them to `user-config.json` to override.

---

## Implementation Order

1. **Change 1** (dynamic cache TTL) — simplest, no state changes.
2. **Change 2** (depositsMissing fallback) — requires deploy-price
   capture in `state.js`, fallback logic in `pnl.js`.
3. **Change 3** (grace period) — builds on Change 1's fresher cache and
   Change 2's fallback PnL being available.
4. Tests for all three.
5. Version bump + CHANGES.md + CHANGELOG.md.

---

## Test Plan

### Change 1 Tests
- TTL respects `pnlDepositCacheTtlSec` when dynamic is disabled.
- TTL scales down to `pnlDynamicCacheTtlMinSec` when bin-move exceeds
  threshold.
- TTL stays at base when bin-move is below threshold.
- Config update via `update_config` changes effective TTL.

### Change 2 Tests
- Fallback PnL computed when `depositsMissing=true` and age < max.
- Fallback PnL is `0` (and suspicious) when age > max.
- Fallback PnL clamped to floor.
- SL still triggers when fallback PnL is negative.
- TP/trailing evaluate when fallback PnL is positive (suspicious=false).
- Deploy-price stored in `state.json` after `trackPosition()`.

### Change 3 Tests
- Grace episode starts on `cross_source_divergence` block.
- Grace counter increments when derived ≥ threshold.
- Grace counter resets when derived < threshold.
- Override fires after `graceTicks` consecutive ticks.
- Override does NOT fire when derived drops mid-grace.
- SL不受影响 (unaffected).
