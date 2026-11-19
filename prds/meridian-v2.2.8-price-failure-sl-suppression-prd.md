# Meridian v2.2.8 Price-Failure Stop-Loss Suppression PRD

## Status

- Owner: Meridian
- Target version: 2.2.8
- Created: 2026-08-21
- Status: draft — pending operator approval
- Scope: suppress automatic stop-loss closes when the PnL engine reports a
  catastrophic loss caused by a known price-feed failure (`priceMissing=true`),
  not by an actual token collapse

## Intent

Stop the agent from closing positions at a false stop loss when the Jupiter
price feed fails for a low-liquidity token. When `priceMissing=true`, the PnL
engine zeroes the token value, producing a `pnl_pct` of exactly `-100%` —
which trivially crosses the `-20%` SL threshold even though the position's
on-chain balances are intact and the actual loss is small.

The current fail-safe design ("SL still allowed when suspicious") is correct
for the general case of uncertain PnL data. But a `pnl_pct` of exactly
`-100%` with `priceMissing=true` and `priceX=0` is not uncertain — it is
**known-bad data with a deterministic cause**. Acting on it closes a healthy
position at a fabricated loss.

The fix introduces one narrow suppression: when `pnl_pct_suspicious=true`
**and** `priceMissing=true` **and** the reported `pnl_pct` is exactly `-100%`
(or below `-90%` with `priceX=0`), the SL rule is suppressed for that tick.
All other SL paths remain unchanged.

## Evidence Basis

### Incident: Z500-SOL (2026-08-21)

| Field | Value |
|---|---|
| Deploy | 2.81 SOL, bid_ask, bin_step 100, volatility 9.73 |
| Hold time | 19 minutes |
| Peak PnL | 0.45% (confirmed, authority 2.1.15) |
| Lowest PnL | -2.62% (actual on-chain low) |
| Trigger PnL | **-100.00%** (fabricated by price failure) |
| Settled PnL | **-1.70%** ($-4.44 actual loss) |
| Close reason | `Stop loss: triggered at -100.00%, settled at -1.70%` |

PnL engine log sequence:

```
08:57:10 [PNL_WARN] 6XaauXm2 suspicious tick — priceMissing=true depositsMissing=false (solUsd=null, priceX=0)
08:57:10 [CRON_WARN] Suspect PnL for Z500-SOL: pnl_pct_suspicious=true — suppressing TP/trailing, SL still allowed
09:13:46 [PNL_WARN] 6XaauXm2 suspicious tick — priceMissing=true depositsMissing=false (solUsd=null, priceX=0)
09:15:46 [PNL_WARN] 6XaauXm2 suspicious tick — priceMissing=true depositsMissing=false (solUsd=null, priceX=0)
09:16:28 [PNL_WARN] 6XaauXm2 suspicious tick — priceMissing=true depositsMissing=false (solUsd=null, priceX=0)
09:16:31 [STATE] Position 6XaauXm2 stop loss confirmed from two distinct observations
09:16:31 [STATE] [PnL poll] STOP_LOSS confirmed (2 ticks): Z500-SOL — Stop loss: PnL -100.00% <= -20% — closing directly
```

Root cause: Jupiter price API returned `null` for the token's base mint
(low-liquidity token not quoted on Jupiter). The PnL engine set `priceX=0`,
making `tokenValueUsd=0` and collapsing total position value to SOL-only,
producing `pnl_pct = -100%`. The suspicious flag was set correctly, but SL
was allowed to fire because the fail-safe design treats any large reported
loss as "safer to close than to hope the data is wrong."

### Why This Is Not a One-Off

The PnL engine already documents this risk in its own comments
(`tools/pnl.js:387`):

```js
// Jupiter outage → solUsd/priceX missing → balances collapse → false STOP_LOSS
```

The comment names the exact failure mode. The current mitigation
(`pnl_pct_suspicious=true` suppressing TP/trailing) handles the Jupiter
**outage** case — when ALL tokens lose pricing. But it does not handle the
**per-token** case — when one specific low-liquidity token is not quoted by
Jupiter while everything else works. This is more common than a full outage
and will recur for any token that Jupiter cannot price.

## Current Behavior Analysis

### PnL Engine (`tools/pnl.js`)

