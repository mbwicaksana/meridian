# Meridian v2.2.1 Active Opportunity Poller Deploy PRD

## Status

- Owner: Meridian
- Target version: 2.2.1
- Created: 2026-08-09
- Status: proposed
- Scope: activate the Opportunity Poller, preserve the exact scored-candidate
  handoff through guarded screening and deployment, and identify positions
  deployed from an Opportunity Poller hit with `⚡` in management-cycle output

## Intent

Turn the calibrated Opportunity Poller from a disabled, shadow-only observer into
an active entry trigger that can result in a real deployment without creating a
second or weaker deployment path.

The Opportunity Poller must continue to use the existing authoritative entry
pipeline:

```text
Opportunity discovery
  -> structured opportunity score
  -> active threshold hit
  -> exact candidate handoff
  -> normal screening pre-checks and enrichment
  -> deploy_position
  -> executor admission
  -> lower-level deploy/finality/reconciliation
  -> durable position tracking
```

The poller must not submit an on-chain transaction directly. It may authorize a
screening attempt only when active-mode configuration is complete and valid.

When the exact pool that generated the active opportunity hit is successfully
deployed, its durable position provenance must identify that origin. Management
cycle presentation must render a lightning symbol before the ticker:

```text
⚡ CLAUDIUS-SOL
```

The symbol is presentation metadata. It must not become part of the canonical
pair, token symbol, pool name, mint, or position identity.

## Evidence Basis

Production inspection on 2026-08-09 found:

```text
opportunityEnabled:             false
resolved score mode:            shadow
explicit score targets:         false
historical active hits:         0
historical shadow hits reviewed: 46
minimum score:                  65
poll interval:                  60 seconds
candidate limit:                3
```

Representative shadow hits included:

```text
JLY-SOL       score 87 >= 65
Doom-SOL      score 83 >= 65
OnlyMarms-SOL score 93 >= 65
HORSE-SOL     score 86 >= 65
```

These hits intentionally returned before `runScreeningCycle()` because the
resolved score mode was `shadow`.

The active configuration also used legacy target names:

```text
opportunityTargetVolRatio
opportunityTargetLpCount
opportunityTargetFeeRatio
opportunityTargetLiquidity
```

The v2.1.13 scorer does not treat those keys as explicit active-mode authority.
It requires the unit-qualified target set documented below.

## Problem

### 1. The poller is disabled

`runOpportunityPollerCycle()` returns immediately while
`opportunityEnabled !== true`. No discovery, scoring, trigger, screening, or
deploy attempt occurs in the current production configuration.

### 2. The resolved score mode is shadow

Even when the poller was previously enabled, threshold hits produced only:

```text
Opportunity poller — shadow hit
```

Shadow hits intentionally stop before screening and cannot deploy.

### 3. Active-mode authority is incomplete

Active mode requires all four unit-qualified targets to be explicitly present
and valid. Legacy target names do not satisfy that contract. Enabling the poller
without correcting the score mode and target set would continue to produce
shadow-only behavior.

### 4. Candidate identity is lost at the handoff

The poller currently identifies one best candidate, then calls a general
screening cycle that performs candidate discovery again. The exact pool that
crossed the score threshold is not passed as authoritative trigger context.

Between the two discoveries, the candidate can:

1. disappear from the cache;
2. move down the ranking;
3. be replaced by a different pool;
4. lose the evidence that produced the active hit; or
5. produce a deployment with no durable relationship to the opportunity event.

### 5. Deployment outcome is not joined to the trigger

The poller starts screening without awaiting its terminal outcome. Telemetry can
show an active hit and a screening start, but cannot reliably answer whether the
exact candidate was attempted, blocked, deployed, finalized, or replaced by a
fallback.

### 6. Position provenance is not durable

The tracked position does not carry a stable field proving that its exact pool
was deployed from an Opportunity Poller hit. A restart therefore cannot preserve
the distinction needed by management-cycle presentation.

## Decision Summary

