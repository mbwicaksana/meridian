# Meridian v2.1.4 Daily Realized Profit Cap Plan

## Status

Proposed executable PRD. This document specifies a future patch only. It does
not change runtime code, `user-config.json`, process state, schedules, screening
thresholds, position management, or on-chain behavior.

Operator-selected production policy:

```text
daily realized profit cap: $30.00 USD
calendar timezone:         Asia/Jakarta
pause behavior:            sticky until the next local midnight
scope:                     new entries only
```

Implementation and production rollout require separate approval.

## Intent

Stop Meridian from opening additional positions after the current Jakarta
calendar day's realized net PnL first reaches `$30.00`, while preserving all
monitoring and management authority for positions that are already open.

The pause must:

1. activate when cumulative realized net `pnl_usd` for the current
   `Asia/Jakarta` day reaches or exceeds `$30.00`;
2. remain active even if a later close reduces the day's current net below the
   cap;
3. survive process restart without reopening entries;
4. reset only at `00:00 Asia/Jakarta` on the next calendar day;
5. block every `deploy_position` path, not only scheduled screening;
6. leave close, stop-loss, trailing, OOR, claim, swap, reconciliation, and
   monitoring paths active; and
7. fail closed for new entries when today's realized accounting cannot be read
   or validated safely.

This is an entry circuit breaker. It is not a take-profit order, wallet balance
target, open-PnL limit, daily loss limit, or instruction to close existing
positions.

## Evidence Basis

The review used `lessons.json.performance` as Meridian's primary persisted
realized-performance ledger. The accounting formula in `lessons.js` is:

```text
pnl_usd = final_value_usd + fees_earned_usd - initial_value_usd
```

Therefore `pnl_usd` already includes recorded LP fees. Summing
`fees_earned_usd` again would double-count fees.

The reviewed `-50/-50` stop-loss period ran from approximately 18 July 2026
until the production change to `-30/-30` at `2026-07-24T07:17:18Z`. Calendar
days below use `Asia/Jakarta`:

| Jakarta date | Closes | Gross profit | Gross loss | Final realized net | Peak running net |
|---|---:|---:|---:|---:|---:|
| 2026-07-18 | 12 | `$12.15` | `-$2.43` | `$9.72` | `$10.72` |
| 2026-07-19 | 26 | `$44.86` | `-$54.55` | `-$9.69` | `$33.53` |
| 2026-07-20 | 32 | `$45.85` | `-$0.31` | `$45.54` | `$45.54` |
| 2026-07-21 | 41 | `$45.97` | `-$36.48` | `$9.49` | `$9.49` |
| 2026-07-22 | 24 | `$29.88` | `-$27.70` | `$2.18` | `$21.02` |
| 2026-07-23 | 33 | `$39.70` | `-$47.40` | `-$7.70` | `$31.20` |
| 2026-07-24 before `-30` rollout | 15 | `$19.96` | `-$29.75` | `-$9.79` | `$6.44` |

The maximum observed final and peak daily realized net was `$45.54` on
20 July 2026.

Realized state immediately before the reviewed `-50%` stop-loss closes was:

| Stop-loss trade | Jakarta close time | Running net before SL | Gross winners before SL | Settled SL |
|---|---|---:|---:|---:|
| Benny-SOL | 2026-07-19 23:07 | `$16.47` | `$43.59` | `-$27.43` |
| nice-SOL | 2026-07-21 04:42 | `$6.67` | `$6.75` | `-$26.60` |
| Stork-SOL | 2026-07-23 17:48 | `$13.33` | `$32.62` | `-$27.20` |
| 旺旺-SOL | 2026-07-24 04:20 | `$6.44` | `$6.44` | `-$29.75` |

A timestamp-aware entry replay found that a sticky `$30` cap would have reached
the cap on 19, 20, and 23 July and blocked 31 later historical deployments. It
would have prevented the later entries for Benny-SOL, Stork-SOL, and 旺旺-SOL.
It would not have prevented nice-SOL because that position was already open
before the relevant daily cap could activate.

Correction: the earlier count of 23 was based on an incomplete deployment
projection. It omitted eight valid successful `deploy_position` rows:
`actions-2026-07-20.jsonl` lines 63, 67, 69, 71, 74, and 76, plus
`actions-2026-07-23.jsonl` lines 177 and 185. The complete source-locked stream
contains 184 successful deployments and yields 31 post-activation decisions,
split 8/12/11 across Jakarta 19/20/23 July.

This replay is in-sample evidence, not a guarantee of future profit or loss
avoidance. Blocking an entry also changes available capital, concurrency, later
candidate selection, and therefore the counterfactual trade path.

## Decision Summary

| Area | v2.1.4 decision |
|---|---|
| Cap | `$30.00` realized net USD |
| Time boundary | Calendar day in `Asia/Jakarta` |
| Activation comparison | Exact integer cents `>= 3000` |
| Sticky behavior | Once crossed, remain paused through local midnight |
| Reset | Next `00:00 Asia/Jakarta` |
| Accounting source | Strict read of `lessons.json.performance` |
| Accounting timestamp | `recorded_at` |
| Profit field | `pnl_usd`; do not add fees again |
| Open/unrealized PnL | Excluded |
| Trigger PnL | Excluded |
| Wallet balance changes | Excluded |
| Existing open positions | Continue normal management |
| Blocked operation | `deploy_position` only |
| Screening | Skip before candidate discovery and LLM invocation |
| Defense in depth | Recheck in protected `deploy_position` safety path |
| Restart behavior | Reconstruct sticky crossing from today's ledger |
| Accounting ambiguity | Fail closed for new entries |
| LLM authority | Cannot change or bypass cap |
| Dependencies/services | Do not add |