```js
const priceMissing = !(solPrice > 0) || (holdsTokenX && !!f.baseMint && !(priceX > 0));
const pnlPctSuspicious = priceMissing || depositsMissing;
```

When `priceMissing=true` and `priceX=0`:
- `tokenValueUsd = xHuman * 0 = 0`
- `totalValueUsd = solValueUsd + 0 = solValueUsd` (only SOL, token vanishes)
- `pnlUsd = totalValueUsd - depositsUsd` (looks like 100% loss of token side)
- `pnl_pct = -100%` (exactly, not approximately)

The `pnl_pct_suspicious` flag is set to `true` and logged as a `PNL_WARN`.

### Stop-Loss Path 1: `updatePnlAndCheckExits` (state.js:1831)

```js
// Even if pnl_pct_suspicious, still check base stopLossPct as fail-safe.
const slPnlPct = Number.isFinite(Number(currentPnlPct)) ? Number(currentPnlPct) : null;
const effectiveSl = Number(mgmtConfig.stopLossPct ?? -12);
if (slPnlPct != null && effectiveSl != null && slPnlPct <= effectiveSl) {
  return { action: "STOP_LOSS", reason: `Stop loss: PnL ${slPnlPct.toFixed(2)}% <= ${effectiveSl}%` };
}
```

The suspicious flag is **not checked** before the SL comparison. Any finite
`pnl_pct` — even `-100%` from a price failure — will trigger SL.

### Stop-Loss Path 2: `confirmAutomaticStopLoss` (index.js:1254)

```js
const pnlPct = position?.pnl_pct;
const confirmation = registerStopLossObservation(position?.position, {
  sourceObservationId, sourceObservedAt, pnlPct, stopLossPct: threshold, reliable,
});
```

`pnlPct` is passed through without checking suspicious or priceMissing.
`registerStopLossObservation` (state.js:1515) checks `reliable` (scan
completeness) but not data quality. Two ticks of `-100%` from a persistent
price failure will confirm SL.

### Stop-Loss Path 3: `getDeterministicCloseRule` (index.js:2549)

```js
const pnlSuspicious = !!position.pnl_pct_suspicious;
const pnlSuspect = (() => {
  if (pnlSuspicious) {
    log("cron_warn", `... SL still allowed`);
    return true;
  }
  if (position.pnl_pct == null) return false;
  if (position.pnl_pct > -90) return false;
  if (!tracked) { return true; }
  if (tracked.amount_sol && (position.total_value_usd ?? 0) > 0.01) { return true; }
  return false;
})();
```

This function computes `pnlSuspect` but does NOT use it to gate SL — SL is
evaluated in `updatePnlAndCheckExits` (state.js) which runs BEFORE
`getDeterministicCloseRule`. The `pnlSuspect` flag only suppresses
TP/trailing in the rules below.

### The Gap

Three SL evaluation paths, none of which check `priceMissing`:

| Path | Checks suspicious? | Checks priceMissing? | Result |
|---|---|---|---|
| `updatePnlAndCheckExits` (state.js) | No | No | SL fires on -100% |
| `confirmAutomaticStopLoss` (index.js) | No | No | SL fires on -100% |
| `getDeterministicCloseRule` (index.js) | Computes but doesn't gate SL | No | SL already fired upstream |

## Decision Summary

| Area | v2.2.8 decision |
|---|---|
| Suppression scope | `pnl_pct_suspicious=true` AND `priceMissing=true` AND `pnl_pct <= -90%` |
| What is suppressed | SL evaluation for that tick only |
| What is NOT suppressed | SL when `depositsMissing=true` (different root cause — cost basis unknown, not price) |
| What is NOT suppressed | SL when `pnl_pct_suspicious=true` but `priceMissing=false` (data may be stale but not fabricated) |
| What is NOT suppressed | SL when `pnl_pct` is between -90% and -20% (real loss, not artifact) |
| Behavior when suppressed | Log `SL_SUPPRESSED_PRICE_FAILURE`, continue monitoring, do NOT close |
| Recovery | Next tick with valid price data resumes normal SL evaluation |
| Config | One operator-tunable key: `stopLossSuppressPriceFailure` (default `true`) |
| Telemetry | One log line per suppressed tick (deduplicated per position per price-failure episode) |

## Goals

1. Prevent false SL closes caused by Jupiter price-feed failures for
   low-liquidity tokens.
