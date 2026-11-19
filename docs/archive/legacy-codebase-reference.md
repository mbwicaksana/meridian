# Archived codebase reference — legacy v2.3.6

> HISTORICAL ONLY. Use [current documentation](../README.md) for setup.
> This describes the former LLM runtime and retired policies, not current authority.

**Project**: Autonomous DLMM Liquidity Provider Agent for Meteora on Solana
**Package**: `dlmm-agent` v`2.3.6`
**Runtime**: Node.js 18+ ESM
**Main entry**: `index.js`
**Primary modes**: cron daemon, Telegram-controlled agent, local REPL, direct CLI
**Code audit**: 4 September 2026, updated for the v2.3.6 worktree

This document describes effective runtime behavior. When historical changelog,
README, comments, and code disagree, current implementation and executable tests
take precedence. Never copy secret values from `.env`, `user-config.json`, or
`gmgn-config.json` into documentation or support output.

---

## 1. What Meridian Is

Meridian is autonomous LP agent for Meteora DLMM pools on Solana.

It does four big jobs:

1. Screen pools from Meteora or GMGN.
2. Deploy LP positions with hard safety checks.
3. Monitor open positions and close/claim/swap when rules fire.
4. Learn from closed positions and feed that back into prompts, weights, and cooldown policy.

Design split is important:

- **LLM decides only where needed**.
- **Hard safety and most closing logic run in deterministic JS**.
- **On-chain actions go through tool dispatcher with preflight guards**.

---

## 2. High-Level Architecture

```text
index.js
  ├─ cron scheduler
  ├─ Telegram command router
  ├─ local REPL / startup flow
  ├─ screening cycle
  ├─ management cycle
  ├─ PnL poller
  └─ opportunity poller

agent.js
  ├─ builds prompt context
  ├─ chooses tool subset by role/intent
  ├─ runs ReAct loop
  ├─ retries / fallback model handling
  └─ executes tool calls sequentially

tools/executor.js
  ├─ maps tool names → implementations
  ├─ pre-execution safety checks
  ├─ config mutation persistence
  ├─ close notification normalization
  └─ post-action hooks (notify, autoswap, log)

tools/dlmm.js
  ├─ Meteora SDK wrapper
  ├─ deploy / claim / close
  ├─ positions / pool search / active bin
  ├─ relay-assisted close path
  └─ performance recording on close

tools/pnl.js
  └─ RPC-native live PnL engine

tools/continuing-deterioration.js
  └─ pure OOR-below observation, watch, recovery, and branch evaluator

tools/risk-calibration-report.js
  └─ deterministic read-only normalized OOR-below analysis and replay

daily-realized-profit-cap.js
  ├─ pure strict Jakarta-day ledger evaluator
  ├─ fresh canonical config/ledger authorization
  ├─ bounded deploy-block result conversion
  └─ transition detection and whitelisted telemetry

logger.js
  ├─ daily agent/action/PnL snapshot logs
  └─ fsynced, replayable continuing-deterioration events

Persistent state
  ├─ state.js
  ├─ lessons.js
  ├─ pool-memory.js
  ├─ decision-log.js
  ├─ signal-weights.js
  ├─ smart-wallets.js
  └─ token and deployer blocklists
```

---

## 3. Runtime Lifecycle

### 3.1 Screening Cycle

Normal path:

1. `index.js:runScreeningCycle()` acquires its busy guard and performs a fresh
   v2.1.4 daily-realized-profit-cap authorization before RPC, discovery,
   enrichment, live-message, or LLM work.
2. Pre-checks:
   - max positions not reached
   - enough SOL for deploy + gas unless `DRY_RUN`
3. `tools/screening.js:getTopCandidates({ limit, consumer, forceFresh })` loads candidates via shared discovery cache.
4. Candidates enriched with:
   - smart-wallet presence
   - token narrative
   - token info
   - pool memory
5. Post-enrichment hard filters run again for launchpad + bot-holder checks.
6. `agent.js:agentLoop(..., "SCREENER")` gets compact candidate blocks.
7. LLM calls `deploy_position` (guarded by `_entryBusy` lock — skip immediately if another deploy-capable path is active).
8. `tools/executor.js` freshly reauthorizes the daily cap, then runs the other
   safety checks. This closes the long screening/LLM window but does not reuse
   the screening result.
9. `tools/dlmm.js:deployPosition()` performs the final fresh authorization at
   the lowest shared deploy boundary before normalization, RPC/SDK work, dry-run
   handling, transaction construction, or submission, then sends the transaction.
10. `state.js:trackPosition()` records position.
11. `decision-log.js` and Telegram notification record result.

### 3.2 Management Cycle

Normal path:

1. `index.js:runManagementCycle()` starts.
2. `tools/dlmm.js:getMyPositions({ force:true })` fetches live positions.
3. If no open positions remain, management immediately triggers screening.
4. `state.js` syncs tracked state with on-chain reality.
5. Position snapshots written into `pool-memory`.
6. For each position:
    - peak confirmation ticks update
    - trailing/SL/OOR/low-yield exit engine runs
    - the v2.1.1 OOR-below guard evaluates reliable production observations
    - stop loss uses the shared v2.1.2 source-aware confirmation contract
    - guard watch/evidence state and shadow events are persisted
    - deterministic close rules run
    - claim rule runs
7. Actions split:
    - `CLOSE` and `CLAIM` execute directly in JS via `executeTool`
    - `INSTRUCTION` positions invoke `agentLoop(..., "MANAGER")`
8. After closes, auto-swap to SOL may run.
9. After management, screening may auto-trigger if slots free.

Management reloads mutable management settings and the guard candidate before
evaluation. A semantic guard revision change clears old guard evidence so a new
configuration cannot inherit observations collected under different rules.

### 3.2.1 Close Execution Details

`close_position` does more than send close tx.

Normal local close path:

1. durably create a canonical `performance_pending` marker before any on-chain
   close submission; marker failure returns a retryable accounting-precondition
   result and submits nothing
2. preflight ownership check
3. optional fee claim first
4. remove liquidity or close empty account
5. verify position disappeared from open positions
6. atomically persist performance and remove the matching pending marker, then
   record the decision log
7. auto-swap base token back to SOL if token value >= `$0.10` and user did not request `skip_swap`

Relay close path follows same high-level outcome contract, but submits relay-built tx bundles first.

Pending-marker lifecycle is intentionally conservative:

- one unresolved marker is allowed per position, identified by both `position`
  and `close_attempt_id`; another attempt receives the existing marker
- a retry that encounters an existing marker is blocked with
  `retry_blocked=true` and `reconciliation_pending=true`; it must reconcile and
  must not resubmit
- a definitive not-submitted failure removes only its matching marker
- an ambiguous submission, unverifiable preflight, suspicious or invalid
  settlement, performance persistence failure, or unresolved `already_closed`
  outcome preserves the marker and therefore blocks all new entries
- successful `recordPerformance()` appends exactly one performance row and
  removes the matching marker in the same serialized ledger mutation; exact
  repeat commits are idempotent, while mismatched attempts are rejected
- markers are never expired by age; definitive reconciliation or approved
  operator action is required
- a complete, fresh, authoritative position scan may synchronize an externally
  or manually closed tracked position only after valid performance already
  exists or a pending marker is durably created; the marker precedes local
  `closed` state
- incomplete, failed, stale, malformed, or ownership-mismatched scans are not
  proof of closure: they neither mark local state closed nor resolve the marker

### 3.3 PnL Poller

Runs every `config.pnl.pollIntervalSec` seconds. Default: `3s`.

Purpose:

- update peak confirmation state between management runs
- detect repeated exit signals with confirm ticks
- directly close position once signal confirmed
- avoid waiting for next 10-minute management window

Important current behavior:

- old stop-loss “fast path during screening” was removed
- poller now uses same normal exit pipeline
- stop loss uses `registerStopLossObservation()` and requires two distinct,
  strictly ordered source observations shared with scheduled management
- non-SL poller exits continue to use `registerExitSignal()` confirmation
- each position tick is written to `logs/snapshots-YYYY-MM-DD.jsonl`
- guard evaluation uses the same shared coordinator as scheduled management
- the continuing-deterioration guard remains telemetry only in current v2.1.15; it never
  authorizes a close

### 3.4 Opportunity Poller

Optional lightweight screener. Default disabled.

Flow:

1. Performs the same fresh daily-cap entry precheck before discovery work.
2. Fetches top candidates only when entry accounting authorizes it.
3. Computes a structured 30-minute opportunity score with explicit
   percentage-point units and one LP activity metric.
4. Treats missing evidence as unavailable rather than score zero, then applies a
   bounded smart-wallet bonus only to available scores.
5. Emits bounded component telemetry. In default `shadow` mode, threshold hits
   are logged but cannot trigger screening.
6. `active` mode requires all unit-qualified targets to be explicit; only then
   may a hit call `runScreeningCycle({ silent:true })`, which checks again.

It **never deploys directly**.

### 3.5 Learning Loop

On successful close:

1. `state.js:recordClose()` marks state.
2. `lessons.js:recordPerformance()` records outcome.
3. `pool-memory.js:recordPoolDeploy()` stores pool history.
4. Every `MIN_EVOLVE_POSITIONS = 20` closes, threshold evolution may run.
5. Every `config.darwin.recalcEvery` closes, signal weights recalc may run.
6. HiveMind performance event may push remotely.

### 3.6 Cron and Startup Behavior

Main repeating jobs:

- management cron: every `config.schedule.managementIntervalMin` minutes
- screening cron: every `config.schedule.screeningIntervalMin` minutes
- health check cron: hourly read-only portfolio summary via `agentLoop` role `HEALTH`
- daily briefing cron: `01:00 UTC`
- briefing watchdog: every 6 hours, sends missed briefing after restart/crash
- smart-wallet refresh cron: every `config.smartWalletRefresh.cronHours` hours
- PnL poller: every `config.pnl.pollIntervalSec` seconds
- opportunity poller: every `config.opportunity.pollIntervalSec` seconds

### Shared Discovery Cache (v2.0.2)

Screening cycle and opportunity poller share one raw discovery cache in `tools/screening.js`:

