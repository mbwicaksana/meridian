# Post-close trade list and historical detail

`/post-close` now lists all closed STOP_LOSS and RECOVERY_GUARD records, newest
first, with outcome filtering and clickable trade names. The server reads the
canonical trade records, refreshed every 30 seconds. At deployment 190 records
were found.

Selecting a trade fetches pool-specific GeckoTerminal one-minute OHLCV from
deployment through close + two hours. The mint decimals are verified through
configured RPC and provider base/quote identities must match the trade mint/SOL.
Only completed candles within the target are included. Bin estimates use token
decimal scaling and the recorded bin step. Chart uses close only, with unlabeled
entry/exit lines, shaded original range and zoom. Low candles power the deepest
post-close metric. First return uses candle closes.

Provider requests are serialized at least 3.5 seconds apart, with a six-page
budget per selection. Results are cached in dashboard/data/post-close; in-flight
requests for one position are deduplicated. Partial history, missing candles and
provider errors are displayed explicitly. Connecting points does not synthesize
missing prices. Full observation duration does not guarantee complete provider
coverage. No trade is re-executed by this read-only analysis.

Checks: dashboard build and typecheck; live detail for DCI STOP_LOSS (176 candles)
and rockstar RECOVERY_GUARD (143 candles). Historical candle availability for all
190 trades is not asserted; each detail loads on demand.
