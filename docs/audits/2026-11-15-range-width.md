# Range width audit

> Historical evidence, not live settings. Start at [documentation index](../README.md).

Reproduce: `python3 scripts/audit-range-width.py`. Private output:
`/tmp/opencode/range-width-audit.json`. Read-only streaming, 384 MiB memory cap.
Authoritative entries from November 5 13:00 WIB through ledger cutoff November
15 04:33:17 WIB: 327 trades, net $279.19. Valid bin observations cover 326.
Missing/price-invalid/suspicious ticks excluded; absence of a logged breach does
not prove continuous in-range operation. Tick counts are not elapsed duration.

## Observed outcomes

17 trades breached lower range: 7 winners, GP $49.98, GL $263.76, net -$213.78.
All seven SL are in this group: -$250.62; non-SL +$36.84. The other 309 covered
trades net +$493.19. One uncovered trade contributes -$0.22.
This is post-entry attribution, not an entry filter or causal estimate.

| Step | Below bins | Trades | Net USD | Net / reused entry capital | SL |
|---|---|---:|---:|---:|---:|
| 50 | 45–50 | 14 | 41.08 | 1.197% | 0 |
| 80 | 45–50 | 71 | -6.50 | -0.033% | 3 |
| 100 | 35–39 | 47 | 26.64 | 0.222% | 1 |
| 100 | 40–44 | 73 | 76.64 | 0.405% | 1 |
| 100 | 45–50 | 56 | 96.87 | 0.698% | 2 |
| 125 | 35–39 | 1 | -0.18 | -0.076% | 0 |
| 200 | 35–39 | 65 | 44.64 | 0.252% | 0 |

Step 100 shows a favorable association with wider ranges, not proof of benefit:
range selection depends on volatility; pools, times, sizes and opportunities
differ. There is no observed >50-bin treatment group in this cohort.

## Geometric wider-range diagnostic, not a PnL simulation

Keeping upper bound fixed, maximum observed excursion below lower bound for SL:
José 9 bins (original width 49), MAGGIE 16 (42), X 5 (50), FLC 5 (39), AI 10
(50), tinfoil first 10 (50), tinfoil second 12 (50).
Adding 10 below bins would contain the observed paths of 5/7 SL; adding 20
would contain 7/7. Fixed width 60 would contain 6/7; fixed width 65 contains 7/7.
Equality includes the lower bin. This does NOT imply avoiding SL: different
liquidity allocation changes token inventory, fee share, valuations and triggers.
Only paths up to actual close are observed; later recovery/loss is censored.

## Profit counterfactual is not identifiable from available records

Need historical per-bin liquidity/swap flow, exact bid-ask allocation, entry
and exit execution costs, and market path after actual closes. Position tick
balances and aggregate fees belong to actual ranges and cannot simply be reused
for alternative ranges. Wider allocation at fixed capital changes concentration
and can sacrifice fee income/winners. Seven recovered winners total GP $49.98
within the breached group; exact sacrificed winners under wider ranges unknown.
177 LOW_YIELD trades net $40.40 illustrate the existing thin-margin group that
must be included in any fee-dilution simulation, not just the seven SL.

Conclusion: wider downside range is a justified hypothesis, especially for step
80/100, but improved net profit has NOT been established. Keep live settings.
Candidate prospective comparisons: existing range vs +10/+20 bins below, same
capital/entry and hard SL/trailing rules, exact allocation and fee simulation,
including transaction/bin-array costs and portfolio opportunity cost. Adding bins
above is a different strategy with different starting inventory requirements.