## Goals

1. Preserve a profitable day after realized net first reaches `$30.00` by
   preventing additional entry risk until the next Jakarta day.
2. Make activation sticky rather than allowing a later loss to reopen entries.
3. Cover scheduled, opportunity-triggered, management-triggered, LLM, CLI, and
   direct executor deploy paths.
4. Keep all existing position-management and risk exits operational.
5. Reconstruct the same decision deterministically after restart.
6. Use one shared policy evaluator at both enforcement points.
7. Keep accounting auditable with explicit day boundaries, contributing records,
   current net, peak running net, and activation record.
8. Add deterministic tests with temporary fixtures and a controlled clock.

## Non-Goals

1. Closing positions when the cap is reached.
2. Counting unrealized or marked open-position PnL toward the cap.
3. Adding a daily loss limit, drawdown limit, weekly limit, or wallet-equity
   circuit breaker.
4. Guaranteeing exactly `$30.00` of final daily profit.
5. Reclassifying historical PnL, reconciling wallet-level execution costs, or
   changing the existing close accounting formula.
6. Counting transaction fees, priority fees, post-close Jupiter swap fees,
   slippage, rent, deposits, withdrawals, or transfers not already represented in
   `pnl_usd`.
7. Using `pnl_pct`, gross winning PnL, LP fees alone, trigger snapshots, action
   text, `state.json`, `pool-memory.json`, or rolling 24-hour summaries as the
   cap ledger.
8. Pausing the PnL poller, management cycle, health checks, claims, closes, or
   swaps.
9. Adding an LLM override, automatic threshold tuning, per-role threshold, or
   one-off deploy bypass.
10. Adding a database, queue, service, dependency, or generalized risk-policy
    engine.
11. Changing stop-loss, trailing TP, OOR, screening, sizing, scheduling, GMGN, or
    LLM-provider behavior.
12. Mutating production config or restarting Meridian as part of offline
    implementation.
13. Retrofitting historical wallet-level accounting or requiring reconciliation
    of records that predate this policy.

## Authoritative Contracts

### A. Production configuration

The future patch must add one operator-owned configuration value:

```json
{
  "dailyRealizedProfitCapUsd": 30
}
```

Requirements:

1. The production value is exactly finite numeric `30` USD.
2. The timezone is the release contract constant `Asia/Jakarta`, not the host
   timezone and not an LLM-supplied value.
3. Missing, non-numeric, non-finite, zero, or negative cap configuration is
   invalid and blocks new entries at startup/runtime rather than silently
   disabling the guard.
4. Boolean and numeric-string values are not accepted as numbers.
5. The cap is safety-critical and cannot be changed through `update_config`, an
   agent tool call, prompt text, candidate data, or deploy arguments.
6. Operator mutation, if later required, must use the existing approved atomic
   `user-config.json` path and separate rollout approval.
7. The implementation must not introduce an implicit product default that can
   silently replace malformed production configuration.
8. Every authorization reads and strictly validates the cap from the canonical
   `MERIDIAN_USER_CONFIG_PATH` or module-relative `user-config.json`; it must not
   rely only on a stale startup config object or a permissive fallback.

The PRD does not authorize writing this key yet.

### B. Jakarta calendar-day interval

For an evaluation instant `now`, derive exactly one local calendar date in the
IANA zone `Asia/Jakarta` and its UTC half-open interval:

```text
[Jakarta local 00:00:00.000, next Jakarta local 00:00:00.000)
```

For example:

```text
2026-07-20 Asia/Jakarta
start: 2026-07-19T17:00:00.000Z
end:   2026-07-20T17:00:00.000Z
```

Requirements:

1. Never derive the day with the host's implicit local timezone.
2. Never use UTC log filenames as Jakarta day boundaries.
3. Never use a rolling `now - 24h` window.
4. Use a half-open interval so a record at exact local midnight belongs only to
   the new day.
5. Tests must control `now`; production code must evaluate the real current time
   at each guard call.
6. The reset is a derived day-boundary change. It does not require a cron timer
   or midnight callback.
7. A valid ledger timestamp must be an RFC 3339 date-time containing `Z` or an
   explicit numeric UTC offset. Date-only and offset-less date-times are invalid;
   parsing must yield a finite instant without host-local interpretation.

### C. Realized accounting source

The authoritative local source is the complete `performance` array in
`lessons.json`.

The production path must be `MERIDIAN_LESSONS_PATH` when explicitly supplied,
otherwise `path.join(moduleDirectory, "lessons.json")`. It must never depend on
`process.cwd()`. The strict evaluator and every lessons/performance reader and
writer must use this same canonical path.

An eligible record must have:

```text
non-empty position
valid ISO recorded_at instant
finite numeric pnl_usd
```

All policy arithmetic uses integer cents. For each `pnl_usd`, compute the nearest
integer cent and require the original finite value to equal that cent value to
within `1e-9` cent solely to tolerate binary representation of a two-decimal JSON
number. The resulting cent value must be a safe integer. A value with real
sub-cent precision is invalid accounting; it is not rounded for policy use. The
cap is exactly `3000` cents.

