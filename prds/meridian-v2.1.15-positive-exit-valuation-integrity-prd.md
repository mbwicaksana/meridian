# Meridian v2.1.15 Positive Exit Valuation Integrity PRD

## Status

- Owner: Meridian
- Target version: 2.1.15
- Created: 2026-08-05
- Status: reviewed, ready for implementation
- Scope: prevent transient or internally inconsistent live PnL observations from
  contaminating peak state or authorizing take-profit and trailing-profit closes

## Version Decision

This remediation targets **Meridian v2.1.15**.

The production release is currently v2.1.14. The defect is a bounded behavioral
bug in the existing PnL observation and positive-exit pipeline. It does not
require a new public API, ledger schema, strategy change, or backward-incompatible
configuration change. It does require an additive, fail-closed authority upgrade
for open-position peak state. A patch-version increment from `2.1.14` to `2.1.15`
is therefore appropriate under SemVer.

## Problem

Meridian computes live position value and PnL from on-chain DLMM position amounts,
Jupiter prices, and cached Meteora deposit history. It uses those live values to:

1. confirm and persist `peak_pnl_pct`;
2. activate trailing take profit;
3. detect a drop from the confirmed peak;
4. authorize direct take-profit or trailing-profit closes; and
5. retain a trigger snapshot for later comparison with authoritative settlement.

On 2026-08-04, a HORSE-SOL position received a short sequence of economically
inconsistent live observations. Its normal live PnL was approximately `+3.9%`,
then one RPC/SDK observation reported `+52.16%`, followed by two observations near
`+25.4%`. All three anomalous observations had prices and a deposit basis, so the
current `pnl_pct_suspicious` predicate classified them as usable.

The `+52.16%` observation was persisted as the confirmed peak. The following
`+25.42%` observation was then interpreted as a `26.74` percentage-point drop
from that peak and authorized a trailing-profit close. Authoritative closed
settlement later reported only `+$6.67`, or `+5.69%`.

The authoritative accounting record is correct. The defect is that unreliable
live observations acquired transaction authority and produced a false close
reason:

```text
Trailing TP: peak 52.16% -> current 25.42% (dropped 26.74% >= 2%)
```

## Incident Evidence

Affected identity:

```text
pair:             HORSE-SOL
position:         Ayb29TUL43DneeWFiMxBYSQ3urK7xT3PzeZLRMUtDHra
pool:             8E4t2JxBiB4YNwcgMrNHR2Eyb7xL433i8Z2fTiLXeAF5
close_attempt_id: ab8cf30f-6b48-4130-aeac-6c5a127fd46a
```

The durable observation sequence is:

| Observed at UTC | Live PnL | Position value | Token amount | SOL amount | Stored peak |
|---|---:|---:|---:|---:|---:|
| 17:41:58 | `3.92%` | `$117.6743` | `0` | `1.590000843` | `3.96%` |
| 17:42:01 | `3.97%` | `$117.6743` | `0` | `1.590000843` | `3.96%` pending `3.97%` |
| 17:42:04 | `52.16%` | `$169.4142` | `132308.736103` | `0.013178907` | `52.16%` |
| 17:42:07 | `25.46%` | `$136.3328` | `57270.906643` | `0.856959316` | `52.16%` |
| 17:42:10 | `25.42%` | `$136.2797` | `57135.232203` | `0.858575319` | `52.16%` |

The trigger snapshot retained these additional diagnostics:

```text
trigger_pnl_pct:          25.42
trigger_pnl_pct_derived:  25.42
trigger_pnl_pct_diff:     21.50
trigger_pnl_pct_suspicious: false
trigger_peak_pnl_pct:     52.16
trigger_position_value_usd: 136.2797
trigger_unclaimed_fees_usd: 10.7348
```

Authoritative Meteora closed settlement is:

```text
initial_value_usd: 117.2159798401412
final_value_usd:   114.99358267691608
fees_earned_usd:     8.893408557257393
settled_pnl_usd:     6.671011394032263
settled_pnl_pct:     5.691213265571954
settlement_status: authoritative
settlement_source: meteora_closed_api
```

The realized result is internally consistent:

```text
114.99358267691608 + 8.893408557257393 - 117.2159798401412
= 6.671011394032273 USD
```

## Root Cause

### 1. Peak confirmation accepts a larger, unrelated candidate

`confirmPeak()` treats a second candidate as confirmation when it is greater
than or equal to the pending candidate. It does not require the observations to
corroborate approximately the same peak.

The incident therefore progressed as:

```text
pending candidate 3.97%, count 1
next candidate 52.16% >= 3.97%
confirmed peak 52.16%, count 2
```

The second observation did not confirm the first observation. It replaced it
with an extreme value while inheriting its confirmation count.