| Area | v2.2.1 decision |
|---|---|
| Poller state | Enabled in production configuration |
| Score mode | `active` |
| Score threshold | Preserve configured `65` unless separately changed by operator |
| Score targets | Require complete unit-qualified target set |
| Active hit | May trigger one guarded screening cycle |
| Direct deploy from poller | Prohibited |
| Candidate handoff | Pass exact scored pool and bounded score evidence to screening |
| Candidate priority | Exact opportunity candidate is evaluated first |
| Candidate safety | Must pass all current screening and deploy guards |
| Candidate drift | Force-refresh authoritative pool identity and metrics before deploy |
| Fallback | Existing ranked fallback may continue after exact candidate is blocked |
| Opportunity provenance | Assigned only when the exact scored pool deploys successfully |
| Fallback provenance | Distinct `opportunity_screening_fallback`; no lightning marker |
| Provenance staging | Bind bounded trigger provenance to the existing exposure-ledger attempt before first submission |
| Replay suppression | Key by pool, base mint, evidence fingerprint, and config revision |
| Confirmation pending | Nonterminal; reconcile through existing exposure authority |
| Management marker | Prefix display ticker with `⚡ ` for exact opportunity deployments |
| Canonical pair/name | Never mutated by the marker |
| Restart durability | Provenance persisted in tracked position state |
| Existing positions | No retrospective opportunity classification |
| Safety boundaries | Blackout, daily cap, exposure, wallet, slot, sizing, identity, finality, and reconciliation unchanged |
| Dependencies/services | Do not add |

## Goals

1. Enable the Opportunity Poller with a valid active scoring configuration.
2. Allow an active score hit to cause a real deployment only through the normal
   guarded screening and executor path.
3. Preserve the exact candidate identity and score evidence between poller and
   screening.
4. Revalidate the handed-off candidate before any deploy attempt.
5. Record exactly one terminal final outcome for every created active
   opportunity trigger.
6. Durably stage exact-candidate provenance before first submission and project
   it into tracked position state only after exact confirmation.
7. Prefix exact opportunity-origin positions with `⚡` in management-cycle
   presentation.
8. Keep fallback deployments visually and durably distinct from exact
   opportunity deployments.
9. Preserve every existing fail-closed entry and on-chain safety invariant.
10. Add deterministic integration coverage from score hit through position
    tracking and management display.

## Non-Goals

1. Allowing the Opportunity Poller to call `deploy_position` directly.
2. Bypassing screening, token checks, risk checks, executor admission, or
   lower-level deployment checks.
3. Guaranteeing a deployment whenever a score reaches the threshold.
4. Reserving capital or a position slot before authoritative screening
   admission.
5. Lowering the opportunity minimum score automatically.
6. Automatically tuning score targets from historical results.
7. Reclassifying existing or historical positions as opportunity deployments.
8. Prefixing normal scheduled-screening or management-triggered deployments with
   `⚡`.
9. Prefixing fallback candidates merely because their screening cycle originated
   from an opportunity hit.
10. Changing canonical pool names, token tickers, pair strings, mints, position
    addresses, or exposure identity.
11. Changing deploy sizing, age-aware sizing, maximum positions, gas reserve,
    stop loss, take profit, trailing TP, OOR, low-yield, or close behavior.
12. Weakening the daily realized-profit cap or screening blackout.
13. Adding a queue, database, worker process, dependency, or service.

## Required Production Configuration

The activation configuration must contain:

```json
{
  "opportunityEnabled": true,
  "opportunityScoreMode": "active",
  "opportunityPollIntervalSec": 60,
  "opportunityLimit": 3,
  "opportunityMinScore": 65,
  "opportunitySmartWalletScoreBonus": 5,
  "opportunityTargetVolumeActiveTvlPct": 200,
  "opportunityTargetLpCount30m": 40,
  "opportunityTargetFeeActiveTvlPct30m": 0.3,
  "opportunityTargetActiveLiquidityUsd": 20000
}
```

Legacy keys must be removed from production configuration after migration:

```text
opportunityTargetVolRatio
opportunityTargetLpCount
opportunityTargetFeeRatio
opportunityTargetLiquidity
```

They must not be silently reinterpreted as active-mode authority.

Startup and hot reload must resolve:

```text
enabled:             true
scoreMode:           active
scoreRequestedMode:  active
scoreConfigExplicit: true
scoreConfigValid:    true
scoreConfigErrors:   []
```

If any active-mode key is missing or invalid, the poller must fail closed to
shadow and emit one bounded configuration diagnostic. It must not partially use
legacy and new target keys.

## Trigger Contract

### Trigger Identity

Each active threshold hit must create an immutable bounded trigger object before
starting screening:

```text
schema_version = 1
trigger_id
triggered_at
caller = opportunity_poller
candidate_pool
candidate_name
candidate_base_mint
candidate_timeframe
base_score
smart_wallet_bonus
boosted_score
minimum_score
score_components
score_observed
score_targets
discovery_source
discovery_observed_at
evidence_fingerprint
config_revision
```

`trigger_id` must be unique and stable for the complete trigger lifecycle. It
must not contain credentials or raw upstream responses.

