# Meridian v2.1.14 Pending Close Accounting Recovery PRD

## Status

- Owner: Meridian
- Target version: 2.1.14
- Created: 2026-08-04
- Status: reviewed, ready for implementation
- Scope: recover authoritative close accounting after process interruption without
  resubmitting a close or weakening entry authorization

## Problem

Meridian durably creates a `performance_pending` marker before submitting a
position close. After a successful close, it waits for Meteora's closed-position
settlement and commits the realized performance through `recordPerformance()`.
If the process exits after the on-chain close succeeds but before that commit,
the marker survives while the performance record does not.

On restart, a definitive position scan can correctly mark the absent position
closed in `state.json`, but it does not resume settlement accounting. The stale
marker therefore remains indefinitely. This correctly causes the daily realized
profit gate to fail closed with:

```text
accounting_status=pending
block_code=daily_profit_accounting_invalid
```

The current HORSE-SOL incident demonstrates this gap. The on-chain close
succeeded, the process received `SIGTERM` before settlement was recorded, and
the authoritative closed-position record became available later. Removing the
marker without recording settlement would understate realized profit and could
incorrectly authorize another entry near the daily cap.

## Goals

1. Resume incomplete close accounting after a restart without sending any
   transaction.
2. Commit realized performance only from complete authoritative settlement for
   the exact wallet, pool, and position.
3. Preserve exact `(position, close_attempt_id)` identity and atomic marker
   removal through `recordPerformance()`.
4. Keep screening fail-closed until reconciliation has committed or the marker
   remains unresolved.
5. Retry delayed settlement safely without blocking management of existing
   positions.
6. Make reconciliation idempotent across retries, restarts, and concurrent
   invocations in one process.
7. Repair the current HORSE-SOL marker through the same production recovery path
   delivered by this release.
8. Preserve all existing close submission, daily-cap, deployment, wallet,
   sizing, executor, and position-management safety boundaries.

## Non-Goals

1. Changing the `$30` Asia/Jakarta daily realized-profit cap or its sticky
   running-total semantics.
2. Changing close signals, take-profit, stop-loss, trailing, OOR, screening,
   scoring, or deployment strategy.
3. Resubmitting, rebuilding, simulating, or otherwise executing a close during
   accounting recovery.
4. Resolving markers based on age, local `closed` state, logs, cached PnL, or a
   missing result from one non-definitive API call.
5. Adding a database, queue, worker service, dependency, or broad transaction
   lifecycle refactor.
6. Migrating the existing three-field pending-marker schema in this release.
7. Reconstructing historical trigger snapshots that were not durably retained.
8. Making trade history or dashboard data authoritative for daily accounting.

## Incident Evidence

The production marker to be reconciled is:

```text
pair:             HORSE-SOL
position:         BaPYnMsfVi4EkQuis2huBLNBYgQUkdQr7NBhWowTqbdX
pool:             8E4t2JxBiB4YNwcgMrNHR2Eyb7xL433i8Z2fTiLXeAF5
close_attempt_id: 1a9b0985-5add-4815-a77d-528babb46b3b
created_at:       2026-08-03T23:40:11.267Z
```

Canonical runtime evidence shows fee claim success, close success, and process
termination approximately 1.7 seconds after close confirmation. The restarted
process then observed the position absent and marked local state closed.

Meteora's closed-position API now supplies this exact position with complete
settlement:

```text
deposit_usd:      99.09789879620602
withdrawal_usd:   99.02581239182815
fees_usd:          4.425948238131887
realized_pnl_usd:  4.35386183375401
realized_pnl_pct:  4.393495610545376
```

The runtime must not hard-code these values or parse them from this PRD. The
production reconciler must fetch and validate fresh authoritative evidence.

## Root Cause

The authoritative closed-settlement lookup and performance-payload construction
are embedded in the live close path. They cannot be resumed independently after
process interruption.