The daily evaluator must:

1. read a fresh snapshot from disk for every deploy authorization check;
2. parse the complete file, not a cached startup object;
3. require a top-level object and a `performance` array;
4. filter records by parsed `recorded_at` within the Jakarta interval;
5. sort eligible records by parsed `recorded_at`, then by original array index as
   a deterministic tie-breaker;
6. convert validated stored `pnl_usd` values to integer cents and sum with safe-
   integer overflow checks; current production records are already rounded to
   cents by `recordPerformance()`;
7. round only operator-facing display values;
8. count each position at most once within the day;
9. exclude open-position snapshots, trigger PnL, and all non-performance data;
10. never add `fees_earned_usd` to `pnl_usd`; and
11. return the contributing record count and position identities for audit.

`getPerformanceHistory({ hours: 24 })` is not suitable because it is rolling,
uses a default 50-record limit, and computes totals only after that limit.

`recorded_at` is the ledger-persistence timestamp assigned after close
reconciliation, not necessarily the Solana transaction or economic-settlement
timestamp. The policy intentionally assigns a result to the Jakarta day
containing `recorded_at`, including when a close starts before midnight but its
performance record is persisted after midnight. A position deployed on a prior
day but recorded as closed today contributes to today's realized PnL.

#### Close-accounting completeness invariant

A syntactically valid ledger is insufficient if a successful close silently
disappears. Before any on-chain close submission, the close path must durably add
one timestamped, position-identified pending-accounting entry to a small
top-level `performance_pending` array in the same canonical ledger. Each entry
contains only:

```text
close_attempt_id: non-empty unique attempt identity
position:         non-empty position address
created_at:       RFC 3339 timestamp with explicit offset
```

The tuple `(close_attempt_id, position)` is the resolution identity. At most one
unresolved marker may exist for a position. Marker creation must atomically
reject a second active attempt for that position and return the existing
`close_attempt_id`. Reconciliation or retry of an ambiguous close reuses that
identity until definitive resolution; it must not create a new marker. Markers
must not be matched or removed by pool address, timestamp proximity, or free-text
reason. After the close outcome is known:

1. a successfully persisted valid performance record atomically removes its
   matching pending entry in the same serialized ledger mutation;
2. a definitively failed pre-submission or failed close removes the pending entry;
3. an ambiguous submission, untracked successful close, suspicious skipped
   performance record, missing/non-finite settlement input, or persistence
   failure leaves the pending entry unresolved; and
4. any unresolved pending entry blocks new entries regardless of its creation
   day, because later reconciliation could persist its result in the current day;
   and
5. failure to persist the pending entry prevents on-chain close submission and
   returns a retryable accounting-precondition failure. This is not a daily-cap
   decision: the management loop remains active and retries according to its
   existing policy, but no close may be submitted without durable intent.

The marker must also exist before an `already_closed` result can mutate local
state or return success. If preflight discovers that a position is already closed
and no valid matching performance record exists, preserve the marker unresolved;
do not classify the current attempt as a definitive failed pre-submission close.
An ownership mismatch or incomplete/failed scan is not proof of closure and must
not mutate local closed state or resolve the marker.

`recordPerformance()` must validate that `initial_value_usd`,
`final_value_usd`, and `fees_earned_usd` are finite numbers before arithmetic.
It must not rely on JavaScript coercion of `null`, `undefined`, or numeric strings.
A validation failure preserves the matching pending marker and returns an
explicit accounting failure; it must not persist `NaN` as JSON `null`.

The pending entry contains no estimated PnL and never contributes zero or another
numeric value to the daily sum. This is not a transaction queue or generalized
event store; it is the minimum durable evidence needed to prevent an omitted
successful close from authorizing another deploy. A stale pending entry must not
be auto-deleted by age. Resolution requires a matching definitive close outcome
or a separately approved operator reconciliation.

Any runtime state-synchronization path that definitively observes a previously
tracked open position absent from a complete authoritative on-chain scan, without
a matching performance record, must atomically create or preserve an unresolved
pending marker before marking local state closed. This covers externally/manual
closed positions and recovery after a crash before normal close-marker creation.
An incomplete, failed, stale, or malformed scan must not classify absence as
definitive or mark the position closed.

### D. Strict data-quality behavior

The existing learning loader may recover malformed `lessons.json` as an empty
dataset. The cap evaluator must not reuse that permissive behavior, because an
empty fallback could authorize a deploy after accounting corruption.

Return an explicit blocked accounting state when:

1. `lessons.json` is missing, unreadable, empty, or invalid JSON;
2. its top-level shape or `performance` array is invalid;
3. any record has an invalid/missing timestamp, because its day cannot be
   classified safely;
4. a record in the current Jakarta day has a missing/empty position or a
   non-numeric, non-finite, non-cent, or unsafe-integer `pnl_usd`;
5. the same non-empty position appears more than once in the current day;
6. the configured cap or timezone contract is invalid; or
7. day-boundary computation fails;
8. `performance_pending` is absent or malformed after the schema migration has
   completed; or
9. any unresolved pending-accounting entry exists.

A record with a valid timestamp outside the current day may have legacy fields
that are irrelevant to the current decision, but its timestamp must still be
classifiable. Do not rewrite, delete, repair, or silently skip ambiguous current-
day accounting records in the authorization path.

