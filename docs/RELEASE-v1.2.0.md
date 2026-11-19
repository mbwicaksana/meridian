# Meridian 1.2.0

- Add shadow-only Breakdown Exposure Guard with a 180-second lookback,
  4pp PnL decline, 20% normalized token accumulation, PnL <= -3%, and
  >=2% below-range breakdown, confirmed by two distinct observations.
- Record signal evidence and valuation followups at +5/+10/+20/+30/+60s.
  Missing observations are explicitly marked missing_or_closed. These are
  valuation proxies, not simulated fills. Pending followups are process-local;
  analysis must mark unmatched horizons censored after restart.
- Publish per-position shadow status on the dashboard.
- Use English guard labels and date formatting; simplify live-position columns
  and show deployment time without the date.
- Unify root and dashboard package versions at 1.2.0.

See `prds/breakdown-exposure-shadow-prd.md` for scope and limitations.
Default mode is off; the current instance enables shadow through local config.