### 2. Peak mutation occurs before direct TP spike evaluation

Both scheduled management and the fast PnL poller call `confirmPeak()` before
evaluating exit rules. The direct take-profit spike guard then compares current
PnL against an already-mutated peak. This ordering allows the suspect value to
become part of the baseline before the guard decides whether it is a spike.

The log demonstrates the contradiction:

```text
peak PnL confirmed at 52.16% (2 ticks)
TP spike guard blocked HORSE-SOL: current 52.16%, confirmed peak 52.16%
```

The direct TP close was blocked, but the contaminated peak remained durable and
was later used by trailing TP.

### 3. The spike guard protects direct TP only

`isTakeProfitSpikeBlocked()` is applied by the deterministic direct take-profit
rule. It is not a shared prerequisite for:

1. peak mutation;
2. trailing activation;
3. trailing drop calculation; or
4. trailing close authorization.

The anomalous peak could therefore bypass the direct TP guard indirectly through
the trailing path.

### 4. Cross-source PnL disagreement is diagnostic only

The RPC PnL path computes `pnl_pct_diff` between fresh derived PnL and Meteora's
reported PnL. The current code intentionally does not include that difference in
`pnl_pct_suspicious`, because Meteora's deposit-derived value can lag during a
fast market move.

That tradeoff is unsafe for positive exits when disagreement is extreme. In the
incident, a `21.50` percentage-point gap was recorded but had no effect on peak
or trailing authority.

### 5. Settlement cannot repair a decision already executed

The close path correctly replaces trigger-time estimates with authoritative
closed settlement for accounting and operator PnL. That preserves ledger
accuracy, but it happens after the close transaction. It cannot undo a close
authorized by a false live trigger.

## Goals

1. Prevent an anomalous positive live PnL observation from mutating confirmed
   peak state before it passes positive-exit reliability checks.
2. Require consecutive peak observations to corroborate the same candidate
   region rather than accepting any larger value as confirmation.
3. Apply one shared positive-exit authority contract to peak updates, trailing
   activation, direct take profit, and trailing-profit closes.
4. Use bounded cross-source disagreement to quarantine positive-exit authority
   without weakening stop-loss fail-safe behavior.
5. Preserve responsiveness to legitimate rapid gains once observations become
   coherent and corroborated.
6. Keep authoritative closed settlement as the sole final source for realized
   PnL and daily-profit accounting.
7. Preserve management, claim, close accounting, deployment, and daily-cap
   behavior outside the affected positive-exit decision boundary.
8. Add durable telemetry that distinguishes a blocked transient observation from
   a normal no-exit decision.
9. Reproduce the exact HORSE-SOL sequence in regression tests.

## Non-Goals

1. Rewriting the authoritative HORSE-SOL performance record.
2. Changing the settled `+$6.67` / `+5.69%` accounting result.
3. Reversing or compensating for the completed on-chain close.
4. Changing `takeProfitPct`, `trailingTriggerPct`, `trailingDropPct`, stop loss,
   OOR, low-yield, continuing-deterioration, or daily-profit thresholds.
5. Changing position sizing, pool selection, scoring, or strategy shape.
6. Replacing the Meteora SDK, Jupiter pricing, RPC provider, or closed-position
   settlement API.
7. Treating trigger-time live PnL as authoritative settlement.
8. Introducing a database, external queue, new service, or broad PnL-engine
   rewrite.
9. Making normal negative stop-loss handling depend on Meteora reported PnL.
10. Adding a new operator-configurable safety threshold unless existing bounded
    configuration is insufficient.

## Safety Invariants

1. A positive-exit observation must not mutate executable peak state before it
   passes the shared positive-exit structural and cross-source predicates.
2. A quarantined observation cannot activate trailing TP, satisfy direct TP, or
   confirm a trailing drop.
3. `pnl_pct_suspicious=true`, missing prices, missing deposits, invalid numbers,
   incomplete scans, stale observations, or identity mismatch remain ineligible
   for positive-exit authority.
4. Positive-exit authority requires finite, comparable derived and Meteora
   reported PnL. Missing, stale, invalid, identity-mismatched, or economically
   incomparable reported PnL fails closed for positive exits.
5. Cross-source disagreement greater than the existing finite positive
   `management.pnlSanityMaxDiffPct` blocks positive-exit authority.
6. Cross-source disagreement alone must not suppress the existing fail-safe
   stop-loss path.
7. A new peak requires consecutive reliable observations that are mutually
   coherent; a materially different higher candidate starts a new confirmation
   sequence instead of inheriting count.
8. A blocked spike must leave the last confirmed reliable peak unchanged.
9. A trailing close must use a peak and current PnL that both satisfy the same
   positive-exit authority contract.