- **TTL**: `60s` — fresh cache reused by both consumers within this window
- **Stale fallback**: up to `180s` — reused when fresh fetch fails (rate limit / ban)
- **Backoff**: `60s` — activated on `429`, `rate limit`, or `temporarily banned` responses
- **Inflight coalescing**: concurrent consumers join same fetch promise, no duplicate GMGN request
- **Cache layer**: raw discovery result from `discoverGmgnPools()` / `discoverPools()`, not final filtered shortlist
- **Invalidation**: `invalidateDiscoveryCache()` called on deploy success and close success

New params for `getTopCandidates()`:
- `consumer`: label for logging (`"screening"` or `"opportunity"`)
- `forceFresh`: bypass cache (manual/admin paths only; periodic cron and poller must use `false`)

Orchestration locks in `index.js`:
- `_opportunityBusy`: prevents poller self-overlap
- `_entryBusy`: prevents concurrent deploy-capable paths (skip immediately, no wait)

Log outcomes:
- `Discovery cache hit — consumer=X age=Ys`
- `Discovery fresh fetch — consumer=X source=gmgn`
- `Discovery joined inflight fetch — consumer=X`
- `Discovery stale fallback — consumer=X age=Ys`
- `Discovery backoff activated for 60s`

Startup modes:

- TTY mode: shows wallet, open positions, top candidates, then starts cron + polling + REPL
- non-TTY mode: starts cron + Telegram polling immediately, then kicks one screening cycle

---

## 4. Agent Roles

Defined in `agent.js`.

### `SCREENER`

Primary tools:

- `deploy_position`
- `get_active_bin`
- `get_top_candidates`
- `check_smart_wallets_on_pool`
- `get_token_holders`
- `get_token_narrative`
- `get_token_info`
- `search_pools`
- `get_pool_memory`
- `get_wallet_balance`
- `get_my_positions`

Behavior:

- assumes candidate list is already filtered hard in code
- should execute, not overthink
- fallback through ranked candidates when deploy blocked
- capped at 5 deploy attempts per session

### `MANAGER`

Primary tools:

- `close_position`
- `claim_fees`
- `swap_token`
- `get_position_pnl`
- `get_my_positions`
- `get_wallet_balance`
- `set_position_note`

Behavior:

- mostly mechanical now
- only instruction-style decisions need LLM
- close and claim actions often bypass LLM entirely

### `HEALTH`

Read-only role used by the hourly health-check cron.

Available tools:

- `get_position_pnl`
- `get_my_positions`
- `get_wallet_balance`
- `get_performance_history`

`HEALTH` cannot close, claim, swap, deploy, or mutate config. Portfolio health
reporting therefore cannot execute an on-chain action even if the model
misinterprets a drawdown as an instruction to close.

### `GENERAL`

Behavior:

- all-purpose interactive chat/control mode
- tool subset selected by regex intent matching
- sensitive tools like `update_config`, `self_update`, blacklist mutation only available when intent matches

Intent buckets include:

- deploy
- close
- claim
- swap
- config
- balance
- positions
- strategy
- screening
- memory
- smart wallets
- study top LPers
- lessons
- performance
- decision explanation

### 4.1 LLM Provider and Retry Behavior

- Role models come from `managementModel`, `screeningModel`, and `generalModel`.
- Their fallback is `LLM_MODEL`, then `MiMo-V2.5`.
- The OpenAI-compatible endpoint defaults to OpenRouter and can be replaced with
  `LLM_BASE_URL` plus `LLM_API_KEY`.
- Transient provider/network failures receive up to three attempts with backoff.
- The fallback model is `LLM_FALLBACK_MODEL`, or `openrouter/quasar-alpha`.
- Providers that reject the system role or `tool_choice: required` receive a
  compatibility retry.
- Malformed tool JSON is repaired where possible; an irreparable write call is
  skipped rather than guessed.
- Tool calls run sequentially. Deploy is capped at five attempts per agent run;
  deploy, swap, and close also have session-level duplicate controls.

### 4.2 Complete LLM Tool Surface

The current 40 schemas in `tools/definitions.js` all have executor mappings.
Availability still depends on role and GENERAL intent filtering.

| Group | Tools |
|---|---|
| Discovery and research | `discover_pools`, `get_top_candidates`, `get_pool_detail`, `get_active_bin`, `search_pools`, `get_token_info`, `get_token_holders`, `get_token_narrative`, `get_top_lpers`, `study_top_lpers` |
| Position and wallet reads | `get_position_pnl`, `get_my_positions`, `get_wallet_positions`, `get_wallet_balance` |
| On-chain writes | `deploy_position`, `claim_fees`, `close_position`, `swap_token` |
| Config and process | `update_config`, `self_update`, `get_recent_decisions` |
| Smart wallets | `add_smart_wallet`, `remove_smart_wallet`, `list_smart_wallets`, `check_smart_wallets_on_pool` |
| Position and pool memory | `set_position_note`, `get_pool_memory`, `add_pool_note` |
| Lessons and performance | `add_lesson`, `clear_lessons`, `list_lessons`, `pin_lesson`, `unpin_lesson`, `get_performance_history` |
| Blocklists | `add_to_blacklist`, `remove_from_blacklist`, `list_blacklist`, `block_deployer`, `unblock_deployer`, `list_blocked_deployers` |

The formal on-chain write set is deploy, claim, close, and swap. `update_config`
and `self_update` are separately protected. Local mutators rely primarily on
role/intent exposure and their module validation.

Effective-contract caveats:

- `discover_pools` currently takes timeframe/category from runtime config; its
  schema arguments with those names are not consumed by the implementation.
- Autonomous/default `deploy_position` calls omit `amount_y`/`amount_sol`; the
  lowest shared DLMM boundary calculates a fresh canonical amount. A positive
  amount supplied in the current operator request is an explicit override of
  target selection only and remains subject to every deploy safety guard.
- `get_top_lpers` and `study_top_lpers` currently call the same implementation.
- `get_wallet_positions` is GENERAL-only, not available to automated roles.
- `curve` exists in lower-level strategy code, but the LLM deploy schema supports
  only `bid_ask` and `spot`; standard automated deploys are SOL-only bid-ask.

---

## 5. Deterministic Risk and Exit Logic

### 5.1 Hard Deterministic Close Rules

Current logic lives in `index.js` and `state.js`.

Current authority and direction are:

| Rule | Live close authority | Effective condition |
|---|---|---|
| Stop loss | Yes | two distinct ordered source observations at/below the atomic threshold pair, followed by a fresh executor preflight |
| Take profit | Yes | current observation passes v2.1.15 structural, cross-source, freshness, and configured-count confirmation authority, then reaches target |
| Trailing take profit | Yes | only v2.1.15-authorized observations may mutate peak/trailing state; an authorized confirmed drop may close |
| Far above range | Yes | active bin exceeds upper range by `outOfRangeBinsToClose` |
| OOR-above timeout | Yes | position stays above range for `outOfRangeWaitMinutes` |
| OOR-below timeout | No | generic elapsed-time close was removed in v2.1.0 |
| Continuing deterioration below | **No in current v2.1.15** | off/shadow evaluator only; can emit a hypothetical candidate, never a transaction |
| Low yield | Yes | fee yield is below threshold; age handling currently differs between the state and deterministic paths |
| Stagnation (v2.2.7) | Yes | confirmed peak stayed below `stagnationPeakPct` (never armed trailing) for `stagnationMinAgeMinutes`; evaluated last (rule 6); optional `stagnationMaxAgeMinutes` hard ceiling fires without peak data; `close_class: STAGNATION` maps to cooldown `OTHER` |
| Manual/instruction close | Yes | protected close path and on-chain preflight still apply |

Positive exits are intentionally not single-tick instant closes:

- observations require finite value, deposit, and price inputs plus a complete scan
- RPC-derived and Meteora-reported PnL must both be positive and differ by no more
  than `pnlSanityMaxDiffPct`
- v2.1.20 records both operands, their raw percentage-point difference, classifier
  result, Meteora cache fetch time/status/age/TTL, refresh status, and pending peak
  state in each fast-poller `pnl_tick` JSONL snapshot.
- An above-confirmed-peak candidate blocked by unavailable, non-positive, or
  divergent Meteora evidence may request one read-only pool-level refresh. The
  fixed cooldown is 30 seconds and concurrent positions in one pool share the
  same request. Refresh completion only updates cache; it never counts or mutates
  the triggering observation.
- confirmation windows expire after 15 seconds and require coherent distinct
  observations; legacy pre-v2.1.15 peaks have no trailing authority
- SL remains fail-safe with respect to `pnl_pct_suspicious`: that flag alone does
  not suppress a finite SL observation.
- Scheduled management and the fast PnL poller use one per-position confirmer.
  The first qualifying source observation starts pending confirmation. The next
  qualifies only with a different source ID and a strictly later source time.
  Duplicate, equal-time, and older observations neither increment nor clear it.
- A reliable later observation above the threshold clears pending SL evidence.
  Confirmation identity is retained until a later observation or lifecycle reset
  so the final source cannot be counted again by the other caller.
- Before automatic SL transaction submission, executor reloads the complete
  `stopLossPct`/`emergencyPriceDropPct` pair and performs a force-fresh position
  scan. Failed, partial, malformed, stale, or unverifiable scans fail closed.
- A matching open position must have fresh finite PnL still at/below the current
  threshold. A complete authoritative scan with no matching position returns
  `already_closed`; fresh PnL above threshold returns `blocked_recovered`.
- Trigger snapshots and free-text reasons are audit evidence only. They never
  authorize an automatic SL when fresh scan/PnL authority is absent.
- Low-yield age has a known path mismatch: `state.js` treats missing
  `age_minutes` as eligible, while the secondary deterministic rule treats it as
  zero/not old enough. The state evaluator runs first and can close when age is
  unknown; operators must not assume missing age always fails closed.

### 5.2 Trailing Take Profit State

State stored in `state.json` per position.

Fields include:

- `peak_pnl_pct`
- `pending_peak_pnl_pct`
- `pending_peak_confirm_count`
- `peak_authority_version`
- `lifecycle_generation`
- `close_intent_active`
- `pending_direct_tp_confirm_count`
- `pending_trailing_drop_confirm_count`
- `trailing_active`
- `pending_exit_action`
- `pending_stop_loss_count`
- `pending_stop_loss_observation_id`
- `pending_stop_loss_observed_at`
- `confirmed_trailing_exit_reason`

Confirmation mechanisms are deliberately scoped:

1. Peak/trailing/direct-TP authority uses `confirmPeakV215()`,
   `evaluateTrailingExitV215()`, and `evaluateDirectTPV215()`.
