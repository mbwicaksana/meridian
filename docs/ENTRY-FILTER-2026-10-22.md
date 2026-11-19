# Entry filter tightening — 2026-10-22

User-approved live policy on the main Meridian instance:

| Setting | Previous | New |
| --- | ---: | ---: |
| minTokenAgeHours | 2 | 4 |
| minMcap (USD) | 50000 | 200000 |

Applied to both local `user-config.json` and upstream screening
`gmgn-config.json`. These are entry filters, not exit instructions for existing
positions. Position capacity, sizing and exit policies are unchanged.

## Historical rationale

Snapshot: 2026-10-22T11:14:02.823Z. Trades deployed since
2026-10-06T17:00:00Z (October 7, 00:00 WIB), excluding all TIB-SOL trades.
950 trades had complete age and entry market-cap evidence; five missing-market-cap
trades were excluded from both sides. Market cap comes from the entry screening
snapshot, not current market cap. Both thresholds must pass.

| Metric | Before | After |
| --- | ---: | ---: |
| Trades | 950 | 761 |
| Profitable trades | 644 | 518 |
| Losing trades | 304 | 242 |
| Flat trades | 2 | 1 |
| Stop-loss trades | 48 | 26 |
| Gross profit USD | 2061.46 | 1437.74 |
| Gross loss USD | 1585.64 | 920.50 |
| Net PnL USD | 475.82 | 517.24 |

The filter removed 126 winners and 62 losers, including 22 SL trades.
Avoided loss: $665.14; sacrificed profit: $623.72; net difference: +$41.42.
Win rate changed from 67.79% to 68.07%. Mean per-trade PnL changed from
0.438% to 0.520%, while the sum of trade PnL percentages decreased.

This is retrospective filtering of actual settlements, not an execution or
portfolio replay. It does not model replacement entries, altered sizing or
compounding. Position sizes varied; dollar gains do not establish an equal-size
return advantage. The thresholds do not prevent rug pulls, and TIB's historical
entries would still have passed these two thresholds.

Rollback: restore minTokenAgeHours=2 and minMcap=50000 in both live configs.
Example templates and the previously exported second-server archive are not
updated by this instance-specific policy change.