10. Direct TP and trailing TP cannot use different reliability semantics.
11. Confirmation state must be scoped to one position lifecycle generation and
    reset atomically when the position closes, rebalances, changes range, is
    replaced, or is re-tracked.
12. Classification, confirmation mutation, exit evaluation, and close-intent
    creation must be serialized per position. One canonical observation can
    advance a given confirmation stream at most once across scheduled management,
    the fast poller, retries, and restarts.
13. At most one non-terminal close intent may exist for a position lifecycle.
14. Authoritative settlement continues to override trigger estimates for final
   performance accounting.
15. Daily realized-profit accounting continues to use settled
   `lessons.json.performance[].pnl_usd`, not trigger PnL.
16. Existing open-position management must continue while a positive exit is
   quarantined.
17. No patch path may submit an additional close, claim, swap, or deploy solely
   to validate an observation.
18. Telemetry and notifications must not expose credentials, raw RPC URLs, or
   complete upstream response bodies.

## Functional Design

### 1. Shared positive-exit observation classification

Introduce one pure classification contract used before positive peak mutation or
positive-exit evaluation. It accepts the current production position, the last
confirmed reliable state, scan metadata, and configured PnL safety values. It
must not mutate state and returns separate bounded decisions:

```text
structurally_eligible: true | false
cross_source_eligible: true | false
may_seed_peak_confirmation: true | false
positive_exit_eligible: true | false
code: null | invalid_pnl | invalid_valuation_inputs |
      suspicious_inputs | incomplete_scan | stale_observation |
      duplicate_observation | out_of_order_observation |
      identity_mismatch | reported_pnl_unavailable |
      cross_source_not_comparable | cross_source_divergence |
      invalid_positive_exit_config | unconfirmed_jump |
      legacy_unverified_peak
```

The exact helper name is an implementation detail, but direct TP, peak updates,
and trailing TP must consume the same result rather than recreating partial
predicates.

An observation is structurally eligible only when:

1. `pnl_pct` is finite;
2. `pnl_pct_suspicious !== true`;
3. `valuation_input_valid === true`, with invalid or missing source numbers
   detected before any missing-to-zero coercion;
4. valuation is complete and deposits and required prices are present;
5. position, pool, owner wallet, range signature, and lifecycle generation agree
   with tracked state both at classification and mutation time;
6. `scan_complete === true`, `scan_error == null`, and any legacy scan aliases
   are normalized by one adapter before classification;
7. `source_observation_id`, `scan_id`, and `source_observed_at` are valid;
8. every valuation component is at most **15 seconds** old at classification;
9. its source timestamp and canonical identity are strictly newer than the last
   consumed observation in that confirmation stream; and
10. the observation is not future-dated by more than **2 seconds**.

Freshness is component-based. Capture the position-amount acquisition time before
or immediately after the SDK/RPC read, and preserve source/fetch times for token
price, SOL price, deposit basis, and reported PnL. A timestamp assigned only after
all asynchronous fetches finish cannot make earlier inputs fresh. Positive-exit
classification uses the oldest required component timestamp:

```text
observation_age = now - min(
  position_amounts_observed_at,
  token_price_observed_at,
  sol_price_observed_at,
  deposit_basis_observed_at,
  reported_pnl_observed_at
)
```

Missing component timestamps are `stale_observation` for positive exits. Cache
TTL controls whether a fetch may be reused; it does not replace the 15-second
positive-exit freshness boundary. If the upstream reported PnL/deposit payload is
cached longer than 15 seconds, it cannot grant positive-exit authority until
refreshed.

`tools/pnl.js` must preserve bounded raw-input validity evidence rather than
silently treating unavailable amounts, fees, deposits, or withdrawals as genuine
zeroes for this classification. Required evidence is:

```text
valuation_input_valid
valuation_missing_or_invalid_fields
deposits_available
prices_available
position_amounts_observed_at
token_price_observed_at
sol_price_observed_at
deposit_basis_observed_at
reported_pnl_observed_at
derived_pnl_pct_raw
reported_pnl_pct_raw
```

The last field is mode-aware: USD mode compares USD-denominated percentages and
SOL mode compares SOL-denominated percentages. Rounded presentation fields must
never be used to make the authority decision.

Canonical observation identity is scoped to the position lifecycle and uses the
source scan/observation identity produced from the valuation inputs. Caller name
and evaluation time cannot make the same source observation distinct. The same
canonical observation may participate once in peak confirmation and once in
trailing-drop confirmation only when each state machine explicitly records it;
it cannot increment the same stream twice.

### 2. Cross-source divergence gate for positive authority