`evidence_fingerprint` is lowercase hex SHA-256 over deterministic canonical
JSON containing only `candidate_pool`, `candidate_base_mint`,
`candidate_timeframe`, `base_score`, `smart_wallet_bonus`, `boosted_score`,
`minimum_score`, `score_components`, `score_observed`, `score_targets`,
and `discovery_source`. Observation and processing timestamps are deliberately
excluded so re-reading unchanged substantive evidence does not release replay
suppression. `config_revision` is lowercase hex SHA-256 over deterministic
canonical JSON of the resolved opportunity scoring and screening filter
configuration used for the decision. Object keys are lexicographically sorted,
arrays retain order, numbers use their finite JSON representation, and absent
optional values are omitted. Secrets and unrelated configuration are excluded
from both hashes.

### Bounded Schema

All trigger, screening-result, exposure-ledger provenance, and telemetry records
use `schema_version: 1`, reject unknown versions fail-closed at deploy admission,
and satisfy these limits before persistence or emission:

| Field | Contract |
|---|---|
| `trigger_id` | 1-64 ASCII characters matching `[A-Za-z0-9._:-]+` |
| pool, base mint, position address | 32-44 base58 characters; exact case-sensitive equality |
| timestamps | RFC 3339 UTC, at most 35 characters |
| `candidate_name` | sanitized UTF-8 display text, 1-64 characters and at most 128 bytes |
| source, timeframe, outcome, block code | allowlisted token, at most 48 ASCII characters |
| scores and targets | finite JSON numbers; scores in `[0,100]`, bonus in `[0,100]` |
| `score_components`, `score_observed`, `score_targets` | flat objects, at most 16 allowlisted keys each; finite number, boolean, or allowlisted token values only; serialized object at most 2 KiB |
| evidence/config fingerprints | exactly 64 lowercase hexadecimal characters |
| screening attempts | at most the existing soft attempt limit and never more than 10 entries |
| `duration_ms` | integer in `[0,86400000]` |

The version-1 allowlists are concrete:

```text
caller: opportunity_poller
entry_source: opportunity_poller | opportunity_screening_fallback
timeframe: 5m | 15m | 30m | 1h | 2h | 4h | 12h | 24h
discovery_source: meteora | gmgn
score_components: trading | lpActivity | feeYield | liquidity
score_observed: volumeActiveTvlPct30m | lpActivity30m | lpMetric |
                feeActiveTvlPct30m | activeTvlUsd
lpMetric: unique_lps | positions_created | active_positions
score_targets: targetVolumeActiveTvlPct | targetLpCount30m |
               targetFeeActiveTvlPct30m | targetActiveLiquidityUsd
block_class: permanent | transient | none
block_code: none | opportunity_candidate_unavailable |
            stale_candidate_evidence | pool_identity_mismatch |
            base_mint_identity_mismatch | hard_filter_rejected |
            below_deploy_admission | deploy_attempt_blocked |
            deploy_submission_failed | reconciliation_failed |
            screening_failed | invalid_trigger_schema
```

The terminal outcome, screening result, final selection, poll-skip reason, and
event allowlists are exactly the values enumerated in their sections below.
Adding or renaming an allowlisted value requires a schema-version review.
Structured records must not include arbitrary LLM prose. A field that violates
the schema blocks active handoff and emits one bounded
`invalid_trigger_schema` diagnostic.

### Admission Order

The poller must preserve this order:

1. enabled check;
2. screening blackout check;
3. poller overlap check;
4. management busy check;
5. screening busy check;
6. daily-cap authorization;
7. candidate discovery;
8. score availability;
9. score threshold decision;
10. replay-suppression decision;
11. immutable trigger creation;
12. guarded screening invocation.

No trigger exists for disabled, blackout, busy, daily-cap, discovery, unavailable
score, below-threshold, or replay-suppressed polls. These are poll skip/decision
events, not trigger outcomes, and cannot emit `OPPORTUNITY_TRIGGER_COMPLETED`.
No trigger record may imply deploy authority before steps 1-10 pass.

### Replay Suppression

Replay identity is the exact tuple:

```text
(candidate_pool, candidate_base_mint, evidence_fingerprint, config_revision)
```

The existing exposure ledger is the sole durable authority; no new journal,
queue, or service is added. Replay admission occurs before trigger creation.
Once lower deploy admission creates an exposure attempt, its bounded entry
provenance is the durable replay and completion authority. Pre-deploy transient
screening outcomes retain only the existing in-process screening cooldown; they
do not invent a non-reserving record unsupported by the exposure-ledger schema.
An in-flight trigger or nonterminal exposure
attempt with the same key suppresses replay until it reaches a terminal state. A
successful exact deploy permanently suppresses that key. A permanent screening
block suppresses that key until either the evidence fingerprint or config
revision changes. Permanent outcomes are hard candidate rejection and confirmed
exact deployment. Temporary admission and executor blocks are transient.

