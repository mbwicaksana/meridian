# Meridian v2.2.0 Base-Mint Age-Aware Sizing PRD

## Status

- Owner: Meridian
- Target version: 2.2.0
- Created: 2026-08-08
- Status: reviewed PRD; implementation and production rollout not started
- Scope: apply deterministic token-age sizing multipliers using wallet-scoped,
  exact-base-mint first-versus-repeat exposure history

This document specifies a future release only. It does not authorize code,
configuration, process, wallet, position, or on-chain changes. Production
implementation, version updates, restart, and rollout require separate approval.

## SemVer Decision

The target version is `2.2.0`, advancing from the current `2.1.20` release.

This is a SemVer MINOR release because it adds backward-compatible strategy
functionality:

1. a new automatic sizing policy;
2. a durable wallet/base-mint exposure ledger;
3. new sizing telemetry and persisted decision metadata; and
4. new autonomous deploy admission behavior.

It is not a PATCH release because the work is not solely a defect correction.
It is not a MAJOR release because existing configuration files and persisted
position/trade records remain readable, existing open positions are unchanged,
the deploy tool schema is retained, and explicit current-request operator
amounts preserve their existing override semantics within universal safety
limits. If implementation instead makes the age multiplier a non-overridable
cap on explicit operator amounts, that would change the established explicit-
override contract and requires a new compatibility and SemVer decision before
implementation.

## Intent

Keep the hard minimum token age at six hours while reducing capital committed to
unproven young base mints. Increase sizing only after the active wallet has a
confirmed prior deployment to the exact same base mint.

The automatic sizing matrix is:

| Token age at deploy authorization | First exact-base-mint exposure | Repeat exact-base-mint exposure |
|---|---:|---:|
| `< 6h` | blocked by existing age policy | blocked by existing age policy |
| `>= 6h` and `< 12h` | `25%` of canonical amount | `100%` of canonical amount |
| `>= 12h` and `< 24h` | `25%` of canonical amount | `50%` of canonical amount |
| `>= 24h` | `100%` of canonical amount | `100%` of canonical amount |

`24-72h` remains the preferred research band, but this release does not create
a hard maximum at 72 hours and does not apply a different multiplier above 72
hours.

## Evidence Basis

The operator selected the policy after a wallet-specific retrospective sizing
replay for:

```text
wallet: 9F2tYxNgnTx1ewyXVykTZNZMRy9GUKUiPN3smu4WVHo2
authoritative closed positions: 196
settlement source: meteora_closed_api
wallet-era start: 2026-07-29T11:24:02.070Z
```

The replay scaled authoritative settled PnL and initial position value linearly.
It did not replay candidate selection, concurrency, fee-rate changes, execution
costs, daily-cap timing, or capital made available by smaller positions.

### Base-mint policy replay

| Metric | Historical baseline | Simulated policy | Difference |
|---|---:|---:|---:|
| Settled net PnL | `$187.10` | `$263.44` | `+$76.35` |
| Gross winner profit removed | - | `$45.78` | cost |
| Gross loser loss avoided | - | `$122.12` | benefit |
| Summed deployed-capital proxy | `$19,850.59` | `$17,425.78` | `-$2,424.81` |
| Net / deployed-capital proxy | `0.9425%` | `1.5118%` | `+0.5693 pp` |
| Maximum single settled loss | `-$43.24` | `-$32.26` | `+$10.98` |
| Sequential realized drawdown proxy | `$86.78` | `$57.85` | `-$28.92` |
| Trades at or below `-$10` | `9` | `8` | `-1` |
| Trades at or below `-$20` | `7` | `4` | `-3` |
| Trades at or below `-$30` | `5` | `1` | `-4` |
| Trades clamped upward to `0.5 SOL` | - | `19` | - |

### Base-mint versus pool identity

| Identity used for first/repeat | Simulated net | Loss avoided | Winner profit removed | Net / capital proxy |
|---|---:|---:|---:|---:|
| Exact base mint | `$263.44` | `$122.12` | `$45.78` | `1.5118%` |
| Exact pool | implementation sensitivity must retain the same `0.5 SOL` floor | not a release authority | not a release authority | not a release authority |

The earlier no-floor sensitivity produced `$268.94` for base mint and `$268.33`
for pool identity. It is superseded for production evidence because it permitted
sub-`0.5 SOL` deployments. Exact base mint remains the release authority because
a new DLMM pool for an already-seen token is not a new token exposure. Any future
pool-identity comparison must reapply the same production minimum before being
used as evidence.

The tracked `0.5 SOL` replay uses actual `amount_sol` as the sizing denominator
and authoritative unrounded `settled_pnl_usd` as its only PnL authority:

```text
desiredSol   = floor(originalAmountSol * multiplier * 100) / 100
simulatedSol = min(originalAmountSol, max(0.5, desiredSol))
simulatedPnl = settledPnlUsd * simulatedSol / originalAmountSol
```

It never uses the legacy two-decimal `pnl_usd` projection. The reproducible
command is `npm run report:base-mint-age-sizing`; it validates the stable ordered
position list, source-content SHA-256, exact aggregates, and the `196`-position /
`19`-clamp assertions against
`fixtures/base-mint-age-sizing-2026-07-29_08-08/manifest.json` before emitting
the complete per-trade report.

Exact replay aggregates retained by that manifest are:

```text
historical net PnL:             187.0975316464965
simulated net PnL:              263.4437508891649
net improvement:                 76.34621924266851
historical capital proxy:     19850.588126611132
simulated capital proxy:      17425.777695972763
capital proxy reduction:       2424.810430638357
winner profit removed:           45.77711799687688
loser loss avoided:             122.12333723954536
historical drawdown:              86.7789019152394
simulated drawdown:               57.85431207361212
drawdown reduction:               28.92458984162728
```

This corrects the draft `$263.46` simulated-net value. The draft was calculated
from rounded `pnl_usd` projections; summing and scaling the authoritative
unrounded `settled_pnl_usd` fields produces `263.4437508891649`, displayed as
`$263.44`.

`initial_value_usd` was scaled by the same SOL ratio only for the deployed-
capital proxy. It was not used to enforce the SOL minimum.

### Replay reproducibility contract

Before implementation approval, the evidence replay must be reproducible from a
read-only tracked fixture/report or a deterministic report command. It must
record:

1. authoritative input position IDs and a content hash;
2. inclusion boundary and exclusions;
3. stable ordering by `deployed_at`, then exact position address as tie-breaker;
4. exact base-mint identity and integer token-age source rules;
5. null/malformed-field handling;
6. per-trade exposure ordinal, multiplier, original `amount_sol`, desired amount,
   minimum clamp, final simulated amount, PnL scale, and simulated PnL;
7. unrounded aggregate inputs and outputs; and
8. an assertion that exactly 19 positions hit the `0.5 SOL` clamp.

The release must not depend on the fixture at runtime. The artifact exists to
audit the evidence and prevent published aggregate values from drifting. Display
rounding shows drawdown reduction as `$28.92`; the report retains exact
underlying values rather than derive differences from rounded table cells.

### Relevant cohort decomposition