Accounting failure blocks entry. It must not throw through or terminate the
management cycle, PnL poller, or process. The daily cap itself never rejects a
close. The only close-path restriction is the pre-submission durability
precondition above; once durable intent exists, accounting ambiguity must not
prevent submission reconciliation or management from continuing.

The rollout migration may initialize a missing legacy `performance_pending` to
an empty array only after strict validation of the existing production ledger and
while all ledger writers are quiesced. Runtime authorization must not silently
perform this migration or treat a missing field as empty.

All `lessons.json` read-modify-write mutations must be serialized across
processes, or routed through one designated writer process. The implementation
must not retain a shared temporary filename without writer serialization. Each
write must use a same-directory unique temporary file, flush the file, atomically
rename it to the canonical path, flush the containing directory, and release
serialization only after completion. If post-rename durability reporting is
ambiguous, re-read under the same writer lock and verify whether the intended
mutation is present before returning success or failure.
Authorization reads inspect only the canonical final path and may observe either
the complete pre-rename or complete post-rename snapshot, never a temporary file.
Lock acquisition or write failure fails closed for entry and must not erase the
last valid ledger.

If a filesystem lock is used, acquisition must be bounded. The lock metadata must
identify owner PID and creation time; reclaim is allowed only when the owner is
provably absent or the metadata is malformed and no active writer can be
identified. Timeout returns an explicit failure rather than waiting forever.
Always release in `finally`. Do not add a lock dependency or distributed lock.

### E. Sticky activation algorithm

For sorted current-day records, compute all cumulative prefixes:

```text
running_net_cents_0 = 0
running_net_cents_i = running_net_cents_(i-1) + record_i.pnl_usd_cents
peak_running_net_cents = max(0, every running_net_cents_i)
paused = any running_net_cents_i >= 3000
```

The evaluator returns at least:

```text
policy_id
timezone
day_key
day_start_utc
day_end_utc
cap_usd
cap_cents
current_realized_net_usd
current_realized_net_cents
peak_running_net_usd
peak_running_net_cents
paused
allow_entry
activation_recorded_at
activation_position
activation_running_net_usd
record_count
accounting_status
block_code
```

Policy identity:

```text
policy_id: DAILY_REALIZED_PROFIT_CAP_USD_30_ASIA_JAKARTA_V1
comparison: exact validated integer cents >= 3000
```

`allow_entry` is true only when configuration and accounting are valid,
`performance_pending` is empty, and `paused` is false. Every other result has
`allow_entry=false` plus exactly one bounded `block_code`. Callers authorize from
`allow_entry === true`; they must never infer allow from `paused === false`.

Sticky behavior is reconstructed from `peak_running_net`, not only from the
latest `current_realized_net_usd`. If the sequence is `$31`, then `-$20`, the
current net is `$11` but `paused` remains true until the day changes.

No separate persistent pause database or state file is required. The durable
performance records, pending-accounting entries, and deterministic prefix replay
are the restart contract. This remains safe only if the guard always reads the
fresh complete ledger and does not replace parse failure with an empty dataset.

### F. Cap crossing and overshoot

The cap is observed after a realized close is durably recorded. It is not an
exact portfolio take-profit transaction.

Examples:

```text
current net $29 + next settled close $4 = activation at $33
current net $31 + later settled close -$20 = remain paused at current net $11
```

The implementation must not:

1. partially close a position to target exactly `$30`;
2. count a trigger estimate before settlement persistence;
3. reserve hypothetical PnL for open positions; or
4. claim the final day will remain above `$30` while older positions remain open.

### G. Screening-cycle enforcement

At the start of `runScreeningCycle()`, after acquiring the existing screening
busy lock and before wallet/position RPC calls, discovery, enrichment, Telegram
live-message creation, or LLM invocation:

1. evaluate the daily cap from a fresh ledger snapshot;
2. if `paused=true`, log and append one SCREENER skip decision, then return a
   concise report;
3. if accounting/config is invalid, log and append a fail-closed SCREENER skip,
   then return a concise report;
4. always release `_screeningBusy` on this early-return path; and
5. preserve `_screeningLastTriggered` semantics so frequent callers do not create
   a tight skip loop.

The authorization API is explicitly asynchronous and must be awaited. A rejected
read, lock error, parse error, or unexpected evaluator exception is converted to
a fail-closed result. Screening must not inspect properties on an unresolved
Promise or allow an exception to fall through to normal screening.

Normal skip form:

```text
Screening skipped - daily realized profit cap reached
day=2026-07-20 timezone=Asia/Jakarta cap_usd=30
current_net_usd=31.42 peak_net_usd=31.42
resumes_at=2026-07-20T17:00:00.000Z
```

Accounting block form:

```text
Screening blocked - daily realized profit accounting unavailable
block_code=daily_profit_accounting_invalid
```

Do not expose full ledger contents in logs, prompts, or Telegram.

### H. Protected deploy enforcement

The protected `deploy_position` safety path must call the same evaluator before
expensive pool checks, RPC scans, balance checks, SDK construction, or transaction
submission. In addition, the cap authorization must exist at the lowest shared
deployment boundary traversed by every call to the exported `deployPosition()`.
That low-level boundary is the final authority and must run before its first
pool/RPC/SDK or transaction side effect. `executeTool()` may perform the earlier
identical check for cheap rejection and action logging, but importing
`deployPosition()` directly must not bypass authorization.

