# Entry-hour stop-loss audit (WIB)

Run `python3 scripts/audit-blackout-sl.py`; output is
`/tmp/opencode/blackout-sl-audit.json`. Current entry blackout is 21:00–02:00
and 04:00–06:00 WIB. Historical entries are classified against those windows,
not assumed to have used today's settings. Exit/monitoring remains permitted.

2,637 authoritative closed records contain 100 stop losses. Of 2,065 entries
outside current windows, 64 ended in SL; their aggregate PnL, including other
outcomes, is +$1,396.06. Ten of those stop losses closed inside a blackout.

Since 5 November 13:00 WIB: 387 closed entries, all outside current windows,
8 SL totaling -$335.44; all-outcome PnL +$344.41. Seven SL closed outside
blackout, one (FLC) closed at 21:00 after entering at 20:32.

| Proposed additional blocked entry hour | Historical trades / SL | Historical skip delta | Recent trades / SL | Recent skip delta |
| --- | ---: | ---: | ---: | ---: |
| 02:00–03:00 | 107 / 5 | +$40.42 | 36 / 2 | +$46.01 |
| 17:00–18:00 | 113 / 5 | +$47.45 | 19 / 1 | +$17.40 |
| 20:00–21:00 | 138 / 7 | +$17.72 | 31 / 2 | +$37.13 |
| 11:00–12:00 | 120 / 3 | -$113.12 | 24 / 2 | +$12.07 |
| 12:00–13:00 | 131 / 4 | -$156.03 | 18 / 1 | +$28.02 |

Recent 02:00–03:00 blocks 24 winners ($62.08), avoids $108.09 of losing
settlements. One bill SL contributes $84.82; without that trade the window is
positive $38.81. Recent 20:00–21:00 blocks 19 winners ($67.41), avoids $104.54
losses, including two SL totaling $81.61. Recent 17:00–18:00 depends on one SL.

Broadening to 02:00–04:00 has historical delta -$47.08 despite recent +$40.95.
Broadening to 18:00–21:00 has historical delta -$46.49 and recent -$11.93.
Thus adjacent profitable hours should not be swept in based on SL count alone.

No additional blackout promoted. The one-hour 02:00–03:00 and 20:00–21:00
windows are candidates for prospective evaluation, not validated improvements.
Small SL counts, varying position sizes/settings and selecting hours after seeing
outcomes create overfitting risk. Recent data overlaps the all-history cohort;
it is not independent validation. Reported USD settlement is not wallet net
after all execution costs, and SOL-mode periods need separate unit-aware review.
Fixed-outcome removal does not model delayed/replacement entries, changed sizing,
capital reallocation, or open positions. No claim of future profitability.