| Cohort | Trades | Historical net |
|---|---:|---:|
| `6-<12h`, first base-mint exposure | `11` | `-$62.64` (`-62.63928434562682`) |
| `6-<12h`, repeat base-mint exposure | `12` | `+$52.98` (`52.97735730627658`) |
| `12-<24h`, first base-mint exposure | `8` | `-$23.76` (`-23.76261418476303`) |
| `12-<24h`, repeat base-mint exposure | `22` | `-$34.07` (`-34.067490039396375`) |
| `>=24h`, first base-mint exposure | `22` | `+$23.42` (`23.422277210281578`) |
| `>=24h`, repeat base-mint exposure | `121` | `+$231.17` (`231.16728569972452`) |

The production minimum weakens moderate-loss protection relative to the earlier
no-floor sensitivity; the authoritative floor-aware replay has eight simulated
trades at or below `-$10`. It preserves the observed improvements at `-$20` and
`-$30`, in maximum loss, and in sequential realized drawdown. Numeric comparisons
to the superseded rounded no-floor run are not release evidence.

The decisive `6-<12h` first-exposure cohort contains only eleven observations
and two large losses. These results are in-sample and do not establish a
guaranteed future edge. The release must preserve enough telemetry to evaluate
the policy prospectively and must not encode the historical wallet or date as
runtime behavior.

## Decision Summary

| Area | v2.2.0 decision |
|---|---|
| Hard minimum token age | Remains `6h` |
| Exposure identity | Active wallet plus exact on-chain base mint |
| Pool changes | Do not reset base-mint exposure history |
| First exposure | No confirmed prior deployment for the same wallet/base mint |
| Repeat exposure | At least one confirmed prior deployment for the same wallet/base mint |
| Failed pre-submit attempt | Does not establish repeat history |
| Submitted ambiguous attempt | Blocks same-mint deployment pending reconciliation |
| Finalized nonzero-liquidity deploy | Establishes repeat history even if later local projection fails |
| Automatic base amount | Existing canonical equal allocation or static fallback |
| Multiplier order | Applied after valid canonical sizing and before final amount checks |
| Rounding | Floor down to two decimal SOL precision after multiplication |
| Minimum deploy | Existing configured `deployAmountSol=0.5 SOL` remains authoritative before and after policy adjustment |
| Explicit current-request amount | Preserves `explicit_override`; policy is classified and reported but does not resize it |
| Missing/stale age source evidence | Automatic deployment fails closed |
| Identity mismatch | Deployment fails closed |
| Corrupt/unavailable exposure ledger | Every real deployment fails closed, including explicit override |
| Existing positions | Never resized, topped up, closed, or rebalanced |
| Dependencies/services | Do not add |

## Goals

1. Keep `minTokenAgeHours=6` in installed screening and GMGN configuration.
2. Calculate a deterministic automatic multiplier from fresh token age and
   wallet-scoped exact-base-mint exposure history.
3. Treat a token through another pool as repeat exposure when the exact base mint
   is already confirmed for the active wallet.
4. Preserve the existing equal-allocation and static-fallback calculators as the
   canonical pre-policy base amount.
5. Apply the multiplier consistently across autonomous, Telegram cached-
   candidate, TTY/REPL, LLM-mediated, and missing-amount direct deploy paths.
6. Prevent failed, dry-run, or pre-submit attempts from becoming confirmed
   repeat history.
7. Prevent concurrent attempts from both receiving first-exposure sizing.
8. Survive restart after submission without silently reclassifying ambiguous
   exposure as unseen.
9. Bind fresh age evidence to the exact on-chain base mint before authorization.
10. Persist enough information to reproduce every sizing decision from durable
    records.
11. Preserve all existing position-count, duplicate, reserve, daily-cap,
    blackout, pool-filter, range, and on-chain safety checks.
12. Provide a clean rollback that requires no migration of existing positions or
    accounting history.

## Non-Goals

1. Changing the six-hour minimum token-age filter.
2. Rejecting all tokens younger than 12 or 24 hours.
3. Applying a special multiplier to tokens at or above 24 hours.
4. Ranking 24-72-hour candidates differently in this release.
5. Changing `maxPositions`, `maxDeployAmount`, equal-allocation arithmetic,
   static-fallback arithmetic, gas reserve, or final-slot liquidity capping.
6. Changing automatic range width, volatility filters, fee/TVL filters, stop
   loss, trailing TP, OOR, low-yield, blackout, or daily-cap policy.
7. Resizing an existing position after deployment.
8. Using token symbol, pool name, candidate name, or pool address as token
   exposure identity.
9. Inferring a confirmed exposure only from a close record or pool-memory row.
10. Hardcoding the analyzed wallet, wallet activation date, pool list, mint list,
    or historical outcomes.
11. Building an adaptive multiplier model or allowing the LLM/Darwin learner to
    mutate this release policy.
12. Reconstructing true wallet-realized PnL or transaction costs.
13. Adding a database, daemon, queue service, distributed coordinator, or new
    external dependency.
14. Changing the semantics of a current-request explicit operator amount.

## Definitions

- **Active wallet**: the exact public key derived by the current runtime and
  matched by the definitive position scan.
- **Exact base mint**: `pool.lbPair.tokenXMint.toString()` from the on-chain DLMM
  pool loaded for the deploy attempt.
- **Exposure key**: `(active_wallet, exact_base_mint)`.
- **First exposure**: no confirmed prior real deployment for the exposure key.
- **Repeat exposure**: at least one confirmed prior real deployment for the
  exposure key, regardless of pool, close outcome, current open/closed state, or
  time since deployment.
- **Reservation**: durable pre-submission record preventing another attempt from
  independently receiving first classification for the same exposure key.
- **Confirmed exposure**: a real deployment whose expected position has finalized
  nonzero liquidity under finalized transaction evidence. Dry-run and a finalized
  empty position do not qualify.
- **Ambiguous exposure**: a submitted attempt whose on-chain success or failure
  cannot yet be established.
- **Canonical amount**: amount selected by existing equal allocation or static
  fallback before age-aware multiplication.
- **Automatic amount**: deploy attempt with no current-request explicit
  `amount_y` or `amount_sol`.
- **Explicit override**: amount supplied directly in the current authenticated
  operator request and accompanied by trusted internal provenance that model or
  tool JSON cannot forge. Argument presence alone is not provenance.

## Authoritative Policy Contract

### Age boundaries

The half-open age intervals are:

```text
< 6h         blocked by existing minimum-age policy
[6h, 12h)    young tier 1
[12h, 24h)   young tier 2
[24h, existing maximum-age limit] normal tier
```

At exact boundaries:

```text
5h 59m 59.999s  blocked
6h 00m 00.000s  eligible for 6-<12h policy
12h 00m 00.000s eligible for 12-<24h policy
24h 00m 00.000s eligible for normal sizing
```

The implementation must calculate age from a normalized policy creation instant
and the current final-authorization instant. It must not classify from a floored
integer candidate age when a raw creation timestamp is available. The installed
`maxTokenAgeHours=720` screening limit remains unchanged; multiplier `1.00` at
age 24 hours or older applies only when every existing admission rule still
considers the candidate eligible.

### Sizing matrix

```text
if age < 6h:
    blocked
else if age < 12h:
    multiplier = first ? 0.25 : 1.00
else if age < 24h:
    multiplier = first ? 0.25 : 0.50
else:
    multiplier = 1.00
```

