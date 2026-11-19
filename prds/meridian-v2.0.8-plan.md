# Meridian v2.0.8 Debugging Plan

## Title

Hot-reload management config and prevent stale stop-loss decisions from
executing on-chain.

## Status

Implemented and verified after incident debugging.

## Version

`v2.0.8`

This is a backward-compatible patch release. It does not change the configured
stop-loss value or strategy semantics. It ensures the latest operator config is
used and verified at the transaction boundary.

## Incident Summary

On 2026-07-17, Flea-SOL position
`FLYADW8iKs8wfNdNNafHaYud6FjMTxSzwgE3pTG76oci` was closed with this reason:

```text
Stop loss: triggered at -13.28%, threshold -12% (user-locked).
Position OOR, token dumped below range.
```

The operator had already changed both `stopLossPct` and the legacy
`emergencyPriceDropPct` in `user-config.json` to `-50` before the close began.
The position was opened before the change and was expected to use the latest
runtime threshold, not a deploy-time snapshot.

Settled outcome:

```text
PnL: -$6.79 (-10.12%)
Fees earned: $4.87
Hold time: 361 minutes
```

At `-13.28%`, the position was above the current `-50%` stop-loss threshold and
must not have been closed for stop loss.

## Debugging Timeline

All timestamps below are UTC.

1. `2026-07-17 09:01:27` - Flea-SOL deployed with 0.9 SOL.
2. Approximately `14:53` - `user-config.json` persisted
   `stopLossPct: -50` and `emergencyPriceDropPct: -50`.
3. `15:00:00.458` - deterministic management cycle started.
4. `15:00:00.462` - hourly health check started concurrently.
5. `15:00:01.934` - management cycle evaluated every position as `STAY` and
   skipped the LLM.
6. `15:02:01.520` - health-check agent fetched Flea PnL at `-13.28%`.
7. `15:02:50.270` - health-check agent called `close_position` using threshold
   `-12%` from stale in-memory config.
8. `15:03:04.016` - close API settled at `-10.12%`.

The close action in `logs/actions-2026-07-17.jsonl` did not contain a
`trigger_snapshot`. Deterministic management and PnL poller closes include that
snapshot. This established that the close came from an LLM tool call rather
than the deterministic stop-loss path.

## Root Cause

Two independent defects combined to produce the incident.

### RC1. Management config remained stale in memory

`config.js` reads `user-config.json` during module initialization. The existing
`reloadScreeningThresholds()` function hot-reloaded screening, GMGN, PnL, and a
small subset of settings, but did not reload `stopLossPct` or most management
settings.

Editing `user-config.json` therefore changed persisted configuration without
changing the values used by the running Node.js process. A restart would load
the new value, but runtime changes were not guaranteed to take effect before
the next decision.

### RC2. Health check had transaction tools

The hourly health check was invoked with role `MANAGER`. `MANAGER_TOOLS`
includes:

```text
close_position
claim_fees
swap_token
```

The health-check goal only requested a portfolio summary and recommendations,
but the model still had authority to execute a close. It interpreted the
drawdown as a stop-loss event and called `close_position` with the stale
threshold from its prompt.

### Missing final safety boundary

`close_position` was a protected tool, but its safety switch previously had no
stop-loss validation. Once an LLM supplied a stop-loss reason, executor passed
the call directly to the on-chain close implementation. The current config and
live PnL were not rechecked immediately before transaction execution.

## Problem Statement

Persisted management config changes can diverge from the running process. A
stale or concurrently running LLM session can then execute a stop-loss close
that no longer satisfies the operator's current threshold. Reporting-only jobs
also have unnecessary write authority.

The system needs both current configuration propagation and transaction-level
validation. Prompt freshness alone is insufficient because config may change
after a prompt is built, and an LLM may emit an incorrect threshold in its
reason.

## Goals

1. Apply manual management config changes to existing open positions without
   requiring a process restart.
