# v1.0.1 — Remove daily cap and decouple settlement from entry

## Requirements
Remove daily profit cap runtime authorization, configuration, notifications and
policy implementation. Preserve accounting validation and idempotent settlement.
Verified-absent manually closed positions release capacity immediately; missing
settlement stays pending with unknown PnL, never a fabricated zero. Pending
settlement alone must not block screening/deploy. Unverified on-chain exposure,
unresolved submissions, wallet locks and capital reservations remain protective.

## Implementation
Extract shared accounting primitives from the removed policy. Remove caller gates
and cap-only reservations. Keep close recovery independent of entry authorization.
Retain exact-account verification before closing local state. Preserve durable
pending markers and retry accounting across restart. No trading transactions or
PM2 start/restart are part of this release; Meridian remains stopped.

## Acceptance
- Entry has no daily cap or accounting-pending gate.
- Confirmed on-chain absence frees a position slot before settlement is available.
- Missing/late settlement remains pending without final PnL.
- Recovery across restart records settlement once and handles repeated recovery.
- Tests cover manual close, deferred settlement, restart and duplicate recovery.
- Update release versions, review scoped diff, commit only this release's changes.

## Verification and review
Completed: runtime cap removal checks; executor safety (49 cases); exposure
ledger and restart reconciliation; manual close slot release; deferred settlement
without fabricated PnL; durable accounting/idempotency; blackout and final deploy
integration; unified version checks; JavaScript syntax checks; dashboard build.
Reviewed staged diff for preserved wallet locks, capital/slot reservations and
exact-account verification. Both startup modes now launch recovery asynchronously.
Pending-marker persistence failure remains an accounting integrity error; ordinary
settlement API delay does not prevent slot release or entry.