2. Fixed SL uses the source-aware `registerStopLossObservation()` contract and
   exactly two observations in v2.1.2.

The old recheck-based helpers (`schedulePeakConfirmation` / `scheduleTrailingDropConfirmation`) were removed in v2.0.0 — they were declared but never called (dead code).

Default confirm ticks come from `config.pnl.confirmTicks`. Default: `2`.

### 5.3 Suspicious PnL Guard

Critical contract from tests and code:

- if deposit history missing, displayed `pnl_usd = 0` and `pnl_pct = 0`
- `pnl_pct_suspicious = true`
- TP and trailing logic suppressed on suspicious tick
- SL fail-safe still allowed at state level

Suspicious causes:

- missing Jupiter price
- missing Meteora deposit cost basis
- in legacy path, big diff between reported and derived PnL

### 5.4 Cooldown Policy

Cooldowns are persisted in `pool-memory.json`.

Classes:

- `LOW_YIELD`
- `OOR`
- `CONTINUING_DETERIORATION_BELOW`
- `OTHER`

Current streak rules:

- 3 consecutive low-yield closes for a base mint → 6-hour token cooldown
- current `pool-memory.js` applies configured repeated OOR count/hours to pool + token
- current `pool-memory.js` applies configured repeated fee-generating deploy count to pool, token, or both
- mixed low-yield and OOR outcomes do not cross-count
- structured `close_class`, `guard_branch`, and `decision_code` take precedence
  over legacy free-text matching
- the continuing-deterioration class preserves attribution, but does not grant
  live guard close authority in current v2.1.15

Known contract split: current `pool-memory.js` actively implements configurable
OOR and repeat-fee cooldowns, but older cooldown tests and operator status text
still describe fixed 3-close/6-hour OOR behavior and repeat-deploy settings as
deprecated/no-op. Until code/tests/status are reconciled, runtime persistence is
the effective behavior and those settings should be changed cautiously.

### 5.5 Continuing-Deterioration Guard (v2.1.1, Preserved Through v2.1.4)

The guard observes positions that move materially below the lower DLMM boundary.
It exists because elapsed OOR time alone does not distinguish temporary downside
movement from continuing collapse.

**Release contract:** valid modes are only `off` and `shadow`. `live` is rejected
by atomic config validation. Independently, `tools/executor.js` compiles
`continuingDeteriorationClose: false` and returns
`blocked_release_shadow_only` for canonical guard-close requests. Stale runtime
state or a future-looking preflight cannot bypass this boundary.

Directional classification:

- `IN_RANGE`: active bin is inside the signed range.
- `OOR_ABOVE`: active bin is above the upper bin.
- `OOR_BELOW`: active bin is below the lower bin.
- `UNKNOWN`: malformed or incomplete signed bin data; guard pauses.

Distance below range uses the exact multiplicative bin relationship:

```text
below_move_pct = 100 * (1 - (1 + bin_step / 10000) ^
                              (active_bin - lower_bin))
```

Watch entry requires all of these on distinct confirmed observations:

- OOR-below and normalized move at/above `farBelowWatchMovePct`;
- token inventory at/above `farBelowMinTokenInventoryPct`;
- finite signed bins, PnL, raw inventory amounts and prices;
- no suspicious PnL, missing price, or missing deposit basis;
- complete scan with no scan error and source observation identity;
- observation no older than `max(15s, 3 * pnlPollIntervalSec)`.

Once watching, duplicate, stale, unchanged, or non-later observations do not add
evidence. An adverse update requires a lower active bin, at least `0.25` point
additional price movement, or at least `1.0` point PnL deterioration. Price
recovery of the configured magnitude must persist for confirmation ticks; when
confirmed it resets the deterioration baseline and pending branch evidence.

Branches:

- **Fast**: within the fast window, both additional price movement and PnL drop
  cross fast thresholds, with enough distinct adverse observations.
- **Sustained**: after the sustained duration, both sustained movement and PnL
  thresholds cross, again with enough distinct adverse observations.
- Branch confirmation is separate from adverse-evidence counting. A branch must
  persist for confirmation observations before a candidate is emitted.

In shadow mode the result is a `SHADOW_CLOSE_CANDIDATE` plus durable telemetry.
It does not enter the mechanical close queue. Ordinary stop loss, TP, trailing,
OOR-above, low-yield, and manual rules remain independent.

v2.1.2 adds a separate read-only analytical policy,
`OOR_BELOW_NORMALIZED_DISTANCE_25_V1`. It classifies accepted snapshots at
unrounded `below_move_pct >= 25` after two distinct observations. Its authority
is explicitly `analysis_only`: it has no runtime config, state, event/action type,
executor handling, or transaction path. Any future live OOR-below policy needs a
separate PRD, implementation review, tests, evidence review, and operator approval.

Default guard configuration:

| Flat `user-config.json` key | Default | Validation |
|---|---:|---|
| `continuingDeteriorationMode` | `off` | `off` or `shadow` only |
| `farBelowWatchMovePct` | `11.5` | `>0`, `<100` |
| `farBelowMeaningfulRecoveryPctPoints` | `4` | `>0`, `<100` |
| `farBelowConfirmTicks` | `2` | integer `>=2` |
| `farBelowFastWindowMinutes` | `5` | `>0`, less than sustained window |
| `farBelowFastAdditionalMovePctPoints` | `8` | `>0`, `<100` |
| `farBelowFastPnlDropPctPoints` | `10` | `>0` |
| `farBelowSustainedWindowMinutes` | `30` | greater than fast window |
| `farBelowSustainedAdditionalMovePctPoints` | `15` | `>0`, `<100` |
| `farBelowSustainedPnlDropPctPoints` | `15` | `>0` |
| `farBelowMinTokenInventoryPct` | `95` | `0..100` |

One invalid field rejects the entire candidate. Startup falls back to compiled
defaults with mode `off`; hot reload preserves the last valid candidate. A stable
semantic revision ties state evidence to exact guard semantics, and revision
changes clear incompatible watches. Guard keys are intentionally absent from the
LLM `update_config` schema and must be maintained by the operator in the file.

### 5.6 Deploy Safety

Before `deploy_position`, executor and the lowest shared DLMM boundary enforce:

- pool exists and fresh thresholds can be fetched
- TVL within configured min/max
- fee/active-TVL within min/max
- volatility usable
- `volatility <= maxVolatility`
- `volatility >= minVolatility` if configured
- `bin_step` in allowed range
- max position count not exceeded
- no duplicate pool
- no duplicate base token exposure
- amount must be positive
- only single-side SOL deploy supported
- enough SOL balance for deploy + gas reserve
- range must respect `MIN_SAFE_BINS_BELOW = 35`
- daily realized-profit authorization remains valid
- complete active-wallet position scan with unique position, pool, and base-mint
  identities before count and duplicate checks
- fresh valid active-wallet SOL balance immediately before each initial or retry
  transaction submission

#### v2.3.4 flexible remaining-slots sizing

Default deploys use authoritative native free SOL and the fresh adjusted active
position count:

```text
deployableFreeSol = max(0, freeSol - gasReserve)
activePositions = definitiveOpenPositions + liveReservedPositionSlots
allocationDivisor = maxPositions - activePositions
canonicalSol = floor(min(deployableFreeSol / allocationDivisor,
                         maxDeployAmount) * 100) / 100
```

With active-tier disabled, max 3 uses divisors `3/2/1` and max 4 uses
`4/3/2/1`; the selected maximum blocks further entry. The divisor is recalculated
for every final authorization. The canonical amount must meet the configured
minimum. Remaining-slots mode bypasses the age-aware amount multiplier. Portfolio
value, token balances, LP value, fees, and PnL do not authorize spendable native
SOL. Existing positions are not topped up, shrunk, closed, or rebalanced.

For each future `first` exact-base-mint exposure, production additionally records
an analysis-only nominal sizing shadow at `25%`, `50%`, and `75%` of canonical
remaining-slots sizing. These values never feed `adjusted_amount_sol`, lamports,
wallet reservations, daily-cap admission, or transaction construction. After an
authoritative close, PnL is linearly scaled for analysis. Run
`npm run report:first-base-mint-shadow-sizing`; fewer than 30 eligible closes is
`insufficient_sample`, while the earliest 50 by deployment time and position form
the locked decision cohort.

The installed v2.3.4 sizing values are:

```text
activePositionTierSizingEnabled = false
maxPositions = 2
maxDeployAmount = 10 SOL
fallbackMaxDeployAmount = 0.7 SOL
gasReserve = 0.1 SOL
deployAmountSol = 0.5 SOL
positionSizePct = 1
```

Production currently selects `maxPositions=2`; max 3 and max 4 remain supported
operator choices after restart. Max 2 uses divisors `2/1`. The separate active-tier mode remains
valid only with `activePositionTierSizingEnabled=true` and `maxPositions=8`.

Incomplete/partial/stale scans, wallet mismatch, missing identity, full slots,
duplicate exposure, canonical amount below minimum, daily-cap rejection, or any
other safety block fail closed. Successful automatic sizing uses
`remaining_slots_allocation` with active count, reserved slots,
divisor, raw amount, and canonical amount telemetry. A shared
`sizing_decision_id` correlates the canonical and final age-policy events. The
final default amount is recalculated at the DLMM boundary, and wallet-scoped
deployment leases serialize deploy attempts.

### 5.7 Daily Realized Profit Cap (v2.1.4)

`daily-realized-profit-cap.js` is the canonical policy module. Its architecture
keeps four concerns separate:

1. `evaluateDailyCapFromData()` is a synchronous deterministic evaluator over a
   complete parsed ledger.
2. `authorizeDailyCap()` asynchronously and freshly reads the canonical config
   and lessons ledger for every authorization. It never authorizes from the
   startup `config` object, a cached ledger, or permissive learning-loader
   fallback.
3. `toDailyCapBlockResult()` converts every non-authorized state to the bounded
   public deploy failure contract.
4. `observeDailyCapTransitions()` and `buildDailyCapTelemetry()` provide
   process-local transition deduplication and whitelisted telemetry without
   influencing authorization.

The immutable installed policy is exactly:

```text
policy_id: DAILY_REALIZED_PROFIT_CAP_USD_1000_ASIA_JAKARTA_V3
timezone:  Asia/Jakarta
cap:       numeric USD 1000 == integer 100000 cents
trigger:   any ordered running-net prefix >= 100000 cents
reset:     next Asia/Jakarta local calendar day
```

