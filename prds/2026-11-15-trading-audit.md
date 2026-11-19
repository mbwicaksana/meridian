# Trading reliability audit

Scope: sequential replay of settled trades deployed since November 5 06:00 UTC;
audit trailing loss, SL latency, shadow inventory/breakdown events, per-mint
cooldown, entry liquidity sizing and LOW_YIELD. Preserve hard SL and execution
guards. Replay is a valuation proxy, never an executable-return claim; missing
quotes, fees and historical candle evidence must remain unknown.

Runtime correction: missing/invalid indicator evidence must block S4 rather than
silently pass. Validate RSI, BB, Supertrend and price types and ranges. Bound
provider requests and propagate cancellation. Do not change trading thresholds,
position size, exit policies or activate shadow guards on retrospective fit.

Verification: invalid indicator fixtures, timeout/cancellation wiring, existing
entry regressions, reproducible bounded-memory audit, syntax/diff checks. Document
coverage and limitations before deployment, commit only intended files and restart.