The restart position synchronizer has a narrower responsibility: before marking
an externally absent position closed, it ensures a performance record or pending
marker exists. It does not fetch closed settlement or call
`recordPerformance()`. Consequently, local position state can converge while
canonical realized-profit accounting remains pending.

## Safety Invariants

1. Recovery submits no Solana or relay transaction.
2. Recovery never calls the public close tool or any claim, swap, deploy, or
   remove-liquidity path.
3. A marker is finalized only by exact `(position, close_attempt_id)`.
4. Performance append and marker removal remain one lock-protected atomic ledger
   mutation through `recordPerformance()`.
5. Cached, trigger-time, open-position, dashboard, log-derived, and locally
   estimated PnL are never authoritative settlement.
6. A local `state.json.closed=true` value is metadata, not proof of closure.
7. An RPC error, stale or partial scan, account-read error, unavailable API,
   malformed response, incomplete settlement, or evidence conflict leaves the
   marker unchanged.
8. Marker age never establishes close success or failure.
9. Recovery cannot create more than one performance record for a position.
10. Recovery cannot remove an unrelated or mismatched marker.
11. Screening remains blocked while any valid pending marker remains.
12. After a successful commit, the normal daily-cap evaluator determines entry
    authorization from the updated ledger; recovery cannot force
    `allow_entry=true`.
13. Existing-position management remains active when entry accounting is
    blocked.
14. Trade history remains a best-effort projection. Projection failure cannot
    roll back canonical performance or recreate a marker.
15. Production rollout must operate with one Meridian writer process.

## Existing Contracts To Reuse

The implementation must reuse rather than bypass these contracts:

1. `lessons.js` ledger loader, mutation lock, and atomic file replacement.
2. `beginPerformancePending()` for pre-close marker creation.
3. `recordPerformance()` for exact marker matching, performance commit, marker
   removal, lesson derivation, and idempotency.
4. `hasValidPerformanceForPosition()` for existing-record detection.
5. The definitive position-scan contract in `tools/dlmm.js`.
6. Existing close-fee reconciliation and settlement telemetry helpers where
   their input contract applies.
7. `daily-realized-profit-cap.js` as the sole entry-accounting authorization
   evaluator.
8. Existing trade-history exclusive-record and view-rebuild behavior.

`resolvePerformancePendingFailure()` must not be used for a successfully closed
position because it removes the marker without recording realized performance.

Reconciliation must not introduce new learning, scoring, or configuration
behavior. Existing post-commit best-effort side effects of
`recordPerformance()` remain unchanged, including lesson derivation, pool-memory
projection, HiveMind push, and threshold evolution at its existing boundary.
These side effects are outside the atomic accounting mutation and cannot change
a successful canonical outcome. Production preflight must identify whether the
recovered record crosses an existing threshold-evolution boundary and record
any resulting config change during verification.

## Functional Design

### 1. Strict pending-marker reader

Add a read-only exported API in `lessons.js` to list active pending markers.
It must:

1. load the canonical accounting ledger through the existing strict loader;
2. require `performance_pending` to be an array;
3. enforce the daily-cap marker contract: exactly `close_attempt_id`,
   `position`, and `created_at`; non-empty trimmed string identities; valid RFC
   3339 timestamp; no duplicate position; and no duplicate close-attempt ID;
4. return deep-cloned validated entries without normalizing or rewriting stored
   values;
5. fail the complete read before any RPC or API call if any entry or uniqueness
   constraint is invalid; and
6. never initialize, rewrite, delete, or silently repair production data.

### 2. Authoritative closed-settlement reader

Add a bounded helper in `tools/dlmm.js` that reads settlement for one identity:

```text
wallet_address
pool_address
position_address
```

The helper must query Meteora with `status=closed`, use bounded pagination, and
match the exact position. A result is authoritative only if:

1. the response is structurally valid;
2. the request uses the expected pool-scoped endpoint, exact configured wallet,
   and `status=closed`;