Transient outcomes (`candidate_unavailable`, `deploy_failed`,
`screening_failed`, and any outcome with `block_class: transient`) suppress the
same key until `retry_not_before`, which must be at least the configured
screening cooldown after the terminal outcome. The resolved screening cooldown
is the existing screening-cycle cooldown, currently 300 seconds; if it is not
finite and positive, active mode fails closed. `no_deploy` inherits the
structured exact-candidate block class and is transient if no class exists.
`fallback_deployed` applies the exact candidate's permanent/transient replay
rule; it does not permanently suppress a changed evidence/config key. A
reconciliation telemetry timeout suppresses while the exposure attempt remains
nonterminal and exposure-safe. Replay lookup and trigger creation must occur in
the same existing single-process critical section so two polls cannot admit the
same key.

### One Trigger, One Screening Cycle

One active hit may start at most one screening cycle. The poller must await the
screening result or receive a structured completion promise before releasing the
trigger lifecycle as complete.

Repeated polls for the same pool while one trigger is pending must not create
parallel screening or deploy attempts. Existing `_opportunityBusy`,
`_screeningBusy`, and `_entryBusy` authority must remain effective.

## Exact Candidate Handoff

`runScreeningCycle()` must accept optional bounded opportunity context:

```text
runScreeningCycle({
  silent: true,
  caller: "opportunity",
  opportunityTrigger,
})
```

The context is preference and provenance, not deploy authority.

### Required Behavior

1. Perform all normal screening pre-checks before candidate enrichment or deploy.
2. Perform exact-candidate discovery using the force-fresh authority below.
3. Match the handed-off pool by exact pool address.
4. Match the handed-off base mint when available.
5. Reject identity mismatch fail-closed.
6. Revalidate the exact candidate with authoritative screening evidence.
7. Place the exact candidate first only if it remains present and passes all
   hard filters.
8. Preserve existing ranked order for all remaining candidates.
9. Stage normal filter snapshots and deploy provenance for every attempted pool.
10. Pass through normal `deploy_position` executor authority.

The score alone must never override a screening rejection.

### Freshness Authority

For exact-candidate admission, the sole authority is a successful
`getTopCandidates({ forceFresh: true })` discovery/enrichment result initiated
after `triggered_at`. `forceFresh: true` must bypass every in-memory and persisted
candidate-cache read; it may update caches only after the response validates.
Cached, stale-on-error, trigger-time, and LLM-recalled values cannot authorize
the exact candidate.

The authoritative result receives `screening_observed_at` when the complete
validated upstream response is obtained and has a hard TTL of 60 seconds. Pool
address, base mint, hard-filter inputs, and deploy metrics must come from that
same result. Immediately before calling `deploy_position`, screening must verify
`now - screening_observed_at <= 60s`. If it has expired, screening may perform
one additional force-fresh read; failure, mismatch, or another expiry yields
`candidate_unavailable` with `block_code: stale_candidate_evidence`. Existing
executor force-fresh exposure, wallet, slot, and pre-sign checks remain separate
and authoritative at their current boundaries.

### Candidate Missing or Changed

If the exact pool is absent, identity-mismatched, stale beyond accepted discovery
authority, or no longer passes hard filters:

```text
exact_candidate_outcome = rejected
block_code = opportunity_candidate_unavailable
```

The screening cycle may continue with ordinary candidates under existing
fallback behavior, but any resulting position must not receive exact opportunity
provenance or the lightning marker.

### Structured Screening Result

`runScreeningCycle()` must resolve exactly once with a schema-valid object that
does not depend on parsing LLM prose:

```text
schema_version: 1
trigger_id
status: completed | failed
exact_candidate: {
  pool,
  base_mint,
  evidence_fingerprint,
  result: unavailable | rejected | not_admitted | attempt_blocked |
          submission_started | confirmation_pending | deployed | failed,
  block_code,
  block_class: permanent | transient | none,
  attempted,
  exposure_attempt_id
}
attempts: [{ pool, base_mint, entry_source, result, block_code,
             exposure_attempt_id, position_address }]
final_selection: exact | fallback | none
position_address
entry_source
```

