# Risk adjustments — 2026-10-30

## Goal and evidence
Post-change cohort: 177 settlements, six SL, net $22.29; five SL were tokens
under 12 hours old. Reduce first-young dollar exposure and gather evidence for
future exit/yield decisions without interpreting shadow valuations as fills.

## Scope and acceptance
1. Existing age-aware sizing: automatic first exposure with verified age <12h
   uses 50% of canonical allocation, floored to cents. Repeat and age >=12h use
   100%. Existing explicit overrides remain passthrough. First-young reduction
   applies in both remaining-slot and active-tier allocation modes; the existing
   ageAwareSizingEnabled argument is coupled to active-tier mode at live call sites.
   Do not clamp upwards to the minimum: existing downstream minimum guard blocks
   undersized deployments. Publish the actual multiplier in existing provenance.
   Remaining funds remain governed by the existing allocation algorithm; this is
   a per-entry reduction, not a portfolio reserve or exposure cap.
2. Fast deterioration observer only: grid inventory 90/95%, loss -5/-8%, two/three
   fresh distinct observations with strictly declining PnL. Require complete scan,
   valid valuation and numeric inventory; reset on invalid evidence, >15s gaps,
   lifecycle/range changes or competing exits. Include in-range observations.
   Emit each variant once per lifecycle, never return executable close actions.
3. Yield persistence observer: record consecutive valid observed live yields with
   timestamps as position evidence, including the first observation baseline.
   This measures post-entry persistence only; it is not two-screening admission
   confirmation and must not be described as such. No new entry gate in this release.
4. Keep current hard SL, stagnation, organic, trailing and blackout policies.

## Verification and rollout
Tests cover first/repeat/12h boundary and guard duplicates, gaps, missing inventory,
rebound and blocked exits. Run relevant existing sizing tests. Commit selected
changes and documented pending runtime fixes, excluding unrelated Android/research
files and private configs. Restart only Meridian through PM2 after checking close
activity; verify online status and startup logs.

## Limitations / rollback
No claim of optimized exit thresholds or guaranteed returns. Shadow state resets
on restart. Sizing reductions do not reduce SL frequency. Roll back sizing to
100% by reverting its change; observers can be removed independently. The deploy
minimum may exclude small first entries, unlike the historical clamp-up estimate.