This is a sticky realized-profit entry pause, not a rolling 24-hour limit or an
exact portfolio take-profit. Current-day performance rows are sorted by parsed
RFC 3339 `recorded_at`, then original ledger index. Every `pnl_usd` must be an
exact finite safe-integer cent value; sub-cent values are invalid rather than
rounded. The evaluator sums in integer cents, counts each position once, and
tracks both current and peak running net. Thus `+$1001` followed by `-$20` leaves
current net at `$981` but remains paused because an earlier prefix crossed `$1000`.
Overshoot is allowed: `$999 + $4` activates at `$1003`. Open-position estimates,
trigger PnL, and separate fee fields never enter this sum.

The Jakarta day is an IANA-zone half-open local-midnight interval, not host local
time, UTC log date, or `now - 24h`. A day change reconstructs authorization from
the durable ledger; no pause file or midnight timer is required.

Strict fresh behavior is fail closed:

- config is read from `MERIDIAN_USER_CONFIG_PATH` or module-relative
  `user-config.json`; `dailyRealizedProfitCapUsd` must be the numeric value `1000`
- the ledger is read from `MERIDIAN_LESSONS_PATH` or module-relative
  `lessons.json`, independent of process CWD
- missing, unreadable, empty, malformed, or invalid config/ledger data blocks
  entry; numeric strings, booleans, implicit defaults, and stale in-memory values
  do not qualify
- all performance timestamps must be classifiable RFC 3339 instants; malformed
  current-day accounting, duplicate positions, unsafe cents, missing or malformed
  `performance_pending`, or any unresolved pending marker blocks entry
- callers authorize only from `allow_entry === true`; `paused === false` alone
  is never sufficient

The complete evaluation shape contains `policy_id`, `timezone`, `day_key`, UTC
day boundaries, cap USD/cents, current and peak running net USD/cents, `paused`,
`allow_entry`, activation timestamp/position/running net, `record_count`,
`contributing_positions`, `accounting_status`, and `block_code`. A blocked deploy
is deliberately reduced to exactly this public shape:

```text
{ success: false, blocked: true, block_code: <code>, reason: <concise reason> }
```

The only three daily-policy block codes are:

- `daily_realized_profit_cap_reached`
- `daily_profit_accounting_invalid`
- `daily_profit_config_invalid`

Enforcement is layered and entry-only:

- screening checks immediately after its busy guard and before position/wallet
  RPC, live UI, discovery, enrichment, or LLM work
- the opportunity poller checks before candidate discovery, and its triggered
  screening cycle checks independently
- `executeTool("deploy_position", ...)` re-reads and checks before expensive
  protected safety work and records a blocked action as unsuccessful
- exported `deployPosition()` checks again at the lowest shared deploy boundary,
  covering direct module and CLI callers before side effects
- manual prompts, deploy arguments, roles, `force`, and `DRY_RUN` cannot bypass it
- close, claim, swap, PnL, synchronization, reconciliation, learning, and health
  paths continue; the policy is not a generic write-tool gate

`dailyRealizedProfitCapUsd` is absent from mutable runtime configuration surfaces
and is rejected case-insensitively by `update_config`. It is intentionally not a
compiled fallback: production requires the canonical file to contain numeric
`30`, and changing it requires a separately approved offline rollout.

Four telemetry event names are supported:

- `DAILY_PROFIT_CAP_REACHED`: once per observed Jakarta day per process when a
  valid evaluation first observes sticky activation
- `DAILY_PROFIT_ENTRY_BLOCKED`: emitted when cap activation rejects an entry
- `DAILY_PROFIT_ACCOUNTING_BLOCKED`: emitted for config/accounting fail-closed
  entry rejection
- `DAILY_PROFIT_DAY_RESET`: once per newly observed day per process after a prior
  day was evaluated

Telemetry is best effort and cannot change the fixed authorization result. Its
schema is whitelisted and bounded: event, policy/day/timezone, cap/current/peak,
activation timestamp and position (128 characters), resume timestamp, caller
(64 characters), and block code. Control characters are stripped; unknown event
names and invalid values become `null`; full ledger rows, config contents, and
secrets are never included. Entry-block events may repeat per blocked call;
transition deduplication is process-local and resets on restart.

The source-locked complete replay for the reviewed era uses all **183 closes** and
**184 successful non-dry-run deploys** in the frozen manifest. It deterministically
finds **31 deploys after sticky activation**, split **8 / 12 / 11** on Jakarta
days **2026-07-19 / 2026-07-20 / 2026-07-23**. Named controls are `Benny-SOL`,
`Stork-SOL`, and `旺旺-SOL` flagged among catastrophic stop-loss outcomes, while
`nice-SOL` is the negative control and is not flagged. Replay maximum peak is
`$45.54` on 2026-07-20. Equal-time ordering puts closes before deploys, and
canonical repeated replay is byte-stable.

---

## 6. Deploy Range System

Deploys center around active bin from Meteora SDK.

Range intent is classified as:

- `auto`
- `explicit_percent`
- `explicit_bins`

This matters because downside-cap enforcement behaves differently:

- explicit downside over cap gets rejected
- auto-derived range may be clamped down to fit cap
- clamp may not violate minimum safe bins

Single-side SOL rules:

- `amount_x` must be `0`
- use `amount_y` / `amount_sol`
- `bins_above = 0`
- upper bin must end at active bin

For standard screening deploys, the protected executor computes bins from fresh
volatility and fresh pool bin step.

Helper path:

- `tools/bins-helper.js`
- `computeBinsBelow(volatility, binStep, minBinsBelow, maxBinsBelow, minVolatility, maxVolatility)`

Configured floor remains hard-limited by `MIN_SAFE_BINS_BELOW = 35`. Installed
automatic bounds are `35-69`.

```text
normalized_volatility = clamp((volatility - minVolatility) /
                              (maxVolatility - minVolatility), 0, 1)
target_downside_pct = 30 + normalized_volatility * 20
raw_bins_below = ceil(-ln(1 - target_downside_pct / 100) /
                      ln(1 + binStep / 10000))
bins_below = clamp(raw_bins_below, minBinsBelow, maxBinsBelow)
```

The `69`-bin ceiling is best effort: small bin steps can require more bins than
the configured maximum and therefore realize less than the target downside.
Explicit operator bins and percentage ranges are preserved and still pass all
existing safety and final-range guards.
When either volatility bound is disabled, automatic range calculation uses the
release calibration endpoints `1.5` and `10`; screening rejection still follows
the separately configured floor and ceiling.

### Wide Range Deploys

If total bins > 69, deploy uses 2-phase path:

1. create extended empty position
2. add liquidity chunk-by-chunk

State is tracked between phases so partially created wide position is not orphaned.

### Bin-Array Initialization Guard

`tools/dlmm.js` rejects deploy if chosen range would require new Meteora bin-array or bitmap-extension initialization rent.

Reason: avoid accidental non-refundable pool-rent spend.

---

## 7. Data Sources

### Meteora

Used for:

- pool discovery
- pool detail
- portfolio open positions
- pool metadata
- `/positions/:pool/pnl`
- DLMM SDK on-chain state

### Jupiter

Used for:

- token search/info
- token narrative via ChainInsight
- price lookups
- swap execution via Swap API v2

### GMGN

Used when `screening.source = "gmgn"`.

Pipeline stages:

1. rank filter
2. token info filter
3. top holders / traders enrichment + Meteora pool match
4. indicator filter
5. final pool pick

Notable details:

- IPv4 forced for GMGN client
- Stage 2 token info cache: 5 minutes, 200-entry cap
- fee source can be `gmgn` or `jupiter`
- if GMGN fee missing or zero and source is `gmgn`, code falls back to Jupiter (implemented in `index.js` feeSource gate, not `gmgn.js`)
- v2.1.3 requires valid JSON for every successful GMGN response; HTML and
  malformed responses are never exposed or cached as successful data
- every GMGN attempt has a 30-second timeout and transient failures retry within
  `1 + gmgn.maxRetries` attempts
- retryable classes are HTTP `408`, `425`, `429`, `500`, `502`, `503`, `504`,
  malformed/non-JSON `2xx`, network failure, and timeout
- `429` honors a valid `Retry-After`; temporary-ban responses preserve the
  existing 60-second delay; ordinary non-transient `4xx` responses do not retry
- Stage 2/3/5 failures remain isolated per token and expose only safe one-line
  reasons; Stage 1 exhaustion rejects discovery
- GMGN filtered names are bounded to 80 characters and reasons to 240; the
  funnel renderer repeats this normalization as defense in depth

### OKX

Used for:

- risk flags
- advanced token info
- cluster/KOL signals
- ATH distance / price info

If direct auth not configured, server-side Agent Meridian enrichment may be used as fallback.

### Agent Meridian API

Used for:

- HiveMind
- top LPer study
- chart indicators
- OKX enrichment fallback
- open positions relay
- optional relay-assisted execution pieces

Important current truth:

- open positions relay can be enabled
- close relay path exists
- deploy relay path removed in v2.0.0 (was dead code — `shouldUseLpAgentRelayForDeploy()` always returned `false`)

### Solana RPC / Helius

Meridian uses a standard `@solana/web3.js` connection through `RPC_URL` and an
optional `PNL_RPC_URL`. A Helius endpoint can be supplied, but there is no
Helius-specific DAS/enhanced-API client in the current tool modules.

---

## 8. PnL Engine

Main file: `tools/pnl.js`

When `config.pnl.source === "rpc"`, Meridian prefers RPC-native PnL engine.

### Inputs

- on-chain positions from Meteora SDK
- Jupiter prices, never cached
- Meteora deposit history, cached by pool
- tracked local state for age/instruction/name fallbacks

### Outputs

Matches `getMyPositions()` shape:

- `position`
- `pool`
- `pair`
- `base_mint`
- `lower_bin`, `upper_bin`, `active_bin`
- `in_range`
- `unclaimed_fees_usd`
- `total_value_usd`
- `total_value_true_usd`
- `collected_fees_usd`
- `pnl_usd`
- `pnl_true_usd`
- `pnl_pct`
- `pnl_pct_derived`
- `pnl_pct_diff`
- `pnl_pct_suspicious`
- `fee_per_tvl_24h`
- `age_minutes`
- `minutes_out_of_range`
- `instruction`

