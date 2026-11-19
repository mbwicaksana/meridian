# Meridian v2.1.5 Rollout Record

## Scope

Implemented `meridian-v2.1.5-close-reconciliation-remediation-plan.md` for the
RAKO-SOL close-expiration, pending-accounting, `unknown` report, and repeated
poller-alert incident.

## Root Cause Verification

- Fee claim finalized before the remove-liquidity transaction expired at its
  last valid block height.
- The old implementation retained the claim signature as canonical close
  signature, so reconciliation checked the wrong transaction.
- The exact pending marker then correctly blocked new entries, but orchestration
  ignored its `message` and repeatedly reported `unknown`.

## Implementation Evidence

- `tools/dlmm.js`: phase-separated claim/close signatures, finalized
  all-signature reconciliation, later definitive RPC scan, exact marker
  resolution, fail-closed preflight, attempt-scoped relay idempotency, and
  close-phase signature derivation before relay submit.
- `index.js`: bounded close failure formatting and per-position pending
  suppression for repeated poller calls/alerts.
- `daily-realized-profit-cap.js`: bounded accounting status and pending count;
  pending telemetry omits activation identity.
- Cached pre-close PnL is no longer committed as realized performance when the
  authoritative closed-position API has not settled.

## Verification

- `npm test`: passed after stopping the concurrent production writer.
- Targeted close, orchestration, daily-cap, pending-ledger, telemetry, and
  v2.1.4 enforcement tests: passed.
- JavaScript syntax checks: passed.
- Scoped `git diff --check`: passed.
- Final PRD review identified relay phase ambiguity; implementation was revised
  to derive signatures from signed close bytes before submit and targeted tests
  passed afterward.

## Production Reconciliation

Read-only RPC check for the affected close signature returned:

```text
signature_status: null
transaction_found: false
position_exists: true
position_owner: DLMM program
```

The initial policy treated null status as permanently unknown. Follow-up review
of the installed web3.js implementation established that
`TransactionExpiredBlockheightExceededError` is emitted only after the block
height passes that transaction's own validity window. The exact signature from
the canonical expiry log, null archival status, null finalized transaction, and
a later forced definitive still-open RPC scan therefore classified the legacy
attempt as `expired_unlanded`.

The exact marker
`(5YdmbiZH9jYfpKJ3DfP12JbvLSM718b4RXwgZjeFTcmL,
96d5380c-9bc6-4cf1-ad26-792e8e233d2e)` was resolved atomically. No performance
row was created for that failed attempt.

A later normal close created attempt
`e7391c91-1275-476a-a404-b79a715ea29c`, rebuilt the transaction, and completed:

```text
claim: prSPYkFQKkGJsCVAE727Tib3ecawKn2Sev2vZtq9Jtz7BNvkwB3xbXxUkokSMJWShZs56Cw2vRqno1g7ez3vJs1
close: 5oxSiP44HnTqA7tZYVhbVjX1Gt52noiGnf3rey6wodoxNRL1hjyfUHNSYVWJpxtnU9onVmiS6RYiR48du5p8s7CK
settled PnL: +$9.02 (+17.64%)
settlement: authoritative Meteora closed-position API
post-close swap: successful
```

The position account no longer exists, local state is closed, the matching
performance row is durable, `performance_pending` is empty, and daily accounting
for Jakarta day `2026-07-29` is valid at `$9.02`.

## Rollout Decision

Code rollout and legacy reconciliation completed. RAKO-SOL closed successfully
under a new attempt with authoritative settlement. Screening and deployment are
no longer blocked by pending accounting and remain governed by the normal daily
profit cap.
