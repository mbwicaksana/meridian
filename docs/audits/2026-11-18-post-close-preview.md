# Post-close dashboard preview

The `/post-close` dashboard route presents one frozen DCI-SOL stop-loss replay
for position `4rbuHrsrdyRPDYbHBfMkt5GoLHtXQLcBWW1zvKFzYCU2`.
Source is the GeckoTerminal pool OHLCV response captured at approximately
15:48 WIB on 18 November 2026, pool
`GAfi45KUZHSmMf1q6xMCRV2dQSMxEX7qiNrQcQhaL5fG`.

Completed candles 14:33–15:47 are embedded in the preview component, showing
deployment through post-close recovery, with entry and close-minute markers.
Entry/close candles mix transactions on both sides of the exact event; post-close
metrics use only 15:31 onward. The unfinished latest candle is excluded. Missing 15:44 data is
bridged visually between valid close points, with no synthetic candle stored.
Missing/nonfinite tooltip values display 'No candle data', not NaN bins.
Token/SOL prices are converted to estimated bin coordinates
with mint decimals 6/9 and step 80. No automatic backfill or polling is enabled.

The page shows the original range, candle close, settlement, recovery
timeline, source and limitations. All displayed clock times are WIB. Range
recovery is not represented as counterfactual recovered P&L.

Dashboard build, client/server typecheck and diff checks passed.

## November 19 extension

Fetched the same pool's minute OHLCV through close + two hours. The chart now
covers 14:33–17:30 WIB with 176 candles across 177 minute slots. The final included
candle starts at 17:29; the 17:30 candle exceeds the 17:30:05 target and is omitted.
All 102 additional close-bin values were checked against the downloaded response
(`/tmp/opencode/dci-two-hours.json`). Full-window lows confirm the original
15:31 low remains the deepest post-close point. The first post-close candle close
above the upper boundary is 16:21; final close is approximately bin -569.699.
