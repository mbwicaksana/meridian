# Meridian and dashboard v1.1.0

Recovery Guard adds a lifecycle-persistent drawdown latch: two valid consecutive
observations <= -5% arm it, two valid consecutive observations >= 0% request close.
Hard SL, trailing, direct TP and Inventory Guard retain priority. Confirmations
require distinct fresh observations, age/gap <= 15 seconds. Restart preserves
armed evidence but requires new exit confirmations. Missing data cannot fire.

Live rollout uses enforce; example configuration defaults off. Dashboard Live
positions displays evaluated mode, armed state and confirmation progress, marking
missing/stale telemetry unavailable. Settlement is classified RECOVERY_GUARD.
No historical low backfill; existing positions arm only from new observations.

Historical replay estimates are exploratory and not settlement guarantees.
See prds/meridian-v1.1.0-recovery-guard-prd.md for scope and acceptance criteria.