2. Preserve SL protection for all genuine loss scenarios — including
   `depositsMissing`, stale data, and real token collapses.
3. Make the suppression narrow enough that it cannot mask a real -100% loss
   (a token that actually went to zero would have `priceMissing=false` with
   a valid `priceX > 0` and `tokenValueUsd` near zero — the PnL engine
   would report a real loss, not -100% with priceX=0).
4. Keep the suppression configurable so the operator can disable it if the
   trade-off changes.
5. Emit clear telemetry so the operator knows when SL was suppressed and
   can manually intervene.

## Non-Goals

1. Fixing Jupiter price availability for low-liquidity tokens — that is an
   external dependency.
2. Changing the `pnl_pct_suspicious` flag computation or the PnL engine's
   price-missing detection.
3. Suppressing SL when `depositsMissing=true` — that is a different failure
   mode (unknown cost basis) and suppression there would mask real losses.
4. Suppressing TP, trailing, low-yield, OOR, or stagnation rules.
5. Adding a fallback price source (e.g., Raydium, Birdeye) — that is a
   larger scope change for a future PRD.
6. Changing the two-observation SL confirmation contract.
7. Changing the daily-realized-profit-cap or pending-close-accounting.

## Rule Semantics

### Firing conditions for suppression (ALL must hold)

1. `stopLossSuppressPriceFailure` is `true` (default).
2. The position's PnL tick has `pnl_pct_suspicious === true`.
3. The PnL engine reported `priceMissing === true` for this tick (available
   as a field on the position observation from `tools/pnl.js`).
4. The reported `pnl_pct` is `<= -90%` (the artifact threshold — a real
   -90% loss with valid pricing is extremely rare and would not have
   `priceMissing=true`).

When all four hold, the SL evaluation for this tick returns `null` (no
action) and logs `SL_SUPPRESSED_PRICE_FAILURE` with the position, pair,
reported PnL, and priceX value.

### What is NOT suppressed

- `pnl_pct_suspicious=true` with `priceMissing=false` (depositsMissing only):
  SL remains active. The loss may be real; the cost basis is just unknown.
- `pnl_pct` between -90% and the SL threshold: SL remains active. This range
  is unlikely to be a price-failure artifact (the -100% artifact is exact).
- Any tick where `priceMissing=false`: SL remains fully active.
- The first tick after price recovery: if `priceMissing` flips to `false`
  and `pnl_pct` is genuinely below SL, SL fires normally.

### Edge case: persistent price failure

If `priceMissing=true` persists for many ticks (Jupiter never quotes the
token), SL stays suppressed indefinitely. The position is NOT closed by SL
but remains subject to:

- **Low-yield exit** (if fee yield drops below threshold — this uses
  on-chain fee data, not price-dependent PnL).
- **OOR exit** (bin-based, not price-dependent).
- **Stagnation exit** (peak-based, not current-PnL-dependent).
- **Manual close** via Telegram `/close`.

The suppression does not make the position immortal — it only prevents a
**fabricated** SL close. The operator can always close manually.

### Edge case: token genuinely goes to zero

If a token genuinely rugs to zero, Jupiter may report `priceX > 0` (tiny
but non-zero) or `priceX = 0` with `priceMissing = false` (price is zero,
not missing). In both cases:

- `priceMissing = false` (price is available, just zero or tiny).
- `pnl_pct_suspicious = false` (or `true` only if depositsMissing).
- SL fires normally.

The suppression only activates when the price is **missing** (null/unavailable),
not when the price is **zero** (available but worthless). This distinction is
already encoded in the PnL engine: `priceMissing = !(priceX > 0)` only when
the engine holds token X and Jupiter returned null for the mint — a Jupiter
API failure, not a market event.

## Implementation Plan

### 1. `config.js`

Add one flat key:

```js
stopLossSuppressPriceFailure: u.stopLossSuppressPriceFailure ?? true,
```

Include in `reloadManagementConfig()` values map so runtime edits apply on
the next management/poller tick.

No validation needed beyond boolean check. No cross-check with other keys.

### 2. `state.js` — `updatePnlAndCheckExits`

Add suppression check before the SL comparison:

```js
// ── Stop loss ────────────────────────────────────────────────────
// v2.2.8: Suppress SL when the PnL engine reports a price-feed failure
// that produces a fabricated -100% pnl_pct. The loss is not real — the
// token value is zeroed because Jupiter could not price it, not because
// the token went to zero.
const slPnlPct = Number.isFinite(Number(currentPnlPct)) ? Number(currentPnlPct) : null;
const effectiveSl = Number(mgmtConfig.stopLossPct ?? -12);

// v2.2.8 price-failure suppression
const priceMissing = positionData?.price_missing_raw === true
  || positionData?.valuation_complete === false;
const suppressPriceFailure = mgmtConfig.stopLossSuppressPriceFailure === true
  && pnl_pct_suspicious === true
  && priceMissing === true
  && slPnlPct != null
  && slPnlPct <= -90;

if (suppressPriceFailure) {
  log("sl_suppress", `SL suppressed for ${position_address}: priceMissing=true, pnl_pct=${slPnlPct.toFixed(2)}% (fabricated by price failure, not real loss)`);
  // Skip SL for this tick — continue to trailing/low-yield/OOR/stagnation
} else if (slPnlPct != null && effectiveSl != null && slPnlPct <= effectiveSl) {
  return {
    action: "STOP_LOSS",
    reason: `Stop loss: PnL ${slPnlPct.toFixed(2)}% <= ${effectiveSl}%`,
  };
}
```

The `price_missing_raw` field is already exported by the PnL engine
(`tools/pnl.js:452`). The `valuation_complete` field (`!priceMissing`,
line 433) is an alternative check — either can be used; the implementation
should check both for defense in depth.

### 3. `index.js` — `confirmAutomaticStopLoss`

Add the same suppression check before passing `pnlPct` to
`registerStopLossObservation`:

```js
export function confirmAutomaticStopLoss({ productionPosition: position, ... }) {
  // v2.2.8: suppress SL confirmation when price feed failed
  const priceMissing = position?.price_missing_raw === true
    || position?.valuation_complete === false;
  const pnlSuspicious = !!position?.pnl_pct_suspicious;
  const pnlPct = position?.pnl_pct;

  if (mgmtConfig.stopLossSuppressPriceFailure === true
    && pnlSuspicious
    && priceMissing
    && Number.isFinite(Number(pnlPct))
    && Number(pnlPct) <= -90) {
    // Do not register SL observation — this is fabricated data
    return null;
  }

  // ... existing SL confirmation logic
}
```

This prevents the two-tick confirmation from accumulating when the price
feed is persistently broken. Without this, even if `updatePnlAndCheckExits`
suppresses the first path, the PnL poller's `confirmAutomaticStopLoss`
path would still confirm SL after two ticks.

### 4. `index.js` — `getDeterministicCloseRule`

The `pnlSuspect` computation at line 2550 already detects the case
(`pnl_pct <= -90` with suspicious flag). The existing code says "SL still
allowed" — v2.2.8 changes this to respect the suppression:

```js
const pnlSuspicious = !!position.pnl_pct_suspicious;
const priceMissing = position?.price_missing_raw === true
  || position?.valuation_complete === false;
const suppressPriceFailure = managementConfig.stopLossSuppressPriceFailure === true
  && pnlSuspicious
  && priceMissing
  && Number.isFinite(Number(position.pnl_pct))
  && Number(position.pnl_pct) <= -90;

const pnlSuspect = (() => {
  if (suppressPriceFailure) {
    log("sl_suppress", `SL suppressed for ${position.pair}: priceMissing=true, pnl_pct=${position.pnl_pct}% (fabricated)`);
    return true; // suppress all PnL rules including SL
  }
  if (pnlSuspicious) {
    log("cron_warn", `Suspect PnL for ${position.pair}: pnl_pct_suspicious=true — suppressing TP/trailing, SL still allowed`);
    return true;
  }
  // ... existing logic
})();
```

When `suppressPriceFailure` is true, `pnlSuspect` returns `true` which
already suppresses TP/trailing in the downstream rules. The SL path in
`updatePnlAndCheckExits` is handled by the state.js change above. This
function's SL is handled by the `pnlSuspect` flag being true, which
prevents the `getDeterministicCloseRule` from returning any PnL-based
close — but since SL is evaluated upstream, this is defense in depth.

### 5. `tools/executor.js`