3. the exact `positionAddress` appears in that scoped response;
4. when the upstream response includes owner, pool, or status fields, every
   present field agrees with the request identity and closed status; absence of
   fields not guaranteed by the upstream response contract is not itself a
   rejection;
5. deposit total USD is a finite number greater than zero;
6. withdrawal total USD is a finite number greater than or equal to zero;
7. fees total USD is a finite number greater than or equal to zero;
8. the derived PnL is finite; and
9. any finite upstream `pnlUsd` agrees with the derived USD value within
   `max($0.01, abs(derivedPnlUsd) * 0.000001)`, and any finite upstream
   `pnlPctChange` agrees within `0.01` percentage points. Material disagreement
   is `evidence_conflict`.

The reader returns a bounded status:

```text
authoritative
not_settled
unavailable
invalid
```

It must not log raw upstream bodies, credentials, RPC URLs, or wallet secrets.
HTTP requests require finite timeout, bounded retries, and bounded pages.

`not_settled` may be returned only after a structurally valid result set is
definitively exhausted according to upstream pagination metadata. Reaching the
configured page or record bound while another page may exist returns
`unavailable` with reason `search_bound_exhausted`. Pagination must terminate
only from documented exhaustion metadata or an unambiguously terminal page.
Duplicate exact-position records are invalid unless their validated settlement
fields are identical.

The reader returns raw settlement components without cent-rounding. Suspicious
unit and absurd-PnL checks remain inside `recordPerformance()`, where all payload
metadata is available. Rejection by those checks is `accounting_rejected` and
leaves the marker unchanged.

### 3. Closure proof

Before settlement can be committed, recovery must establish all of:

1. the marker is schema-valid;
2. tracked state exists for the marker position;
3. tracked position, pool, and owner wallet are non-empty and mutually
   consistent;
4. tracked owner equals the configured runtime wallet;
5. a forced fresh RPC-sourced wallet position scan is definitive under the
   existing scan contract and excludes the position;
6. after the definitive wallet scan, a fresh
   `getAccountInfo(new PublicKey(position), "confirmed")` through the configured
   runtime connection succeeds with a value of exactly `null`; any non-null
   account, including one owned by another program, is `evidence_conflict`, an
   invalid public key is `metadata_invalid`, and any timeout, transport, RPC, or
   decoding failure is `evidence_unavailable`; and
7. the exact authoritative closed settlement is present for the expected
   wallet, pool, and position.

A successful finalized close signature is useful operator corroboration for the
current incident, but it is not a runtime requirement in v2.1.14 because the
existing pending marker does not durably retain signatures. Fresh definitive
account absence, definitive wallet-scan absence, and exact closed settlement are
the minimum automatic proof. Expanding marker transaction metadata is deferred.

### 4. Performance payload

The reconciler must build the normal `recordPerformance()` payload from tracked
metadata and authoritative settlement. Settlement fields must be:

```text
initial_value_usd  = authoritative deposit total USD
final_value_usd    = authoritative withdrawal total USD
fees_earned_usd    = authoritative fees total USD
settled_pnl_usd    = withdrawal + fees - deposit
settled_pnl_pct    = settled_pnl_usd / deposit * 100
settlement_status  = authoritative
settlement_source  = meteora_closed_api
cached_fallback_used = false
```

The settlement reader must not pre-round components. Payload construction derives
raw `settled_pnl_usd` and `settled_pnl_pct` once from those components.
`recordPerformance()` remains authoritative for stored canonical `pnl_usd` and
`pnl_pct` rounding. A successful result must contain canonical values consistent
with the existing `recordPerformance()` calculation; recovered code must not
implement a second rounding policy.

Recovery preserves the existing timestamp contract: `recordPerformance()` sets
`recorded_at` at commit time. The recovered PnL therefore contributes to the
Asia/Jakarta day containing the reconciliation commit, not marker creation,
transaction close, or settlement-indexing time. This release does not backdate
`recorded_at`.