`block_code` is an implementation-owned allowlist, not model-generated text.
`position_address` is present only with direct confirmed deployment;
`exposure_attempt_id` is present from durable attempt creation onward. The LLM
may provide narrative or recommendations separately, but only deterministic
screening/executor state populates this result and trigger outcome telemetry. A
throw or malformed result is converted to bounded `screening_failed` handling.

## Fallback Contract

If the exact opportunity candidate reaches `deploy_position` and is blocked, the
existing fallback loop may try the next ranked candidates subject to current
soft attempt limits.

Provenance must distinguish:

```text
exact candidate deployed:
  entry_source = opportunity_poller

fallback candidate deployed:
  entry_source = opportunity_screening_fallback
```

Only `entry_source = opportunity_poller` receives `⚡`.

This prevents the UI from claiming that an unrelated fallback pool was the pool
identified by the score hit.

## Durable Position Provenance

Before the first exact-candidate transaction submission, the existing exposure
ledger attempt must be durably written using its normal crash-consistent write
path with submission identity plus this staged provenance:

```text
schema_version:                  1
exposure_attempt_id:             existing unique attempt identity
entry_source:                    opportunity_poller
opportunity_trigger_id:          string
opportunity_triggered_at:        RFC 3339 timestamp
opportunity_candidate_pool:      exact pool address
opportunity_candidate_base_mint: exact base mint
opportunity_evidence_fingerprint: SHA-256 lowercase hex
opportunity_config_revision:      SHA-256 lowercase hex
opportunity_base_score:          finite 0-100
opportunity_bonus:               finite non-negative
opportunity_boosted_score:       finite 0-100
opportunity_min_score:           finite 0-100
opportunity_score_timeframe:     supported timeframe
```

Optional bounded evidence may include:

```text
opportunity_score_components
opportunity_score_observed
opportunity_score_targets
```

The exposure write must complete before signing or submitting the first
transaction. Failure to persist it blocks submission. Retries reuse the same
exposure attempt and staged provenance; they do not create a second trigger or
attempt. No new journal is introduced.

On direct confirmation, position tracking must project the staged fields from
the exposure attempt into tracked state in the same durable transition that
records the exact `position_address`. On later reconciliation, the reconciler
must perform the same projection from the durable exposure attempt. Neither path
may reconstruct provenance from telemetry, pair name, ticker, current poller
state, or LLM output. The projection must not rewrite unrelated lifecycle,
settlement, close, or PnL fields.

### Provenance Validation

Before assigning exact opportunity provenance, the implementation must prove:

```text
deployed pool == opportunity candidate pool
AND deployed base mint == opportunity candidate base mint
AND deploy attempt trigger_id == opportunity trigger_id
AND deploy attempt evidence_fingerprint == opportunity evidence_fingerprint
AND tracked position address == confirmed/reconciled attempt position address
AND deploy result is confirmed under existing finality semantics
```

Missing or inconsistent proof must omit the lightning provenance and emit a
bounded mismatch event. It must not guess from pair name or ticker.

## Management-Cycle Display Contract

### Marker Rule

Management-cycle output must derive a display name without mutating canonical
state:

```text
tracked = trackedPositionsByExactAddress.get(livePosition.position_address)
displayPair(livePosition, tracked) =
  tracked?.position_address === livePosition.position_address
  && tracked?.entry_source === "opportunity_poller"
    ? `⚡ ${livePosition.pair}`
    : livePosition.pair
```

The management cycle must join live/on-chain positions to tracked state by exact
case-sensitive position address only. Missing, malformed, duplicate, or
ambiguous tracked addresses render without the marker and emit one bounded
diagnostic. Pool address, base mint, pair, list index, and array order are
prohibited as fallback join keys.

Examples:

```text
Exact opportunity deployment:
  ⚡ CLAUDIUS-SOL

Scheduled screening deployment:
  CLAUDIUS-SOL

Opportunity-triggered fallback deployment:
  CLAUDIUS-SOL
```

### Required Surfaces

The marker must appear wherever the management cycle presents the position
ticker to an operator, including:

1. management-cycle text report;
2. management Telegram cycle report;
3. management decision/action summary generated from that cycle; and
4. direct management-cycle close/claim status lines that use the same display
   formatter.

The marker should also be reused by `/positions` if that command uses the same
management presentation helper, but `/positions` reuse is not allowed to block
the release.

### Prohibited Mutation

The implementation must not persist:

```text
pair: "⚡ CLAUDIUS-SOL"
pool_name: "⚡ CLAUDIUS-SOL"
symbol: "⚡ CLAUDIUS"
```

Canonical pair/name fields remain unchanged. The symbol is added only at render
time from durable `entry_source`.