Positive-exit authority requires finite raw derived RPC PnL and finite raw
Meteora reported PnL that refer to the same position lifecycle, owner, pool,
range, deposit basis, denomination mode, and fee-inclusion convention. The
Meteora record must be obtained by the same bounded valuation acquisition and
must not predate its configured cache TTL. Otherwise classify the observation as
`reported_pnl_unavailable` or `cross_source_not_comparable`.

Compare absolute percentage-point difference against
`config.management.pnlSanityMaxDiffPct`, sourced from the flat
`user-config.json` key `pnlSanityMaxDiffPct`. It must remain in the management
configuration section and must be a finite number greater than zero. Invalid
configuration yields `invalid_positive_exit_config` and fails closed for positive
exits without affecting stop loss. Startup health and production preflight must
surface this as a release-blocking configuration error; it must not silently
replace an explicitly invalid configured value with the default.

If:

```text
abs(derived_pnl_pct_raw - reported_pnl_pct_raw) > pnlSanityMaxDiffPct
```

then the observation is `cross_source_divergence` and is ineligible for:

1. peak confirmation;
2. trailing activation;
3. direct take profit;
4. trailing-drop confirmation; and
5. any positive-exit close submission.

This rule is asymmetric by design. It protects profit-taking decisions from
false positive valuations. It must not weaken or delay the existing stop-loss
fail-safe solely because the reported and derived PnL values disagree.

The boundary is exact: a raw difference less than or equal to the configured
threshold passes; a raw difference greater than the threshold fails.

If reported PnL is unavailable, invalid, stale, or not comparable, the observation
cannot seed or confirm a peak, activate trailing, confirm a trailing drop, satisfy
direct TP, or create a positive close intent. v2.1.15 intentionally has no
RPC-only positive-exit fallback. Stop loss and unrelated management continue.

### 3. Non-mutating jump assessment

Assess a candidate against the last confirmed reliable peak and any pending
candidate before mutating either value.

Peak confirmation requires `config.pnl.confirmTicks` distinct, structurally
eligible, cross-source-eligible canonical observations within **15 seconds**.
`confirmTicks`, sourced from flat key `pnlConfirmTicks`, must be a finite integer
greater than or equal to `2`; production/default v2.1.15 uses `2`. A missing value
uses the existing default `2`; an explicit invalid value fails closed as
`invalid_positive_exit_config` rather than being clamped.

Use the existing finite positive `config.pnl.maxPnlJumpPerTickPct`, sourced from
the flat key `pnlMaxPnlJumpPerTickPct` and defaulting to `2`, as the symmetric
coherence tolerance in percentage points. No new production configuration key is
required for v2.1.15.

For consecutive candidates `a` and `b`, coherence is:

```text
abs(a - b) <= maxPnlJumpPerTickPct
```

When coherent, increment count and retain `max(a, b)` as the pending candidate.
At count `confirmTicks`, persist
`max(existing confirmed peak, pending candidate)` as the new confirmed peak. A
confirmed executable peak never decreases.

A reliable candidate at or below the confirmed peak clears any obsolete pending
peak sequence and does not start a new one. An ineligible, duplicate, stale,
out-of-order, or lifecycle-mismatched observation clears pending peak
confirmation and cannot seed a replacement.

A candidate that differs from the pending candidate by more than the threshold:

1. does not increment the existing confirmation count;
2. does not confirm either value;
3. replaces the pending candidate with the new value and count `1` only if it is
   structurally and cross-source eligible;
4. remains `positive_exit_eligible=false` until the new sequence is confirmed;
5. emits bounded `unconfirmed_jump` telemetry.

This explicitly changes the invalid current behavior:

```text
pending 3.97, next 52.16 -> confirm 52.16
```

to:

```text
pending 3.97, next 52.16 -> reset pending to 52.16/count 1
```

A later value near `52.16` can confirm only if it independently passes
cross-source and structural checks. In the incident sequence, the `52.16` value
fails cross-source validation and never becomes pending or confirmed.

Classification therefore separates permission to seed confirmation from
permission to authorize an exit. `unconfirmed_jump` may permit a new pending
sequence but never permits a close on that observation.

### 4. Correct ordering

Scheduled management and the fast PnL poller must call one shared per-position
coordinator. For each position lifecycle, classification, state revision check,
confirmation mutation, exit evaluation, and close-intent creation occur inside
one serialized critical section. The coordinator must use equivalent locking or
compare-and-set semantics so two callers cannot consume the same prior state.

The coordinator uses this order:

1. validate scan and observation identity;
2. classify positive-exit reliability without state mutation;
3. capture `confirmed_peak_before_tick` and the current state revision;
4. update or reset pending peak confirmation as permitted;
5. persist a newly confirmed peak only after coherent confirmation and unchanged
   lifecycle generation/state revision;
