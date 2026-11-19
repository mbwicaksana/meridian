# Meridian v1.1.0 — Recovery Guard

## Scope
Add an independent drawdown recovery exit, live mode enforce. Arm after two
consecutive fresh distinct observations at PnL <= -5%; close after two consecutive
fresh distinct observations at PnL >= 0%. Maximum observation age and confirmation
gap are 15 seconds. Existing stop loss, trailing, direct TP and Inventory Guard
retain priority. No waiting for recovery may delay another exit.

## State and safety
Persist armed evidence atomically by position, deployment lifecycle and config
signature. Restart requires fresh exit confirmations; invalid observations reset
pending counters but preserve armed evidence. A changed lifecycle or configuration
requires re-arming. No retrospective arming from historical lows. Existing open
positions participate only on fresh observations after rollout. Off/shadow/enforce
are explicit modes; shadow cannot close. Use the existing close-intent and execution
path. Invalid configuration fails validation. Persistence/evaluation errors must
not interrupt higher-priority protection.

## Visibility
Publish evaluated mode, armed state, thresholds, confirmations and timestamp in
live positions and snapshots. Dashboard must distinguish enabled/observing from
armed, shadow from enforce, and missing/stale runtime evidence from inactive.

## Release and verification
Unify root/dashboard package versions at 1.1.0. Test arm/recovery boundaries,
duplicates, stale/invalid data, gaps, restart persistence and lifecycle resets.
Run dashboard checks/build, commit source/docs, enable local live configuration,
restart Meridian and dashboard through PM2 and verify runtime evidence.

## Historical rationale and limits
Exploratory replay since October 7 suggested net +$678.82 versus +$434.72 actual,
using tick valuation in place of alternative settlement. This is not a forecast.
Replay arm counting was not a strict production specification; production uses
consecutive fresh observations. No promise of breakeven settlement, no change to
hard SL or trailing, no sizing or entry-filter changes in this release.