Stable policy identity:

```text
policy_id: BASE_MINT_AGE_AWARE_SIZING_V1
```

The pure decision must expose at least:

```text
policy_id
active_wallet
base_mint
exposure_classification
confirmed_exposure_count
token_created_at
token_age_hours
age_source
age_observed_at
authorized_at
age_tier
multiplier
canonical_sizing_status
canonical_amount_sol
raw_adjusted_amount_sol
desired_adjusted_amount_sol
adjusted_amount_sol
minimum_deploy_sol
minimum_clamped
explicit_override
block_code
exposure_ledger_revision
```

### Base-mint identity binding

The final policy decision must use the on-chain DLMM token-X mint. Caller-
supplied `base_mint`, candidate metadata, and filter snapshots are advisory.

Fresh token-age metadata must identify the same base mint as the on-chain pool.
If the fresh age source omits the mint or reports a different mint, every real
deployment, including explicit override, must fail closed with a stable identity-
mismatch code. The
implementation must not apply token A's age to token B.

### Fresh age evidence

The deploy preflight must carry:

```text
base_mint
token_created_at
token_age_hours
age_source
age_observed_at
```

The preferred source is the fresh pool detail already fetched during protected
deploy preflight. Its adapter must define source ID, response mint path, creation
field, timestamp units, semantic meaning, local request start, and local response
receipt. `age_observed_at` is local response receipt. Response and on-chain mints
must pass public-key validation. Unit normalization must use source-specific
rules and plausible date bounds, not unbounded seconds-versus-milliseconds
guessing. Future timestamps outside bounded clock skew and implausibly old
timestamps fail closed.

This is trusted off-chain policy metadata unless an adapter actually derives the
timestamp from immutable chain history. Documentation must not overstate it as
immutable on-chain mint creation. GMGN/candidate/filter-snapshot age may support
diagnostics but must not silently replace missing fresh authority.

Maximum source-evidence staleness at final sizing authorization is 60 seconds. If
older, the implementation must refresh it or block. Regardless of source
freshness, the final lower-level path recomputes current age, tier, multiplier,
and amount from `token_created_at` and a new local authorization timestamp
immediately before signing. Crossing 12 or 24 hours atomically updates the
reservation and rebuilds the transaction when the candidate remains eligible.
Crossing the existing maximum-age boundary, or any other admission boundary that
makes the candidate ineligible, blocks before signing or submission. A repeat
observed below 12 hours cannot retain multiplier `1.00` after crossing 12 hours.

Stable age/identity block codes:

```text
token_age_unavailable
token_age_invalid
token_age_stale
token_below_minimum_age
base_mint_identity_mismatch
base_mint_unavailable
```

## Amount Calculation Contract

### Automatic sizing order

For an automatic deploy:

1. Resolve existing equal allocation or static fallback unchanged. Its returned
   `amount_sol`, including an existing final-slot liquidity cap, is the canonical
   amount. Keep `equal_target_sol` separately as diagnostics.
2. Require the base result to be non-blocked and valid under its existing
   minimum, maximum, slot, valuation, and liquidity rules.
3. Obtain the exact mint-bound age decision and exposure classification.
4. Calculate:

   ```text
   canonicalCents = integer cents represented by canonicalAmount
   desiredCents = floor(canonicalCents * multiplierNumerator / 100)
   minimumCents = integer cents represented by existing minimumDeploySol
   adjustedCents = min(canonicalCents, max(minimumCents, desiredCents))
   adjusted = adjustedCents / 100
   ```

5. Require `adjusted >= minimumDeploySol`, where existing
   `minimumDeploySol = max(0.1, deployAmountSol)` and installed
   `deployAmountSol=0.5 SOL`.
6. Reapply `maxDeployAmount`, free-SOL-plus-reserve, duplicate exposure,
   position-count, blackout, daily-cap, and final transaction safety checks.
7. Submit only the adjusted amount.

The multiplier is applied to the selected, already liquidity-capped canonical
amount, not portfolio value,
free SOL, `positionSizePct`, `maxDeployAmount`, or `maxPositions` individually.

### Existing minimum deploy

This release introduces no new minimum-amount rule. The existing configured
minimum remains authoritative for canonical, policy-adjusted automatic, static-
fallback, final-slot, and explicit amounts:

```text
minimumDeploySol = max(0.1, deployAmountSol)
installed deployAmountSol = 0.5 SOL
installed minimumDeploySol = 0.5 SOL
```

The age multiplier expresses a desired haircut, but cannot authorize a position
below the existing minimum. With a normal `1.4 SOL` target:

```text
canonical amount: 1.40 SOL
multiplier:        0.25
raw adjusted:      0.35 SOL
existing minimum:  0.50 SOL
final adjusted:    0.50 SOL
```

This clamp is intentional and is not treated as policy failure. Persist both
`desired_adjusted_amount_sol` and final `adjusted_amount_sol`, plus
`minimum_clamped=true`, so prospective analysis can distinguish an effective
25% position from one held at the `0.5 SOL` floor. The final amount can never
exceed the valid canonical amount. Because canonical sizing already blocks below
the existing minimum, the clamp cannot increase a valid automatic amount above
its canonical authority.

Amount authorization and submitted lamports use integer cents/lamports and
integer ratios `25/100`, `50/100`, or `100/100`; a binary floating display value
cannot create a second rounding decision.

Final-slot example:

```text
raw equal target:          1.40 SOL
final-slot liquidity cap:  0.80 SOL
canonical amount:          0.80 SOL
first-exposure multiplier: 0.25
desired adjusted amount:   0.20 SOL
existing minimum:          0.50 SOL
final adjusted amount:     0.50 SOL
```

### Explicit operator amounts

An amount supplied directly in the current authenticated operator request is an
explicit override only when an unforgeable internal context carries
`operator_explicit` provenance. This marker is not exposed in the LLM tool schema
or accepted from ordinary tool JSON. The policy still requires exact base-mint identity, fresh
age classification, and the existing hard minimum age. It records the multiplier
that automatic sizing would have used, but it does not alter the explicit amount.

Explicit amounts remain subject to all existing universal minimum, maximum,
reserve, position-count, duplicate, blackout, daily-cap, and transaction safety
checks. Operator output must state that the age-aware automatic multiplier was
not applied.

Autonomous screening, Telegram cached-candidate deploy, TTY automatic/numeric
candidate deploy, model-generated numeric values, inherited/retry payloads, and
direct lower-level calls without trusted operator context use automatic policy
sizing or fail closed. A diagnostic amount is never an explicit override. A
natural-language operator amount retains explicit semantics only when the
trusted request boundary records that exact current intent out of band before
LLM translation. Conflicting non-equivalent `amount_y` and `amount_sol` aliases
fail closed rather than silently selecting one.

## Exposure Ledger Contract

### Durable ownership and identity

Add one dedicated durable ledger proposed as:

```text
base-mint-exposures.json
```

and one focused module proposed as:

```text
base-mint-exposures.js
```

The ledger is keyed first by active wallet and then by exact base mint. It must
not merge exposure history across wallet changes.

Minimum schema:

```json
{
  "schema_version": 1,
  "revision": 1,
  "wallets": {
    "<wallet>": {
      "mints": {
        "<base_mint>": {
          "first_confirmed_at": null,
          "last_confirmed_at": null,
          "confirmed_exposure_count": 0,
          "attempt_count": 1,
          "attempts": {
            "<attempt_id>": {
              "status": "reserved",
              "pool_address": "<pool>",
              "position_address": "<position>",
              "reserved_at": "<rfc3339>",
              "submitted_at": null,
              "canonical_amount_sol": 1.4,
              "raw_adjusted_amount_sol": 0.35,
              "desired_adjusted_amount_sol": 0.35,
              "adjusted_amount_sol": 0.5,
              "minimum_deploy_sol": 0.5,
              "minimum_clamped": true,
              "submitted_lamports": 500000000,
              "explicit_override": false,
              "policy_id": "BASE_MINT_AGE_AWARE_SIZING_V1",
              "token_created_at": "<rfc3339>",
              "token_age_hours": 6.4,
              "age_source": "meteora_pool_detail",
              "age_observed_at": "<rfc3339>",
              "authorized_at": "<rfc3339>",
              "exposure_classification": "first",
              "multiplier": 0.25,
              "signed_transactions": []
            }
          }
        }
      }
    }
  }
}
```

The implementation may normalize attempts differently, but must preserve
equivalent identity, status, idempotence, and audit fields. A separate
`live_attempt_ids` index may accelerate conflicts. Terminal evidence is retained
or compacted into an immutable summary with attempt ID, wallet, mint, pool,
position, classification, policy, amounts, finalized signatures, and finalization
time. `confirmed_exposure_count` must reconcile to terminal finalized nonzero-
liquidity attempts.

Wallet reservation accounting always uses final `submitted_lamports` or
`adjusted_amount_sol`, never raw or desired amount.

### Reservation lifecycle

Required statuses:

```text
reserved
ready_to_submit
submitted
confirmation_pending
confirmed
partial_empty_position
partial_liquidity
failed_pre_submit
failed_confirmed_absent
ambiguous
```

Lifecycle:

1. Acquire exclusive ledger mutation authority.
2. Re-read and validate the latest ledger.
3. Classify first/repeat from confirmed count.
4. Reject or block if the same exposure key already has a live reservation,
   submitted attempt, or ambiguous attempt.
5. Write a durable `reserved` attempt before transaction mutation work.
6. Build and sign, derive the deterministic signature, and durably persist
   `ready_to_submit` with signature, recent blockhash, last-valid block height,
   expected position, and transaction role before RPC send. Fsync before send.
7. Send the already-signed bytes. Persist send observations without replacing
   pre-send evidence. Journal and fsync every retry signature before sending it.
8. Keep `confirmation_pending` until finalized transaction evidence and finalized
   chain state establish the outcome. Processed/confirmed evidence does not
   increment exposure count.
9. Mark `confirmed` and increment exactly once only when finalized chain state
   proves nonzero liquidity for the expected wallet/mint/position.
10. A dry-run never reserves or confirms exposure.
11. A failure before submission may transition to `failed_pre_submit` and release
   the same-mint block.
12. A submitted failure with finalized on-chain absence after every signed
    transaction fails or expires may transition to
    `failed_confirmed_absent` and release the block.
13. A timeout, process interruption, or uncertain submission becomes or remains
    `ambiguous`; it must not be deleted optimistically.

Opaque combined sign/send/confirm deployment helpers are prohibited unless they
expose the pre-send journal hook. The ledger update proving confirmed exposure
must happen before noncritical
notifications. A finalized nonzero-liquidity deployment followed by `state.json`
projection failure still establishes repeat history and must return/report a
finalized-deploy projection error, not a clean failed-pre-submit result.

### Wide-range and partial-state semantics

Wide-range outcome is determined from finalized chain state, not generic
function success:

1. finalized empty position with zero liquidity becomes
   `partial_empty_position`, blocks the mint, and does not increment exposure;
2. any finalized nonzero liquidity becomes `partial_liquidity` or `confirmed`
   and establishes exposure once even if later chunks fail;
3. finalized absence after every signed attempt fails/expires becomes
   `failed_confirmed_absent`;
4. unresolved state remains `ambiguous`; and
5. a finalized empty position later closed successfully releases its blocker
   without incrementing exposure.

Management and reconciliation retain authority to resolve or close empty and
partial positions.

### Restart reconciliation

Startup and every final deploy admission must reconcile or account for every
nonterminal/blocking attempt state before authorizing deployment. These states
include `reserved`, `ready_to_submit`, `submitted`, `confirmation_pending`,
`partial_empty_position`, and `ambiguous`. They block same-mint deployment until
resolved. `ready_to_submit`, `submitted`, `confirmation_pending`, and ambiguous
possibly-sent attempts also reserve their adjusted SOL, one position slot, and
applicable daily-cap admission until finalized landed/absent evidence resolves
them. In v2.2.0 the daily cap is a boolean realized-profit entry gate, not a
consumable amount, so applicable daily-cap authority is implemented
conservatively: any such unresolved attempt blocks a new different-mint deploy
at final admission and pre-sign reauthorization. A `partial_empty_position`
reserves its existing on-chain position slot but
does not reserve the original deploy SOL after definitive zero-liquidity state is
established.

Reconciliation may use:

1. exact expected position account;
2. definitive active-wallet position scan;
3. recorded transaction signatures and confirmation status; and
4. exact pool/base-mint identity.

It must never infer confirmed exposure from pair name, token symbol, pool name,
or a generic successful tool result. When chain state remains uncertain, the
same wallet/base mint remains blocked and management/close behavior remains
available.

Stable ledger block/reason codes:

```text
exposure_ledger_unavailable
exposure_ledger_invalid
exposure_reservation_conflict
exposure_attempt_ambiguous
exposure_reconciliation_required
exposure_persistence_failed
```

### Existing-history migration

The release must not infer wallet ownership from ownerless historical trade
records and must not hardcode the analyzed wallet-era cutoff.

Migration metadata includes:

```text
migration_status: uninitialized | seeding | complete
migration_wallet
migration_scan_id
migration_source_observed_at
migration_completed_at
```

Deploy admission remains disabled while the active wallet migration is not
`complete`. Migration acquires wallet-wide authority, performs one definitive
fresh scan, and commits seed plus `complete` atomically. Restart from `seeding`
repeats the scan idempotently. A wallet change creates separate migration state.

At migration, the ledger may conservatively seed confirmed exposure only
from definitive current active-wallet open-position scans whose exact base mint
is known. Historical closed exposures without durable wallet ownership remain
unseeded and are treated as first on their next post-upgrade deployment.

This conservative migration may temporarily apply first sizing to a historically
seen mint. That is safer than falsely granting repeat sizing from another wallet
or ambiguous legacy data. All post-v2.2.0 finalized nonzero-liquidity deployments become durable
history and survive state pruning.

## Concurrency And Authority

The current in-process deploy locks remain required but are not sufficient for
wallet/base-mint classification, wallet capital, position slots, or daily-cap
authority across daemon, CLI, restart, or accidental multiple processes.

