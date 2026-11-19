# v1.0.1 — Remove daily profit cap

Daily profit cap authorization, notifications, config and cap-only admission
reservations have been removed. Realized profit and deferred close settlement no
longer gate entry. Shared RFC3339 and cent validation now live in accounting-primitives.js.

Verified on-chain manual closures release slots while authoritative settlement
is recovered independently. Unknown PnL remains pending, not zero; durable markers
and idempotent recovery are preserved. Unverified exposure and unresolved deploy
capital/slot reservations still protect against duplicate or oversize entry.

Live config removes dailyRealizedProfitCapUsd and dailyProfitCapEnabled. No other
strategy parameters change. Meridian remains stopped. See
prds/meridian-v1.0.1-remove-daily-cap-prd.md for acceptance criteria.

Startup launches settlement recovery in the background in both interactive and
headless modes, so slow settlement APIs do not delay screening startup.