This check covers:

- scheduled screening;
- opportunity-poller-triggered screening;
- management-triggered screening;
- LLM/general agent deploy calls;
- CLI deploy calls; and
- any direct caller of `executeTool("deploy_position", ...)` or
  `deployPosition()`.

Required block codes:

```text
daily_realized_profit_cap_reached
daily_profit_accounting_invalid
daily_profit_config_invalid
```

Every blocked deploy result must include:

```text
success: false
blocked: true
block_code: <required block code>
reason: <concise reason>
```

The result must include only bounded machine-readable status fields. Existing
`executeTool()` action logging must record it as unsuccessful without invoking
the deploy implementation. Every direct caller must treat `blocked=true` as
failure even if another field is absent; Telegram `/deploy` must never render a
blocked result as a successful deployment.

No deploy argument, prompt instruction, `force`, manual reason, dry-run mode, or
LLM role may bypass the cap. A future operator bypass requires a separate PRD.

While this policy is installed, every runtime path that clears performance,
including `clear_lessons` with `mode="performance"` and direct
`clearPerformance()`, must be rejected before mutation because clearing
performance would erase sticky activation evidence. `mode="all"` and lesson-only
deletion remain allowed only because they preserve performance and pending-
accounting data. Performance records may be removed only in a separately
approved offline maintenance operation while entry is disabled and the
accounting ledger is preserved or reconciled.

### I. Race and transaction-boundary behavior

The screening precheck is an optimization, not authorization. The executor check
is mandatory because realized PnL can change while screening and LLM analysis are
running.

Requirements:

1. Re-read the ledger in the executor even when the screening precheck passed.
2. Evaluate after the deploy tool call arrives and before transaction-building
   side effects.
3. Do not reuse screening's prior status object as deploy authorization.
4. Preserve `_screeningBusy`, screening `_entryBusy`, and agent session attempt
   controls. Do not assume they serialize independent CLI processes or direct
   executor callers; each call still requires its own final cap authorization.
5. No distributed service is required. Cross-process serialization is required
   only for mutations of the shared accounting ledger, not as a generalized
   deployment lock.

If a close record is persisted immediately after the final guard passes, the
single-process race window cannot be eliminated by ledger checking alone. The
implementation must place the check at the latest side-effect-free boundary and
document this residual race. Do not claim strict transactional isolation between
`lessons.json` and Solana submission.

`evaluateDailyCapFromData(...)` is a synchronous pure function. A separate
`authorizeDailyCap(...)` is asynchronous, awaits the canonical ledger read and
any writer-serialization boundary required for a coherent snapshot, invokes the
pure evaluator, and always resolves to an explicit allow/block result. Both
screening and both deploy enforcement points must `await authorizeDailyCap(...)`.

### J. Management isolation

The daily cap must never be placed in the generic `WRITE_TOOLS` gate because that
set includes management operations.

While entry is paused, all existing behavior remains active for:

- PnL polling and snapshots;
- stop-loss confirmation and close;
- trailing take-profit and close;
- OOR and low-yield management;
- manual close;
- fee claims;
- post-close and operator swaps;
- state synchronization;
- settlement reconciliation;
- health checks and notifications; and
- lesson/performance persistence.

Management may continue to request a screening cycle; the screening-level guard
will return a normal skip without affecting management completion.

This isolation does not waive the close-accounting durability precondition in
section C. Failure to create a pending marker delays that specific close attempt
without stopping the management loop; once the marker exists, the cap cannot
block close submission or reconciliation.

### K. Day reset

At the first guard evaluation on or after the next Jakarta midnight:

1. derive the new `day_key` and interval;
2. exclude prior-day records;
3. begin with current net and peak net of zero unless closes have already been
   recorded in the new interval; and
4. authorize entry only if accounting is valid and the new day's prefix sequence
   has not reached `$30`.

Open positions are not closed or re-tagged at midnight. Their eventual realized
PnL belongs to the day represented by their `recorded_at` close time.

## Observability

Emit concise structured context when status changes or an action is blocked.

Required events:

```text
DAILY_PROFIT_CAP_REACHED
DAILY_PROFIT_ENTRY_BLOCKED
DAILY_PROFIT_ACCOUNTING_BLOCKED
DAILY_PROFIT_DAY_RESET
```

Minimum fields where applicable:

```text
policy_id
day_key
timezone
cap_usd
current_realized_net_usd
peak_running_net_usd
activation_recorded_at
activation_position
resumes_at
caller
block_code
```

Requirements:

1. Avoid emitting `CAP_REACHED` repeatedly on every poll or screening attempt.
2. Entry blocks may be logged per attempted screening/deploy, but messages must
   remain bounded and one-line.
3. Do not log the complete performance ledger.
4. Do not include wallet secrets, RPC credentials, provider keys, or private
   transaction material.
5. Logging failures must not authorize deployment.
6. Operator-facing values may be rounded to cents, but policy comparisons use
   exact validated integer cents.
7. Transition events use best-effort in-memory previous status and are emitted at
   most once per process/day. Restart may re-emit `CAP_REACHED`; a restart after
   midnight need not synthesize `DAY_RESET` without prior in-process state.
8. Logging and decision-log writes occur only after the authorization result is
   fixed, are individually caught, and can never convert block to allow or throw
   through management.

