# Meridian v2.1.5 Close Reconciliation Remediation Plan

## Status

Implemented and verified PRD. This document defines the patch and production
reconciliation required for the 28 July 2026 RAKO-SOL close incident. Writing
this document does not authorize an on-chain transaction or deletion of a
pending accounting marker without the evidence required below.

## Intent

Restore safe position closing and accurate operator reporting after a close
transaction expires, without weakening Meridian's anti-double-submit or daily
realized-profit controls.

The patch must:

1. distinguish fee-claim submission from remove-liquidity/position-close
   submission;
2. preserve and reconcile the close transaction signature, never the preceding
   claim signature;
3. resolve a pending attempt as failed only when the close is definitively
   unable to execute and a fresh complete scan proves the position is open;
4. permit a later close only as a new attempt with freshly built instructions,
   blockhash, and signature;
5. retain fail-closed behavior for unknown, incomplete, stale, or conflicting
   evidence;
6. stop repeated close submissions and critical alerts while reconciliation is
   still pending;
7. report the real execution/reconciliation state instead of `unknown`; and
8. preserve the sticky `$30` Jakarta daily realized-profit cap after accounting
   becomes valid.

## Incident Evidence

Affected objects:

```text
pair:             RAKO-SOL
position:         5YdmbiZH9jYfpKJ3DfP12JbvLSM718b4RXwgZjeFTcmL
close_attempt_id: 96d5380c-9bc6-4cf1-ad26-792e8e233d2e
claim signature:  mNiJVUz6AqgfSdqTChZaCpUvbGMSD56En3uMvYUoi3ATa9PXYMyoSQwPmKooFB8WSsdJZTy6KwtJcxUcApDFXkA
close signature:  4CKWddPD...QCYGe (full value is retained in the action audit)
close error:      block height exceeded
```

The canonical evidence is:

1. `logs/actions-2026-07-28.jsonl:61` incorrectly stores the successful claim
   signature in its canonical `signature` field; the close signature appears
   only in the bounded close error text.
2. `logs/agent-2026-07-28.log:92912-92919` records the same ordered lifecycle.
3. Later PnL observations and `state.json` show that the position remained
   open.
4. `lessons.json.performance_pending` retains the exact attempt marker, so
   `daily-realized-profit-cap.js` correctly returns
   `daily_profit_accounting_invalid`.
5. Jakarta day `2026-07-28` crossed the sticky `$30` cap before its reset at
   `2026-07-28T17:00:00.000Z`. Marker resolution before that reset must change
   the entry block to `daily_realized_profit_cap_reached`. After that reset,
   authorization is determined by the new `day_key` and may allow entry if its
   independent daily ledger is valid and has not crossed the cap.

## Root Cause

### Transaction lifecycle conflation

`tools/dlmm.js` uses one `submissionStarted` flag and one
`submittedSignature` variable for both fee claim and close. A successful claim
sets both. If the subsequent close confirmation throws, the catch returns the
claim signature as if it were the close signature.

The public reconciler consequently checks a successful claim transaction while
the position scan still reports the position open. It cannot prove what
happened to the actual close transaction and retains the pending marker.

### Expired transaction handling

The remove-liquidity transaction expired at its last valid block height. The
current helper recognizes the error but is called with one attempt. Blindly
resending the same signed transaction would not be a valid repair because its
blockhash remains stale. A safe retry must rebuild and sign a new transaction
under a new close-attempt identity.

### Missing reconciliation transition

The reconciler represents a complete, still-open scan as non-retryable even
when the close transaction has a definitive failed/expired status. It therefore
cannot atomically resolve the failed attempt and allow a later fresh attempt.

### Presentation and orchestration defects

`index.js:609` formats failures from `error` or `reason` only. The pending
result explains itself in `message`, so it renders as `unknown`.

The fast PnL poller resets exit confirmation after each fire. A local
`reconciliation_pending` refusal completes quickly, so the same position is
invoked and alerted again approximately every two confirmed poll ticks. The
in-flight set protects only concurrent calls, not a durable unresolved attempt.

## Safety Invariants

The implementation and production reconciliation must satisfy all of these
invariants:

1. At most one ambiguous close submission may exist for a position.
2. A claim signature must never be used to establish close success or failure.
3. A missing signature status is not definitive failure.
4. An RPC error, partial scan, incomplete wide-range scan, stale observation,
   or conflicting signature/account evidence remains fail-closed.
5. A pending marker is resolved only by exact `(position, close_attempt_id)`.
6. Marker mutation remains lock-protected and atomic.
7. No PnL record is fabricated for a close that did not execute.
8. A fresh close attempt rebuilds current position instructions and obtains a
   fresh blockhash; stale signed bytes are never resent.