Every real deploy acquires one fail-fast wallet-wide deployment lease before the
final wallet balance, position, and daily-cap scan. It retains the lease through
definitive pre-submit failure or durable signed-transaction journaling. Every
`ready_to_submit`, `submitted`, `confirmation_pending`, or ambiguous possibly-
sent attempt remains live after lease release and reserves its adjusted SOL, one
position slot, and applicable daily-cap authority. Another mint may submit only
if final checks account for every live reservation and still prove slot, SOL,
reserve, and daily-cap safety.

Ledger mutation must use an exclusive, fail-fast cross-process mechanism based
on filesystem primitives already available in Node. Requirements:

1. no waiting deploy queue;
2. no external service or dependency;
3. atomic durable replacement using one canonical absolute path, `0700` parent
   directory, `0600` file, unique same-directory exclusive temporary file, file
   fsync, atomic rename, and parent-directory fsync;
4. revision compare-and-swap and deterministic orphan-temp recovery;
5. process lock recovery after proving its owner is dead; ambiguous attempts
   remain durable records rather than the filesystem mutex;
6. one attempt ID cannot confirm twice;
7. two concurrent attempts for the same unseen mint cannot both classify as
   first; and
8. two concurrent attempts for different mints must not corrupt or lose ledger
   updates; and
9. with one slot or one deployment's SOL remaining, different-mint processes
   cannot both submit.

The ledger, temporary variants, and lock path are ignored by Git. Every process
resolves the same canonical path regardless of working directory. Persistence
errors propagate as deploy blocks rather than best-effort logs.

If exclusive authority cannot be obtained, deployment fails closed. Management,
monitoring, claims, swaps, closes, and reconciliation remain unaffected.

## Sizing Authority Integration

### One authoritative final decision

The current executor and lower DLMM layers both resolve canonical sizing. The
implementation must not independently apply the age multiplier twice.

The expected contract is:

1. executor may calculate a diagnostic/preflight base sizing result;
2. lower DLMM obtains the exact on-chain base mint;
3. one final mint-bound sizing authorization resolves or revalidates canonical
   amount, age, exposure classification, multiplier, and adjusted amount;
4. executor-provided diagnostics may be compared but are not final authority;
5. final result returned to callers is the decision actually submitted; and
6. lower-level direct callers cannot bypass the final policy.

The age multiplier must carry an `applied_count` or equivalent invariant proving
it was applied exactly once.

### Deployment-success semantics

Exposure confirmation requires all of:

```text
dry_run !== true
nonempty position address
at least one finalized deploy/liquidity transaction signature
finalized nonzero liquidity
exact active wallet
exact on-chain base mint
```

Generic `success === true` may support caller output but is neither necessary nor
sufficient for this ledger. The generic executor predicate that treats a dry-run-
shaped result as success is not authority.

Wide-range multi-stage deployment preserves reservation and reconciliation
through partial position creation or liquidity-add failure under the explicit
partial-state contract above.

## Persistence In Position And Trade Records

Every successfully created position must persist first-class:

```text
base_mint
token_created_at
token_age_hours_at_deploy
token_age_source
token_age_observed_at
age_sizing_authorized_at
exposure_classification
confirmed_exposure_count_before
age_sizing_policy_id
age_sizing_multiplier
canonical_amount_sol
raw_adjusted_amount_sol
desired_adjusted_amount_sol
adjusted_amount_sol
minimum_deploy_sol
minimum_clamped
explicit_override
explicit_amount_sol
exposure_attempt_id
exposure_ledger_revision
```

These fields must flow through tracked state, close performance accounting, and
immutable trade-history projection where applicable. Existing legacy records
remain valid with null/unavailable policy fields; no fabricated backfill is
allowed.

The deploy result should return exact `base_mint` and the applied sizing decision
so executor, Telegram, CLI, logs, and downstream accounting do not rely on
advisory caller metadata.

Explicit override records use these normative values:

```text
explicit_override           = true
explicit_amount_sol         = submitted operator amount
canonical_amount_sol        = null
raw_adjusted_amount_sol     = null
desired_adjusted_amount_sol = null
adjusted_amount_sol         = explicit_amount_sol
minimum_deploy_sol          = existing configured minimum
minimum_clamped             = false
age_sizing_multiplier       = hypothetical automatic multiplier for audit only
```

The multiplier is never described as applied. Optional hypothetical canonical
diagnostics use separately named non-authoritative fields.

## Configuration Contract

The implementation release must preserve:

```text
screening.minTokenAgeHours = 6
```

The age bands and multipliers are release-policy constants in v2.2.0:

```text
6-<12h first    0.25
6-<12h repeat   1.00
12-<24h first   0.25
12-<24h repeat  0.50
>=24h all       1.00
```

They are not exposed through `update_config`, the LLM, environment variables, or
dashboard controls in this release. This avoids introducing partially validated
arbitrary policy matrices. A future configurable policy requires its own input
schema, validation, persistence, tests, and release decision.

## Failure Semantics

1. Token below six hours remains blocked by an immutable final deploy hard floor,
   regardless of mutable screening settings. Installed screening and GMGN
   minimums remain six hours and runtime updates cannot lower either below the
   final hard floor.
2. Fresh, mint-bound age and a valid exposure ledger produce a deterministic
   multiplier.
3. Missing, stale, malformed, or mint-mismatched age blocks every real deploy,
   including explicit override.
4. Missing, corrupt, unreadable, unwritable, or lock-conflicted ledger blocks
   every real deploy, including explicit override.
5. An ambiguous prior attempt blocks the same wallet/base mint until reconciled.
6. A failed pre-submit attempt does not establish repeat history.
7. A finalized nonzero-liquidity deploy establishes repeat history even if notification or
   later local projection fails.
8. A dry-run never changes exposure history.
9. Policy failure never blocks management, PnL polling, close, claim, swap,
   settlement, or pending-close reconciliation.
10. Logging failure cannot authorize a blocked deploy or erase a reservation.
11. Explicit override still requires valid identity, fresh age, hard minimum age,
    and ledger classification, but preserves its amount under the compatibility
    contract.

## Telemetry Contract

Emit one bounded decision event and lifecycle events:

```text
BASE_MINT_AGE_SIZING_DECISION
BASE_MINT_EXPOSURE_RESERVED
BASE_MINT_EXPOSURE_SUBMITTED
BASE_MINT_EXPOSURE_CONFIRMED
BASE_MINT_EXPOSURE_RECONCILED
BASE_MINT_EXPOSURE_BLOCKED
```

Allowlisted fields:

```text
event
policy_id
attempt_id
caller
active_wallet
pool_address
base_mint
exposure_classification
confirmed_exposure_count_before
token_created_at
token_age_hours
age_source
age_observed_at
authorized_at
age_tier
multiplier
canonical_sizing_status
canonical_amount_sol
raw_adjusted_amount_sol
desired_adjusted_amount_sol
adjusted_amount_sol
minimum_deploy_sol
minimum_clamped
explicit_override
ledger_status
exposure_ledger_revision
block_code
transaction_signatures
authorized_at
```

Wallet, pool, mint, position, and transaction signatures are public identifiers.
Telemetry must not contain private keys, API keys, RPC credentials, Telegram
tokens, raw config objects, candidate holder lists, or unbounded upstream
responses.

## Acceptance Criteria

1. Root, dashboard, and documented release versions are `2.2.0` only during the
   future implementation release, not during PRD drafting.