The payload uses the marker's original `close_attempt_id`. Strategy, bin range,
bin step, volatility, filter snapshot, signal snapshot, amount, and deployment
time come from tracked state when available. When both timestamps are valid,
`minutes_held` is derived from `tracked.closed_at - tracked.deployed_at`, never
from reconciliation time. To match the existing live-close contract,
`minutes_oor` is the bounded interval from a valid `out_of_range_since` through
`closed_at`, or zero when no active OOR interval was durable at closure;
`minutes_in_range = clamp(minutes_held - minutes_oor, 0, minutes_held)`. Invalid
or reversed deployment/closure timestamps produce `metadata_invalid` and leave
the marker pending rather than using reconciliation time.

Recovery must not invent a historical trigger snapshot or decision code. When
attempt-bound trigger metadata is unavailable, use a stable close reason such as
`authoritative closed-position reconciliation after restart` and leave optional
trigger fields null. This preserves accounting correctness without fabricating
strategy attribution.

### 5. Reconciliation orchestration

Add an exported orchestration function in `tools/dlmm.js` that:

1. lists strict pending markers;
2. processes a bounded number sequentially;
3. validates metadata and closure proof per marker;
4. fetches authoritative settlement;
5. calls `recordPerformance()` with the original identity;
6. normalizes local closed state only after canonical accounting succeeds, when
   normalization is still needed; and
7. returns bounded per-marker outcomes.

Stable outcomes must distinguish at least:

```text
recorded
already_recorded
still_open
not_settled
evidence_unavailable
evidence_conflict
metadata_invalid
accounting_rejected
```

No unsuccessful outcome may mutate the marker. Re-running a successful attempt
must be a no-op or invoke the existing idempotent repair path without creating a
duplicate.

The canonical commit boundary determines the primary outcome. Once
`recordPerformance()` succeeds, the result remains `recorded` or
`already_recorded` even if local state normalization, trade-history projection,
telemetry, pool-memory updates, learning, or notification later fails. Such
failures are bounded warnings, not accounting failures.

### 6. Pending-aware state retention

Closed-position pruning must not delete metadata required by a valid pending
marker. Before pruning, runtime must strictly read pending markers and retain
every referenced tracked position regardless of the normal closed-position age
threshold. If the pending ledger cannot be read strictly, closed-position
pruning must not proceed.

Startup reconciliation must run before startup pruning. Cron startup and config
reload must use the same pending-aware pruning contract. Marker age does not
override retention. Once canonical performance is committed and the marker is
absent, normal pruning rules apply.

### 7. Startup ordering

Both TTY and non-TTY startup must run one awaited reconciliation attempt before
enabling any deploy-capable caller:

```text
initialize runtime and wallet
perform the existing forced startup position scan when the startup mode owns one
attempt pending reconciliation
evaluate and log fresh daily-cap state
enable TTY command handling
start cron jobs
start Telegram polling
run optional startup screening
```

Reconciliation failure must not abort all runtime management. Startup may
continue, but the unchanged marker keeps entry authorization fail-closed.

No in-memory `reconciliationComplete` flag may replace the canonical ledger
gate. Every screening and deploy path continues to reauthorize from the ledger
through the existing daily-cap contract.

No deploy-capable REPL command, Telegram command, opportunity poller,
management-triggered screening, cron screening, or startup screening may become
callable before the awaited reconciliation attempt and fresh cap evaluation. A
startup scan that discovers and creates a marker must be followed by the same
startup reconciliation attempt before those callers are enabled.

### 8. Delayed-settlement retry

Meteora indexing may lag beyond the startup attempt. Add one process-wide,
single-flight retry mechanism with these constraints:

1. low fixed cadence, initially five minutes;
2. no overlapping reconciliation runs;
3. no per-marker timers;
4. no timer duplication when cron jobs are restarted by config reload;
5. clean shutdown cancellation;
6. when no markers exist, the cadence may strictly read the ledger but performs
   no wallet scan, account lookup, or settlement request;
7. bounded work per run; and
8. errors produce bounded diagnostics and retain markers.