### Fallback Behavior

If RPC path fails, `dlmm.js:getMyPositions()` falls back to older Meteora/portfolio path.

### Close Accounting and Trigger Evidence

- RPC PnL combines live token/SOL balances, withdrawals, claimable and claimed
  fees, and deposit cost basis.
- Missing deposits force displayed PnL to zero and mark the tick suspicious.
- Fee reconciliation keeps principal withdrawal and fees separate, then applies
  `withdrawal + fees - initial` without double-counting claimed fees.
- A close stores the trigger-time snapshot separately from eventual settled PnL.
  `tick_id`, PnL, fees, branch/classification, and guard identity can therefore
  be correlated even when the closed-position API settles later.

---

## 9. Telegram System

Main file: `telegram.js`

Features:

- long polling
- allowed-user enforcement for groups
- live progress message updates during agent runs
- HTML notifications for deploy/close/claim/swap/OOR
- inline settings menu
- configured chat ID and explicit allowed-user checks; first-chat auto-registration
  is disabled

### Live Message System

`createLiveMessage(title, intro)` gives helpers:

- `toolStart(name)`
- `toolFinish(name, result, success)`
- `note(text)`
- `finalize(text)`
- `fail(error)`

Used by both screening and management cycles and interactive Telegram runs.

### Telegram Commands Routed in `index.js`

- `/help`
- `/status`
- `/wallet`
- `/positions`
- `/pool <n>`
- `/close <n>`
- `/closeall`
- `/set <n> <note>`
- `/config`
- `/settings`
- `/setcfg <key> <value>`
- `/screen`
- `/candidates`
- `/deploy <n>`
- `/briefing`
- `/refreshwallets [n]`
- `/refreshwalletsstatus`
- `/pause`
- `/resume`
- `/hive`
- `/hive pull`
- `/stop`

Notes and untrusted text are sanitized before prompt use.

---

## 10. Learning Systems

### 10.1 Lessons

Main file: `lessons.js`

Stores:

- `lessons[]`
- `performance[]`
- `performance_pending[]` close-accounting markers

Behavior:

- records close performance
- derives auto lessons from good/bad outcomes
- supports manual lessons
- supports role-targeted lessons
- supports pinned lessons
- injects selected lessons into prompt by role
- serializes canonical lessons-ledger mutations across processes and writes them
  durably with unique same-directory temporary files plus atomic rename
- rejects runtime performance deletion through both `clearPerformance()` and
  `clear_lessons mode=performance`; lesson-only and `mode=all` operations preserve
  performance accounting while the v2.1.4 policy is installed

Prompt tiers:

1. pinned
2. role-matched
3. recent
4. shared HiveMind lessons

### 10.2 Threshold Evolution

Current code truth:

- minimum closes: 20
- window: 50 recent trades
- bucket sample minimum: 5
- `minOrganic` evolution active
- `maxVolatility` evolution code exists but disabled in main path
- `minFeeActiveTvlRatio` auto-evolution intentionally locked/manual

### 10.3 Darwinian Signal Weights

Main file: `signal-weights.js`

Signals:

- `organic_score`
- `fee_tvl_ratio`
- `volume`
- `mcap`
- `holder_count`
- `smart_wallets_present`
- `narrative_quality`
- `study_win_rate`
- `hive_consensus`
- `volatility`

Mechanics:

- rolling recent window
- boost top quartile
- decay bottom quartile
- floor and ceiling enforced
- prompt summary injected into screener prompt when Darwin enabled

### 10.4 Signal Tracker

`signal-tracker.js` stages screening-time features in memory before deploy so closed-position learning knows exact input snapshot.

---

## 11. Smart Wallet Systems

### 11.1 Smart Wallet Store

Main file: `smart-wallets.js`

Supports:

- add/remove/list smart wallets
- LP wallet vs holder wallet type
- cached wallet-position fetches
- pool presence check

### 11.2 Smart Wallet Refresh

Main file: `smart-wallet-refresh.js`

Pipeline:

1. fetch top + trending Meteora pools
2. keep SOL pools
3. study top LPers on selected pools sequentially with bounded transient retries
4. retry only first-pass failed pools once, preserving original order
5. aggregate wallet metrics across unique successful pools
6. qualify wallets by performance/hold/range behavior
7. check which wallets are still active
8. replace `smart-wallets.json` with ranked kept set

Selection heuristics require roughly:

- avg profit >= 20%
- wins approx >= 2
- in-range >= 80%
- hold between 1h and 72h
- preferred strategy `bid_ask` or `spot`

Safety:

- lock file `.smart-wallet-refresh.lock`
- stale lock reclaim via PID liveness check
- history persisted to `smart-wallet-refresh-history.json`
- 2500ms pacing between pool-study calls
- one bounded second pass for first-pass failed pools

---

## 12. HiveMind

Main file: `hivemind.js`

Capabilities:

- generate/persist agent ID
- register heartbeat
- pull shared lessons
- pull presets
- push lesson events
- push performance events
- local cache in `hivemind-cache.json`

Behavior:

- background heartbeat every 15 minutes
- auto or manual pull mode
- lesson pull merges cache instead of blindly wiping on bad response
- v2.0.0: merge now dedups by lesson ID (new overwrites existing); empty `[]` response no longer wipes cache

---

## 13. File Inventory

### 13.1 Core Runtime Files

| File | Purpose |
|---|---|
| `index.js` | Main orchestrator: startup, cron, REPL, Telegram, screening, management, PnL/opportunity polling, guard coordination |
| `agent.js` | ReAct LLM loop, role/intent filtering, retries, fallback model, sequential tool calls |
| `config.js` | Runtime config, environment bridge, sizing, partial hot reload, atomic guard validation/revision |
| `state.js` | Position registry, trailing/exit confirmation, OOR/guard state, sync, pruning, briefing date |
| `lessons.js` | Performance history, lessons, current `minOrganic` evolution, guard attribution |
| `daily-realized-profit-cap.js` | Strict $100 Asia/Jakarta sticky entry policy, fresh authorization, block results and bounded telemetry |
| `prompt.js` | Role-specific prompt builder |
| `telegram.js` | Authorized long polling, notifications, live-message UI |
| `hivemind.js` | Shared lessons/performance registration, pull/push, heartbeat and cache |
| `pool-memory.js` | Pool deploy history, live snapshots, cooldowns, guard attribution |
| `smart-wallet-refresh.js` | Locked smart-wallet discovery/refresh pipeline |
| `smart-wallets.js` | Smart-wallet persistence, cached positions, pool checks |
| `signal-weights.js` | Darwinian signal weighting |
| `signal-tracker.js` | Stages candidate signals before deploy |
| `cooldown-policy.js` | Structured close classification and cooldown reason helpers |
| `decision-log.js` | Structured recent decision log |
| `token-blacklist.js` | Permanent token mint blacklist |
| `dev-blocklist.js` | Deployer wallet blocklist |
| `briefing.js` | Daily briefing generator |
| `logger.js` | Agent/action/PnL logs and durable guard-event audit trail |
| `envcrypt.js` | `.env` loading and XOR/Base64 obfuscation helpers |
| `screening-scales.js` | Timeframe-dependent screening helper defaults |
| `cli.js` | Direct command-line interface |
| `setup.js` | Interactive setup wizard |

### 13.2 Tool Modules

| File | Purpose |
|---|---|
| `tools/executor.js` | Tool dispatcher, release/safety guards, config updates, notifications and action hooks |
| `tools/dlmm.js` | Meteora SDK wrapper, deploy/close/claim, positions, accounting and relay helpers |
| `tools/definitions.js` | 40 LLM-visible tool schemas |
| `tools/screening.js` | Discovery cache, Meteora screening/ranking, PVP/OKX/indicator enrichment |
| `tools/gmgn.js` | GMGN screening pipeline and candidate condensation |
| `tools/pnl.js` | RPC-native PnL engine and raw production evidence |
| `tools/continuing-deterioration.js` | Pure v2.1.1 OOR-below evaluator and production observation adapter |
| `tools/observation-identity.js` | Leaf pure helpers for range signature and observation fingerprint |
| `tools/risk-calibration-report.js` | Deterministic read-only forward/historical normalized-distance report |
| `tools/wallet.js` | Wallet balances, Jupiter prices and swap execution |
| `tools/token.js` | Jupiter token info, narrative, holders and audit data |
| `tools/study.js` | Top-LPer study via Agent Meridian |
| `tools/okx.js` | OKX risk, advanced info, clusters and price APIs |
| `tools/chart-indicators.js` | Indicator API integration and preset confirmation |
| `tools/agent-meridian.js` | Shared retrying Agent Meridian HTTP helper |
| `tools/bins-helper.js` | Volatility-based bins helper |

### 13.3 Support Files

| File | Purpose |
|---|---|
| `run-meridian.sh` | Simple nohup runner with PID file |
| `setup-auto-restart.sh` | Cron watchdog installer |
| `scripts/check-hive.js` | HiveMind manual status checker |
| `scripts/check-model.js` | LLM endpoint/model checker |
| `scripts/envrypt.js` | Env encrypt/decrypt CLI |
| `scripts/local-checkpoint.js` | Local git checkpoint helper |
| `scripts/patch-anchor.js` | Postinstall patch for Node 24 ESM compatibility |
| `scripts/clear-cooldowns.cjs` | Hard reset cooldowns in pool memory (uses `__dirname` path since v2.0.0) |
| `utils/number.js` | Tiny safe number helper |
| `utils/atomic-write.js` | Shared atomic JSON write helper (v2.0.0) |

---

## 14. Persistence Files

Main persisted files:

- `user-config.json`
- `gmgn-config.json`
- `state.json`
- `lessons.json`
- `pool-memory.json`
- `token-blacklist.json`
- `dev-blocklist.json`
- `smart-wallets.json`
- `decision-log.json`
- `signal-weights.json`
- `hivemind-cache.json`
- `smart-wallet-refresh-history.json`
- `logs/agent-YYYY-MM-DD.log`
- `logs/actions-YYYY-MM-DD.jsonl`
- `logs/snapshots-YYYY-MM-DD.jsonl`
- `logs/guard-events.jsonl` (or `MERIDIAN_GUARD_EVENT_PATH`)
- `fixtures/daily-realized-profit-cap-v2.1.4.json` (source-locked complete cap replay manifest)
- `fixtures/risk-calibration-2026-07-19_24/` (frozen read-only replay fixture)

