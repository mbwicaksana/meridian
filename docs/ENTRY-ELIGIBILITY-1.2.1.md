# Entry eligibility enforcement — 1.2.1

Automatic screening now rejects requests outside its passing shortlist before
entry locking/execution. Existing generation checks and opportunity refresh stay
in place. Zero eligible candidates still end the cycle before the agent runs.

Executor preflight now checks fresh pool-detail `token_x.organic_score` against
`config.screening.minOrganic`. Organic is now rounded upward consistently using
`Math.ceil` after validating raw evidence: 59 remains rejected, 59.01 becomes 60.
Screening and preflight log raw and rounded values. This intentionally relaxes
minimum 60 to raw scores greater than 59. It does not trust a tool argument or earlier
screening score. With the current minimum 60, 59 fails and 60 passes. Missing or
malformed evidence fails closed. A disabled minimum preserves disabled behavior.
Fresh Meteora is deliberately the execution authority: a screening candidate
using a GMGN/inferred fallback may now be blocked if Meteora lacks organic data.
Manual deploy is subject to the same executor check, without an automatic-cycle
shortlist requirement.

## Verification
- Five isolated behavioral tests execute actual callback/preflight source with
  mocked dependencies: shortlist rejection/admission, opportunity rejection,
  threshold boundary, invalid data, volume and identity regressions: passed.
- Entry-quality and token-scoped cooldown regression: passed.
- Base-mint age sizing: 26 passed.
- Executor safety: 49 passed after supplying valid organic evidence in the common
  pool fixture, so unrelated safety branches remain reachable.
- Current-version contract: passed; root/dashboard manifests agree on 1.2.1.
- Changed runtime JavaScript syntax and git whitespace checks: passed.

No transaction was submitted by these tests. Live startup verification is a
separate deployment check, not proof of an actual organic-blocked live attempt.
