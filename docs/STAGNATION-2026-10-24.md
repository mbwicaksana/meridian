# Stagnation policy update — 2026-10-24

User-approved main-instance settings in ignored `user-config.json`:

```json
{
  "stagnationExitEnabled": true,
  "stagnationMinAgeMinutes": 60,
  "stagnationPeakPct": 2.5,
  "stagnationMaxAgeMinutes": null
}
```

Previous policy: enabled, minimum age 105 minutes, peak threshold 1%, no maximum
age. New policy considers positions aged at least 60 minutes whose stored peak
is strictly below +2.5%, provided trailing is not active and earlier exit rules
have not taken priority. Current PnL need not be negative. This applies to existing
positions as well as future entries. Stale Loss remains a separate shadow observer.

Management configuration is hot-reloaded by the running process; no restart is
required for this policy update.

## Historical rationale

Exploratory streaming replay of 48 age/peak combinations over deployments since
October 7 WIB, snapshot 2026-10-23T16:34:32.496Z: 1019 trades, 53 stop losses.
The 60-minute/2.5% candidate signaled on 78 trades, including 12 historical SL
and 49 historical winners. With a 10-second observation delay, 77 signals had
matching observations: gross profit proxy $2045.96, gross loss proxy $1554.21,
net proxy $491.75, versus actual net $395.30 (difference +$96.45).

Within the subset meeting age >=4h, market cap >=$200000 and current entry
blackout, it signaled on 46 trades including six SL and 29 winners. Net proxy
differences at 0/10/30 seconds were +$49.83/+$53.88/+$61.04.

These are valuation proxies, not alternative executed settlements. Missing
followups retain actual outcomes. Running observed peaks do not exactly reproduce
confirmed production peaks; ten of the 78 signaled trades had their first valid
observation more than 15 seconds after deployment. Execution arbitration, claims,
liquidity changes, added costs, replacement entries and changed sizing are not
fully modeled. Selection among 48 combinations is in-sample, not independent
validation. SL signals do not mean losses are eliminated.

Rollback: restore minimum age 105 and peak threshold 1 in the live config.