Continuing-deterioration state is embedded in each tracked `state.json` position.
The `far_below_*` fields preserve schema/state, episode, range and config identity,
watch entry/baseline/worst values, recovery evidence, adverse counts, last source
observation, pending branch confirmation, and emitted-trigger deduplication.
Mutations use expected-observation identity to reject stale concurrent evidence.
Invalid, wrong-range, or wrong-revision guard state is cleared without deleting
the rest of the position record.

Guard event records include deterministic event ID, caller, source observation
identity/time, episode, range signature, config revision, state before/after,
branch, metrics, and trigger snapshot. They are appended and fsynced before a
successful event write is reported. `lessons.json` and `pool-memory.json` retain
structured close/guard attribution such as `close_class`, `decision_code`, branch,
episode, trigger, and revision when those values exist.

Forward PnL snapshots also carry generic v2.1.2 report fields: `bin_step`,
`range_signature`, `source_observation_id`, `source_observed_at`,
`content_fingerprint`, `scan_id`, `scan_complete`, and `scan_error`. These are
generic observation provenance, not candidate-specific runtime state.

Close action/performance records separate trigger and settlement concepts:
`trigger_pnl_pct`, `trigger_pnl_usd`, `trigger_observation_id`,
`trigger_observed_at`, `settled_pnl_pct`, `settled_pnl_usd`,
`settlement_status`, and `settlement_source`. Closed API data is authoritative;
cached pre-close fallback is provisional.

### Atomic Write Pattern

Most persistent stores use tmp-write + rename. This protects the destination from
partial JSON replacement but does not provide cross-process transaction locking.
`state.js` additionally performs best-effort temp-file fsync; durable guard-event
appends explicitly fsync. The shared `utils/atomic-write.js` helper now fsyncs the
temporary file, renames it atomically, and best-effort fsyncs the directory. Most
other module-specific JSON writers do not fsync.

The v2.1.4 canonical lessons ledger is the scoped exception to that general
cross-process-lock limitation. Every `lessons.js` read-modify-write mutation uses
one bounded filesystem lock beside `MERIDIAN_LESSONS_PATH`, owner PID/time
metadata, conservative dead-owner reclamation, and `finally` release. Under that
lock it re-reads the canonical ledger and uses the shared durable atomic writer,
so concurrent daemon/CLI/worker mutations are serialized. A lock timeout or
write/shape failure rejects the mutation and leaves entry fail closed. This is
not a global process lock, a distributed lock, or a deployment transaction lock;
other stores retain their documented last-writer/lost-update risk.

Covered modules include:

- `state.js`
- `lessons.js`
- `pool-memory.js`
- `hivemind.js`
- `token-blacklist.js`
- `dev-blocklist.js`
- `decision-log.js`
- `signal-weights.js`
- `smart-wallets.js`
- `tools/executor.js` config writes

### 14.1 Runtime Configuration Reference

Configuration is assembled from `user-config.json`, `gmgn-config.json`, and the
environment. `MERIDIAN_USER_CONFIG_PATH` and `MERIDIAN_GMGN_CONFIG_PATH` override
read paths in `config.js`. Existing environment values win over values promoted
from user config. Do not infer software defaults from the current local files.

Core/risk/screening defaults:

| Flat user key | Default | Purpose |
|---|---:|---|
| `dailyRealizedProfitCapUsd` | **required numeric `1000`; no fallback** | Immutable runtime entry cap; exact `100000` cents in `Asia/Jakarta` |
| `maxPositions` | `4` | Concurrent position ceiling; remaining-slots mode accepts 2, 3, or 4 |
| `maxDeployAmount` | `50` | Equal-allocation and explicit per-position ceiling in SOL |
| `fallbackMaxDeployAmount` | effective `maxDeployAmount` | Separate legacy static-fallback ceiling |
| `screeningSource` | `meteora` | `meteora` or `gmgn` |
| `excludeHighSupplyConcentration` | `true` | Discovery concentration exclusion |
| `minFeeActiveTvlRatio` | `0.10` | Minimum fee/active-TVL ratio |
| `maxFeeActiveTvlRatio` | `null` | Optional fee/active-TVL ceiling |
| `minTvl` / `maxTvl` | `10000` / `150000` | TVL band |
| `minVolume` | `500` | Minimum discovery-window volume |
| `minOrganic` / `minQuoteOrganic` | `60` / `60` | Organic score floors |
| `minHolders` | `500` | Holder floor |
| `minMcap` / `maxMcap` | `150000` / `10000000` | Market-cap band |
| `minBinStep` / `maxBinStep` | `80` / `125` | DLMM bin-step band |
| `minVolatility` / `maxVolatility` | `null` / `20` | Optional floor and default ceiling |
| `timeframe` / `category` | `5m` / `trending` | Discovery window/category |
| `minTokenFeesSol` | `30` | Token-fee screening context/gate in applicable paths |
| `avoidPvpSymbols` / `blockPvpSymbols` | `true` / `false` | Contextual or hard PVP symbol policy |
| `maxBundlePct` / `maxBotHoldersPct` / `maxTop10Pct` | `30` / `30` / `60` | Holder-risk thresholds |
| `allowedLaunchpads` / `blockedLaunchpads` | `[]` / `[]` | Launchpad allow/deny lists |
| `minTokenAgeHours` / `maxTokenAgeHours` | `null` / `null` | Optional age bounds |
| `athFilterPct` | `null` | Optional ATH-distance gate |
| `loneCandidateMinDegen` | `65` | Lone-candidate Degen Score floor |

Management, strategy, and scheduling defaults:

| Flat user key | Default | Purpose |
|---|---:|---|
| `minClaimAmount` | `100` | Minimum known claimable USD value before standalone claim |
| `autoSwapAfterClaim` | `false` | Swap claimed base token to SOL |
| `autoSwapRetryAttempts` / `autoSwapRetryDelayMs` | `3` / `3000` | Autoswap retry policy |
| `outOfRangeBinsToClose` / `outOfRangeWaitMinutes` | `10` / `30` | OOR-above distance/time exits |
| `oorCooldownTriggerCount` / `oorCooldownHours` | `3` / `12` | Runtime pool-memory OOR cooldown settings |
| `repeatDeployCooldownEnabled` | `true` | Runtime repeated fee-deploy cooldown toggle |
| `repeatDeployCooldownTriggerCount` / `repeatDeployCooldownHours` | `3` / `12` | Repeat-deploy threshold/duration |
| `repeatDeployCooldownScope` | `token` | `pool`, `token`, or `both` |
| `repeatDeployCooldownMinFeeEarnedPct` | `0` | Qualifying fee-yield floor |
| `minVolumeToRebalance` | `1000` | Rebalance decision context |
| `stopLossPct` / `emergencyPriceDropPct` | product default `-12/-12`; installed `-20/-20` | Atomic equal SL alias pair; operator-controlled |
| `takeProfitPct` | `5` | Take-profit threshold |
| `minFeePerTvl24h` / `minAgeBeforeYieldCheck` | `7` / `45` | Compiled low-yield threshold and age gate; installed production uses `5` / `60` |
| `minSolToOpen` / `deployAmountSol` / `gasReserve` | `0.55` / `0.5` / `0.2` | Funding compatibility threshold, minimum/static floor, and reserve |
| `positionSizePct` | `0.35` | Legacy static-fallback fraction of deployable free SOL |
| `trailingTakeProfit` | `true` | Trailing TP toggle |
| `trailingTriggerPct` / `trailingDropPct` | `3` / `1.5` | Trailing activation/drop |
| `pnlSanityMaxDiffPct` | `5` | Legacy reported/derived sanity tolerance |
| `solMode` | `false` | Report positions/PnL in SOL |
| `strategy` | `bid_ask` | Default deploy strategy |
| `minBinsBelow` / `maxBinsBelow` | `35` / `69` | Effective dynamic range bounds |
| `defaultBinsBelow` | effective max | Fallback width |
| `maxDownsideCoveragePct` | `null` | Optional downside cap |
| `managementIntervalMin` / `screeningIntervalMin` | `10` / `30` | Cron cadence |
| `healthCheckIntervalMin` | `60` | Config field; current cron is hard-coded hourly |

PnL, opportunity, smart-wallet, LLM, and learning defaults:

| Flat user key | Default | Purpose |
|---|---:|---|
| `pnlSource` | `rpc` | Preferred RPC-native or legacy Meteora path |
| `pnlRpcUrl` | `PNL_RPC_URL` then `RPC_URL` | PnL RPC endpoint |
| `pnlPollIntervalSec` / `pnlConfirmTicks` | `3` / `2` | Poll and confirmation cadence |
| `pnlDepositCacheTtlSec` | `300` | Deposit history cache |
| `pnlTpRequiresConfirmedPeak` | `true` | TP peak gate |
| `pnlTpSpikeGuardEnabled` / `pnlMaxPnlJumpPerTickPct` | `true` / `2` | TP spike guard |
| `pnlTpBlockOnSuspicious` | `true` | Suspicious TP block |
| `opportunityEnabled` / `opportunityPollIntervalSec` | `false` / `45` | Lightweight opportunity poller |
| `opportunityLimit` / `opportunityMinScore` | `5` / `65` | Candidate limit/trigger score |
| `opportunityScoreMode` | `shadow` | Revised score logs only; `active` requires all explicit targets |
| `opportunitySmartWalletScoreBonus` | `5` | Separate bonus, capped at score 100 |
| `opportunityTargetVolumeActiveTvlPct` / `opportunityTargetLpCount30m` | `200` / `40` | 30m percentage-point and LP targets |
| `opportunityTargetFeeActiveTvlPct30m` / `opportunityTargetActiveLiquidityUsd` | `0.3` / `20000` | 30m fee percentage and active-liquidity targets |
| `smartWalletRefreshEnabled` / `smartWalletRefreshCronHours` | `true` / `6` | Refresh enable/cadence |
| `smartWalletRefreshMaxPools` / `smartWalletRefreshDelayMs` | `12` / `2500` | Refresh work/rate limits |
| `smartWalletRefreshMinKeep` / `smartWalletRefreshMaxKeep` | `20` / `30` | Ranked retention targets |
| `temperature` / `maxTokens` / `maxSteps` | `0.373` / `4096` / `20` | LLM generation/loop limits |
| `managementModel` / `screeningModel` / `generalModel` | `MiMo-V2.5` fallback | Role models |
| `darwinEnabled` / `darwinWindowDays` / `darwinRecalcEvery` | `true` / `60` / `5` | Signal-weight learning cadence |
| `darwinBoost` / `darwinDecay` | `1.05` / `0.95` | Weight adjustment factors |
| `darwinFloor` / `darwinCeiling` / `darwinMinSamples` | `0.3` / `2.5` / `10` | Weight bounds/sample floor |