9. Position management remains active when new entries are daily-cap blocked.
10. Resolving accounting cannot bypass a daily cap already activated for the
    current Jakarta day.
11. Production reconciliation is read-only until both the close outcome and
    current position state meet the definitive evidence rule.
12. Every submitted close transaction in an attempt must be reconciled; one
    unknown or successful transaction prevents classifying the whole attempt as
    a wholly failed close.
13. A position-account preflight RPC error must not proceed to claim, relay,
    remove-liquidity, or close submission.

## Scope

### In scope

1. Close/claim lifecycle and signature separation in `tools/dlmm.js`.
2. Definitive-failure reconciliation for failed/expired close plus complete
   still-open scan.
3. Exact marker resolution through the existing atomic lessons mutation.
4. Bounded close failure formatting in `index.js`.
5. Process-lifetime suppression of repeated poller close calls and critical
   alerts for unresolved attempts. The canonical ledger remains the
   restart-safe submission guard.
6. Daily-cap diagnostics sufficient to distinguish pending accounting from
   malformed accounting without exposing ledger contents.
7. Regression tests and an evidence-gated reconciliation of the active RAKO
   marker.

### Out of scope

1. Changing take-profit, trailing, stop-loss, screening, deployment-size, or
   daily-cap thresholds.
2. Automatically expiring pending markers by age.
3. Guessing settlement PnL.
4. Retrying an ambiguous submission.
5. General transaction-service refactoring outside the close path.
6. A broad persistent attempt-history schema migration. Existing three-field
   pending markers must remain valid for v2.1.5.

## Functional Design

### 1. Separate transaction phases

The local close implementation must track:

```text
claimSubmissionStarted
closeSubmissionStarted
claimSignatures[]
closeSignatures[]
closeSignature
```

The returned close result must keep `claim_txs` and `close_txs` separate. Its
canonical `signature` may refer only to the close transaction. Claim success
alone leaves close lifecycle `definite_not_submitted` if close submission never
started.

When Solana's known confirmation error shape contains the submitted close signature, the
implementation must extract that bounded base58 signature from the known error
shape and retain it as the close signature. Arbitrary message text must not be
treated as a signature.

The relay idempotency key must include `closeAttemptId`. A later attempt must
request a new order and validity window; it must not reuse a prior attempt's
transaction payload.

### 2. Classify definitive expiration

A block-height-exceeded, blockhash-not-found, or explicit transaction-expired
error after close submission is evidence to start reconciliation. It does not
by itself establish definitive failure or permit marker removal.

All submitted close signatures must be retained in order and queried with
transaction-history search. A close transaction is definitively non-executable
when it either has finalized failed status, or its signature came directly from
web3.js `TransactionExpiredBlockheightExceededError` and both archival status
and finalized transaction lookup are null. The latter error is emitted only
after web3.js observes block height beyond that transaction's own validity
window; it is not inferred from arbitrary error text or marker age. If any close
transaction succeeded, remains unknown, or signatures have mixed
success/failure outcomes, the attempt is partially executed and remains pending
for settlement-aware reconciliation.

Marker resolution additionally requires a fresh position scan with all of:

```text
positions is an array
complete === true
partial !== true
_wideRangeIncomplete !== true
no scan error
affected position is present
source === rpc
scan is forced, not cache-derived
observed_at is valid and no older than 30 seconds at evaluation
scan observation occurs after close-signature status observation
```

If those conditions hold and every submitted close signature is finalized
failed or authentically expired-unlanded, reconciliation returns
`definitive_failure_still_open` with `retry: true`. If the position is absent,
the result is `already_closed` and settlement accounting remains pending until
authoritative settlement is recorded. All other combinations return
`reconciliation_pending` and prohibit resubmission.

An account-read error during close preflight returns `definite_not_submitted`
without invoking claim, relay, remove-liquidity, or close submission.

### 3. Resolve only definitive failed attempts

For `definitive_failure_still_open`, `closePosition()` must resolve the exact
pending marker with `resolvePerformancePendingFailure(position, attemptId)` and
return a bounded failed result containing:

```text
success: false
retryable: marker resolution succeeded
retry_blocked: marker resolution failed
reconciliation_pending: marker resolution failed
submission_lifecycle: submitted_confirmed_failure
accounting_status: resolved_failed_close | pending
close_attempt_id
close_signatures, when known
claim_txs, when known
close_txs, when known
message/error describing the expired close
```

