# PRD — Meridian v1.1.0 Close Transaction Reliability

**Status:** Proposed  
**Target release:** v1.1.0  
**Baseline:** Git tag `v1.0.0`  
**SemVer classification:** Minor release  
**Scope:** Product and engineering requirements only; this document does not implement the changes.

## 1. Summary

Meridian v1.1.0 will harden the lifecycle for closing Meteora DLMM positions on Solana. The release will prevent a transaction confirmation timeout or block-height expiry from being treated prematurely as proof that a submitted close did not land.

The design introduces same-byte transaction rebroadcast, conservative on-chain reconciliation, one durable active attempt per position lifecycle, fresh exit-condition validation before replacement signing, phase-aware telemetry, and accurate operator notifications.

This is a **minor** SemVer increment from the repository baseline `v1.0.0` because it adds backward-compatible reliability behavior and observability. It does not intentionally remove or rename public commands, configuration, dashboard routes, or tool inputs. Any future incompatible configuration or API change must be deferred to v2.0.0.

## 2. Incident and problem statement

On 23 September 2026, Meridian attempted to close `metball-SOL` after a trailing take-profit trigger. Four notifications reported signatures as expired because block height was exceeded. New signatures and `close_attempt_id` values were created over successive cycles.

Relevant observed sequence:

1. Trailing TP was confirmed at a peak of 17.04% and current PnL of 14.54%.
2. A submitted transaction exceeded its confirmation block-height window.
3. The runtime classified the expiry as a confirmed failure and released the pending-attempt marker.
4. Later cycles revalidated the trigger and produced new attempts with new signatures.
5. The exact position account was eventually verified absent and the position was auto-closed.
6. Settlement reconciliation recorded approximately +15.37% PnL.

The key defect is not the trailing exit rule. It is the close submission state machine: a confirmation expiry is evidence of uncertainty, not by itself proof of non-inclusion. Releasing the attempt lock on insufficient evidence permits unnecessary replacement transactions and misleading critical alerts.

## 3. Goals

1. Increase the probability that a valid close transaction reaches the network without producing multiple independently signed transactions unnecessarily.
2. Guarantee that retransmission of one transaction uses identical serialized bytes and therefore the same signature.
3. Never re-sign while the outcome of a prior submitted close transaction is ambiguous.
4. Reconcile the exact position account and submitted signatures before authorizing a replacement attempt.
5. Permit a replacement transaction only after definitive non-inclusion evidence and fresh exit-condition validation.
6. Enforce at most one unresolved close attempt per position lifecycle across concurrent cycles and process restarts.
7. Distinguish fee claim, liquidity removal, account closure, verification, and settlement phases in durable records and notifications.
8. Preserve idempotent accounting, post-close analysis, and Telegram delivery.

## 4. Non-goals

1. Changing trailing TP thresholds, stop-loss rules, stagnation rules, or position-selection strategy.
2. Changing portfolio sizing or deploy transaction policy.
3. Guaranteeing inclusion during total Solana or RPC outages.
4. Replacing Meteora SDK transaction construction.
5. Introducing breaking CLI, dashboard API, tool-schema, or configuration changes.
6. Automatically force-closing a position when on-chain evidence remains unavailable or conflicting.
7. Treating wallet-level absence alone as sufficient proof of closure without exact-account verification.

## 5. Product principles and safety invariants

### 5.1 At-most-one unresolved attempt

For a unique position lifecycle, only one `close_attempt_id` may be unresolved. A new scheduler tick, operator action, LLM action, or recovered process must reuse/reconcile the existing attempt rather than create another one.

### 5.2 Same bytes, same signature

Rebroadcast means sending the exact same serialized transaction bytes. It must not refresh the blockhash, mutate compute-budget instructions, or sign again. Every accepted send response must match the signature derived before the first send.

### 5.3 Expiry is ambiguous by default

`block height exceeded`, `signature has expired`, confirmation timeout, missing signature status, and transient RPC failure must not independently unlock a replacement attempt.

### 5.4 Ambiguity fails closed

When evidence is unavailable or contradictory, Meridian must preserve the lock, avoid re-signing, continue reconciliation, and report a pending state rather than a false definitive failure.

### 5.5 Replacement requires fresh intent

After definitive non-inclusion, the original trigger does not authorize an automatic replacement. Meridian must fetch fresh position data and re-evaluate the current exit rule. A replacement gets a new attempt ID, blockhash, signed payload, and signature.

### 5.6 Accounting remains idempotent

Late confirmation, repeated reconciliation, PM2 restart, or duplicate notification processing must not create duplicate close history, PnL records, lessons, productivity jobs, or shadow jobs.

## 6. Required close lifecycle

### 6.1 Attempt states

The durable lifecycle must support at least these semantic states:

