# November 5 entry risk adjustments

Supersedes the <12h sizing cutoff documented October 30: automatic first exposure
now receives half canonical SOL below 24h. Exactly 24h, repeat exposures and
explicit overrides retain their prior full-size/override behavior. No clamp-up.

Main blackout changes from 21:00–01:00 to 21:00–02:00 WIB. The second window
04:00–06:00 is unchanged. Both windows are start-inclusive/end-exclusive.
User config changes require restart. Exposure sizing policy identity remains
compatible; existing per-trade timestamp, multiplier and Git release identify
which rule was applied. Do not reinterpret old recorded multipliers.

Review net PnL, gross profit/loss, SL, sacrificed winner profit, undersized entry
rejections and blocked-hour candidate signals after seven days. This is a risk
experiment, not a guaranteed return improvement. Rollback cutoff to 12 and the
first window end to 01:00, then restart.