2. Installed screening and GMGN minimum token age remain exactly six hours.
3. A 5h59m59.999s candidate is blocked.
4. A first exact-base-mint exposure at exactly 6h receives multiplier `0.25`.
5. A repeat exact-base-mint exposure at 6-<12h receives multiplier `1.00`.
6. A first exact-base-mint exposure at 12-<24h receives multiplier `0.25`.
7. A repeat exact-base-mint exposure at 12-<24h receives multiplier `0.50`.
8. Any exposure at exactly 24h or older that remains eligible under existing
   maximum-age and screening rules receives multiplier `1.00`.
9. A new pool for a previously confirmed exact base mint remains repeat.
10. The same pool name or symbol with a different exact base mint remains first.
11. Exposure history is isolated by active wallet.
12. Desired automatic amount equals canonical amount times multiplier, floored
    to two decimals, and the multiplier is applied exactly once.
13. Final automatic amount is
    `min(canonicalAmount, max(minimumDeploySol, desiredAdjustedAmount))`.
14. A `1.40 SOL` canonical first amount at 6-<12h has desired amount `0.35 SOL`
    and final amount `0.50 SOL` under installed `deployAmountSol=0.5`.
15. A `0.80 SOL` final-slot canonical first amount has desired amount `0.20 SOL`
    and final amount `0.50 SOL`.
16. No automatic, fallback, final-slot, or explicit deployment is authorized
    below the existing configured minimum.
17. Existing max amount, reserve, position count, duplicate, blackout, daily-cap,
    and transaction checks still run against the submitted amount.
18. Missing/stale age, mint mismatch, ledger failure, or unresolved ambiguity
    blocks every real deployment, including explicit override, before transaction
    work.
19. Crossing the existing maximum token-age boundary before submission blocks;
    it does not rebuild and submit at multiplier `1.00`.
20. A failed pre-submit deployment remains first on its next attempt.
21. A finalized nonzero-liquidity deployment makes the next same-wallet/same-mint attempt repeat,
    including after restart and through another pool.
22. A dry-run does not create a reservation or confirmed exposure.
23. Concurrent same-mint attempts cannot both receive independent first
    authorization.
24. Concurrent different-mint attempts cannot lose ledger updates.
25. Process interruption after submission leaves a durable reconcilable attempt.
26. Finalized nonzero-liquidity deployment followed by state projection failure still
    records confirmed exposure and reports the projection failure distinctly.
27. Wide-range empty, partial-liquidity, absent, and ambiguous outcomes follow
    their distinct finalized-chain-state contracts.
28. Explicit current-request operator amount remains unchanged by the automatic
    multiplier and is clearly reported as an override.
29. Autonomous and missing-amount manual paths use the same final policy.
30. Existing open positions and historical accounting are not modified.
31. New state, performance, and trade-history records preserve policy evidence;
    legacy rows remain readable with null policy fields.
32. Management, PnL polling, close, claim, swap, and settlement regressions pass.
33. Two processes cannot overrun wallet SOL, reserve, daily cap, or one remaining
    position slot even when they target different mints.
34. No dependency, database, service, deploy queue, or hardcoded analyzed wallet
    is introduced.

## Required Tests

### Pure policy tests

1. Exact boundaries at 6h, 12h, and 24h.
2. First/repeat matrix for every age tier.
3. Base mint, not pool, determines repeat classification.
4. Wallet changes reset exposure classification.
5. Fractional age uses creation and observation instants without integer-floor
   boundary errors.
6. Invalid dates, negative age, future creation timestamp, and non-finite values
   fail closed.
7. Integer-cent/lamport ratio arithmetic is exact and never rounds up.
8. Existing `minimumDeploySol=max(0.1, deployAmountSol)` applies after the desired
   age haircut; no new minimum is introduced.
9. Desired amounts below `0.5 SOL` clamp to installed minimum `0.5 SOL` and emit
   `minimum_clamped=true` without exceeding canonical amount.

### Exposure-ledger tests

10. Empty ledger classifies first.
11. Finalized prior exposure classifies repeat across another pool.
12. Another wallet's finalized exposure does not classify repeat.
13. Failed pre-submit attempt releases without incrementing count.
14. Submitted/ambiguous attempt blocks same-mint retry.
15. Finalized nonzero-liquidity attempt increments exactly once under replay.
16. Dry-run does not write exposure history.
17. Corrupt, truncated, schema-mismatched, or unwritable ledger fails closed.
18. Atomic replacement uses canonical path, restrictive permissions, file and
    parent-directory fsync, and preserves the prior revision on write failure.
19. Same-mint concurrent reservations have one winner and one fail-fast block.
20. Different-mint concurrent reservations preserve both updates.
21. A dead process lock can be recovered while ambiguous attempt state remains
    durably recorded and key-scoped.
22. Restart reconciliation finalizes landed attempts and releases definitively
    absent attempts.

### Age and identity integration tests

23. Fresh pool detail yields raw creation timestamp, age source, observed time,
    and matching base mint.
24. Candidate/advisory mint conflicting with on-chain mint cannot authorize.
25. Age older than 60 seconds is refreshed or blocked.
26. Missing fresh age blocks autonomous deploy.
27. Exact on-chain mint controls ledger key and result metadata.
28. Age is recomputed at final authorization; a repeat crossing 12 hours changes
    from multiplier `1.00` to `0.50` before signing.
29. First exposure crossing 12 hours updates durable age evidence even though its
    multiplier remains `0.25`.
30. First and repeat exposure crossing 24 hours recompute to `1.00`, update the
    reservation, and rebuild while otherwise eligible.
31. Crossing the installed maximum age blocks without submission.
32. Boundary-driven multiplier changes update reservation revision and final
    reserved lamports before signing.

### Sizing integration tests

33. Equal-allocation amount receives one multiplier.
34. Static-fallback amount receives one multiplier.
35. Executor diagnostics cannot cause a second multiplier in DLMM.
36. Final-slot cap is part of canonical amount before multiplication; the numeric
    `0.80 * 0.25 = 0.20 SOL` desired amount clamps to final `0.50 SOL`.
37. Integer cent/lamport and minimum-clamp calculations are exhaustive over
    allowed canonical amounts and all three multipliers.
38. Adjusted amount is rechecked against fresh free SOL plus reserve.
39. Explicit operator amount preserves override semantics and reports automatic
    policy classification without resizing.
40. Trusted explicit amounts below `0.50 SOL` block, exactly `0.50 SOL` may pass,
    amounts above `maxDeployAmount` block, and reserve checks remain mandatory.
41. Explicit records use the specified null/value semantics and never claim the
    hypothetical multiplier was applied.
42. Autonomous, Telegram, TTY, LLM missing-amount, executor-direct, and DLMM-
    direct paths converge on final policy enforcement.

### Deployment lifecycle tests

37. Standard deploy journals its signed signature before send, finalizes, and persists policy
    metadata.
38. Pre-submit transaction-build failure releases reservation as failed.
39. Confirmation timeout remains ambiguous and blocks same-mint retry.
40. Finalized deploy plus `state.json` write failure remains confirmed in the
    exposure ledger.
