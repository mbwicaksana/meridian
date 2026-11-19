# Risk adjustment implementation

PRD: `prds/2026-10-30-risk-adjustments.md`.

- Automatic first base-mint exposure under 12h now deploys 50% of canonical SOL,
  rounded down to cents. Age >=12h and repeat exposure keep full canonical size.
- Applies to remaining-slot allocation as well as active-tier allocation. Explicit
  operator amounts preserve their existing override semantics.
- Minimum deploy is not clamped upwards: the existing downstream guard rejects
  amounts below minimum. Remaining cash is not reserved against future allocation.
- Eight fast-deterioration shadow variants: inventory 90/95%, PnL -5/-8%, 2/3
  declining distinct observations. Full scan/freshness/valuation required. Both
  in-range and below-range evidence included. No automatic closes.
- Post-entry yield samples at most once per minute under continuous valid
  observations. Missing/gapped observations reset comparisons. This is not a
  pre-entry screening-persistence filter.
- Existing live organic, SL, trailing, stagnation and blackout policies retained.
- Includes previously deployed multi-window blackout and pending close-drain
  shutdown changes, documented separately in BLACKOUT and CLOSE-RECOVERY notes.

Verification: 26 age-sizing tests, 26 canonical-sizing tests, fast deterioration
tests, stale-loss tests, first-base-mint shadow tests and nine synthetic replay
tests passed. Syntax and whitespace checks passed. Optional historical integration
requires a separately authorized sanitized snapshot/hash and was not run successfully;
it is not part of the live-policy regression suite.

Rollback: revert this change and restart Meridian. No private JSON config or
credentials are included in the commit. Observe sizing provenance and
`fast_deterioration_shadow` / `yield_persistence_shadow` snapshot events after rollout.
