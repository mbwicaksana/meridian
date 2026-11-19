# Fifteen-minute low-yield cooldown replay

Source: 2,602 authoritative closed trades; entry dates 19 September through
15 November 2026. Recent cohort starts 5 November 2026, 13:00 WIB.
Reproduce with `python3 scripts/audit-low-yield-cooldown.py`.
Detailed output: `/tmp/opencode/low-yield-cooldown.json`.

Process entries chronologically. A retained low-yield close starts a 15-minute
cooldown for its base mint, including other pools. The clock starts at recorded
settlement; entries at expiry are allowed. Skipped entries generate no later
cooldown. Preserve observed outcomes of retained trades. This is a fixed-outcome
replay, not a portfolio backtest: no replacement entries, delayed entry quotes,
capital reallocation, or changes to existing strategy rules are simulated.

| Metric | All history | Recent |
| --- | ---: | ---: |
| Skipped entries | 182 | 34 |
| Winners sacrificed | 125 | 23 |
| Losing trades avoided | 57 | 11 |
| Winning PnL sacrificed | $364.54 | $87.46 |
| Losing PnL avoided | $246.04 | $23.05 |
| Fixed-outcome PnL delta | **-$118.51** | **-$64.41** |
| Skipped trades ending low yield again | 100 | 19 |
| Skipped stop losses | 7 | 0 |
| Cross-pool entries blocked | 20 | 4 |

Skipped trades earned $618.48 fees across all history ($161.82 recent), already
included in settlement PnL, not an extra deduction. Settlement is not wallet net
after gas, swaps and rent. Avoided unreconciled costs would need to average more
than $0.65 per skipped trade overall or $1.89 recently to offset the measured
PnL sacrifice without replacement opportunities. Actual cost savings are unknown.

| Token cooldown | All-history delta | Recent delta |
| --- | ---: | ---: |
| 5 minutes | -$19.54 | -$10.23 |
| 10 minutes | -$102.50 | -$38.80 |
| 15 minutes | -$118.51 | -$64.41 |
| 30 minutes | -$212.86 | -$86.55 |

A pool-only 15-minute cooldown gives -$73.33 overall / -$51.52 recent. A static
classification retaining every historical cooldown trigger, even from skipped
trades, also gives a negative delta: -$125.74 / -$52.99. This sensitivity check
does not change the recommendation.

Limitations: closed trades only, historical settings vary, settlement time is a
proxy for cooldown activation, no counterfactual market path, and no complete
execution-cost reconciliation. Closed-only history omits subsequent open trades.
The result does not prove losses in an actual alternate strategy.

Decision: do not promote a blanket 15-minute token cooldown for profitability
on this evidence. It reduces repeated low-yield entries and some stop losses,
but sacrifices more observed profit than losses avoided. No runtime change.
Checked unique skipped positions and cooldown-gap bounds for every scenario.