6. evaluate direct TP and trailing TP using the same classification object and
   record `confirmed_peak_after_tick`;
7. create at most one idempotent close intent for the lifecycle; and
8. retain the exact classified trigger snapshot if an action is authorized.

No spike or divergence guard may evaluate against a peak that was mutated from
the same observation before classification. The defense-in-depth spike guard
always compares against `confirmed_peak_before_tick`. A newly confirmed peak may
support threshold evaluation in the same call only because that observation is
the final required member of a valid coherent sequence.

Positive-exit eligibility must be revalidated for age, lifecycle generation,
position openness, and non-terminal close intent immediately before close-intent
commitment and again before transaction submission. An observation older than
**15 seconds** at either boundary is canceled without preserving a pending exit.

Late results from an older lifecycle generation are discarded. A close,
rebalance, range change, replacement, or re-track increments the lifecycle
generation and atomically clears pending peak and trailing evidence.

### 5. Trailing-profit authority

Trailing activation requires a confirmed reliable peak at or above
`trailingTriggerPct`.

A trailing drop requires:

1. an existing confirmed peak with `peak_authority_version=2.1.15`;
2. a current reliable observation;
3. a finite dynamic trailing-drop threshold;
4. the existing drop equation to be satisfied; and
5. `config.pnl.confirmTicks` distinct reliable trailing-drop observations within
   **15 seconds**, processed by the same persisted confirmation helper for
   scheduled management and the fast poller.

The patch must retain the current dynamic threshold policy:

```text
peak > 15% -> 2 percentage points
otherwise  -> configured trailingDropPct
```

This PRD does not approve a threshold change. It prevents an unreliable peak
from selecting the `2%` branch.

Each trailing-confirmation observation must independently satisfy the drop
equation against the same immutable confirmed peak value, authority version, and
lifecycle generation. The first observation stores count `1`; the final required
distinct observation may create the close intent only if all predicates still
pass.

Any ineligible, duplicate, stale, incomplete, identity-mismatched, out-of-order,
or quarantined observation clears pending trailing confirmation. A changed
confirmed peak, changed lifecycle generation, failure of the drop equation, or
expiry of the 15-second window also clears it. A blocked observation cannot
consume an existing `confirmed_trailing_exit_until` lease or other deferred exit
state.

The current unused 15-second queue/recheck helpers and the generic poller exit
counter are not separate authority contracts. Implementation must converge both
callers on this one configured-count state machine. Scheduled management may not
close directly from the first `needs_confirmation` result.

### 6. Direct take-profit authority

Direct TP requires `config.pnl.confirmTicks` distinct reliable observations
within **15 seconds** for which each raw derived PnL is at or above
`takeProfitPct`, each cross-source comparison passes, and consecutive derived
values are coherent within `maxPnlJumpPerTickPct`. The final required observation
may authorize the close through the shared coordinator. A first observation in a
new direct-TP region cannot authorize a close.

Direct TP confirmation is a distinct persisted stream. Peak evidence cannot
substitute for the required direct-TP observations, even when the peak has
`peak_authority_version=2.1.15`. This prevents one observation sequence from
simultaneously manufacturing both a peak and a direct close authority.

The existing direct TP spike guard may be retained as defense in depth, but it
must run against the pre-observation confirmed baseline. It cannot be the only
protection and cannot mutate state.

### 7. Stop-loss isolation

The patch must not route stop loss through the positive-exit gate.

Existing stop-loss confirmation, freshness, definitive scan, and fail-safe
contracts remain authoritative. In particular, cross-source positive-PnL
divergence must not create a general `pnl_pct_suspicious` value that accidentally
disables a legitimate negative-risk exit elsewhere in the pipeline.

If implementation convenience adds a new classification field, it must be named
for positive-exit authority rather than overloading `pnl_pct_suspicious` with
semantics that conflict with stop-loss behavior.

Positive-exit classification must not return before, mutate inputs to, reset, or
otherwise suppress stop-loss evaluation. Stop loss receives the original
production observation and the exact pre-v2.1.15 predicates. A
`cross_source_divergence`, `reported_pnl_unavailable`, or any other positive-exit
block may coexist with stop-loss eligibility; when the existing stop-loss
predicates authorize a close, that close proceeds.

Required non-regression matrix:

| Derived observation | Reported evidence | Positive exit | Stop-loss path |
|---|---|---|---|
| Above profit threshold | agreeing and valid | eligible after confirmation | unchanged |
| Above profit threshold | divergent, missing, stale, or invalid | blocked | unchanged |
| At/below stop loss | agreeing and valid | not applicable | existing confirmation/fail-safe applies |
| At/below stop loss | divergent, missing, stale, or invalid | blocked | existing confirmation/fail-safe still applies |
| Non-finite derived PnL | any | blocked | existing invalid-input behavior applies |

