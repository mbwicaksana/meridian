# Meridian v2.3.5 Rollout Record

## Release

- Release: v2.3.5
- Rollout date: 2026-09-03
- Config migration: none
- Persistent schema migration: none

## Implemented Contract

- Connections are centralized and shared by endpoint.
- Wallet reads share the primary connection; PnL reads may use one bounded
  transient fallback whose scan is explicitly non-authoritative.
- Transaction, simulation, blockhash, confirmation, and reconciliation behavior
  remain outside the generic read fallback.
- GMGN short rank responses retry once and retain the response with more unique
  mints.
- Version surfaces identify v2.3.5.

## Verification

- `npm run test:v235`: passed.
- `npm test`: passed.
- RPC reliability tests: 6 passed.
- GMGN rank reliability tests: 6 passed.
- PnL engine tests: 55 passed.
- Deploy transaction reliability tests: 12 passed.
- Existing GMGN upstream-hardening tests: passed.
- Exposure reconciliation and final deploy integration tests: passed.
- JavaScript syntax checks and `git diff --check`: passed.

## Review

Adversarial review initially rejected authoritative fallback scans, mixed wallet
evidence, broad transient classification, impossible GMGN retry thresholds, and
fallback-driven OOR state mutation. The final implementation keeps wallet and
transaction evidence primary-only, labels fallback PnL scans incomplete,
suppresses range-state mutation for fallback data, rejects JSON-RPC invalid
parameters before transient matching, and caps the GMGN threshold by requested
limit. Final review found no release-blocking issue.

## Monitoring

Monitor RPC fallback count, incomplete PnL scans, GMGN short-response retries,
screening latency, deploy expiry rate, and any cross-provider consistency alert
for at least 30 screening cycles.
