# Young-token entry sizing

`user-config.json` controls `youngTokenRiskSizing`. When all three strict entry
snapshot thresholds match (market cap below $500k, age below 8 hours, GMGN bot
degen above 45 percent), halve the age/exposure-adjusted SOL amount and floor to
cents. Skip below-minimum results. Missing observations leave size unchanged.
Pre-sign reauthorization recomputes from base sizing with the same entry evidence.
Inspect `deploy.young_token_risk_sizing` in closed records for observations,
decision reason and before/final SOL. Disable via `enabled: false` and reload.
