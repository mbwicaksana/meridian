# Configuration guide

## One source per concern

| Concern | Edit | Implementation authority |
|---|---|---|
| Trading, sizing, risk, bins, blackout | root user-config.json | config.js and entry/exit code |
| GMGN screening and indicator rules | root gmgn-config.json | config.js, tools/gmgn.js |
| Credentials and RPC URLs | .env | config.js, .env.example |
| Dashboard environment | dashboard environment | dashboard/.env.example |

The root JSON files are shipped and used directly by setup and runtime. Do not
copy values from archived examples or another server. Setup merges user changes
into these files. Keep changes as valid JSON with the correct types.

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

## Applying edits

Hot reload is field-specific: inspect reloadUserConfig in config.js rather than
assuming every key is live mutable. Auto-bin offsets reload for subsequent entry
validation. Environment changes require a managed process restart. Use existing
PM2 ownership; do not launch a parallel runtime to apply a setting.

After edits run relevant regression tests and inspect effective config/logs.
Report both proposed values and their effects; historical audit associations do
not establish improved future profit. Runtime version comes from package.json.
