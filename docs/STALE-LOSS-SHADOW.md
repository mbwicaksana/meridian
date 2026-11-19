# Stale Loss Guard — shadow observation

Enabled in the PnL poller, with independent 30-minute and 60-minute signal markers.
Both variants require current PnL <= -3%, observed lifetime peak < +1%, and two
distinct qualifying observations. No close action is produced.

Observation coverage must begin within 15 seconds of deployment and remain valid
with gaps no greater than 15 seconds. Invalid observations, claim cooldown,
close-in-flight, or a higher-priority exit invalidate coverage. Positions already
open at process start generally have insufficient history and cannot signal.
State is process-local; restart loses coverage. Range/lifecycle changes reset it.
This intentionally favors missing a signal over treating missing peak evidence
as proof that a position never reached +1%.

`stale_loss_shadow` status and signal events are written to snapshot logs. Signals
include variant, lifecycle, observation ID, observed peak and PnL. Each variant
signals at most once per tracked lifecycle/range. Subsequent evaluation must join
signals to PnL ticks and actual settlement; signals are valuation proxies, not
executable returns. Do not sum hypothetical benefits across the two variants.

Thresholds are fixed in `stale-loss-guard.js`; no user-config controls are added.
Both variants are published in live-position evidence and snapshot logs. Guard
columns are omitted from the simplified Live positions dashboard. The existing
hard stop and other exit policies retain their authority.