The patch does not authorize any new stop-loss behavior; the matrix requires
bit-for-bit equivalent action decisions to the pre-patch focused fixtures.

### 8. Trigger and settlement reporting

Trigger snapshots must continue to preserve live estimates and their source
identity. Add bounded fields sufficient to explain the decision:

```text
trigger_positive_exit_eligible
trigger_positive_exit_block_code
trigger_derived_pnl_pct_raw
trigger_reported_pnl_pct_raw
trigger_pnl_pct_diff_raw
trigger_confirmed_peak_before_tick
trigger_confirmed_peak_after_tick
trigger_peak_authority_version
trigger_lifecycle_generation
trigger_state_revision
```

Field names may follow existing snapshot naming conventions, but equivalent
evidence must be durable.

Operator-facing close notifications must continue to show authoritative settled
PnL as the primary PnL after settlement. The trigger reason may show peak and
current trigger estimates only when those values passed v2.1.15 positive-exit
authority.

No retrospective mutation of the existing HORSE-SOL settlement record is
required. Historical trigger fields remain incident evidence.

Blocked observations are not close triggers and must use `observation_*`, not
`trigger_*`, audit fields. The first transition into a positive-exit blocked state
for a position lifecycle and block code must be written to the existing durable
snapshot/audit stream with classification version, canonical observation
identity, raw comparison values, source timestamps, thresholds, and state before
and after evaluation. Repeated identical blocks may be log-deduplicated, but the
first durable transition record cannot be suppressed.

### 9. Telemetry

Add bounded events or existing-log extensions for:

```text
POSITIVE_EXIT_OBSERVATION_BLOCKED
PEAK_CONFIRMATION_RESET
```

Telemetry must include only bounded operational fields:

```text
position prefix or existing bounded identity
pair
caller
block code
current PnL
reported PnL when finite
PnL difference when finite
confirmed peak before evaluation
pending candidate before evaluation
configured threshold
observation ID
scan ID
lifecycle generation
state revision
```

Repeated identical blocks must be rate-limited or transition-deduplicated so a
three-second poller cannot flood logs or Telegram. Actionable close alerts must
not be emitted for quarantined observations.

## Data And Compatibility

### Persisted state

The patch requires an additive, backward-readable authority schema. Existing
numeric fields remain for diagnostics and compatibility:

```text
peak_pnl_pct
pending_peak_pnl_pct
pending_peak_confirm_count
pending_peak_started_at
trailing_active
```

The following logical evidence is mandatory for executable positive-exit state;
exact field names may follow existing conventions:

```text
position_lifecycle_generation
positive_exit_state_revision
peak_authority_version
peak_confirmation_observation_ids
peak_confirmation_first_observed_at
peak_confirmation_last_observed_at
pending_peak_candidate_pct
pending_peak_confirm_count
pending_peak_observation_ids
pending_peak_first_observed_at
pending_peak_last_observed_at
pending_peak_expires_at
pending_trailing_peak_pct
pending_trailing_confirm_count
pending_trailing_observation_ids
pending_trailing_first_observed_at
pending_trailing_last_observed_at
pending_trailing_expires_at
pending_direct_tp_candidate_pct
pending_direct_tp_confirm_count
pending_direct_tp_observation_ids
pending_direct_tp_first_observed_at
pending_direct_tp_last_observed_at
pending_direct_tp_expires_at
non_terminal_close_intent_id
```

These fields must:

1. default safely when absent;
2. treat missing authority/version evidence as unverified, never trusted;
3. be cleared or generation-invalidated atomically by close, rebalance, range
   change, replacement, and re-track paths;
4. reject malformed, duplicate, expired, out-of-order, or lifecycle-mismatched
   observation evidence; and
5. be documented and tested.

On restart, a pending peak or trailing sequence may continue only when all
required fields validate, the sequence has not expired, and the next observation
is strictly newer and distinct. Otherwise pending confirmation is cleared before
positive-exit evaluation. Restart must never convert legacy counts into usable
evidence.

### Existing open positions at rollout

Existing finite peaks remain preserved as diagnostic values after upgrade, but
all peaks without `peak_authority_version=2.1.15` are `legacy_unverified`. They
cannot activate trailing, select the dynamic trailing threshold, satisfy direct
TP evidence, or authorize a close.

A legacy peak becomes executable only after `config.pnl.confirmTicks` distinct,
fresh, post-upgrade observations within 15 seconds corroborate that region and
pass the complete v2.1.15 authority contract. If they do not corroborate it,
executable peak state is rebuilt from post-upgrade reliable observations while
the legacy numeric value may remain in a separate diagnostic field. The rollout
must not silently label an inherited peak trusted.