Chart indicator keys live under `chartIndicators`: `enabled=false`,
`entryPreset=supertrend_break`, `exitPreset=supertrend_break`, `rsiLength=2`,
`intervals=["5_MINUTE"]`, `candles=298`, `rsiOversold=30`,
`rsiOverbought=80`, and `requireAllIntervals=false`.

GMGN configuration uses `gmgn-config.json` first, then compatible legacy flat
user keys. Runtime keys are: `apiKey`, `baseUrl`, `feeSource`, `interval`,
`orderBy`, `direction`, `limit`, `enrichLimit`, `requestDelayMs`, `maxRetries`,
`holdersLimit`, `klineResolution`, `klineLookbackMinutes`, `filters`, `platforms`,
`minMcap`, `maxMcap`, `minTvl`, `minVolume`, `minHolders`, token-age bounds,
smart/KOL floors, rug/top-10/bundler/rat/fresh/dev/bot/sniper limits, KOL name and
holding lists, `minTotalFeeSol`, `athFilterPct`, and indicator settings/rules.
Authoritative defaults are in `config.js`; example JSON defaults currently differ
for several fields and must not override the code reference mentally.

Installed ignored-configuration snapshot observed 2026-09-02:

| Area | Effective installed value |
|---|---|
| Runtime/source | LIVE, GMGN screening, rank interval `5m` |
| Schedule | management `10m`, screening `5m`, PnL poll `3s`, opportunity disabled |
| Entry filters | TVL `$3k-$150k`, fee/active-TVL `0.4%-5%`, volatility `2-10`, bin step `50-125`, organic `45`, holders `300`, mcap `$200k-$7.5m` |
| GMGN risk | bot/degen `70%`, top-10 `60%`, bundler `40%`, rat trader `20%`, fresh wallets `30%`, dev team `5%`; sniper count `20` in shadow mode |
| Sizing | two slots with divisors `2/1`, `10 SOL` ceiling, `0.7 SOL` legacy fallback ceiling, `0.1 SOL` reserve, `0.5 SOL` minimum |
| Exits | SL `-20%`, direct TP `100%`, trailing trigger `1%` with effective drops `0.5/2/2.5 pp` and ratchet, low yield `5%` after `60m` |
| Claims/guards | claim at `$100`; continuing deterioration shadow-only; OOR-above distance/time `25 bins/90m` |

These values come from local Git-ignored operator configuration and may change.
They are not compiled defaults and must never be copied together with credentials.

Reload boundaries:

- `dailyRealizedProfitCapUsd` is not hot-reloaded into a mutable config object.
  Every entry authorization freshly reads the canonical file and accepts only
  numeric `1000`; runtime mutation is rejected.
- Management settings reload at management, PnL polling, agent, and protected
  executor paths.
- The SL pair is validated atomically. Missing, malformed, non-finite, or unequal
  reload candidates preserve the last valid threshold and are never partially
  applied. Generic LLM/Telegram config mutation has no stop-loss authority.
- Guard settings atomically reload at production guard paths.
- Screening/PnL/opportunity settings in `reloadScreeningThresholds()` reload after
  threshold evolution or explicit in-process update, not from a file watcher.
- Interval changes made through `update_config` restart relevant cron jobs.
- Guard keys are not LLM mutable.

Most non-guard runtime config has limited startup validation. Setup validation and
executor mutation validation are not a universal schema. Keys present only in an
example or old local JSON are not necessarily active; verify a consumer in
`config.js` and downstream code. Notable current inert/stale examples include the
emergency-drawdown, late-trade, and copy-trading groups in the example, plus some
legacy OKX/LPAgent relay keys in local configurations.

---

## 15. Environment Variables

The table includes the shipped `.env.example` contract plus explicitly identified
advanced code-supported overrides.

| Variable | Purpose |
|---|---|
| `WALLET_PRIVATE_KEY` | Solana wallet private key |
| `RPC_URL` | Main Solana RPC |
| `RPC_URL_FALLBACK` | Optional fallback RPC |
| `PNL_RPC_URL` | Advanced optional RPC override for PnL engine |
| `OPENROUTER_API_KEY` | OpenRouter key |
| `LLM_API_KEY` | Custom OpenAI-compatible key |
| `LLM_BASE_URL` | Custom OpenAI-compatible base URL |
| `LLM_MODEL` | Default model fallback |
| `LLM_FALLBACK_MODEL` | Secondary model |
| `LLM_TOOL_FALLBACK_MODEL` | Tool-capable fallback model |
| `LLM_FALLBACK_BASE_URL` | Secondary provider base URL |
| `LLM_FALLBACK_API_KEY` | Secondary provider key |
| `DRY_RUN` | Skip on-chain txs when `"true"` |
| `TELEGRAM_BOT_TOKEN` | Telegram bot |
| `TELEGRAM_CHAT_ID` | Target Telegram chat |
| `TELEGRAM_ALLOWED_USER_IDS` | Allowed user IDs for group control |
| `GMGN_API_KEY` | Advanced GMGN screening override; the shipped example uses protected `gmgn-config.json.apiKey` |
| `JUPITER_API_KEY` | Advanced Jupiter price/swap auth override |
| `JUPITER_REFERRAL_ACCOUNT` | Optional referral account |
| `JUPITER_REFERRAL_FEE_BPS` | Referral bps |
| `HIVEMIND_API_KEY` | HiveMind auth |
| `PUBLIC_API_KEY` | Agent Meridian public API |
| `AGENT_MERIDIAN_API_URL` | Agent Meridian base URL |
| `OKX_API_KEY` / `OKX_SECRET_KEY` / `OKX_PASSPHRASE` | Optional OKX auth |
| `LPAGENT_API_KEY` | Optional LPAgent open positions |
| `ALLOW_SELF_UPDATE` | Enables `self_update` tool |
| `LOG_LEVEL` | Logger level |
| `MERIDIAN_USER_CONFIG_PATH` | Custom user config path |
| `MERIDIAN_GMGN_CONFIG_PATH` | Custom GMGN config path |
| `MERIDIAN_STATE_PATH` | Custom state path |
| `MERIDIAN_LESSONS_PATH` | Canonical lessons/performance/pending-accounting ledger path; module-relative `lessons.json` otherwise |
| `MERIDIAN_GUARD_EVENT_PATH` | Custom durable guard-event JSONL path |
| `ENVRYPT_KEY` / `ENVCRYPT_KEY` | `.env` encryption/decryption key |

Additional code-supported overrides include `PNL_RPC_URL`, `GMGN_API_KEY`,
`JUPITER_API_KEY`, HiveMind/Agent Meridian variables, config/state path overrides,
and OKX alias variables. Treat
wallet keys, bot tokens, API keys, and credential-bearing RPC URLs as secrets.
`envcrypt.js` uses XOR-plus-Base64 obfuscation; it must not be described as a
modern encrypted secret vault.

---

## 16. CLI Surface

`cli.js` exposes:

- `meridian balance`
- `meridian positions`
- `meridian pnl <position>`
- `meridian candidates [--limit N]`
- `meridian deploy --pool ... --amount ...`
- `meridian claim --position ...`
- `meridian close --position ... [--skip-swap]`
- `meridian swap --from ... --to ... --amount ...`
- `meridian screen`
- `meridian manage`
- `meridian refresh-smart-wallets [--max-pools N]`
- `meridian refresh-smart-wallets-status`
- `meridian config get`
- `meridian config set <key> <value>`
- `meridian start`

CLI also writes `~/.meridian/SKILL.md` and supports `--dry-run`.

---

## 17. Test Suite Coverage

Test tree is large and focused on contracts/regressions, not just smoke.

Major covered areas:

- agent tool filtering and retries
- deterministic management actions
- confirm ticks and exit signal confirmation
- PnL suspicious/deposits-missing guard
- direct poller close behavior
- fast-path stop-loss removal regression
- close notification normalization
- deploy guards and range intent/cap behavior
- cooldown class, streak, persistence, and messaging
- state atomic writes and sync behavior
- lessons atomic writes and evolution behavior
- degen score and lone-candidate deploy path
- opportunity poller triggers
- smart-wallet refresh stale-lock recovery
- HiveMind pull/merge behavior
- continuing-deterioration pure evaluator and branch thresholds
- production observation adaptation and freshness/reliability contract
- v2.1.1 state schema, stale-observation protection, and branch confirmation
- scheduled-management and fast-poller guard orchestration parity
- shadow-only release block and close remediation
- guard event/trigger snapshot attribution and cooldown precedence
- atomic stop-loss pair validation and rejected-reload preservation
- shared cross-caller source-aware stop-loss confirmation and deduplication
- automatic SL complete/fresh scan preflight and trigger/settlement distinction
- deterministic forward/historical risk report and frozen 7/7 replay
- v2.1.4 strict cap math, timezone boundaries, sticky activation, malformed
  config/ledger fail-closed behavior, and bounded result/telemetry contracts
- pending-marker identity, idempotent performance commit, no-resubmit retry,
  performance-deletion rejection, and concurrent cross-process writer locking
- complete authoritative external/manual-close synchronization and incomplete
  scan non-closure behavior
- layered screening, opportunity, executor, direct low-level deploy enforcement,
  including a ledger change between the early and executor checks
- source-locked v2.1.4 complete replay of 183 closes and 184 deploys
- v2.1.15 structural/cross-source/freshness authority, HORSE-SOL spike replay,
  legacy-peak migration, and positive close-intent serialization
- GMGN per-attempt timestamp renewal, timestamp-expired retry, serial Stage 3,
  and global rate-limit abort behavior
- wallet-balance errors blocked before insufficient-SOL classification

`npm test` runs syntax checks plus every file explicitly chained by `test:unit`
in `package.json`. The current v2.2.3 chain includes
`test-daily-realized-profit-cap.js`, `test-lessons-pending-accounting.js`,
`test-external-close-sync.js`, `test-daily-profit-transition-telemetry.js`, and
`test-v214-enforcement-gaps.js`, `test-gmgn-upstream-hardening.js`, and
`test-v215-positive-exit-valuation-integrity.js`, in addition to preserved
earlier regression suites. `test-daily-realized-profit-cap-replay.js` is a
separate source-locked replay and is not currently chained by the default
`npm test`; run it explicitly when validating fixture provenance and the 31-block
counterfactual.