## Historical Replay

Add one deterministic read-only acceptance replay or focused fixture helper that
can evaluate candidate caps without importing executor, wallet, RPC, DLMM,
Telegram, or transaction modules.

The frozen acceptance fixture for this release must cover the reviewed `-50/-50`
era and preserve deployment plus close times needed to determine which entries
occurred after activation.

The acceptance replay processes the immutable observed close ledger and observed
deployments in timestamp order. Immediately before each deployment, it evaluates
only observed close records already available at that instant. For equal
timestamps, a close event is ordered before a deployment event using stable
fixture order as the final tie-breaker. It counts the deployment as historically
rejectable when that observed prefix had already reached the cap.

For cap `$30`, the expected acceptance facts are:

```text
Jakarta activation days: 2026-07-19, 2026-07-20, 2026-07-23
historical deployments after activation: 31 (8/12/11 on 19/20/23 July)
later SL entries prevented: Benny-SOL, Stork-SOL, 旺旺-SOL
nice-SOL prevented: false
maximum observed daily peak running net: $45.54 on 2026-07-20
```

The 31 deployments and named SL entries are factual guard decisions against the
observed ledger, but avoided outcomes remain counterfactual. This acceptance mode
makes no claim about resulting wallet PnL and does not delete later observed
closes or recursively alter the observed path.

A path-dependent counterfactual simulation is optional and non-acceptance. If
implemented, it must remove future events causally belonging to blocked
deployments and must not assert that activation days or blocked counts remain
three and 31. Byte-stability applies to explicitly stable field ordering and a
canonical serializer, not incidental JavaScript object construction order.

## Test Plan

### Unit tests

1. Jakarta day boundaries map to the correct UTC instants.
2. A record at exact start is included; a record at exact end is excluded.
3. A prior-day deployment closed today counts today.
4. Realized records are sorted by time with stable index tie-breaking.
5. Positive and negative `pnl_usd` values produce the expected current and peak
   running net.
6. `$29.99` does not pause; exactly `$30.00` pauses; `$30.01` pauses.
7. `$31` followed by `-$20` remains paused with current net `$11`.
8. Fees are not added separately.
9. Open snapshots, trigger PnL, gross profit, and `pnl_pct` are ignored.
10. More than 50 daily records are all counted.
11. Restart/re-evaluation of the same fixture returns the same sticky status.
12. The next Jakarta day resets status from prior-day records.
13. A close begun before Jakarta midnight but recorded afterward counts in the
    new day.
14. A valid explicit-offset RFC 3339 timestamp is accepted; date-only,
    offset-less, impossible-date, and trailing-garbage timestamps are rejected.

### Invalid-accounting tests

1. Missing file blocks entry.
2. Invalid JSON blocks entry.
3. Missing `performance` array blocks entry.
4. Invalid timestamp anywhere blocks entry because day membership is unknown.
5. Invalid current-day `pnl_usd` blocks entry.
6. Missing current-day position identity blocks entry.
7. Duplicate current-day position blocks entry.
8. Numeric strings, `NaN`, and infinities are rejected.
9. Sub-cent values and integer-cent overflow are rejected rather than rounded.
10. Invalid cap configuration blocks entry.
11. Accounting errors return `allow_entry=false` with bounded block metadata and
    do not crash management.
12. Any unresolved pending-accounting entry blocks entry.
13. A resolved pending entry is removed only with its matching definitive
    performance result or definitive pre-submission failure.
14. Duplicate/mismatched marker identities block entry and cannot resolve another
    close attempt.

### Enforcement tests

1. Screening returns before RPC, discovery, Telegram live message, or LLM work
   when paused.
2. Screening returns fail-closed when accounting is invalid.
3. Screening busy state is released after either early return.
4. A deploy that passed screening is blocked if a newly recorded close crosses
   the cap before executor authorization.
5. Direct `executeTool("deploy_position")` is blocked after activation.
6. Blocked deploy never invokes `deployPosition()` or transaction construction.
7. Dry-run deploy is also blocked.
8. No deploy argument or role bypasses the guard.
9. `close_position`, `claim_fees`, and `swap_token` remain executable while
   paused.
10. Stop-loss and management callers do not consult the entry cap before close.
11. Async authorization is awaited; a delayed or rejected read cannot proceed to
    screening or deploy.
12. A direct low-level `deployPosition()` call cannot bypass authorization.
13. Blocked results contain `success=false`, `blocked=true`, and `block_code`.
14. Telegram `/deploy` never reports a blocked result as deployed.
15. `clear_lessons mode=performance` and direct `clearPerformance()` are rejected
    without modifying the ledger.
16. A successful close with suspicious/missing accounting, an untracked close,
    or a persistence failure leaves a pending marker and blocks later entry.
17. Foreign-CWD evaluator and CLI calls use the canonical injected/module-relative
    ledger path.
18. Concurrent ledger writers do not lose either mutation, and repeated atomic
    renames never expose missing or partial canonical JSON.
19. Logging or decision-log exceptions do not authorize screening/deploy and do
    not stop management.
20. Failure to persist a pending close marker returns a retryable result without
    submitting an on-chain close; an existing marker does not block
    reconciliation.
21. Two concurrent/retried close calls for one position reuse one unresolved
    attempt identity and cannot create an orphan marker.