## Trigger Outcome Telemetry

Every created active trigger has zero or more nonterminal states and exactly one
immutable terminal final outcome. `confirmation_pending` is a nonterminal state,
not an outcome:

```text
nonterminal state:
confirmation_pending

terminal final outcomes:
screening_blocked
candidate_unavailable
candidate_rejected
below_deploy_admission
deploy_attempt_blocked
deploy_failed
exact_candidate_deployed
fallback_deployed
no_deploy
screening_failed
deploy_reconciliation_timeout
```

An in-process completion guard keyed by `trigger_id` must emit only the first
terminal final outcome in one process lifetime. Across restart, completion
delivery is idempotent at-least-once: every terminal or supplemental event uses
deterministic `completion_id = trigger_id:completion_state`, and telemetry
consumers must deduplicate that ID. Direct confirmation finalizes
`exact_candidate_deployed`. A fallback confirmation finalizes
`fallback_deployed`. Definite failed reconciliation finalizes `deploy_failed`.

If confirmation is still unresolved 24 hours after first submission,
`deploy_reconciliation_timeout` closes trigger telemetry once per process and
idempotently across restart by deterministic `completion_id`. This is a
telemetry timeout only: the existing exposure attempt remains reserved,
nonterminal, replay-suppressing, and subject to reconciliation until existing
exposure authority proves success or failure. A later success still projects
staged provenance safely into tracked position state and emits a bounded
`OPPORTUNITY_LATE_RECONCILIATION` supplemental event; it must not replace or add
a second terminal trigger outcome.

Required bounded event sequence:

```text
OPPORTUNITY_ACTIVE_HIT
OPPORTUNITY_SCREENING_STARTED
OPPORTUNITY_EXACT_CANDIDATE_RESULT
OPPORTUNITY_CONFIRMATION_PENDING (zero or more)
OPPORTUNITY_TRIGGER_COMPLETED
```

Completion telemetry must contain:

```text
trigger_id
completion_id
candidate_pool
candidate_name
base_score
boosted_score
outcome
block_code
attempted_pool
deployed_pool
position
entry_source
block_class
retry_not_before
duration_ms
```

No event may contain API keys, RPC URLs, wallet secrets, raw holder lists, raw
upstream responses, or unbounded LLM output.

## Safety Invariants

1. An opportunity score is not deploy authority.
2. The poller never calls `deploy_position` directly.
3. The exact candidate must pass current screening filters after the active hit.
4. Screening blackout is checked before opportunity discovery and again at
   deploy enforcement boundaries.
5. Daily-cap authorization is required at poller admission, screening admission,
   executor admission, and existing pre-sign boundaries.
6. Exposure reconciliation admission remains mandatory.
7. Wallet identity and finite SOL balance remain mandatory.
8. Maximum-position and duplicate pool/base-mint checks remain mandatory.
9. Equal-allocation and age-aware sizing remain authoritative.
10. Gas reserve and maximum deploy limits remain authoritative.
11. Exact pool/base-mint/trigger/evidence provenance must be durably bound to the
    exposure attempt before first submission.
12. Existing finality and exposure reconciliation authority remains unchanged;
    `confirmation_pending` remains nonterminal and the 24-hour limit closes only
    trigger telemetry.
13. A timeout, malformed score, missing target, stale candidate, identity
    mismatch, or unavailable upstream source fails closed.
14. A fallback deployment cannot receive exact opportunity provenance.
15. The lightning marker cannot influence management or close decisions.
16. Management, PnL polling, and close authority continue while opportunity
    discovery or screening is unavailable.
17. No active-mode configuration may be inferred from legacy keys.
18. A busy poll is a skip event and cannot create a trigger.
19. Trigger and result schemas are bounded, versioned, allowlisted, and
    independent of LLM prose.

## Failure and Recovery Semantics

### Poller Disabled

No discovery or score work occurs. Scheduled screening and management continue.

### Invalid Active Configuration

Resolve to shadow, log one configuration diagnostic per configuration revision,
and do not trigger screening.

### Candidate Evidence Unavailable

Record `candidate_unavailable`; do not deploy the candidate. Ordinary fallback
may proceed only through normal screening.

### Screening Busy or Management Busy

Skip before trigger creation. Emit `OPPORTUNITY_POLL_SKIPPED` with
`reason: management_busy | screening_busy | opportunity_busy | entry_busy` and
retry only on a future ordinary poll. A busy skip has no `trigger_id`, creates no
trigger lifecycle, and emits no trigger completion.

### Confirmation Pending

