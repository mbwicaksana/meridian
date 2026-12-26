# Configuration guide

## One source per concern

| Concern | Edit | Implementation authority |
|---|---|---|
| Trading, sizing, risk, bins, blackout | root user-config.json | config.js and entry/exit code |
| GMGN screening and indicator rules | root gmgn-config.json | config.js, tools/gmgn.js |
| Credentials and RPC URLs | .env | config.js, .env.example |
| Dashboard environment | dashboard environment | dashboard/.env.example |

On a fresh checkout, run `npm run init:local` to copy
[user-config.example.json](../user-config.example.json) and
[gmgn-config.example.json](../gmgn-config.example.json) to their local names.
The examples use live trading settings. `npm run setup` optionally edits the
local copies. `npm run check:config` checks the local files before startup.
See [English installation](installation.md) or [Panduan instalasi](installation.id.md).

## Deployment sizing

See [deployment capacity](CONFIG-DRIVEN-CAPACITY.md) for the optional Wallet
Calendar baseline, hard cap, first-exposure multiplier and live-balance limit.
The [Wallet Calendar](WALLET-CALENDAR.md) updates once after the last position
closes. The legacy `walletCalendarIntervalMin` setting is ignored.
See [entry filters and observations](ENTRY-GUARDS.md) for the young-mint veto,
shadow sizing, depth, daily SOL alerts and portfolio stress estimates.

## Range tuning

See [automatic range offsets](auto-bins-offset.md) for the complete contract.
minBinsBelow/maxBinsBelow bound the base calculation; autoBinsExtraBelowByStep
adds a per-step offset after it. Coverage and execution guards still apply.
Open positions are not resized by a config edit.

## Entry and exits

Blackout blocks new entries, not management. Screening indicator unavailable or
invalid evidence defers candidates (fail closed). Keep stopLossPct and
emergencyPriceDropPct equal; inspect validation before changing either. Trailing
activation, tier drops and recovery are separate settings. In-range does not
disable PnL-triggered SL. Shadow guard configuration is not live enforcement.

### Position-age trailing activation

```json
{
  "trailingTakeProfit": true,
  "trailingTriggerPct": 4,
  "ageBasedTrailing": {"mode":"live", "afterMinutes":60, "triggerPct":3},
  "trailingDropPct": 1,
  "trailingDropTiers": [{"peakPct":5,"dropPct":1}, {"peakPct":10,"dropPct":1.5}]
}
```

With `live`, compare the position's confirmed peak against 4% before minute
60 and 3% starting at minute 60. Age is elapsed time from the tracked
`deployed_at` to the observation, not the token's age. Missing lifecycle time
does not lower the threshold. The entire confirmed peak history counts, even
on an already-open position after restart. A 3.1% peak can therefore arm at
minute 60 with a 2.1% floor. Two distinct, eligible observations at or below
the floor are still required with the default confirmation setting. The live
drop tiers, signed PnL check and stop-loss priority still apply. An armed
position stays armed across the age boundary.

Omit the age rule or set `mode:"off"` for the static trigger. The lower
trigger must be positive, at most `trailingTriggerPct` and at least the
enabled stagnation peak. `afterMinutes` is a positive whole number. An invalid
reload retains the last valid activation policy; invalid startup settings
disable the age tier. The timestamped poll log includes `trailing_trigger_pct`.

### OKX entry filter

Set `"okxFilterEnabled": false` in `user-config.json` to skip OKX enrichment
and risk checks during screening and pre-sign refreshes. OKX wash-trading and
liquidity-removal flags then have no veto. Snapshots report `disabled`, not a
clean risk check. GMGN filters, the developer blocklist and ATH thresholds still
apply. If an ATH limit is configured, missing price evidence still blocks entry.

The switch defaults to `true` for existing installations. For Soft Mode, use
the settings below and restart Meridian through PM2:

```json
{
  "okxFilterEnabled": true,
  "requireOkxRiskCheck": false,
  "blockOkxRugpull": true
}
```

Meridian still requests an OKX risk check. An unavailable check alone does not
block entry. An explicit liquidity-removal or wash-trading flag rejects the
token. Missing flags remain unknown. Other entry checks, including configured
ATH limits, still apply. Set `requireOkxRiskCheck` to `true` to require a valid
risk response even when no positive flag is available.

### Adaptive close priority

`user-config.json` sets the priority price for local DLMM closes, in
micro-lamports per compute unit. These settings reload with management policy.

```json
{
  "adaptiveClosePriorityFee": {
    "enabled": true,
    "minMicroLamports": 10000,
    "stopLossMinMicroLamports": 50000,
    "maxMicroLamports": 200000,
    "expiredMultiplier": 2,
    "percentile": 75
  }
}
```

The initial price is the greater of the applicable floor and the recent RPC
percentile, capped at 200,000. After finalized expiry, absent signature and
transaction history, and verification that the same position is still open,
the next independently authorized close of that kind uses at least twice the
previous signed price, up to the cap. `enabled: false` disables escalation.
An unresolved send remains pending. Rebroadcasts reuse the signed bytes at
0.7, 1.5, then 2.5 second intervals while block height and exit evidence allow.
Recovery stops further sends but cannot revoke bytes already submitted.
Closing, replacing the position, or observing that the exit condition ended
clears the retry price. See `CLOSE_TX` and `CLOSE_FEE` in the agent log.

## Applying edits

Hot reload is field-specific: inspect reloadUserConfig in config.js rather than
assuming every key is live mutable. Auto-bin offsets reload for subsequent entry
validation. Environment changes require a managed process restart. Use existing
PM2 ownership; do not launch a parallel runtime to apply a setting.

After edits run relevant regression tests and inspect effective config/logs.
Report both proposed values and their effects; historical audit associations do
not establish improved future profit. Runtime version comes from package.json.