If an existing open position has a clearly invalid or non-finite peak, normal
state validation must fail safely for positive exits without blocking unrelated
management.

### Historical records

The affected HORSE-SOL record is immutable historical evidence:

```text
settled PnL: authoritative and correct
trigger estimate: retained as unreliable incident evidence
```

The release must not rewrite `lessons.json`, trade history, pool memory, or
decision logs merely to make historical trigger text match settlement.

## Implementation Scope

Expected implementation touch points are limited to:

1. `tools/pnl.js` for explicit raw reported/derived PnL evidence and bounded
   positive-exit classification inputs;
2. `state.js` for coherent peak confirmation and trailing authority;
3. `index.js` for pre-mutation classification and shared scheduled/poller
   ordering;
4. snapshot or telemetry helpers where required for durable diagnostics;
5. focused regression tests;
6. version metadata and release documentation for v2.1.15.

The implementation should prefer a small pure helper and surgical call-site
changes over a broad PnL subsystem refactor.

## Test Requirements

### 1. Exact incident replay

Reproduce this sequence for one tracked position:

```text
3.92 -> 3.97 -> 52.16 -> 25.46 -> 25.42
```

Include the incident cross-source difference where the derived value diverges
from reported PnL by more than `pnlSanityMaxDiffPct`.

Required outcome:

```text
confirmed executable peak remains exactly 3.96 before legacy migration, or the
post-upgrade rebuilt value selected by the explicit configured-count fixture
52.16 does not become a confirmed or pending authoritative peak
25.46 and 25.42 do not authorize trailing TP while divergent
no close action is emitted
no close alert is emitted
exactly one durable divergence-transition audit record is emitted
```

### 2. Peak confirmation coherence

Cover at least:

1. nearby increasing ticks confirm a peak;
2. an extreme larger second tick resets rather than confirms the first;
3. a lower but nearby second tick within tolerance confirms and stores the
   maximum of the two values;
4. duplicate observation IDs do not count twice;
5. suspicious, incomplete, stale, or divergent ticks do not advance count;
6. confirmation remains isolated per position; and
7. close, rebalance, range change, replacement, and re-track increment lifecycle
   generation and clear pending confirmation.

Also race scheduled management and the fast poller after each has read the same
pre-mutation state. Required outcome: one state transition, one consumed canonical
observation, and at most one close intent.

### 3. Direct TP

Cover:

1. a coherent gain above `takeProfitPct` closes normally;
2. a one-tick spike above `takeProfitPct` is blocked before peak mutation;
3. a cross-source-divergent gain is blocked;
4. unavailable, stale, invalid, or incomparable reported PnL remains blocked for
   positive exits even across repeated RPC observations; and
5. scheduled management and fast poller produce the same result.

### 4. Trailing TP

Cover:

1. reliable peak activation and normal trailing drop still close;
2. a blocked spike cannot activate trailing;
3. a blocked spike cannot alter the dynamic drop branch;
4. a divergent current tick cannot confirm a trailing drop;
5. the configured number of distinct reliable drop observations within 15
   seconds creates exactly one close intent; production/default is two;
6. an intervening blocked, duplicate, stale, recovered, out-of-order, or
   non-dropping observation clears pending trailing confirmation;
7. a changed peak or lifecycle generation clears pending trailing confirmation;
   and
8. scheduled management cannot close directly on the first drop observation.

### 5. Stop-loss non-regression

Prove that:

1. positive-exit divergence does not disable the stop-loss fail-safe;
2. existing stop-loss confirmation remains required where currently required;
3. missing prices/deposits retain current fail-safe semantics; and
4. no positive-exit helper submits or directly executes a close.

Execute the complete stop-loss isolation matrix in this PRD against baseline
fixtures and require identical pre-patch and post-patch action decisions.

### 6. Settlement and accounting

Prove that:

1. trigger PnL remains distinct from settlement PnL;
2. authoritative closed settlement still supplies final `pnl_usd` and
   `pnl_pct`;
3. daily-cap accounting consumes settled PnL only;
4. pending-close accounting behavior is unchanged; and
5. trade-history projection preserves both bounded trigger evidence and
   authoritative settlement.

### 7. Full regression

Required verification before rollout:

```text
npm test
dashboard tests
dashboard typecheck
dashboard production build
git diff --check
```

Any existing test that encodes the unsafe rule that `pnl_pct_diff` can never
affect positive-exit authority must be updated narrowly. The patch must not
convert cross-source difference into a blanket stop-loss suppression rule.

## Acceptance Criteria

1. The exact HORSE-SOL replay produces zero positive-exit close intents and zero
   actionable close alerts.