Preserve existing durable exposure reservation and reconciliation behavior.
Keep the trigger nonterminal for up to the 24-hour telemetry window. Do not mark
the trigger as confirmed deployed or project staged position provenance until
the exact attempt is promoted under existing authority. At 24 hours, close only
trigger telemetry with `deploy_reconciliation_timeout`; do not release exposure,
permit replay, or infer failure.

### Process Restart

Tracked position provenance and staged provenance on the existing exposure
attempt survive restart. Direct confirmation and reconciliation project only
from that attempt using exact identity and position-address proof. Replay
suppression is rebuilt from exposure and bounded completion state before polling
resumes. Restart must not duplicate the deploy or terminal completion.

## Implementation Scope

Expected files include:

```text
user-config.json
config.js
index.js
state.js
tools/executor.js
tools/screening.js
tools/dlmm.js
decision-log.js
logger.js
test/test-opportunity-poller.js
test/test-opportunity-v213.js
test/test-degen-score.js
new focused opportunity active-deploy integration test
```

The implementation should prefer the smallest change that reuses existing
screening, deploy, state tracking, and presentation functions.

## Required Tests

### Configuration

1. Complete active configuration resolves to `active`.
2. Missing one target resolves fail-closed to `shadow`.
3. Invalid numeric target resolves fail-closed to `shadow`.
4. Legacy keys alone cannot authorize active mode.
5. Hot reload and startup produce the same resolved opportunity config.
6. Production fixture enables the poller with the exact unit-qualified targets.

### Poller

1. Disabled poller performs no discovery.
2. Shadow hit performs no screening.
3. Below-threshold active score performs no screening.
4. Active hit creates one trigger and invokes screening once.
5. Busy management/screening/poller/entry states emit a poll skip without a
   `trigger_id`, screening invocation, or terminal outcome.
6. Blackout and daily-cap blocks occur before candidate handoff.
7. Unavailable score cannot receive bonus or trigger screening.
8. Identical pool/base-mint/evidence/config replay is suppressed atomically.
9. Changed evidence fingerprint or config revision releases a permanent block.
10. Transient failure suppresses retry until at least the 300-second screening
    cooldown; permanent block does not expire on time alone.

### Candidate Handoff

1. Exact pool and base mint are passed to screening.
2. Exact matching candidate is placed first after revalidation.
3. Pool mismatch fails closed.
4. Base-mint mismatch fails closed.
5. Missing candidate records `opportunity_candidate_unavailable`.
6. A rejected exact candidate does not receive provenance.
7. Existing fallback ordering remains stable after the exact candidate.
8. `forceFresh: true` bypasses all candidate caches and stale-on-error fallback.
9. Evidence older than 60 seconds is refreshed once or rejected fail-closed.
10. Structured screening results are deterministic and unchanged by LLM prose.
11. Unknown schema versions, unknown keys/codes, oversized fields, invalid
    addresses, non-finite numbers, and more than 10 attempts fail closed.

### Deployment and Provenance

1. Exact attempt stages versioned trigger provenance in the existing exposure
   ledger before signing or first submission.
2. A crash after staging and before submission cannot lose provenance or create
   a duplicate attempt on restart.
3. A staging persistence failure blocks signing and submission.
4. Exact candidate successful deploy projects
   `entry_source=opportunity_poller` from the exposure attempt.
5. Persisted trigger ID, evidence fingerprint, pool, base mint, and exact
   position address match the confirmed deploy.
6. Fallback deploy persists the distinct
   `entry_source=opportunity_screening_fallback` and no exact provenance.
7. Confirmation pending is nonterminal and does not prematurely mark a confirmed
   opportunity position or release replay/exposure suppression.
8. Direct confirmation and reconciliation project identical provenance only
   from the durable exposure attempt with exact identity proof.
9. The 24-hour telemetry timeout emits exactly one
   `deploy_reconciliation_timeout` while retaining exposure safety; later
   success projects provenance without a second terminal outcome.
10. Duplicate callbacks, reconciliation passes, and restart produce exactly one
    terminal final outcome and no duplicate deployment.

### Management Presentation

1. Exact opportunity position renders `⚡ TICKER-SOL`.
2. Normal position renders `TICKER-SOL` without the marker.
3. Opportunity fallback position renders without the marker.
4. Canonical `pair` and `pool_name` remain unchanged after rendering.
5. Management Telegram output uses the same marker rule.
6. Marker rendering remains correct after process restart.
7. Live and tracked positions join only by exact position address.
8. Same pool/base mint with a different position address does not inherit the
   marker; missing, duplicate, or ambiguous addresses fail unmarked.

