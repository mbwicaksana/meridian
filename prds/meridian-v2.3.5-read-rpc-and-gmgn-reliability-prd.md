# Meridian v2.3.5 Read RPC and GMGN Reliability PRD

## Status

- Release: v2.3.5
- Decision date: 2026-09-03
- Config migration: none
- Persistent schema migration: none

## Problem

`tools/dlmm.js`, `tools/wallet.js`, and `tools/pnl.js` independently construct
Solana `Connection` objects for the same endpoint. This duplicates transport
pools and gives ordinary wallet/PnL reads no bounded fallback when the primary
RPC returns a transient infrastructure failure.

GMGN can also return a successful but suspiciously short rank response. Meridian
currently accepts that response immediately, which can leave a screening cycle
with an incomplete candidate universe and no fallback candidates.

## Goals

1. Share Solana connection instances by endpoint and commitment.
2. Add one bounded, non-authoritative fallback for explicitly approved PnL reads.
3. Preserve coherent primary-only transaction and reconciliation evidence.
4. Retry one suspiciously short GMGN rank response without multiplying its
   transport retry budget.
5. Preserve existing screening thresholds, sizing, range, and exit policy.

## RPC Policy

### Connection Ownership

`tools/rpc.js` is the only owner of Solana `Connection` construction for DLMM,
wallet, and PnL modules. Connections are cached by endpoint and commitment, so
identical endpoints share the same HTTP keep-alive transport. `pnlRpcUrl` remains
supported; when it differs from `RPC_URL`, it receives a distinct connection.

### Read Fallback

`rpcRead()` executes an explicitly supplied idempotent operation against its
primary connection. It may try `RPC_URL_FALLBACK` exactly once only when:

- the primary throws HTTP/RPC 429;
- the primary throws timeout/abort/network/transport errors; or
- the primary throws transient 502/503/504 service errors.

Valid `null`, zero, empty-array, and empty-account responses never trigger
fallback. Invalid params, simulation/program errors, owner conflicts, malformed
application data, and finalized transaction errors never trigger fallback.

Fallback preserves the exact method arguments and commitment. It returns the
original primary error if no fallback is configured and the fallback error if
both providers fail. Telemetry contains only operation name and provider label,
never endpoint URLs or credentials.

### Approved Automatic Fallback Scope

- PnL whole-wallet SDK scans and position signature-cache reads.

Any whole-wallet PnL scan that uses fallback is labeled `rpc_fallback`, carries
`scan_complete=false`, and cannot become deploy, duplicate-exposure, close, or
reconciliation authority. Wallet reads share the primary connection but do not
automatically fall back because wallet balance participates in deploy sizing.

### Primary-Only Scope

- All `sendRawTransaction`, `sendAndConfirmTransaction`, and Jupiter execution.
- Deploy priority fee, blockhash, broadcast, confirmation, and replacement
  reconciliation from v2.3.4.
- Close/claim submission and reconciliation.
- Position absence/ownership reads that authorize deploy or close transitions.
- Transaction simulations and SDK objects used to build writes.

No generic wrapper may replay a transaction-producing callback on fallback.

## GMGN Rank Policy

1. Normalize rank results to object records with unique non-empty mint strings.
2. If the first result contains at least 20 unique mints, do not retry.
3. If fewer than 20 are returned, request the same rank endpoint once more with
   identical parameters and zero nested transport retries.
4. Select the response with more unique mints; ties retain the first response.
5. A non-rate-limited retry failure retains the usable first response.
6. A 429 or temporary-ban result aborts discovery to avoid Stage 2/3 amplification.
7. Log only counts, selected attempt, requested limit, and bounded outcome.

This does not change filters or ranking formulas, but it can change realized
candidate availability when the first upstream response was incomplete.

## Safety Invariants

1. Transaction submission and replacement behavior from v2.3.4 is unchanged.
2. Safety-critical negative evidence is never assembled across providers.
3. Empty or absent data is a successful read, not a fallback trigger.
4. Fallback is bounded to one secondary attempt.
5. A fallback result cannot silently claim a complete scan unless the original
   operation itself returns a complete result.
6. GMGN semantic retry is bounded to one request and cannot recursively consume
   the configured transport retry budget.
7. Existing sniper shadow evidence and candidate fields remain intact.
8. No RPC endpoint, API key, or credential is logged.

## Implementation Scope

1. Add `tools/rpc.js` with endpoint-keyed shared connections, transient-error
   classification, bounded read fallback, and test resets.
2. Migrate DLMM primary/fallback connection ownership without changing call-site
   lifecycle semantics.
3. Migrate wallet connection ownership while keeping wallet reads primary-only.
4. Migrate PnL scan/signature reads while preserving `pnlRpcUrl`, reset APIs, and
   non-authoritative fallback provenance.
5. Add bounded GMGN short-rank retry and count telemetry.
6. Update setup diagnostics, tests, docs, and release version surfaces.

## Test Matrix

1. Shared endpoint returns one connection instance across modules.
2. Different PnL endpoint remains separate and resettable.
3. Primary success never calls fallback.
4. 429, timeout, and 503 call fallback exactly once.
5. Null/zero/empty responses do not call fallback.
6. Invalid params and program errors do not call fallback.
7. Both-provider failure is bounded and preserves safe error semantics.
8. DLMM transaction paths retain primary/fallback behavior from v2.3.4 and do
   not use generic `rpcRead()`.
9. GMGN 20 unique mints does not retry.
10. GMGN 19 unique mints retries once and chooses the larger response.
11. Duplicate records do not satisfy the threshold.
12. Retry failure retains first response; retry rate limit aborts.
13. Root/dashboard/runtime version surfaces identify v2.3.5.
14. Full regression suite passes.

## Acceptance Criteria

1. Focused RPC, GMGN, transaction, PnL, wallet, version, and full tests
   pass.
2. `git diff --check` passes.
3. Adversarial review finds no release-blocking consistency, transaction retry,
   liveness, or credential-exposure issue.
4. Only scoped v2.3.5 files are committed; existing unrelated work remains
   uncommitted.
5. Runtime restarts through `meridian:0.0` and reports v2.3.5 LIVE with pollers,
   schedules, and Telegram active.
