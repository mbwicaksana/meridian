# Inventory concentration exit guard

## Scope and live policy
Add a deterministic inventory exit to the existing PnL poller and normal close
executor. Live mode is enforce. High inventory threshold is 85% for five minutes;
below-range threshold is 99.9% for five minutes. Fees are excluded from inventory.
Existing SL, trailing and direct TP take precedence. Deterioration stays shadow.

## Evidence contract
The high-inventory timer starts inside the range at >=85%. It continues below
range and on re-entry while inventory remains >=85%. A separate below-range
timer starts below the lower bin at >=99.9%. Either mature timer may qualify;
below-range execution additionally requires current inventory >=99.9%.
PnL must be negative at each of two distinct, increasing, fresh confirmations.
Changing range side resets confirmations but preserves qualifying high evidence.
Inventory below 85% resets high evidence; re-entry or inventory below 99.9%
resets below evidence. Above-range observations reset both. Invalid/incomplete
scans, stale data (>15s), observation gaps >60s, range/config changes reset evidence.
Duplicate/out-of-order observations do not advance evidence or authorize exit.
Process restart deliberately starts fresh; no downtime is counted.

## Configuration
All keys are top-level user-config.json and hot-reloaded into management:
inventoryGuardMode (off/shadow/enforce; default off),
inventoryGuardHighTokenMinPct (85), inventoryGuardHighTokenMinMinutes (5),
inventoryGuardCarryInRangeTimerBelowRange (true),
inventoryGuardBelowRangeMinTokenPct (99.9), inventoryGuardBelowRangeMinMinutes (5),
inventoryGuardRequireNegativePnl (true), inventoryGuardConfirmTicks (2),
inventoryGuardMaxObservationGapSeconds (60),
inventoryGuardMaxObservationAgeSeconds (15).
Invalid config disables this guard. Thresholds must be positive, <=100, with
below threshold >= high threshold; confirmations must be integer >=2.

## Execution and telemetry
Use INVENTORY_GUARD_IN_RANGE / INVENTORY_GUARD_BELOW_RANGE action labels.
No synthetic STOP_LOSS or settlement records, no new SL cooldown behavior.
Existing claim cooldown, pending-close handling, executor and reconciliation apply.
Emit inventory_guard snapshots with effective mode, timers, inventory and signal.
Shadow records signals without submitting. Enforce uses existing close lifecycle.

## Acceptance
Test carry-over at minute four and confirmation at minute five, standalone OOR,
threshold resets, recovery, stale/duplicate data, configuration changes and modes.
Verify config loading, syntax and executor safety, commit only scoped changes,
restart PM2 meridian and inspect fresh runtime observations and process status.
Historical replay benefits are not claimed as production settlement guarantees.