The retry mechanism is accounting maintenance, not part of opportunity polling
or position management. It must not restart either cycle.

Every outcome includes `retryable`. `not_settled` and transient
`evidence_unavailable` are retryable. `still_open` may be rechecked at low
cadence without querying closed settlement. Deterministic `metadata_invalid`,
`evidence_conflict`, and `accounting_rejected` outcomes remain pending but are
not retried until restart or documented operator action. On shutdown, cancel the
timer and pending HTTP requests, then await or bound any active read-only run.
Cancellation cannot mutate a marker or schedule another run.

### 9. Telemetry

Emit bounded single-line events for:

```text
PENDING_CLOSE_RECONCILIATION_STARTED
PENDING_CLOSE_RECONCILIATION_DEFERRED
PENDING_CLOSE_RECONCILIATION_RECORDED
PENDING_CLOSE_RECONCILIATION_FAILED
```

Allowlisted fields may include event, position, attempt ID, outcome, evidence
status, settlement source, accounting status, and retryability. Do not include
raw API responses, transaction payloads, credentials, RPC URLs, private keys,
or unrestricted error objects.

## Failure And Concurrency Behavior

| Condition | Required behavior |
|---|---|
| Position still present in definitive scan | Leave marker; report `still_open`; submit nothing |
| Scan partial, stale, cached, or errored | Leave marker; report `evidence_unavailable` |
| Position-account lookup errors | Leave marker; report `evidence_unavailable` |
| Wallet, pool, or position conflicts | Leave marker; report `evidence_conflict` |
| Closed API has not indexed the position | Leave marker; report `not_settled`; retry later |
| Settlement fields are incomplete or invalid | Leave marker; report `accounting_rejected` |
| Exact settlement passes all checks | Commit through `recordPerformance()` |
| Two in-process callers race | Single-flight allows one active run |
| Two ledger commits race | Existing ledger lock and exact identity prevent duplicates |
| Crash before ledger commit | Marker remains for the next retry |
| Crash after ledger commit | Performance is canonical; retry is idempotent |
| Trade-history projection fails | Keep committed performance; log bounded warning |
| Daily total reaches or exceeds `$30` after commit | Return valid accounting with `daily_realized_profit_cap_reached` |
| Pending marker references an old closed position | Retain tracked metadata until the marker is resolved |
| Pagination search bound is exhausted | Leave marker; report `search_bound_exhausted`, not `not_settled` |

Cross-process state writes are not made safe by this release. Production must
continue to run exactly one Meridian service instance. The ledger lock remains
the canonical protection for accounting mutation.

## Tests

Deterministic offline tests must cover:

1. Strict pending listing returns cloned valid entries.
2. Missing, malformed, extra-key, duplicate-position, or duplicate-attempt pending
   data fails before external calls and without mutation.
3. Exact attempt settlement writes one performance record and removes one
   marker atomically.
4. Wrong attempt or position leaves the marker unchanged.
5. Repeated and concurrent same-attempt reconciliation is idempotent.
6. Existing performance plus a matching residual marker is repaired
   idempotently.
7. Exact closed settlement is accepted; raw settled values and the existing
   two-decimal canonical PnL values remain internally consistent.
8. Requests use the exact wallet and pool, a nonmatching position is rejected,
   and any response-provided wallet, pool, or status field conflicting with the
   request is rejected.
9. Open, partial, stale, cache-derived, wide-range-incomplete, and errored scans
   are rejected.
10. Null account, DLMM-owned account, other-program account, malformed public
    key, RPC rejection, and account lookup ordering after the definitive scan
    produce their required outcomes.
11. A matching record can be found on a later bounded page. Definitive
    exhaustion returns `not_settled`; a possible next page at the search bound
    returns `search_bound_exhausted`; malformed or changing pagination remains
    pending.
12. HTTP errors, timeouts, malformed JSON, missing values, booleans, `NaN`,
    infinity, and incomplete settlement leave the marker pending.