2. `52.16%` never replaces, verifies, or becomes executable alongside the
   pre-incident peak.
3. A raw `21.50` percentage-point cross-source gap produces exactly one durable
   blocked-transition audit record for the fixture lifecycle.
4. Every scheduled-manager, fast-poller, deferred-confirmation, and final
   close-construction path consumes the same classification object tied to the
   same canonical observation identity and pre-mutation state revision.
5. One canonical observation contributes at most one count per confirmation
   stream under caller races and restart replay.
6. One position lifecycle has at most one non-terminal close intent.
7. Direct TP and trailing TP each require `config.pnl.confirmTicks` distinct
   eligible observations within 15 seconds and use the same
   structural/cross-source predicates; production/default is two.
8. Missing or incomparable reported PnL fails closed for positive exits.
9. Legacy v2.1.14 peaks are non-executable until reverified under v2.1.15.
10. The stop-loss matrix produces action decisions identical to its pre-patch
    baseline fixtures.
11. Final closed PnL continues to come from authoritative settlement.
12. Existing HORSE-SOL settled accounting remains `+$6.67` / `+5.69%` and is not
    rewritten.
13. All focused and full regression suites pass with zero unexpected skips.
14. Production starts with one Meridian process and no config or accounting
    validation regression.

## Rollout Plan

### Preflight

1. Capture git status and preserve unrelated worktree changes.
2. Back up runtime state files without copying credentials into the repository.
3. Verify `lessons.json` accounting is valid and has no unresolved marker caused
   by this incident.
4. Verify the affected authoritative settlement remains present exactly once.
5. Run the exact incident replay and full test suite.
6. Confirm version metadata is consistently `2.1.15` across Meridian and the
   dashboard surfaces included in the release.

### Deployment

1. Stop or restart only through the user-level systemd service.
2. Ensure exactly one Meridian writer process is active.
3. Do not submit a synthetic deploy or close for rollout validation.
4. Start with positive-exit submission disabled while stop loss and unrelated
   management remain active.
5. Run v2.1.15 classification against at least **5 management cycles** and **20
   fast-poller observations per open position**.
6. Classify every inherited peak as `legacy_unverified` or reverified v2.1.15;
   none may default to trusted.
7. Enable positive-exit submission only after observing zero duplicate
   consumption, zero concurrent confirmation transitions, zero invalid safety
   configuration events, and expected classifications for the rollout sample.

### Post-deployment verification

1. Confirm health and version metadata report `2.1.15`.
2. Confirm open-position polling, management, and screening remain active.
3. Confirm coherent positions continue updating peaks normally.
4. Confirm no repeated positive-exit block floods occur.
5. Inspect the first bounded block event, if any, for complete diagnostics and
   absence of secrets.
6. Confirm no historical ledger or trade record was rewritten by startup.
7. Confirm each open position has a valid lifecycle generation and authority
   status before enabling positive exits.
8. Confirm no position has more than one non-terminal close intent.

## Rollback

Because v2.1.14 contains the known positive-exit defect, rollback may restore its
code and version metadata only with positive-exit execution disabled or Meridian
stopped until a fixed build is restored. Rollback must not resume v2.1.14 direct
or trailing profit execution against live positions. It must not:

1. revert or edit authoritative performance records;
2. delete pending accounting markers;
3. resubmit a historical close;
4. reset daily-cap accounting; or
5. restore state from a backup without reconciling newer on-chain activity.

Before rollback, stop Meridian and verify current on-chain positions. If v2.1.14
is restarted for stop-loss or non-positive management, clear only pending
v2.1.15 peak/trailing confirmation evidence through a reviewed offline procedure;
preserve accounting records, confirmed diagnostic values, and lifecycle history.
Verify accounting, position scan, and management health before leaving the
service active.

## Operational Notes

1. A live peak is an execution input, not settled accounting.
2. A closed-position settlement is accounting truth, not evidence that the
   earlier trigger estimate was reliable.
3. A blocked positive-exit observation means Meridian continues managing the
   position; it does not imply that the position is risk-free or that stop loss
   is disabled.
4. Operators must not manually overwrite peak state to compensate for a blocked
   observation.
5. A future legitimate fast move may delay profit-taking until coherent evidence
   arrives. This is the intentional safety tradeoff: a bounded delay is preferable
   to an irreversible close based on a transient false profit.

## Release Summary

Meridian v2.1.15 will make positive exits fail safe against transient valuation
spikes. It will classify positive-exit evidence before mutating peak state,
require coherent peak confirmation, apply cross-source divergence checks to both
direct and trailing profit paths, preserve stop-loss isolation, and retain
authoritative closed settlement as the sole final realized-PnL source.