41. Wide-range Phase 1 success plus Phase 2 failure remains reconcilable.
42. Notifications use actual adjusted amount and exact base mint.
43. Kill-point tests cover after signing, after journal fsync, after RPC send but
    before return, after confirmation, and before finalized exposure persistence.
44. Every retry signature is persisted before send.
45. Finalized success, confirmed-only, finalized failure, and dropped signature
    produce distinct transitions.
46. Empty wide-range position, partial nonzero liquidity, and later chunk failure
    produce the specified distinct outcomes.
47. Migration crash/restart is idempotent before creation, during `seeding`,
    after seed write, and before `complete`.
48. Trusted provenance tests prove model-supplied amounts cannot claim explicit
    override, authenticated current operator amounts can, direct DLMM numeric
    calls cannot bypass, and conflicting aliases fail closed.
49. Two processes targeting different mints with one slot or one amount of SOL
    permit exactly one submission.

### Regression and release tests

50. Existing equal-allocation and static-fallback unit tests retain pre-policy
    arithmetic.
51. Existing duplicate pool/base-mint, max positions, reserve, daily cap, and
    blackout tests pass.
52. Existing management, close, claim, swap, pending accounting, and trade-
    history tests pass.
53. Version assertions require `2.2.0` across current release-identifying root,
    dashboard, runtime metadata, documentation headings, and current-version
    tests only in implementation. Historical changelog entries, policy IDs, and
    historical PRDs retain their versions.
54. `npm test`, focused tests, syntax checks, dashboard tests/typecheck/build when
    version surfaces change, and `git diff --check` pass.

## Expected Implementation Surface

Minimum expected future implementation:

| File | Required change |
|---|---|
| `base-mint-exposures.js` | Add durable wallet/base-mint reservation, confirmation, and reconciliation contract |
| `base-mint-exposures.json` | Runtime ignored ledger created by implementation/runtime, never committed with wallet history |
| `deploy-sizing.js` | Add pure age-policy adjustment around an already valid canonical sizing result |
| `tools/executor.js` | Carry fresh age diagnostics, classify explicit/automatic paths, and return final decision telemetry |
| `tools/dlmm.js` | Bind on-chain mint, enforce final policy once, reserve before mutation, confirm after chain success, and return exact policy metadata |
| `state.js` | Persist first-class base mint and sizing-policy evidence on positions |
| `filter-snapshot.js` | Preserve raw creation timestamp/source where available without fabricating legacy data |
| `lessons.js` | Carry policy evidence into close performance accounting |
| `trade-history.js` | Project policy evidence into immutable trade records and views where appropriate |
| `config.js` | Preserve six-hour installed minimum; expose no mutable arbitrary multiplier matrix |
| `test/test-base-mint-age-sizing.js` | Add pure matrix, amount, age, and identity tests |
| `test/test-base-mint-exposures.js` | Add durability, concurrency, lifecycle, and reconciliation tests |
| root `package.json` and `package-lock.json` | Set current root release to `2.2.0` during implementation |
| dashboard root/client/server packages and dashboard lock | Set current dashboard release surfaces to `2.2.0` |
| runtime metadata and current-version tests | Report/assert `2.2.0`, replacing stale current-release assertions only |
| current docs headings and changelog | Identify `2.2.0`; preserve historical version identities |
| `.gitignore` | Ignore runtime exposure ledger, temporary variants, and lock path |

The final implementation may reduce this surface if it proves an existing module
can satisfy the same contract without coupling exposure history to pruned state
or close-only pool memory. It must not use `pool-memory.json.deploys` as the sole
deploy-time exposure authority.

## Rollout Plan

1. Implement pure age/multiplier calculation and focused tests without changing
   live configuration or process state.
2. Implement ledger durability, reservation, and reconciliation tests with
   temporary files only.
3. Integrate fresh age and exact on-chain mint binding.
4. Integrate automatic sizing and explicit-override reporting.
5. Persist policy evidence through state and close history.
6. Run focused and full release verification.
7. Review the final implementation against every acceptance criterion.
8. Update all release surfaces to `2.2.0`; do not use `2.1.21`.
9. Deploy only with separate operator approval and one approved tmux restart.
10. On first startup, seed only definitive current active-wallet open exposures
    and reconcile any ledger attempts before screening admission.
11. Confirm exactly one LIVE process, active wallet identity, valid ledger
    revision, six-hour minimum age, and no startup reconciliation error.
12. Observe the first first-exposure and repeat-exposure decisions without
    forcing a deployment solely for verification.
13. Compare prospective settled outcomes by age tier and exposure class; do not
    retune multipliers from a handful of trades.

## Rollback Plan

1. Stop Meridian through the approved tmux lifecycle.
2. Restore the pre-v2.2.0 application and configuration revision.
3. Reconcile every v2.2.0 ready/submitted/confirmation-pending/ambiguous attempt
   before starting the older release.
4. Preserve `base-mint-exposures.json` as an audit artifact; the older release
   ignores it.
5. Run the older release in management-only mode with new deployment disabled.
   Old-version deployments would create an exposure-history gap and are outside
   clean rollback authorization.
6. Restart exactly one Meridian agent instance.
7. Verify management, PnL polling, and close behavior; screening may remain read-
   only but deployment remains disabled.
8. Do not resize or reconstruct existing positions.
9. Do not delete trade history, lessons, state, or confirmed exposure evidence
   solely because automatic age sizing was rolled back.

Rollback removes age-aware sizing and new-entry authority. It cannot recreate
profit or loss from positions opened under v2.2.0. Re-enabling old-version
deployment accepts a known history gap and requires a new conservative migration
epoch on later re-upgrade; that is outside this rollback plan.

## Risks And Mitigations

| Risk | Mitigation |
|---|---|
| In-sample policy overfits two young first-exposure crashes | Fixed v1 policy, prospective telemetry, no automatic retuning |
| Pool used as identity and incorrectly resets token risk | Final key is active wallet plus exact on-chain base mint |
| Candidate age belongs to another mint | Bind fresh age source mint to on-chain DLMM mint; fail closed on mismatch |
| Floored candidate age crosses 6/12/24 boundary incorrectly | Preserve raw creation timestamp and compute fractional age at authorization |
| Stale age changes tier | 60-second freshness limit and final revalidation |
| Two processes overrun one slot or wallet SOL | Wallet-wide lease plus reservation-aware final admission |
| Process dies after RPC accepts before send returns | Journal signed signature and blockhash before RPC send |
| Confirmed transaction later drops | Increment exposure only after finalized nonzero-liquidity evidence |
| Finalized chain deploy looks failed after state write error | Confirm exposure ledger before noncritical projection/notification; distinct result |
| Dry-run becomes repeat history | Require explicit real success, position, confirmed signatures, and non-dry-run |
| Multiplier applied twice by executor and DLMM | One final lower-level authority and applied-once invariant |
| Existing minimum weakens a 25% haircut | Clamp to `0.5 SOL`, persist desired/final amount and `minimum_clamped`, and use floor-aware prospective analysis |
| Historical no-floor replay overstates protection | Use the tracked authoritative `$263.44` floor-aware replay and retain explicit simulation caveats |
| Legacy ownerless trades grant another wallet repeat status | Seed only definitive active-wallet open exposures; no guessed backfill |
| LLM amount forges explicit bypass | Trusted out-of-band provenance; argument presence is insufficient |
| Exposure ledger corruption resets all mints to first | Fail closed for every real deploy; never default corrupt ledger to empty |
| New policy blocks entry but accidentally blocks exits | Scope all gates to deploy; add management/close regressions |

