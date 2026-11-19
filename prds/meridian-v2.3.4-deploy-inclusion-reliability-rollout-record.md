# Meridian v2.3.4 Deploy Inclusion Reliability Rollout Record

## Release

- Release: v2.3.4 reliability patch
- Rollout date: 2026-09-03
- Config migration: none
- Persistent schema migration: none

## Implemented Contract

- Deploy priority fee uses bounded recent-fee p75 selection with a safe floor.
- SDK compute-unit limits remain unchanged; one compute-unit price is prepended.
- New deploy signatures use a `confirmed` blockhash and finalized confirmation.
- Signed bytes are broadcast through primary and optional independent fallback
  RPC paths with application-owned bounded rebroadcast.
- Standard combined deploys may rebuild at most twice, only after every prior
  phase signature and the expected position are definitively absent after the
  finalized expiry boundary.
- Wide-range phases do not rebuild because ledger schema v1 lacks chunk identity.
- LLM duplicate-pool/session locking remains unchanged.

## Verification

- `node test/test-deploy-transaction-reliability.js`: passed (12 tests).
- `node test/test-v220-final-deploy-integration.js`: passed.
- `node --test test/test-base-mint-exposures.js test/test-v220-exposure-reconciliation.js`:
  passed (42 tests).
- JavaScript syntax checks: passed.
- Scoped `git diff --check`: passed.
- Full `npm test`: passed before final review fixes. The final candidate rerun reached
  the unrelated concurrent lessons-ledger test and hit its known temporary-directory
  race; that exact test passed immediately in isolation, and all transaction,
  exposure, syntax, and integration gates passed again afterward.

## Review

Adversarial review initially identified malformed absence evidence, potentially
unbounded RPC waits, ordinary send errors flowing into expiry handling, global
rather than account-local fee estimation, incomplete reauthorization, and
primary-only confirmation. The implementation was revised to use exact evidence
shapes, bounded fee/send waits, at-least-one-send acceptance, account-local fee
queries, a second complete pre-sign authorization, multi-provider confirmation,
and an independent finalized-height expiry watcher. Focused tests passed after
the revisions.

## Monitoring

Review at least 30 subsequent submitted deploys. Record expiry rate, successful
inclusion rate, and confirmation latency. The target is an expiry rate below 5%
without duplicate or partial exposure.