22. An `already_closed` result without matching performance preserves an
    unresolved marker; ownership mismatch and incomplete scans are not closure
    proof.
23. Definitive state synchronization of an externally closed position creates a
    marker before local close state, while incomplete scans do neither.

### Replay tests

1. The frozen observed-ledger acceptance fixture produces the three expected
   activation days.
2. It evaluates the observed ledger immediately before each deployment and
   identifies 31 later historical deployments at cap `$30`, split 8/12/11 by
   activation day.
3. It identifies Benny-SOL, Stork-SOL, and 旺旺-SOL as later blocked entries.
4. It does not claim nice-SOL was prevented.
5. Repeated runs produce byte-stable canonically serialized output.

### Verification commands

The future patch must pass at least:

```bash
node --check <new-or-changed-javascript-files>
node test/test-daily-realized-profit-cap.js
npm test
git diff --check
```

Focused tests must use temporary fixture paths and must not read or mutate the
production `lessons.json`, `user-config.json`, state files, wallet, RPC, or
on-chain positions.

## Implementation Sequence

1. Canonicalize the shared lessons path and serialize all existing ledger writers
   without changing learning semantics.
2. Add the minimal `performance_pending` close-accounting invariant.
3. Add a synchronous pure evaluator and asynchronous strict authorization wrapper
   with injected `now`, cap, timezone, and ledger path/data.
4. Add deterministic unit and acceptance-replay fixtures before wiring runtime
   behavior.
5. Add the early screening guard.
6. Add the protected executor guard and the final low-level deployment guard using
   the same authorization wrapper.
7. Protect performance deletion and normalize blocked-result handling.
8. Add concise decision/action telemetry.
9. Add the focused test to the default suite.
10. Run offline verification only.
11. Prepare a separate rollout record and request operator approval before config
    mutation or process restart.

## Rollout Plan

Rollout is not authorized by this PRD-only task. A future approved rollout must:

1. record the current process, version, open positions, and config checksum;
2. suspend `self_update`, the restart watchdog, and all processes/tools that can
   mutate `user-config.json` or `lessons.json` for the maintenance window;
3. strictly validate the complete live ledger, initialize the absent legacy
   `performance_pending` array, and persist it through the new serialized atomic
   writer;
4. atomically write `dailyRealizedProfitCapUsd: 30` while preserving unknown
   config keys, then re-read and verify the exact persisted checksum and value;
5. install/activate code only after both migrated ledger and config validate;
6. confirm today's Jakarta day, current net, peak net, pending count, and expected
   paused state;
7. abort and remain fail-closed if either file checksum changes unexpectedly
   before restart;
8. restart the existing tmux runtime once;
9. confirm exactly one `node index.js` process;
10. restore the watchdog only after startup validation, while preserving the
    existing operator policy for `self_update`;
11. verify management and PnL polling continue;
12. exercise or observe a screening precheck;
13. verify a synthetic/read-only evaluator result without submitting a deploy;
14. record rollout evidence separately.

If the cap has already been crossed on rollout day, the first post-restart
screening/deploy must be blocked immediately. Rollout must not reset the day or
grandfather a new entry.

## Rollback

A future rollback must be operator-approved and must:

1. revert only v2.1.4 code, tests, and config changes;
2. preserve `lessons.json`, action logs, decisions, and cap telemetry;
3. never delete or alter performance records to clear a pause;
4. preserve the `performance_pending` field rather than deleting it as schema
   cleanup;
5. require `performance_pending` to be empty through definitive reconciliation
   before starting a prior release that does not enforce it;
6. refuse rollback startup while unresolved markers exist; there is no bypass for
   starting a release that ignores unresolved realized accounting;
7. restart the prior release once and verify one process; and
8. confirm management remains active throughout.

Removing the cap re-enables entry risk. Rollback must not be used as an ad hoc
same-day bypass after the cap activates.

## Risks And Mitigations

### Realized net later falls below `$30`

Positions opened before activation can close at a loss afterward. Reconstruct
pause from maximum cumulative prefix, not current net alone.

### Restart accidentally clears pause

Do not rely on an in-memory boolean. Re-read and replay today's complete durable
performance ledger at every authorization point.

### Corrupt ledger appears as zero profit

Do not use the permissive learning loader. Strict parsing failure blocks entry
and leaves management operational.

### Successful close is omitted from performance

Create pending-accounting evidence before close submission and clear it only
with a definitive outcome. Suspicious, untracked, ambiguous, or unpersistable
successful closes leave entry blocked rather than appearing as zero activity.

### Concurrent writers lose cap evidence

Use one canonical module-relative path, cross-process writer serialization, and
same-directory unique temporary files. Readers inspect only the final canonical
path. Do not add a database or distributed lock service.

### Performance history is cleared

Reject `clear_lessons mode=performance` and direct `clearPerformance()` while this
policy is installed. Preserve lesson-only cleanup because it does not erase
accounting evidence.

### Close settlement is delayed

The cap activates only after `recordPerformance()` persists realized PnL. Do not
substitute trigger or cached open PnL. Place executor enforcement at the latest
side-effect-free boundary.

### Cap overshoots `$30`

A close can move net from below `$30` to above it. Report activation value
honestly; do not describe this policy as an exact take-profit.

### USD accounting omits wallet-level costs

Document that current `pnl_usd` includes recorded LP fees but may omit network,
priority, swap, slippage, rent, transfer, or other wallet-level effects. Do not
silently invent adjustments in this patch.