13. Cached PnL and trigger snapshots cannot substitute for closed settlement.
14. On a successful projection path, a restart after successful on-chain close
    records authoritative performance, removes the marker, projects one
    exclusive trade-history record, rebuilds views, and leaves state closed.
15. A second restart creates no duplicate canonical performance or exclusive
    trade-history record.
16. Delayed settlement is retained at startup and committed exactly once on a
    later retry.
17. A startup scan may create a marker, after which startup reconciliation and a
    fresh cap evaluation precede TTY input, cron, Telegram, opportunity polling,
    management-triggered screening, and startup screening in both modes.
18. A failed reconciliation still permits position management while all entry
    paths remain blocked.
19. Successful reconciliation below the current Jakarta cap returns valid,
    allowed accounting.
20. Successful reconciliation at or above the cap returns valid, blocked
    accounting with `daily_realized_profit_cap_reached`.
21. There is no authorization window between marker removal and performance
    append.
22. Trade-history record creation or view-rebuild failure does not recreate the
    marker or change a canonical `recorded` result. The separate existing
    projection repair path restores one record and correct views without
    duplicating accounting.
23. Retry scheduling is single-flight, non-duplicating across cron reloads, and
    cancelled on shutdown.
24. Delayed reconciliation derives holding and active OOR duration only from
    tracked deployment, OOR, and close timestamps, never reconciliation time.
25. A tracked closed position older than the normal prune threshold remains
    available while referenced by a valid marker. Startup and config-reload
    pruning cannot delete it, and malformed pending data blocks pruning.
26. Recovery commit timestamps follow the existing `recorded_at` policy and are
    evaluated in the Jakarta day containing the commit.

The implementation must run syntax checks, focused accounting/reconciliation
tests, the complete Meridian suite, and existing dashboard verification. The new
restart-reconciliation test must be included in `test:unit`.

## Production Remediation

The current HORSE-SOL marker must be repaired through the released reconciler,
not by directly editing `lessons.json`.

### Preflight

1. Confirm exactly one Meridian writer process.
2. Back up `lessons.json`, `state.json`, and `trade-history/` and retain
   checksums.
3. Verify the exact marker identity is unchanged.
4. Verify both recorded close-phase transactions succeeded and the close is
   finalized.
5. Verify the position account is absent.
6. Verify a forced definitive wallet scan excludes the position.
7. Fetch the exact authoritative settlement again immediately before commit.
8. Record the active Jakarta `day_key`, evaluation timestamp, pre-commit ledger
   checksum, and whether the commit crosses an existing threshold-evolution
   boundary.
9. Stop if any source conflicts or is unavailable.

### Execution

1. Deploy the tested v2.1.14 code.
2. Restart Meridian once through the normal service path.
3. Allow startup reconciliation to process the marker.
4. Do not call close, remove the marker manually, or inject a performance row.

### Verification

Verify all of:

```text
performance_pending count for HORSE-SOL = 0
performance records for HORSE-SOL       = 1
matching close_attempt_id                = original attempt ID
settlement_status                        = authoritative
settlement_source                        = meteora_closed_api
cached_fallback_used                     = false
```

For the incident values, the stored rounded realized PnL is expected to be
`$4.35`, while raw settled telemetry retains the derived authoritative precision.
If reconciliation commits during the same Asia/Jakarta day and the unchanged
preflight ledger totals approximately `$25.24`, the resulting current-day total
is expected to be approximately `$29.59`. If the commit occurs in a later
Jakarta day or the ledger changes, no `$29.59` assertion applies; verify the
result under the existing commit-time `recorded_at` policy. The daily-cap
evaluator, not the rollout procedure, decides final authorization.

On the normal projection path, verify one exclusive HORSE-SOL trade-history
record and current rebuilt views. If canonical accounting succeeds but the
record or views are missing, classify accounting remediation as successful with
a projection warning. Do not recreate the marker or roll back accounting.
Repair projection through the existing trade-history rebuild/backfill path after
its preconditions pass; the marker retry loop is not responsible for post-commit
projection repair.

