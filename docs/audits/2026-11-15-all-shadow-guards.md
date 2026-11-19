# All retained shadow evidence audit

Snapshot scan: 49 files September 23–November 15; 1,986,686 pnl ticks,
2593 authoritative ledger positions at initial scan, cutoff November 15
13:47:06 WIB. One malformed JSONL line skipped. Reproduce with
`python3 scripts/audit-all-shadow-guards.py`; private output
`/tmp/opencode/all-shadow-guards.json`. Live files may advance on rerun.

First recorded signal per policy/position within actual deployment/close times.
Inventory comparisons exclude higher-priority exits and claim cooldown. Other
signals use their producer's validity checks; precedence is not reconstructed.
All-history settings/versions may differ: inventory/configured is not a fixed
2-minute backtest. Recent slice starts November 5 13:00 WIB by signal time.
Signal marked PnL is NOT executable liquidation. No alternate fees, latency,
portfolio replacement, cost or combined-policy simulation. Policies overlap;
do not sum deltas. Missing logs do not mean no trigger.

| Policy | Positions | Actual USD | Proxy USD | Delta | SL delta | Non-SL delta | Sacrificed winners |
|---|---:|---:|---:|---:|---:|---:|---:|
| Inventory configured | 54 | -645.29 | -729.54 | -84.25 | +117.98 | -202.23 | 8 |
| Inventory 1m | 74 | -834.53 | -1091.46 | -256.93 | +162.23 | -419.16 | 15 |
| Breakdown below | 30 | -555.54 | -616.02 | -60.48 | +186.23 | -246.71 | 8 |
| Breakdown in-range | 93 | -542.17 | -948.41 | -406.24 | +354.97 | -761.20 | 31 |
| Fast 90% / -5% / 2 | 19 | -333.98 | -456.70 | -122.72 | +86.95 | -209.66 | 4 |
| Fast 90% / -8% / 2 | 14 | -329.04 | -413.43 | -84.39 | +61.64 | -146.03 | 3 |
| Fast 95% / -5% / 2 | 14 | -298.93 | -376.62 | -77.69 | +90.29 | -167.98 | 4 |
| Fast 95% / -8% / 2 | 13 | -301.83 | -389.61 | -87.78 | +58.25 | -146.03 | 3 |
| Fast 90% / -5% / 3 | 1 | 6.24 | -21.05 | -27.29 | 0 | -27.29 | 1 |
| Stale loss 30m | 1 | -3.26 | -9.58 | -6.32 | 0 | -6.32 | 0 |

Recent deltas remain negative: inventory configured -72.21, 1m -79.77;
breakdown below -157.74, in-range -310.73; fast 2-observation variants
-75.23/-51.28/-57.95/-62.72. No supported promotion to live.

## Remaining shadow mechanisms

- Stale 60m: no matched signal. Other fast 3-confirmation variants: no matched
  signal. Stale complete_history true only 68,848 status rows versus 577,491
  false, 5,066 missing (tick-weighted, not position coverage). Repair evidence
  continuity before interpreting absence as policy success/failure.
- Continuing deterioration: currently off; 621,650 historical guard evaluations,
  no matched hypothetical exit with numeric PnL in the scan. Retire from active
  experimentation unless a new hypothesis justifies reactivation.
- Sniper entry filter: 2,580 authoritative records with flag; 400 would-reject
  trades, GP 312.61, GL 225.27, net +87.34; 272 winners, 15 SL. Skipping them
  gives -87.34 historical exclusion proxy. Thresholds varied historically;
  this is not replay of today's threshold 30 across all entries. Do not enforce.
- Low-fee/low-volume entry filter: 5 would-reject trades, GP 4.85, GL 0.25,
  net +4.60, 3 winners, no SL. Not enough evidence; at installed minimum pool
  volume 500, the <500 conjunction may be redundant for fresh eligible entries.
- Yield persistence: 23,049 samples, not a defined exit policy. Keep as low-rate
  evidence for LOW_YIELD, not a live guard candidate.
- Opportunity score: config shadow; no matched signal/settlement evidence in
  snapshot dataset. Cannot judge profitability from missing observations.
- First-base-mint sizing shadow: 349 records, net +99.32, GP 752.43/GL 653.11,
  252 winners/25 SL. Linear reductions sacrifice profit and reduce losses;
  not executable-return evidence. Current age-aware live sizing is a distinct
  policy; archive the old experiment rather than treating it as an exit guard.
- Trailing activation shadows: 160 files, only 4 exits per activation 1/2;
  same matched cohort actual +30.63 vs marked +12.3426, delta -18.2874 each.
  Too sparse/old to replace current trailing. Archive old experiment.
- Post-close observations: 628 summaries; 264 insufficient, 271 pump/retrace,
  72 dump/recover, 18 continued-down, 3 continued-up. Price classification is not
  hypothetical LP PnL. Retain research evidence, not an executable guard.
- Deterministic selector shadow is superseded by the live deterministic path.
  Recovery guard is already enforce and is outside shadow-promotion decisions.

## Recommendation

No shadow exit policy earns live capital testing from this evidence alone.
Deactivate/retire active experiments for inventory 1m/configured, breakdown and
fast deterioration in their present forms; preserve source/history for reproducible
research rather than delete evidence. Strongest retirement case: breakdown
in-range and inventory 1m, both sacrifice recoveries substantially. Keep stale
loss pending evidence repair and yield/post-close diagnostics as observations.
Archive old trailing/first-sizing/selector shadows; leave continuing deterioration
off. Do not enforce sniper or low-fee/volume on these results. Source deletion
requires dependency/test review; this audit makes recommendations, no runtime edits.