- `created`
- `building`
- `signed`
- `broadcasting`
- `awaiting_confirmation`
- `expired_ambiguous`
- `reconciling`
- `confirmed_closed`
- `definitive_unlanded`
- `failed_pre_submit`
- `settlement_pending`
- `settled`

State names may differ in implementation, but transitions and safety properties must remain equivalent.

### 6.2 Transaction phases

Each attempt must represent phases separately:

- `claim_fees`
- `remove_liquidity_and_close`
- `close_empty_account`
- `exact_account_verification`
- `settlement`

A claim failure must not be reported as if a close-account transaction definitively failed. A confirmed claim followed by an ambiguous close must retain both pieces of evidence under one attempt.

### 6.3 Allowed terminal transitions

- A definite pre-submit simulation/build failure may transition to `failed_pre_submit` and release the attempt.
- Verified exact-account absence may transition to `confirmed_closed`, regardless of whether normal confirmation timed out.
- Definitive non-inclusion while the exact account remains open may transition to `definitive_unlanded` and release the attempt for future fresh evaluation.
- Authoritative settlement may transition a confirmed close to `settled`.
- Missing, stale, or conflicting evidence must remain non-terminal.

## 7. Same-byte broadcast requirements

### 7.1 Construction and journaling

Before network submission, Meridian must:

1. obtain the transaction blockhash and `lastValidBlockHeight`;
2. apply all transaction mutations before signing;
3. sign once;
4. serialize once;
5. derive the expected signature from the signed payload;
6. persist attempt and phase metadata before the first network send.

No send may occur if durable journaling fails.

### 7.2 Rebroadcast policy

The default close policy will make at most three sends of identical bytes:

- send 1 at `t=0`;
- send 2 at approximately `t=2s` if no terminal result exists;
- send 3 at approximately `t=4s` after the previous send if no terminal result exists.

The final exact schedule should be configurable within safe bounds, but defaults must remain conservative. Rebroadcast stops immediately when success or a definitive transaction error is established.

### 7.3 Send handling

- Use `sendRawTransaction` with the pre-serialized payload.
- A returned signature different from the journaled signature is an integrity failure.
- `already processed` and equivalent responses count as accepted submission evidence.
- One RPC send timeout does not prove rejection.
- The implementation may send to a configured fallback RPC, provided the payload remains byte-identical.
- Preflight may occur on the first send. Later rebroadcasts may use policy-controlled preflight behavior, but may not alter bytes.

### 7.4 Confirmation handling

Confirmation and rebroadcast must run concurrently. Confirmation sources may include:

- `confirmTransaction` with signature, blockhash, and last valid block height;
- `getSignatureStatuses` with transaction-history search;
- finalized `getTransaction` lookup;
- exact position-account verification.

No single lagging RPC should be treated as sole proof of non-inclusion.

## 8. On-chain reconciliation requirements

### 8.1 Evidence order

Before any retry authorization, Meridian must evaluate:

1. every journaled signature and its confirmation/error status;
2. finalized transaction availability where relevant;
3. current finalized block height relative to each transaction validity window;
4. the exact position account;
5. a fresh, complete RPC wallet-position scan as corroborating evidence;
6. position lifecycle identity to prevent evidence from another deployment from being reused.

### 8.2 Already closed

If a fresh exact-account check definitively proves the tracked position account is absent:

- mark the attempt as closed;
- do not sign or submit another transaction;
- retain all original signatures as close evidence;
- initiate settlement reconciliation;
- record closure idempotently;
- notify the operator that the close was reconciled after delayed/ambiguous confirmation.

### 8.3 Still open but ambiguous

If the exact account exists but any submitted phase remains ambiguous:

- keep the attempt locked;
- do not generate a new signature;
- schedule reconciliation with bounded backoff;
- expose the pending state through logs and dashboard status;
- avoid repeated critical-failure notifications.

### 8.4 Definitive unlanded criteria

A submitted transaction may be classified as definitively unlanded only when all applicable evidence agrees. At minimum:

- finalized block height has exceeded `lastValidBlockHeight`;
- signature status is absent or definitively failed on the required RPC observations;
- finalized transaction lookup is absent or definitively failed;
- exact position account is verified present;
- wallet-position evidence is fresh, complete, RPC-sourced, and contains the same position lifecycle;
- observations occur after expiry and satisfy a grace window or multiple-observation policy;
- no phase in the attempt has confirmed closure;
- no evidence source reports successful inclusion.

The exact grace period and number of observations must be documented in implementation configuration and covered by deterministic tests.

### 8.5 Conflicting or unavailable evidence

RPC errors, partial scans, stale observations, account-read disagreement, and signature-history disagreement produce `reconciliation_pending`, not retry permission.

## 9. Fresh retry and revalidation

When an attempt reaches `definitive_unlanded`:

1. release the attempt lock atomically;
2. wait until a subsequent management cycle;
3. fetch fresh on-chain position and PnL data;
4. recompute the exit rule using current configuration and observations;
5. require all normal confirmation ticks/guards;
6. skip closing if the condition has recovered or data is unreliable;
7. create a new `close_attempt_id` only if the fresh condition still authorizes closing;
8. build a new transaction with a new blockhash and process it through the same reliability lifecycle.

There must be no same-call automatic re-sign after an ambiguous result.

## 10. Durable attempt ledger

### 10.1 Required identity

Attempt records must be keyed by at least:

- position address;
- position lifecycle generation or equivalent identity;
- owner wallet;
- pool address;
- `close_attempt_id`.

### 10.2 Required attempt fields

The durable record must contain or reference:

- creation/update timestamps;
- lifecycle state;
- trigger type, reason, snapshot, and observation identity;
- current phase;
- phase transaction records;
- reconciliation history and evidence timestamps;
- terminal reason;
- settlement/accounting status;
- notification status.

### 10.3 Required transaction fields

For each signed phase:

- phase name;
- expected signature;
- blockhash;
- `lastValidBlockHeight`;
- serialized-payload digest;
- first and last send time;
- broadcast count;
- RPC send observations;
- confirmation status and commitment;
- observed transaction error;
- reconciliation state.

Raw signed bytes may be encrypted or stored separately if security/storage policy requires it. At minimum, enough durable material must exist to safely resume same-byte rebroadcast only while still valid, or otherwise reconcile without re-signing.

### 10.4 Concurrency and restart behavior

- Attempt acquisition and release must be atomic.
- Concurrent close requests for one lifecycle must return the active attempt instead of creating another.
- PM2 restart must restore unresolved attempts before normal close scheduling resumes.
- Recovered attempts must reconcile first; they must not automatically re-sign.

## 11. Operator notifications

### 11.1 Pending confirmation

An expiry or timeout should produce a non-terminal warning such as:

> Close confirmation delayed for metball-SOL. Phase: remove liquidity and close. The transaction validity window expired; on-chain reconciliation is pending. No replacement will be signed while the result is ambiguous.

Include attempt ID and signature, but do not call it a definitive close failure.

### 11.2 Reconciled success

When exact-account evidence later proves closure:

> metball-SOL close reconciled on-chain. Normal confirmation timed out, but the exact position account is closed.

### 11.3 Definitive failure

A critical failure notification is allowed only after definitive unlanded/failed evidence or an unrecoverable pre-submit error. It must identify the phase and whether a fresh retry is eligible.

### 11.4 Deduplication

One state transition should generate at most one operator notification. Polling the same unresolved state must not spam Telegram.

## 12. Observability and dashboard

Logs and dashboard APIs should expose:

- active `close_attempt_id`;
- position and lifecycle identity;
- current attempt state and phase;
- all phase signatures;
- broadcast counts and latest send observation;
- blockhash expiry status;
- reconciliation status and last evidence timestamp;
- whether re-signing is blocked;
- whether fresh retry is eligible;
- settlement status.

Recommended structured events:

- `CLOSE_ATTEMPT_CREATED`
- `CLOSE_TX_SIGNED`
- `CLOSE_TX_BROADCAST`
- `CLOSE_TX_REBROADCAST`
- `CLOSE_CONFIRMATION_AMBIGUOUS`
- `CLOSE_RECONCILIATION_STARTED`
- `CLOSE_RECONCILIATION_DEFERRED`
- `CLOSE_RECONCILED_CLOSED`
- `CLOSE_DEFINITIVE_UNLANDED`
- `CLOSE_FRESH_REVALIDATION_PASSED`
- `CLOSE_FRESH_REVALIDATION_SKIPPED`
- `CLOSE_SETTLED`

No event may log private keys or full secret-bearing configuration.

## 13. Compatibility and configuration

### 13.1 Backward compatibility

- Existing close tool inputs remain accepted.
- Existing trigger rules and normal successful-close results remain compatible.
- Existing pending accounting records must be migrated or interpreted safely.
- Unknown legacy states default to reconciliation pending rather than retry eligibility.

### 13.2 Configuration policy

New settings, if exposed, must have safe defaults and validation. Candidate settings include:

- rebroadcast delays;
- maximum identical-byte broadcasts;
- reconciliation grace period;
- required definitive observations;
- reconciliation backoff;
- RPC quorum policy.

Unsafe values, such as zero reconciliation delay with immediate re-signing, must be rejected.

## 14. Acceptance criteria

The release is acceptable when all of the following are demonstrated:

1. A signed close payload is broadcast up to three times without byte or signature changes.
2. Confirmation after the second or third broadcast completes the same attempt.
3. Block-height expiry alone leaves the attempt locked and marked ambiguous.
4. A null signature status plus one still-open account observation does not authorize re-signing.
5. Exact-account absence after a timeout resolves the existing attempt as successful without a replacement transaction.
6. Definitive expired/unlanded evidence plus exact-account presence can release the attempt.
7. A released attempt does not immediately re-sign; a later cycle performs fresh exit validation.
8. A recovered exit condition results in no replacement close.
9. A still-valid fresh exit condition may create exactly one new attempt.
10. Concurrent requests and PM2 restart cannot create overlapping unresolved attempts.
11. Claim and close signatures are represented as separate phases.
12. Late success cannot produce duplicate accounting, lessons, shadow jobs, or alerts.
13. Pending, reconciled-success, and definitive-failure notifications are distinct and deduplicated.
14. Existing successful close flows and existing public interfaces remain backward-compatible.

## 15. Required tests

### 15.1 Unit tests

- deterministic signature derivation from signed bytes;
- identical-byte rebroadcast sequencing;
- mismatched returned-signature rejection;
- accepted `already processed` response;
- confirmation success between broadcasts;
- timeout and block-height-expiry classification;
- reconciliation evidence matrix;
- state transition validation;
- lock acquisition/release atomicity;
- notification deduplication.

### 15.2 Integration tests

- claim succeeds and close confirmation expires;
- close lands but primary RPC reports expiry;
- exact account disappears after delayed RPC convergence;
- transaction never lands and position remains definitively open;
- fallback RPC sees inclusion before primary RPC;
- PM2 restart during `awaiting_confirmation`;
- PM2 restart during `expired_ambiguous`;
- concurrent scheduler/operator close request;
- late confirmation after a replacement becomes eligible;
- settlement remains temporarily unavailable after verified closure.

### 15.3 Regression tests

- existing close remediation suite;
- pending-close accounting recovery;
- external close sync;
- trade-history idempotency;
- post-close productivity and shadow pipelines;
- Telegram notification contract;
- dashboard lifecycle/status routes;
- full syntax and unit test suites.

## 16. Rollout plan

1. Implement the new broadcaster and state model behind an internal feature flag.
2. Run deterministic tests and replay the `metball-SOL` incident sequence.
3. Run in shadow-observation mode where decisions are logged but legacy sends remain active.
4. Compare classifications and ensure no ambiguous case would authorize premature re-signing.
5. Enable for close transactions in a canary environment or bounded live window.
6. Monitor close latency, ambiguous duration, rebroadcast count, RPC disagreement, and duplicate-attempt count.
7. Enable by default only after zero overlapping attempts and zero duplicate accounting are observed.

Rollback must disable the new sending path without deleting unresolved ledgers. On rollback, unresolved submitted attempts remain locked and require reconciliation or explicit audited operator resolution.

## 17. Success metrics

- Zero parallel unresolved attempts per position lifecycle.
- Zero replacement signatures created while a prior attempt is ambiguous.
- Zero duplicate close accounting records.
- Zero critical “failed” alerts later contradicted by exact-account closure.
- Increased close inclusion success after transient RPC send failures.
- Every submitted phase has a durable signature and lifecycle trail.
- Every retry is traceable to definitive non-inclusion plus fresh exit revalidation.

## 18. Risks and mitigations

### Delayed legitimate retry

Conservative reconciliation can delay a needed replacement close. Mitigate with multiple reliable RPCs, bounded reads, a documented grace policy, and high-priority reconciliation scheduling.

### Ledger corruption or migration ambiguity

Malformed records could permanently block a position. Mitigate with schema validation, atomic writes, backups, explicit invalid-state alerts, and an audited operator recovery procedure that does not silently re-sign.

### RPC disagreement

Different nodes may disagree on signature history and account state. Mitigate by recording source and commitment, requiring fresh exact-account evidence, and treating conflict as pending.

### Transaction payload retention

Persisted signed bytes require careful handling. Mitigate with restrictive file permissions, optional encryption, retention limits after terminal settlement, and never exposing raw payloads through logs/dashboard.

### Notification fatigue

Repeated reconciliation polling can spam operators. Mitigate with transition-based notification IDs and periodic summaries rather than per-poll alerts.

## 19. Future SemVer guidance

- **v1.1.x patch:** bug fixes to this design that do not change its public behavior or schemas incompatibly.
- **v1.2.0 minor:** additional backward-compatible reliability features, such as configurable multi-RPC quorum or richer dashboard controls.
- **v2.0.0 major:** incompatible close-tool inputs/results, mandatory incompatible ledger format, removed configuration, or changed operator API contracts.

## 20. Definition of done

v1.1.0 is done when the implementation satisfies the acceptance criteria, all required tests pass, migration/recovery behavior is documented, a rollout record is produced, and the version is released from the `v1.0.0` Git baseline without introducing an incompatible public contract.