2. Reload management config before every path that makes or executes a position
   management decision.
3. Revalidate stop-loss closes at the final executor boundary.
4. Block a stop-loss close when current PnL is above current `stopLossPct`.
5. Fail closed when a stop-loss request cannot establish valid PnL or threshold.
6. Make the hourly health check strictly read-only.
7. Preserve manual and non-stop-loss close behavior.

## Non-Goals

1. Changing `stopLossPct` from `-50` to another value.
2. Snapshotting risk thresholds per position at deploy time.
3. Changing PnL formulas or stop-loss comparison semantics.
4. Removing `close_position` from the real `MANAGER` role.
5. Preventing explicit manual closes.
6. Changing take-profit, trailing TP, OOR, or low-yield thresholds.
7. Adding a filesystem watcher or external configuration service.

## Product Requirements

### R1. Reload management config from disk

`config.js` must export `reloadManagementConfig()`.

The function reads the configured `MERIDIAN_USER_CONFIG_PATH` or default
`user-config.json` and updates the existing `config.management` object in
place. Updating in place preserves references already imported by other
modules.

Supported values include:

```text
minClaimAmount
autoSwapAfterClaim
autoSwapRetryAttempts
autoSwapRetryDelayMs
outOfRangeBinsToClose
outOfRangeWaitMinutes
oorCooldownTriggerCount
oorCooldownHours
repeatDeployCooldownEnabled
repeatDeployCooldownTriggerCount
repeatDeployCooldownHours
repeatDeployCooldownScope
repeatDeployCooldownMinFeeEarnedPct
minVolumeToRebalance
stopLossPct
takeProfitPct
minFeePerTvl24h
minAgeBeforeYieldCheck
minSolToOpen
deployAmountSol
gasReserve
positionSizePct
trailingTakeProfit
trailingTriggerPct
trailingDropPct
pnlSanityMaxDiffPct
solMode
```

Legacy aliases remain supported:

```text
emergencyPriceDropPct -> stopLossPct
repeatDeployCooldownMinFeeYieldPct -> repeatDeployCooldownMinFeeEarnedPct
```

Missing keys preserve the current in-memory value. Invalid or temporarily
unreadable JSON preserves the last valid config rather than replacing it with
defaults.

### R2. Reload before decisions and execution

`reloadManagementConfig()` must run before:

1. `runManagementCycle()` evaluates exits and claims.
2. The fast PnL poller evaluates exits.
3. `agentLoop()` builds a role prompt containing management config.
4. Any protected tool runs its pre-execution safety checks.

This covers deterministic, LLM, and transaction-boundary paths.

### R3. Stop-loss close preflight

When `close_position` has a reason matching `stop loss`, `stop_loss`, or
`stop-loss`, executor must reload config and identify the best available PnL in
this precedence order:

1. Fresh matching position from `getMyPositions({ force: true })`.
2. `trigger_snapshot.trigger_pnl_pct`.
3. Numeric value following `triggered at` or `PnL` in the supplied reason.

The close passes only when:

```text
pnl_pct <= config.management.stopLossPct
```

Example rejection:

```text
Stop-loss close rejected: live PnL -13.28% is above current threshold -50%.
```

### R4. Fail closed on unverifiable stop loss

If either PnL or `stopLossPct` is not finite, executor must block the stop-loss
close. It must not assume an unknown value satisfies a destructive threshold.

Expected reason:

```text
Stop-loss close rejected: current PnL or configured threshold could not be verified.
```

### R5. Preserve non-stop-loss closes

Close requests for take profit, trailing TP, OOR, low yield, explicit manual
close, and other reasons continue through their existing behavior. The new
threshold guard is scoped to stop-loss reasons only.

### R6. Read-only health role

Add role `HEALTH` with only these tools:

```text
get_position_pnl
get_my_positions
get_wallet_balance
get_performance_history
```

The role must not expose:

```text
close_position
claim_fees
swap_token
deploy_position
update_config
```