The current invocation must not submit again. A later invocation may create a
new marker and rebuild the close from fresh chain state.

### 4. Preserve ambiguous-attempt blocking

For timeout, unavailable status, unparseable errors, incomplete scans, or
conflicting evidence, retain the marker and return
`reconciliation_pending: true`. Existing-marker calls must perform no on-chain
submission.

Backward-compatible legacy markers that lack transaction metadata remain
blocked until separately reconciled from authoritative external evidence. A
legacy operator reconciliation may use an exact canonical runtime log proving
the authentic signature-bearing web3.js expiry, null archival status and
transaction lookup, and a fresh definitive still-open position observation.
The runtime must not infer outcome from marker age alone.

### 5. Operator-visible result

Close failure formatting must use a bounded, one-line normalized message in
this order:

```text
error -> reason -> message -> accounting_error -> reconciliation outcome -> block_code -> "unspecified close failure"
```

`retry_blocked && reconciliation_pending` must render as `close BLOCKED`, not
as a newly executed `close FAILED`. Output must include the bounded attempt ID
when available and must not include secrets, raw RPC bodies, or multiline
arbitrary text.

### 6. Poller suppression and alert deduplication

When a close returns `reconciliation_pending`, orchestration records the
position and attempt ID in a process-lifetime suppression map. While the same
position remains open, the fast poller continues snapshots/PnL monitoring but
does not call `close_position` again for that unresolved attempt.

The first transition to pending may produce one critical notification. Repeated
ticks must not produce additional close calls or alerts. Suppression clears
when the position disappears from a complete scan or a later close result is
not reconciliation-pending. After restart, the canonical pending marker still
prevents an on-chain duplicate even before the in-memory suppression map is
repopulated by the first blocked call.

### 7. Daily-cap behavior and diagnostics

The accounting validator must continue accepting only the existing strict
three-field marker schema in v2.1.5. A valid non-empty marker array continues to
produce:

```text
allow_entry: false
accounting_status: pending
block_code: daily_profit_accounting_invalid
```

Bounded telemetry may add `pending_count`; it must not log position addresses,
attempt IDs, ledger rows, or secrets.

After the active marker is definitively resolved, a fresh authorization must
be checked against its returned `day_key`. For `2026-07-28` it must produce
`daily_realized_profit_cap_reached`; a later day follows its own records and may
allow entry. Marker resolution must never erase or bypass a cap activation for
the authorization day.

## Production Reconciliation Procedure

The active marker may be changed only after these read-only checks:

1. Recover the full close signature from the exact known expiration-error shape
   and cross-check it against the ordered agent log. Do not trust the action
   audit's canonical `signature` field for this incident.
2. Query every recovered close signature through an archival-capable RPC with
   transaction-history search and confirm every close transaction definitively
   failed and none finalized successfully.
3. Fetch the position account and a forced, complete wallet-position scan.
4. Confirm the position is currently open and scan completeness flags are
   authoritative.
5. Stop Meridian before mutating the canonical ledger.
6. Resolve only marker
   `(5YdmbiZH...H2PFJ is not the position; use the full position address above,
   96d5380c-9bc6-4cf1-ad26-792e8e233d2e)` through the identity-bound lessons
   mutation. The wallet address must never be substituted for the position.
7. Re-evaluate daily authorization. If `day_key=2026-07-28`, the expected result
   is `daily_realized_profit_cap_reached`; later day keys follow their own
   valid ledger records.
8. Start the patched runtime and verify one newly built close attempt at most.

If any evidence is unavailable or contradictory, do not mutate the marker and
do not resubmit the close.

## Implementation Plan

1. Add pure helpers/tests for close signature extraction, phase-aware
   classification, all-signature definitive-failure reconciliation, fresh scan
   validation, and bounded display.
2. Separate claim and close lifecycle variables in the local close path.
3. Make close account preflight errors fail before any submission and key relay
   requests by close attempt.
4. Extend public reconciliation to resolve only all-confirmed-failed plus fresh,
   complete, still-open outcomes.
5. Add orchestration suppression and one-transition alert behavior.
6. Add bounded pending-count accounting telemetry without changing policy.
7. Run targeted tests, complete unit suite, syntax checks, and diff checks.
8. Execute the evidence-gated production reconciliation and restart only if all
   checks pass.

## Acceptance Criteria