### Regression

1. Scheduled screening still deploys through the existing path.
2. Management-triggered screening remains unchanged.
3. All executor admission checks remain active.
4. Screening blackout boundary tests pass.
5. Daily-cap tests pass.
6. Exposure reconciliation and final deploy tests pass.
7. Full Meridian test suite passes.
8. Dashboard server/client tests, typechecks, and production build pass.
9. `git diff --check` passes.

## Acceptance Criteria

1. Production-resolved opportunity config is enabled, active, explicit, and
   valid.
2. An active score hit can result in a real deploy through normal screening and
   executor authority.
3. No opportunity code path directly submits a deploy transaction.
4. Exact scored candidate identity and bounded evidence are preserved into the
   deploy attempt under the 60-second force-fresh contract.
5. Every created active trigger has exactly one terminal final outcome linked by
   `trigger_id`; `confirmation_pending` is nonterminal, and busy polls create no
   trigger.
6. Exact opportunity provenance is crash-consistently staged in the existing
   exposure ledger before first submission and projected on direct confirmation
   or reconciliation.
7. Fallback deployments are not mislabeled as exact opportunity deployments.
8. Management cycle joins by exact position address and displays `⚡` before the
   ticker only for exact opportunity positions.
9. Canonical pair, pool, mint, and position identity are never mutated by the
   display marker.
10. All entry, sizing, finality, exposure, daily-cap, and blackout safeguards
    remain enforced.
11. Required focused and full regression tests pass.
12. Production rollout leaves one healthy Meridian process chain and active
    management/PnL polling.
13. Replay suppression uses the exact pool/base-mint/evidence/config key:
    permanent blocks require changed evidence/config, while transient failures
    wait at least the screening cooldown.
14. Trigger, screening-result, exposure provenance, and telemetry records satisfy
    the version-1 bounds and allowlists without parsing LLM prose.

## Rollout Plan

### Phase 1: Implementation with Production Disabled

1. Implement trigger handoff, exposure-ledger provenance staging and projection,
   replay suppression, structured results, telemetry, and exact-address marker.
2. Keep `opportunityEnabled=false` in production during code verification.
3. Run focused opportunity, screening, executor, exposure crash/reconciliation,
   state, schema-boundary, and management-address-join tests.
4. Run the complete Meridian and dashboard verification suites.

### Phase 2: Shadow Verification with New Targets

1. Install all four unit-qualified target keys.
2. Keep `opportunityScoreMode=shadow` temporarily.
3. Verify resolved config is explicit and valid.
4. Confirm score telemetry matches v2.1.13 formula and remains bounded.

### Phase 3: Active Activation

1. Set `opportunityEnabled=true`.
2. Set `opportunityScoreMode=active`.
3. Restart through the approved tmux lifecycle path.
4. Verify one process chain and active poll interval.
5. Observe the first active hit through confirmation-pending, if any, and exactly
   one terminal final outcome.
6. If an exact candidate reaches submission, verify staged provenance exists in
   the exposure ledger before submission and is projected after confirmation.
7. If an exact candidate deploys, verify the exact position-address join and `⚡`
   in the next management cycle.
8. Verify an identical replay is suppressed and a busy poll creates only a skip
   event.

### Phase 4: Post-Activation Review

For the first 24 hours, review:

```text
active hits
screening starts
exact candidates revalidated
exact candidates blocked
fallback deployments
exact opportunity deployments
confirmation-pending attempts
24-hour reconciliation telemetry timeouts and late reconciliation events
replay suppressions by outcome class and cooldown
busy poll skips without trigger IDs
exposure attempts with staged provenance before submission
duplicate/slot/daily-cap/blackout blocks
management exact-address join and marker correctness
schema rejection diagnostics
```

Do not lower score or safety thresholds as an automatic response to low deploy
frequency.

## Rollback

If active opportunity behavior causes unexpected load, duplicate trigger risk,
candidate drift, incorrect provenance, or management-label errors:

1. set `opportunityEnabled=false`, or set `opportunityScoreMode=shadow` when
   score telemetry should continue;
2. restart through the normal tmux lifecycle path;
3. preserve trigger and deploy telemetry for diagnosis;
4. preserve exposure-ledger trigger/attempt records and continue reconciliation;
5. leave scheduled screening, management, PnL polling, and close authority
   active;
6. do not remove provenance from already confirmed exact opportunity positions;
7. suppress the marker only if provenance is proven invalid, using a separately
   reviewed metadata repair rather than broad historical mutation.