Observe at least two screening cycles, one reconciliation retry interval, and
one management cycle. Confirm no duplicate record, no new HORSE-SOL close
transaction, no timer duplication, healthy services, and correct dashboard
projection.

## Rollout

1. Implement the strict marker reader, authoritative settlement reader,
   reconciler, startup ordering, retry, and focused telemetry.
2. Run all required tests before touching production state.
3. Perform the evidence-gated HORSE-SOL remediation through the reconciler.
4. Verify canonical ledger and daily-cap transition before relying on resumed
   screening.
5. Monitor retry and screening telemetry for at least one management interval.
6. Keep implementation changes scoped to accounting recovery. Do not modify
   scoring, strategy, sizing, deployment, dashboard, or configuration
   algorithms. Existing `recordPerformance()` side effects may run unchanged at
   their established boundaries.

## Acceptance Criteria

1. A process exit after successful close and before accounting commit is
   recoverable without on-chain resubmission.
2. Recovery requires definitive closure evidence and complete exact
   authoritative settlement.
3. Incomplete, stale, unavailable, malformed, or conflicting evidence leaves
   accounting pending and entry blocked.
4. A successful reconciliation appends one performance record and removes the
   exact marker atomically.
5. Repeated retries and restarts create no duplicate canonical performance or
   exclusive trade-history record. Projection and view rebuild remain
   best-effort and are not prerequisites for accounting success.
6. The current HORSE-SOL incident is reconciled through the production code
   path with approximately `$4.35` realized PnL.
7. Daily realized-profit accounting transitions from pending to valid.
   Authorization is then evaluated independently under the existing
   commit-time `recorded_at` Asia/Jakarta policy and returns either allowed or
   cap-reached for that day.
8. Position management remains available while pending accounting blocks new
   entries.
9. Recovery emits bounded diagnostics without secrets or raw upstream data.
10. No marker schema migration, dependency, database, service, direct ledger
    edit, or transaction path is added.
11. Required tests pass and Meridian/dashboard remain healthy after restart.
12. Pending-aware pruning preserves all tracked metadata required for eventual
    reconciliation and fails closed when pending data is malformed.

## Rollback

If recovery causes errors, load, or unexpected behavior:

1. disable or remove the reconciliation retry and roll back the code through the
   normal service path;
2. preserve logs and all canonical accounting files for diagnosis;
3. do not restore an older `lessons.json` after an authoritative performance
   commit has succeeded;
4. do not recreate a marker merely because trade-history projection failed;
5. if no commit occurred, retain the existing marker and fail-closed screening;
   and
6. keep existing-position management active.

Rollback must never delete a valid performance record, fabricate an inverse
record, or submit another close.

## Review Record

This PRD was reviewed against the current pending-marker schema, atomic lessons
mutation, close settlement paths, definitive scan contract, state synchronizer,
daily-cap evaluator, startup ordering, cron reload behavior, and trade-history
projection.

Review conclusions:

1. The design closes the demonstrated restart gap without weakening the
   fail-closed gate.
2. `recordPerformance()` remains the only canonical success transition, avoiding
   direct ledger edits and duplicate accounting.
3. Closure proof deliberately combines two fresh RPC observations with exact
   closed settlement; local state and marker age are insufficient.
4. Startup failure does not disable risk management because the canonical marker
   blocks entries independently.
5. A bounded single-flight retry is required because startup can precede
   upstream settlement indexing.
6. The current three-field marker cannot support mandatory signature validation
   or exact historical trigger attribution. Those limitations are explicit and
   do not justify fabricated data or schema expansion in this release.
7. The rollout distinguishes canonical accounting commit from best-effort trade
   projection and defines safe crash behavior at each boundary.
8. No unresolved product decision blocks implementation. Signature persistence
   and attempt-bound trigger metadata may be considered in a later, separately
   scoped release.