| ID | Criterion |
|---|---|
| AC-01 | Claim success followed by close expiration returns distinct claim and close signatures. |
| AC-02 | Canonical close `signature` never falls back to a claim signature. |
| AC-03 | Every actual close signature, and no claim signature, is passed to reconciliation in submission order. |
| AC-04 | All close signatures definitively failed plus a fresh complete still-open RPC scan resolves only the exact failed-attempt marker. |
| AC-05 | The resolving invocation performs no second submission. |
| AC-06 | A later attempt rebuilds current close instructions under a new attempt ID; stale bytes are not resent. |
| AC-07 | Unknown/mixed/successful signature status or stale/incomplete/partial/error scan retains the marker and blocks retry. |
| AC-08 | Existing pending marker performs zero on-chain submissions. |
| AC-09 | A result containing only `message` never renders `unknown`. |
| AC-10 | Reconciliation-pending displays `close BLOCKED` with bounded cause and attempt identity. |
| AC-11 | Fast poller does not repeatedly invoke close for a process-known unresolved attempt. |
| AC-12 | Critical pending alert is emitted once per attempt transition, not every poll confirmation. |
| AC-13 | Monitoring and management of other positions continue while one attempt is pending. |
| AC-14 | Pending accounting still blocks all deployment paths fail-closed. |
| AC-15 | Resolving a marker cannot bypass a sticky cap active for the authorization `day_key`; later days remain independently evaluated. |
| AC-16 | Pending telemetry exposes count/status only and no pending-marker identities or secrets; existing activation telemetry is unchanged. |
| AC-17 | Existing pending-marker schema and legacy valid ledgers remain accepted. |
| AC-18 | Ledger mutation remains atomic, lock-protected, and exact-identity-bound. |
| AC-19 | No fabricated performance record is created for a definitively failed close. |
| AC-20 | Syntax checks, targeted regressions, complete `npm test`, and diff checks pass. |
| AC-21 | Position-account preflight RPC error produces zero claim/relay/close submissions. |
| AC-22 | Relay idempotency is scoped by `close_attempt_id` and cannot reuse a previous attempt's order. |
| AC-23 | Partial execution across multiple close transactions remains pending for settlement-aware reconciliation. |

## Verification Matrix

| Scenario | Expected result | Criteria |
|---|---|---|
| Claim succeeds; every close tx definitively fails; fresh complete RPC scan contains position | Old marker resolved, failed result is retryable, no same-call resubmit | AC-01..06, AC-18..19 |
| Claim succeeds; close timeout; signature status unavailable | Marker retained, retry blocked | AC-02..03, AC-07..08 |
| Close signature reports failure; scan partial | Marker retained | AC-07 |
| Existing marker invoked after restart | No chain submission; clear `close BLOCKED` report | AC-08..10, AC-17 |
| Repeated trailing ticks while pending | Snapshots continue; no repeated close/alert | AC-11..13 |
| Daily authorization with marker | Accounting-invalid entry block | AC-14, AC-16..17 |
| Daily authorization after safe marker resolution and cap crossing | Cap-reached entry block | AC-15 |
| Definitive failed close ledger inspection | Marker removed; no performance row added | AC-18..19 |
| One close tx succeeds and a later close tx fails | Marker retained as partial execution | AC-07, AC-23 |
| Position account preflight RPC fails | No claim, relay, remove, or close call | AC-21 |
| New relay close attempt | New attempt-scoped idempotency key/order | AC-06, AC-22 |

## Rollout Gates

1. PRD review finds no conflict between retry availability and anti-double-submit.
2. Targeted tests pass from temporary ledgers and mocked RPC evidence.
3. Complete repository tests and syntax checks pass.
4. Diff review confirms only requested close/accounting/orchestration surfaces
   changed and unrelated worktree changes remain untouched.
5. Read-only production evidence satisfies the definitive-failure rule.
6. Runtime is stopped before canonical marker mutation or process replacement.
7. Post-reconciliation daily-cap result is fail-closed for the correct reason.
8. Patched runtime starts cleanly and reports the expected model/version/mode.

## Rollback

If code verification or startup fails, stop the patched process and restore only
the v2.1.5 code changes. Do not recreate a resolved marker unless evidence shows
an ambiguous close was actually resubmitted. Do not alter performance rows,
daily-cap configuration, position state, or unrelated user changes as part of
code rollback.

If production evidence is insufficient, leave the marker untouched and deploy
only the diagnostics/presentation/suppression fixes. Entry remains fail-closed
until an operator can obtain authoritative reconciliation evidence.

## Definition of Done

v2.1.5 is complete only when every AC-01 through AC-23 is demonstrated by code
inspection, automated test, or documented production evidence; the final review
contains no unresolved high-severity finding; and the active RAKO marker is
either safely reconciled under this PRD or explicitly retained with no close
resubmission.