Live-ish helpers:

- `test-screening.js`
- `test/test-screening.js`
- optional live `test/test-agent.js`

---

## 18. Current Important Behaviors and Caveats

1. `MANAGER` is no longer fully LLM-driven. Many actions execute directly in JS.
2. TP and trailing use v2.1.15 structural, cross-source, freshness, coherence,
   and confirmation authority; stop loss remains independent.
3. `DRY_RUN=true` guards all destructive on-chain operations.
4. Deploy relay path removed in v2.0.0 (was dead code); close relay path still available.
5. Pool memory cooldown system is now class-aware and reason-preserving.
6. PnL engine intentionally zeroes PnL when deposits missing to avoid garbage display.
7. Screening handles token timestamps in both seconds and milliseconds.
8. Smart-wallet refresh can reclaim stale lock files from dead processes.
9. `self_update` is blocked unless `ALLOW_SELF_UPDATE=true` and local TTY.
10. Tests lock many of these behaviors, so doc changes should follow code, not old assumptions.
11. v2.0.0: health cron uses `_healthBusy` flag (does not block management cron or PnL poller). Re-track of open position resets peak/trailing/exit state. TP rule reads `pnl_pct_suspicious` field from PnL engine (not local heuristic). `save()` in state stores now throws on write failure instead of swallowing.
12. v2.0.2: screening and opportunity poller share one raw discovery cache (`60s` TTL, `180s` stale fallback, `60s` backoff). `_opportunityBusy` prevents poller self-overlap. `_entryBusy` prevents concurrent deploy-capable paths (skip immediately). `bins_below` interpolates over effective configured bounds, with a hard floor of 35.
13. v2.0.3: post-claim cooldown (`15s`) prevents false SL from stale PnL after fee claim. PnL poller skips exit checks during cooldown. State lives in `state.js`. All `claim_fees` success paths trigger cooldown via `executor.js` callback.
14. v2.0.4/v2.0.9: fee reconciliation di close path. API Meteora `pnl?status=closed` dapat tidak include fee yang diklaim di `claim_txs`. `finalValueUsd` tetap principal withdrawal dan fee disimpan terpisah; PnL mengikuti invariant `withdrawal + fees - initial`. Trigger fee fallback berlaku di local close, relay zap-out, dan fallback cache tanpa double-count.
15. v2.0.5: post-claim cooldown diperpanjang dari 15s ke 30s. Trailing TP grace period 15s setelah cooldown expire. Selama cooldown, semua exit check skip (SL/TP/trailing/OOR). Selama grace, hanya trailing TP skip — SL/TP/OOR jalan normal. `recordClaim` di-fix untuk pass `claimedAmountUsd` agar `total_fees_claimed_usd` akurat.
16. v2.0.7: screening rejection reasons sekarang menampilkan nilai aktual, operator (`< min` / `> max`), dan batas config untuk semua filter numerik S1-S8. Format: `dev team 8.09% > max 5%`. Boolean reasons tetap concise. Dormant filters tidak diaktifkan.
17. v2.0.8: management config di-hot-reload sebelum management cycle, PnL poller, agent prompt, dan protected tool. Stop-loss close divalidasi ulang terhadap threshold terbaru tepat sebelum transaksi. Health check memakai role read-only `HEALTH`, sehingga tidak dapat close/claim/swap/deploy atau mengubah config.
18. v2.0.9: unknown GMGN token age fail-closed dan sniper top-holder risk menjadi hard Stage 3 gate. Fast PnL poller menulis structured per-position tick ke `logs/snapshots-YYYY-MM-DD.jsonl`, dengan `tick_id` yang ikut ke close trigger. Close fee fallback dikoreksi agar fee hanya dihitung satu kali.
19. v2.1.0: generic OOR timeout now applies above range only. OOR-below is evaluated directionally with normalized price movement, inventory, recovery, and fast/sustained evidence.
20. v2.1.1: the continuing-deterioration system is release-blocked to `off`/`shadow`. It may persist watches and emit replayable would-trigger events, but cannot submit a close transaction.
21. v2.1.2: production fixed SL is an atomic `-30/-30` pair. Both automatic callers require the same two distinct source observations, and executor requires fresh authoritative scan/PnL before close.
22. v2.1.2: normalized OOR-below `25%` remains read-only analysis. The frozen 19-24 July fixture contains 100,505 observations across 27 positions and reproduces 7/7 catastrophe confirmations with 0/17 settled winners.
23. v2.1.3: successful GMGN responses require valid JSON, transient failures use bounded retries/timeouts, and unsafe upstream bodies/reasons are bounded before logging or prompt use.
24. v2.1.4: the exact numeric `$30` Asia/Jakarta sticky realized-profit policy is fail closed and blocks only new entries. Production rollout completed on 2026-07-26 with a graceful stop, offline ledger/config migration, one restart, and post-restart strict authorization. Runtime identifiers such as a PID are point-in-time rollout evidence, not timeless documentation and are intentionally omitted here.
25. v2.1.4: durable pending close-accounting evidence is required before submission. Existing unresolved markers cause reconciliation without resubmission; definitive not-submitted failures may clear the matching marker, while ambiguous, unverifiable, or incomplete outcomes preserve it and block entry.
26. Direct Telegram `/close` and `/closeall` call the DLMM close function rather than the executor wrapper; their notification/autoswap/audit behavior therefore differs from executor-driven closes, but the low-level pending-accounting precondition still applies.
27. Some stores and logs are `process.cwd()` relative. Run daemon and write-producing CLI commands from the project directory to avoid split persistence. The v2.1.4 lessons ledger is not in this category: it uses `MERIDIAN_LESSONS_PATH` or a module-relative canonical path.
28. JSON temp-and-rename alone is not generally a cross-process lock, so multiple daemon/CLI writers can still lose updates in other stores. The canonical v2.1.4 lessons ledger is the scoped exception: its mutations are cross-process serialized under a bounded filesystem lock.
29. Screening thresholds have partial hot reload. Management and guard settings reload in active paths; ordinary direct edits to all screening fields may require restart unless an in-process update/evolution reloads them. The daily-cap key is different: it is freshly read for each authorization and immutable through runtime config tools.
30. Residual Solana race: a close can become durably recorded immediately after the final side-effect-free deploy authorization but before deploy submission. Fresh layered checks minimize this window, but there is no strict transaction spanning `lessons.json` and Solana and no claim of perfect cross-process deploy serialization.
31. v2.1.8 position reconciliation is wallet-aware: foreign-wallet and missing
    ownerless positions are not guessed closed; legacy ownerless records are
    adopted only when observed in the active-wallet scan.
32. v2.1.9 sends the separate Daily Wallet Report at `23:55 Asia/Jakarta`, using
    free wallet assets plus LP balances and unclaimed fees exactly once. A report
    snapshot is persisted only after Telegram confirms delivery.
33. v2.3.4 remaining-slots sizing divides authoritative free SOL minus reserve by
    exact remaining slots. Max 3 uses `3/2/1`; max 4 uses `4/3/2/1` and remains
    installed with a `10 SOL` cap and `0.1 SOL` reserve. The
    DLMM boundary recalculates default sizing and revalidates the active wallet
    before every initial/retried transaction send.
34. v2.1.15 quarantines stale, suspicious, missing, non-positive, incomparable,
    or divergent positive PnL evidence before executable peak mutation, trailing
    activation/drop confirmation, or direct TP. Legacy peaks are unverified.
35. GMGN creates a fresh timestamp after pacing for every attempt, retries only
    explicit timestamp-expired 401s, serializes Stage 3 holders then traders, and
    escalates rate-limit/temporary-ban conditions to shared discovery backoff.
36. Wallet-balance/RPC errors block screening as unavailable; they are never
    reported as an authoritative `0.000 SOL` balance.
37. v2.2.0 applies base-mint age-aware sizing with explicit provenance, maintains
    a wallet-scoped exposure ledger, and preserves duplicate-exposure protection
    across ambiguous transaction finality until authoritative reconciliation.

---

## 20. Operational Commands

Common local commands:

```bash
npm start
npm run dev
npm run test:syntax
npm run test:unit
npm run report:risk-calibration
node test/test-daily-realized-profit-cap-replay.js
npm run test:smoke
node test/test-state-atomic.js
node test-screening.js
```

Runner helpers:

```bash
./run-meridian.sh start
./run-meridian.sh status
./setup-auto-restart.sh
```

---

## 21. Updating Code Safely

When adding tool:

1. Add schema in `tools/definitions.js`.
2. Add implementation into `toolMap` in `tools/executor.js`.
3. Add to role tool set in `agent.js` if role-restricted.
4. If mutating/protected, ensure safety checks cover it.

When adding config key:

1. Add default path in `config.js`.
2. Add mapping in `tools/executor.js` `CONFIG_MAP`.
3. Add numeric/boolean validation membership if needed.
4. Add hot-reload path in `reloadScreeningThresholds()` if runtime-reloaded.

Guard keys are an exception: keep them outside LLM `update_config` unless a future
release explicitly changes the safety contract. Update atomic validation,
semantic revisioning, state reset behavior, release capability, tests, and both
operator documents together.

---

## 22. Bottom Line

Meridian current architecture is hybrid system:

- deterministic JS for safety and most exits
- LLM for ranked candidate selection and natural-language instructions
- strong persistent memory around positions, pools, lessons, decisions, and smart wallets
- multiple upstream data sources with fallbacks
- broad regression suite covering trading-critical edge cases

If code and this doc disagree, trust code in these files first:

1. `index.js`
2. `daily-realized-profit-cap.js`
3. `positive-exit-authority.js`
4. `tools/executor.js`
5. `tools/dlmm.js`
6. `lessons.js`
7. `state.js`
8. `config.js`
9. `agent.js`
10. `tools/pnl.js`
11. `tools/gmgn.js`
12. `tools/continuing-deterioration.js`
13. `package.json` and the executable tests under `test/`

*Documentation refreshed and cross-checked against v2.3.6 source, installed
configuration, executable tests, and read-only runtime observations through
2026-09-02.*