## Review Checklist

Before implementation approval, reviewers must confirm:

1. Target release is `2.2.0` from current `2.1.20` under SemVer.
2. The six-hour minimum age remains unchanged.
3. First/repeat identity is wallet plus exact on-chain base mint, not pool.
4. The matrix exactly matches the operator-approved 25/100 and 25/50 policy.
5. Tokens at or above 24 hours receive no first-exposure haircut.
6. Raw token creation time, not only integer age, controls boundaries.
7. Fresh age evidence is bound to the on-chain mint.
8. Canonical sizing remains unchanged before the multiplier.
9. The existing configured `deployAmountSol=0.5 SOL` remains the minimum for
   canonical and final adjusted automatic amounts; no new minimum is introduced.
10. Automatic multiplier is applied exactly once.
11. Explicit override compatibility uses trusted unforgeable operator provenance
    and is visibly reported; amount fields alone cannot bypass policy.
12. Failed/dry-run attempts do not establish repeat history.
13. Ready-to-submit, submitted, confirmation-pending, finalized, or ambiguous
    attempts cannot disappear on restart.
14. Concurrent attempts cannot corrupt or double-authorize first exposure.
15. Legacy ownerless history is not guessed into the new ledger.
16. Existing positions and close authority remain unaffected.
17. Wallet-wide concurrency protects slot, SOL, reserve, and daily-cap authority,
    not only exposure classification.
18. Version files are changed only during implementation, not PRD drafting.

## PRD Review Record

Review completed on 2026-08-08 against the current v2.1.20 implementation,
including `deploy-sizing.js`, `portfolio-report.js`, `filter-snapshot.js`,
`state.js`, `pool-memory.js`, `tools/executor.js`, and `tools/dlmm.js`.

Evidence correction completed on 2026-08-09 with
`tools/base-mint-age-sizing-replay.js` and its tracked fixture manifest. The
review reran the exact 196-position authoritative cohort in stable
`deployed_at`/position order, confirmed 19 minimum clamps, and replaced draft
aggregates derived from rounded `pnl_usd` projections with unrounded
`settled_pnl_usd` authority. In particular, draft `$263.46` is corrected to
exact `263.4437508891649` (display `$263.44`), and the sequential drawdown
evidence is corrected from draft `$72.48` / `$48.77` to exact
`86.7789019152394` / `57.85431207361212`.

The draft was revised in two review passes to close these concrete gaps:

1. **SemVer classification:** the feature adds automatic strategy behavior and
   durable state, so the target is `2.2.0`, not `2.1.21`.
2. **First/repeat coherence:** first exposure remains nonzero at 25%, so later
   under-12-hour trades can prospectively become repeat; no deleted historical
   path is retained as repeat.
3. **Token identity:** base-mint classification is wallet-scoped and anchored to
   on-chain token-X mint; pool changes do not reset token exposure.
4. **Age authority:** current candidate snapshots preserve a floored derived age
   but not always raw creation time. The PRD now requires fresh raw timestamp,
   source, observation time, freshness, and mint binding.
5. **Minimum-amount preservation:** operator review requires the existing
   `deployAmountSol=0.5 SOL` floor to remain authoritative. The PRD now clamps the
   desired haircut upward to that floor, records desired versus final amount, and
   uses a recomputed floor-aware replay rather than the earlier no-floor result.
6. **Double sizing:** executor and DLMM currently resolve sizing independently.
   The PRD requires one final lower-level policy authority and applied-once
   evidence.
7. **Persistence timing:** pool memory is populated at close and state is pruned;
   neither can be the sole durable exposure ledger. A dedicated deploy-time
   reservation and confirmation ledger is required.
8. **Crash/restart ambiguity:** confirmed, submitted, and ambiguous attempts now
   have explicit lifecycle and reconciliation semantics.
9. **Dry-run behavior:** generic success predicates can treat dry-run as success.
   Exposure confirmation now requires real finalized transaction and nonzero-
   liquidity evidence.
10. **Wallet migration:** historical trade records omit immutable owner fields.
    The PRD forbids guessed historical backfill and seeds only definitive current
    active-wallet open exposure.
11. **Explicit amount compatibility:** current operator amounts bypass canonical
    selection while retaining hard guards. The PRD preserves that contract,
    supporting the `2.2.0` compatibility decision.
12. **Partial deployment:** wide-range position creation can partially land. The
    PRD retains reservation through reconciliation instead of releasing it as a
    clean failure.
13. **Wallet-wide concurrency:** mint-local reservations did not protect one
    remaining slot, shared SOL, reserve, or daily cap. A wallet-wide lease and
    reservation-aware final admission are now mandatory.
14. **RPC crash window:** recording signatures after send could lose a landed
    transaction. Every signed signature and blockhash is now journaled and
    fsynced before RPC send.
15. **Override forgery:** amount presence could be produced by an LLM. Explicit
    compatibility now requires trusted out-of-band operator provenance.
16. **Boundary crossing:** 60-second source freshness could retain a 100% repeat
    multiplier after crossing 12 hours. Age, tier, and amount are now recomputed
    at final authorization and the transaction rebuilt when required.
17. **Finality:** merely confirmed transactions cannot permanently grant repeat
    sizing. Exposure count advances only on finalized nonzero liquidity.
18. **Wide-range outcomes:** empty position, partial nonzero liquidity, finalized
    absence, and ambiguity now have distinct semantics.
19. **Migration and rollback:** migration is durable and idempotent; clean
    rollback is management-only so an older release cannot create unjournaled
    exposure history.
20. **Durability mechanics:** canonical path, permissions, unique temp files,
    file/directory fsync, CAS revision, and dead-lock recovery are explicit.
21. **Current version surfaces:** implementation aligns root, dashboard, runtime
    metadata, docs headings, and current-version tests without rewriting
    historical version identities.

Review conclusion after incorporating second-pass corrections: no unresolved
high-severity PRD gap remains. The principal
residual product risk is statistical overfit: the strongest young-first result
comes from eleven trades and two large losses. Implementation must therefore
ship fixed, observable behavior and gather prospective evidence rather than
claiming the replayed exact `+76.34621924266851` (display `+$76.35`) as forecast
profit.

## Definition Of Done

The future v2.2.0 release is complete only when:

1. all acceptance criteria pass;
2. focused, full root, and required dashboard/version tests pass;
3. all version surfaces consistently report `2.2.0`;
4. installed minimum token age remains six hours;
5. exact wallet/base-mint first/repeat policy is enforced on every automatic
   deploy path;
6. one final mint-bound decision applies the multiplier exactly once;
7. exposure reservations and confirmations survive concurrency and restart;
8. submitted/ambiguous attempts reconcile before same-mint retry;
9. dry-run and pre-submit failures do not establish repeat history;
10. explicit override compatibility remains intact and visible;
11. state and immutable close history retain reproducible policy evidence;
12. existing positions and every management/close path remain unchanged; and
13. rollout remains separately approved, observable, and reversible.