### Too many repeated skip messages

Emit transition telemetry once per process/day and bounded block messages per
actual attempted entry path. Preserve enough evidence without notification spam.

### Manual deploy unexpectedly blocked

This is intentional. `deploy_position` is the protected operation regardless of
caller. A future bypass requires a separate explicit policy and approval.

### Blocked deploy is rendered as success

Return `success=false`, `blocked=true`, and a machine block code consistently,
and require direct callers including Telegram `/deploy` to treat either failure
signal as non-success.

### Timezone drift

Use explicit IANA `Asia/Jakarta` calendar conversion and fixture-tested UTC
boundaries. Never depend on host locale or UTC log filenames.

### Counterfactual replay overstates avoided loss

Label replay results as counterfactual and path-dependent. The live acceptance
contract is correct gating, not reproduction of hypothetical final wallet PnL.

## Acceptance Criteria

1. Production policy is exactly `$30.00` realized net USD per Jakarta calendar
   day.
2. The comparison converts validated cent-valued `pnl_usd` to safe integer cents
   and uses cumulative cents `>= 3000` without floating-point policy comparison.
3. `pnl_usd` is not combined with fees a second time.
4. Open PnL, trigger PnL, gross profit, percentage PnL, and wallet transfers are
   excluded.
5. Once any current-day cumulative prefix reaches the cap, entry remains paused
   through the next Jakarta midnight.
6. A restart reconstructs the same paused state from the ledger.
7. A new Jakarta day resets prior-day activation without a timer.
8. Screening stops before RPC, discovery, Telegram live output, and LLM work when
   paused or accounting is invalid.
9. Protected `deploy_position` performs a fresh independent recheck.
10. Every deploy caller is covered, including CLI/direct executor and dry run.
11. No argument, LLM role, prompt, or update tool can bypass or change the cap.
12. Missing, corrupt, malformed, duplicate, or ambiguous accounting covered by
    the strict ledger contract fails closed for entry.
13. Every close submission has durable pending-accounting evidence until a
    definitive outcome and valid performance persistence resolve it.
14. Any unresolved pending close fails closed for entry and never
    contributes a fabricated numeric PnL.
15. Accounting failure does not crash or pause management.
16. Existing positions continue PnL monitoring, stop loss, trailing, OOR, claims,
    closes, swaps, reconciliation, and notifications.
17. Blocked deploy does not reach deploy SDK or transaction construction through
    executor or direct low-level calls.
18. Blocked deploy results consistently include `success=false`, `blocked=true`,
    and a bounded `block_code`; no direct caller renders them as success.
19. Performance accounting cannot be cleared through `clear_lessons` or direct
    `clearPerformance()` while the policy is installed.
20. The canonical ledger path is independent of CWD, and serialized atomic
    writers cannot lose concurrent mutations or expose partial JSON.
21. Concurrent or retried closes for one position cannot create more than one
    unresolved marker and reuse the same attempt identity.
22. External-close synchronization and `already_closed` handling cannot mark a
    position closed without valid performance or an unresolved marker; incomplete
    scans are never closure proof.
23. Structured telemetry identifies policy, day, cap, net, peak, activation,
    resume time, caller, and block code without dumping the ledger.
24. Historical fixture reproduces activation on 19, 20, and 23 July Jakarta.
25. Historical fixture reports 31 later deployments at cap `$30` and identifies
    Benny-SOL, Stork-SOL, and 旺旺-SOL as blocked-entry counterfactuals.
26. The replay does not claim nice-SOL would have been prevented or confuse the
    factual observed-ledger acceptance mode with optional path simulation.
27. Focused tests use no production files, network, wallet, or transaction path.
28. Syntax checks, focused tests, default `npm test`, and `git diff --check` pass.
29. No dependency, database, queue, service, generalized policy engine, or
    persistent pause file is added.
30. No production config, runtime process, or on-chain state changes until a
    separately approved rollout.

## Expected Future Implementation Files

The future patch should touch the smallest necessary subset:

- one small pure module for strict daily-cap accounting and policy evaluation;
- `lessons.js` for one canonical path, serialized atomic mutations, and the
  minimal pending-accounting invariant;
- `config.js` for validated operator-owned cap exposure;
- `index.js` for screening precheck enforcement;
- `tools/executor.js` for protected deploy enforcement, blocked-result handling,
  and performance-clear protection;
- `tools/dlmm.js` only for pending-accounting lifecycle and the final low-level
  deploy authorization boundary;
- one focused test and frozen minimal replay fixture;
- `package.json` only to add the focused test to the default chain;
- `user-config.json` only during a separately approved rollout; and
- docs/changelog after implementation.

Do not modify stop-loss policy, management action selection, PnL calculation,
settlement arithmetic, GMGN filters, deploy sizing, schedules, provider
configuration, wallet code, or runtime state for this patch. Close and deploy
code may change only at the explicit accounting-marker and authorization
boundaries required above.

## Definition Of Done

The future patch is complete when Meridian deterministically blocks every new
entry after current-day realized net first reaches `$30.00` in `Asia/Jakarta`,
keeps that pause sticky through local midnight and process restart, fails closed
for ambiguous accounting, continues all existing-position management, passes the
frozen historical replay and full test suite, and remains offline until a
separately approved production rollout.