Add `stopLossSuppressPriceFailure` to:
- `CONFIG_MAP`
- `BOOLEAN_CONFIG_KEYS`
- `BLOCKED_CONFIG_KEYS` (LLM cannot change it — operator file edits only)

### 6. `user-config.json` / `user-config.example.json`

Add the key with default `true`:

```json
{
  "stopLossSuppressPriceFailure": true
}
```

### 7. Telemetry

- Log channel: `sl_suppress` (new) — one line per suppressed tick per
  position, with pair, pnl_pct, priceX, and priceMissing flag.
- Decision log: `appendDecision` with `type: "skip"`, `actor: "SYSTEM"`,
  `reason: "SL suppressed — priceMissing=true, pnl_pct fabricated"`.
- Telegram: do NOT send a notification for suppressed SL — the position
  is still open. Only log it.
- If the suppression persists for > 60 minutes, emit one
  `SL_SUPPRESSED_PERSISTENT` warning to Telegram so the operator knows a
  position has unpriceable data and may need manual attention.

### 8. Tests

New file `test/test-price-failure-sl-suppression.js`:

1. SL fires normally when `priceMissing=false` and `pnl_pct <= -20%`.
2. SL suppressed when `priceMissing=true` and `pnl_pct = -100%` and
   `pnl_pct_suspicious=true`.
3. SL suppressed when `priceMissing=true` and `pnl_pct = -95%`.
4. SL NOT suppressed when `priceMissing=false` and `pnl_pct = -100%`
   (real loss with valid price — token went to zero, price is zero but
   not missing).
5. SL NOT suppressed when `priceMissing=true` but `pnl_pct = -50%` (above
   the -90% artifact threshold — not the fabrication pattern).
6. SL NOT suppressed when `depositsMissing=true` but `priceMissing=false`
   (different root cause — cost basis unknown).
7. SL NOT suppressed when `stopLossSuppressPriceFailure=false`.
8. SL resumes on next tick when `priceMissing` flips to `false`.
9. `confirmAutomaticStopLoss` does not accumulate observations during
   price failure.
10. Low-yield, OOR, and stagnation exits are NOT affected by suppression.
11. Persistent suppression > 60m emits one Telegram warning.
12. Replay: Z500-SOL incident — with suppression enabled, position is NOT
    closed by SL; with suppression disabled, SL fires (current behavior).

### 9. Documentation

- `docs/CHANGELOG.md`: v2.2.8 entry.
- `CLAUDE.md`: config table gains `stopLossSuppressPriceFailure`.
- `docs/meridian-docs.md`: section 5.1 close-rule table notes the
  suppression.

## Rollout

1. Merge with `stopLossSuppressPriceFailure: true` as compiled default.
2. Key already present in `user-config.json` (operator adds during rollout).
3. Restart via tmux — this is a code change (state.js + index.js), not
   just config; hot-reload covers the config flag but not the code paths.
4. Observe `sl_suppress` log lines; verify no false SL closes for
   low-liquidity tokens.

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Token genuinely rugs to zero while Jupiter also fails to price it | Rare coincidence: `priceMissing` means Jupiter returned null, not zero. A real rug has `priceX > 0` (tiny) or `priceX = 0` with `priceMissing = false`. The -90% threshold further narrows the window. |
| Position stays open indefinitely with no price | Low-yield, OOR, stagnation, and manual close still apply. Suppression only blocks SL — it does not make the position immortal. |
| Operator wants SL to fire even on suspicious data | `stopLossSuppressPriceFailure: false` reverts to current behavior instantly via hot-reload. |
| Suppression masks a real Jupiter outage affecting all tokens | A full Jupiter outage would affect all positions simultaneously, producing many `sl_suppress` logs — the 60-minute persistent warning surfaces this. The operator can then disable suppression or restart with `stopLossSuppressPriceFailure=false`. |
| False sense of security for low-liquidity tokens | The PnL engine already logs `PNL_WARN` for every suspicious tick; the suppression adds `SL_SUPPRESSED` on top. The operator sees both signals. |

## Success Metrics

- Zero false SL closes with `trigger_pnl_pct = -100%` and
  `priceMissing=true` after rollout.
- Z500-SOL pattern does not recur for any future position.
- Real SL closes (with `priceMissing=false`) continue to fire normally.
- Suppression log volume is low (only triggered for genuinely unpriceable
  tokens, not for every suspicious tick).