The hourly health cron must invoke `agentLoop()` using `HEALTH`, not `MANAGER`.

### R7. Existing positions use latest threshold

`stopLossPct` remains a global runtime management setting. It is not persisted
inside each tracked position. A position opened before a config change uses the
latest successfully reloaded threshold during its next evaluation and close
preflight.

## Technical Design

1. Keep reload logic synchronous because the config file is local and small.
2. Mutate `config.management` rather than replacing the object.
3. Reuse the existing protected-tool safety boundary in `tools/executor.js`.
4. Prefer live PnL but retain trigger data as a resilience fallback.
5. Separate reporting authority from management authority with a dedicated
   role rather than relying only on prompt wording.
6. Do not introduce dependencies or background file watchers.

## Test Plan

### Regression fixture

Reproduce Flea with:

```text
in-memory stopLossPct: -12
persisted stopLossPct: -50
trigger PnL: -13.28
reason: Stop loss: triggered at -13.28%, threshold -12% (stale)
```

Expected:

1. Executor reloads `stopLossPct` to `-50`.
2. `close_position` returns `blocked: true`.
3. No close implementation executes.
4. Rejection reason includes current threshold `-50%`.

### Role isolation

Source-level role test confirms `HEALTH_TOOLS` contains no write tools.

### Compatibility

1. Non-stop-loss close remains allowed through safety preflight.
2. Existing agent role tests continue to pass.
3. JavaScript syntax checks pass.
4. Existing unit suite has no new failures.

## Acceptance Criteria

1. Editing `user-config.json` from `-12` to `-50` affects an already-open
   position without restarting Meridian.
2. Flea's `-13.28%` stop-loss request is rejected against `-50%`.
3. A valid PnL at or below `-50%` remains eligible for stop-loss close.
4. Unverifiable stop-loss closes are blocked.
5. Health check cannot invoke any transaction or config mutation tool.
6. Manual and non-stop-loss closes retain existing behavior.
7. Tests introduce no new failures.

## Risks And Mitigations

### Disk reads on fast PnL polling

The poller now reads one small local JSON file before evaluation. This is a
minor synchronous cost relative to RPC position retrieval. A watcher/cache can
be considered later only if profiling shows material overhead.

### Live PnL retrieval failure

The guard falls back to the deterministic trigger snapshot and then the reason
value. If none is valid, it blocks rather than risking an invalid close.

### Incorrect LLM reason classification

The regex accepts common separators in `stop loss`, `stop-loss`, and
`stop_loss`. Deterministic close reasons already use `Stop loss`.

### Config changed during an active agent session

Protected tools reload immediately before safety checks, so a prompt built with
old config cannot bypass the latest persisted threshold.

## Verification Results

1. `node --check` passed for all touched JavaScript files.
2. `test/test-agent-logic.js`: 13 passed, 0 failed.
3. `test/test-executor-safety.js`: 37 passed, 0 failed.
4. Flea regression emitted the expected safety block.
5. Full `npm test` reached the existing unrelated reliability simulation
   failure: `borderline: smart-wallet bonus can rescue near-miss`.
6. No new test failure was introduced by v2.0.8.
7. Meridian restarted successfully with a new process and loaded
   `stopLossPct: -50` and `minClaimAmount: 20`.

## Rollout

1. Ship v2.0.8 code and documentation.
2. Restart the running Meridian process.
3. Confirm one process is active.
4. Verify runtime reload reports `stopLossPct: -50`.
5. Monitor logs for `Stop-loss close rejected` safety events.
6. Confirm hourly health checks produce reports without transaction calls.

## Files Changed

1. `config.js`
2. `agent.js`
3. `prompt.js`
4. `index.js`
5. `tools/executor.js`
6. `test/test-agent-logic.js`
7. `test/test-executor-safety.js`
8. `package.json`
9. `CHANGELOG.md`
10. `meridian-docs.md`
11. `prds/meridian-v2.0.8-plan.md`
