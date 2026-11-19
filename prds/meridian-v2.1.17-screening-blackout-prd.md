# Meridian v2.1.17 Screening Blackout PRD

## Status

- Owner: Meridian
- Target version: 2.1.17
- Created: 2026-08-08
- Status: implemented in worktree; pending production rollout
- Scope: block screening and new deployment from 01:00 through 03:59 Asia/Jakarta while preserving position management and close authority

The patch is implemented and verified in the worktree. Production rollout is
still pending: `user-config.json`, the running process, cron state, open
positions, and on-chain state were not changed. Loading the patch into the live
agent requires separate rollout approval and an approved tmux restart.

## Intent

Prevent Meridian from discovering candidates, invoking the screener, or opening
new positions during the daily Jakarta blackout window:

```text
timezone:          Asia/Jakarta
blackout starts:   01:00:00.000 inclusive
blackout ends:     04:00:00.000 exclusive
blocked activity:  screening and new deployment
preserved activity: management, monitoring, and position closes
```

The policy is an entry blackout, not an agent shutdown. Meridian remains
running throughout the window. Existing positions must continue to receive the
same management, PnL polling, deterministic exit, reconciliation, claim, swap,
notification, and close behavior they receive outside the window.

## Evidence Basis

The operator selected this window after an in-sample replay of settled trade
history from 25 July through 8 August 2026 in `Asia/Jakarta` time.

| Historical entry window | Trades | Gross profit | Gross loss | Historical net |
|---|---:|---:|---:|---:|
| 01:00-01:59 | 21 | `$36.57` | `-$58.55` | `-$21.98` |
| 02:00-02:59 | 20 | `$26.34` | `-$107.45` | `-$81.12` |
| 03:00-03:59 | 16 | `$42.02` | `-$93.81` | `-$51.79` |
| **01:00-03:59 total** | **57** | **`$104.93`** | **`-$259.81`** | **`-$154.89`** |

The same window contained seven of the twelve reviewed stop-loss trades whose
authoritative settled PnL was below `-20%`. This is in-sample evidence, not a
guarantee of future loss avoidance. Blocking historical entries changes capital
availability, candidate selection, concurrency, and the later counterfactual
trade path.

## Decision Summary

| Area | v2.1.17 decision |
|---|---|
| Policy type | Recurring daily entry blackout |
| Timezone | Fixed IANA zone `Asia/Jakarta` |
| Interval | Half-open `[01:00:00.000, 04:00:00.000)` |
| At exactly 01:00 | Block screening and deployment |
| At 03:59:59.999 | Block screening and deployment |
| At exactly 04:00 | Allow normal screening and deployment checks |
| Scheduled screening | Skip before discovery or LLM work |
| Startup screening | Skip during blackout |
| Management-triggered screening | Skip during blackout |
| Opportunity poller | Skip before candidate discovery or scoring |
| Interactive screening | Block Telegram, TTY, and CLI discovery/screener paths |
| Direct `deploy_position` | Block at executor and lower-level deploy boundaries |
| Cycle crossing 01:00 | No on-chain deploy mutation may begin during blackout |
| Management cycle | Continue on its existing schedule |
| PnL poller | Continue on its existing interval |
| Existing positions | Continue normal management and exits |
| Close authority | Never blocked by this policy |
| Resume behavior | No catch-up cycle; next ordinary trigger may screen |
| Configuration | Release contract constants; no LLM-mutable keys |
| Host timezone | Never authoritative |
| Dependencies/services | Do not add |

## Goals

1. Prevent every screening cycle from doing candidate discovery, enrichment,
   LLM invocation, or deployment during `[01:00, 04:00)` in
   `Asia/Jakarta`.
2. Prevent every `deploy_position` execution during the same interval even when
   the originating screening cycle began before 01:00.
3. Cover scheduled, non-TTY startup, management-triggered, opportunity-triggered,
   Telegram, TTY, CLI, executor, and lower-level deploy paths with one shared
   policy evaluator.
4. Keep `runManagementCycle()` active on its configured schedule during the
   blackout.
5. Keep the fast PnL poller active and able to execute direct deterministic
   closes during the blackout.
6. Preserve stop-loss, take-profit, trailing TP, OOR-above, low-yield, manual
   close, claim, swap, and close-accounting reconciliation behavior.
7. Use deterministic timezone handling and exact boundary semantics independent
   of the host timezone.
8. Provide bounded audit telemetry proving whether screening or deployment was
   skipped while avoiding per-tick log noise.

## Non-Goals

1. Stopping, killing, pausing, or restarting the Meridian process or tmux
   session.
2. Pausing management, PnL polling, health checks, Telegram polling, briefing,
   portfolio reporting, smart-wallet refresh, or pending-close recovery.
3. Closing open positions at 01:00 or reopening, rebalancing, or redeploying
   them at 04:00.
4. Blocking `close_position`, `claim_fees`, or `swap_token`.
5. Changing stop-loss, emergency, trailing, take-profit, OOR, low-yield,
   continuing-deterioration, sizing, maximum-position, or daily-cap policy.
6. Changing `managementIntervalMin`, `screeningIntervalMin`, or
   `screeningOffsetMin`.
7. Replacing the existing screening cron expression with a large list of
   allowed hours as the sole enforcement mechanism.
8. Adding a manual, CLI, Telegram, LLM, environment-variable, or tool-call
   override that can deploy during the blackout.
9. Automatically running missed screening cycles at 04:00.
10. Generalizing this patch into a holiday calendar, multiple windows, day-of-week
    schedule, database-backed policy engine, or arbitrary operator scheduler.
11. Mutating production configuration or restarting Meridian as part of offline
    implementation.

The candidate-discovery block applies to entry-oriented screening surfaces. It
does not redefine the separately scheduled smart-wallet refresh or an explicit
study of a caller-supplied pool as a screening cycle. A research path that first
discovers candidate pools, however, must not use that discovery as a blackout
bypass.

## Authoritative Time Contract

### Timezone

The release contract timezone is exactly:

```text
Asia/Jakarta
```

The implementation must derive local wall-clock fields with an explicit IANA
timezone. It must not use host-local `Date#getHours()`, UTC hours, log filenames,
tmux environment, shell `TZ`, or an LLM-provided value.

Asia/Jakarta currently has a fixed UTC+7 offset, but the implementation contract
is the IANA zone rather than manual arithmetic. Tests must remain deterministic
when the host process runs under a different timezone.

### Daily Interval

For every Jakarta calendar day, the blackout interval is half-open:

```text
[01:00:00.000, 04:00:00.000)
```

Examples:

```text
2026-08-08T00:59:59.999+07:00  allowed
2026-08-08T01:00:00.000+07:00  blocked
2026-08-08T03:59:59.999+07:00  blocked
2026-08-08T04:00:00.000+07:00  allowed
```

The evaluator must return a structured immutable decision containing at least:

```text
policy_id
timezone
blocked
block_code
evaluated_at
local_day
local_time
window_start_local
window_end_local
resumes_at
```

Stable policy identity and block code:

```text
policy_id:  SCREENING_BLACKOUT_ASIA_JAKARTA_0100_0400_V1
block_code: screening_blackout_active
```

`resumes_at` must identify the exact 04:00 Jakarta boundary for the evaluated
day as an RFC 3339 instant. Outside the blackout it may be `null`.

Invalid evaluation instants must never authorize a deployment. The pure helper
may throw or return an explicit invalid result, but entry callers must fail
closed if they cannot establish that the current instant is outside the
blackout. This failure mode applies only to screening and deployment. It must
not block management or closes.

## Enforcement Contract

### Shared Policy Helper

Implement one small side-effect-free module, proposed as
`screening-blackout.js`, that owns the constants, timezone conversion, boundary
calculation, and pure evaluation function. Every screening admission check and
both deploy enforcement layers must call this shared helper.

Requirements:

1. Accept an injectable `now` for deterministic tests.
2. Default production evaluation to the current instant.
3. Return the same decision for the same instant regardless of host timezone.
4. Perform no file, network, wallet, RPC, LLM, or on-chain work.
5. Add no external dependency.
6. Expose no mutable runtime state and no configuration update path.

### Screening Gate

`runScreeningCycle()` is the authoritative choke point for autonomous screening
callers and must evaluate the blackout before setting screening busy/cooldown
state and before any expensive or externally visible screening work.

When blocked, it must:

1. return a stable report stating that screening was skipped by the Jakarta
   blackout;
2. avoid `checkDailyCapEntry()` and all subsequent wallet, position, RPC,
   candidate-discovery, enrichment, LLM, and deploy work;
3. avoid creating or editing a Telegram live screening message;
4. avoid setting `_screeningBusy`;
5. avoid updating `_screeningLastTriggered`;
6. avoid updating `timers.screeningLastRun`;
7. emit one bounded skip event per invocation; and
8. include `block_code`, timezone, local window, and `resumes_at` in the report
   or structured decision telemetry.

The gate must apply uniformly to:

1. the scheduled screening cron task;
2. startup's immediate `runScreeningCycle()` call;
3. management's no-open-position screening trigger;
4. management's post-management available-slot trigger;
5. active opportunity-poller triggers after the mandatory poller admission gate;
6. CLI `meridian screen`; and
7. future autonomous callers that use `runScreeningCycle()`.

Each call site must pass a bounded diagnostic caller label. Required labels are
`scheduled`, `startup_non_tty`, `management_no_positions`,
`management_available_slot`, `opportunity`, and `cli_screen`. Caller labels are
telemetry only and must not change authorization.

Autonomous callers do not need independent checks except the opportunity
poller, which performs candidate discovery before calling `runScreeningCycle()`.
The opportunity poller contract below therefore requires an early check.

The scheduled task remains registered and may invoke the guarded function at
its ordinary cadence. The implementation must not stop and restart the cron
task at 01:00 or 04:00.

### Interactive Screening Gates

Several current interactive entry-oriented paths do not call
`runScreeningCycle()` and must evaluate the same shared policy before candidate
discovery or screener LLM invocation:

1. Telegram `/screen` before `runDeterministicScreen()` calls
   `getTopCandidates()`;
2. Telegram free-form deploy intent before creating a live message or invoking
   a `SCREENER` agent;
3. TTY `/candidates` before `getTopCandidates()`;
4. TTY `auto` before invoking a `SCREENER` agent;
5. TTY numeric candidate selection before invoking a deploy-capable screener;
6. TTY free-form deploy intent before invoking a deploy-capable agent; and
7. CLI `candidates` before discovery and enrichment.

Reading an already cached candidate list is allowed because it performs no
screening work. Telegram `/deploy <n>`, CLI `deploy`, and any cached-candidate
deployment remain subject to both deploy gates and cannot write during the
blackout.

Interactive blackout results must be returned to the operator without invoking
candidate APIs, enrichment, or the LLM. The implementation may use one shared
entry-admission wrapper around these paths; it must not duplicate timezone
arithmetic or create caller-specific bypasses.

### Deployment Gate

Deployment requires two checks:

1. `tools/executor.js` must evaluate the blackout after acquiring its fail-fast
   deploy lock and before daily-cap authorization or deploy safety checks.
2. `tools/dlmm.js` `deployPosition()` must evaluate it again after acquiring its
   own fail-fast deploy lock, and `deployPositionUnlocked()` must make a final
   fresh evaluation immediately before the first transaction-building,
   signing, or submission side effect.

The lower-level gate is mandatory because `deployPosition()` is exported and
can be invoked without `executeTool()`.

When blocked, it must:

1. return a stable blocked result;
2. set `blocked: true`;
3. set `block_code: "screening_blackout_active"`;
4. perform no wallet write, position creation, or on-chain transaction;
5. emit bounded policy telemetry and, at the executor layer, record the blocked
   result through the existing action audit path; and
6. leave every non-deploy tool unaffected.

This second gate is mandatory because:

1. a screening cycle may begin before 01:00 and reach `deploy_position` after
   01:00;
2. a direct executor caller may bypass `runScreeningCycle()`;
3. a direct lower-level caller may bypass the executor; and
4. executor safety checks and lower-level preparation may cross the time
   boundary before mutation.

A cycle that began before 01:00 may finish read-only work, but transaction
building, signing, or submission must not begin at or after 01:00. Both existing
deploy locks are fail-fast boolean guards, not queues; this patch must not add a
queue. A new attempt made after a prior deploy releases its lock receives a
fresh evaluation.

The first two blackout checks run before their respective daily-cap
authorizations so the returned reason reflects the active time policy and
avoids unnecessary ledger reads. The final mutation-boundary check must run
after read-only preparation but before any transaction side effect. All existing
daily-cap and deploy safety checks remain required outside the blackout.

### No Catch-Up Behavior

At 04:00, the policy becomes inactive. The patch must not immediately replay or
queue screening attempts skipped during the blackout.

Normal behavior resumes only through an ordinary trigger, such as:

1. the next scheduled screening tick;
2. a later management-triggered screening request;
3. a later opportunity trigger;
4. startup outside the blackout; or
5. a CLI screen request outside the blackout.

Existing cron offset semantics determine the first scheduled screening after
04:00. The blackout policy must not mutate those semantics. Host timezone may
continue to determine the ordinary cron cadence; only blackout admission is
authoritative in `Asia/Jakarta`. The current whole-minute schedule means this
does not weaken the exact Jakarta blackout boundary.

## Management Preservation Contract

The blackout policy must not be called as a top-level guard for
`runManagementCycle()`. During `[01:00, 04:00)` the management cycle must still:

1. run at `managementIntervalMin` cadence;
2. reload management and guard configuration;
3. perform a force-fresh position scan;
4. reconcile missing or externally closed positions;
5. evaluate confirmed stop loss;
6. evaluate direct take profit and trailing take profit;
7. evaluate OOR-above and low-yield deterministic exits;
8. evaluate the continuing-deterioration guard in its configured mode;
9. execute required close and claim actions;
10. preserve manual instructions and manual close authority;
11. record settlement and pending-close accounting; and
12. send existing management and critical-close notifications.

If management finds no open positions or available capacity during the
blackout, management itself still completes normally. Only its subsequent call
to `runScreeningCycle()` is skipped by the screening gate.

Management's five-minute screening trigger cooldown must not become a proxy for
the blackout and must not be changed by a blocked screening attempt. In
particular, a blackout skip must not update `_screeningLastTriggered`, because
that timestamp represents an actual admitted screening attempt rather than a
time-policy rejection.

## PnL Poller And Close Preservation Contract

The fast PnL poller remains active throughout the blackout. It must continue to:

1. scan tracked positions at the configured poll interval;
2. update and persist peak/exit state;
3. emit PnL tick snapshots;
4. evaluate stop-loss and positive-exit authority;
5. evaluate deterministic deferred exits;
6. confirm exit signals using existing rules;
7. call `executeManagementActions()` for confirmed closes;
8. invoke `close_position` through existing safety and accounting paths; and
9. report critical close failures.

The blackout evaluator must not be added to `WRITE_TOOLS`, `PROTECTED_TOOLS`, or
a generic write-tool guard in a way that blocks `close_position`, `claim_fees`,
or `swap_token`. Enforcement is specific to screening admission and
`deploy_position`.

Manual close paths must remain available during the blackout:

```text
meridian close --position <addr>
Telegram /close <n>
manager-triggered close_position
PnL-poller direct close
```

## Opportunity Poller Contract

The opportunity poller is not position management. During the blackout it must
return before daily-cap reads, `getTopCandidates()`, scoring, smart-wallet
enrichment, or `runScreeningCycle()`.

This early check is mandatory because the opportunity poller currently performs
discovery and enrichment before its screening trigger. It must use the shared
helper, remain registered at its normal interval, and leave management/PnL
polling unchanged.

## Telemetry Contract

Add bounded, single-line telemetry for policy decisions:

```text
SCREENING_BLACKOUT_SKIP
SCREENING_BLACKOUT_DEPLOY_BLOCKED
```

Allowlisted fields:

```text
event
policy_id
block_code
caller
timezone
evaluated_at
local_day
local_time
window_start_local
window_end_local
resumes_at
```

Telemetry must not include candidate payloads, prompts, private keys, API keys,
RPC URLs, wallet secrets, complete config objects, raw upstream responses, or
token-holder addresses.

The allowlist governs the dedicated blackout policy event. The existing action
audit for a blocked executor tool call remains governed by its existing
redaction contract and may retain ordinary non-secret deploy arguments. The
policy event must not copy those arguments.

The PnL poller must not emit blackout telemetry on every tick. Management must
not emit a blackout event unless it actually requests screening and receives a
skip. One event per rejected screening invocation or deploy attempt is
sufficient.

## Failure Semantics

1. A valid instant inside the blackout blocks screening and deployment.
2. A valid instant outside the blackout delegates to all existing guards.
3. If screening cannot obtain a valid blackout decision, screening fails closed
   before external work.
4. If `deploy_position` cannot obtain a valid blackout decision, deployment
   fails closed before daily-cap and on-chain work.
5. A blackout evaluator error never propagates into management, PnL polling, or
   close execution because those paths do not depend on entry authorization.
6. Logging failure cannot turn a blocked screening or deployment into an
   allowed one.
7. Logging failure cannot block or delay a close.

## Acceptance Criteria

1. At `00:59:59.999 WIB`, `runScreeningCycle()` may proceed to existing guards.
2. At `01:00:00.000 WIB`, `runScreeningCycle()` returns a blackout skip before
   wallet, position, discovery, Telegram-live-message, or LLM work.
3. At `03:59:59.999 WIB`, `runScreeningCycle()` remains blocked.
4. At `04:00:00.000 WIB`, `runScreeningCycle()` may proceed to existing guards.
5. Boundary results are identical under host `TZ=UTC`, `TZ=Asia/Jakarta`, and at
   least one unrelated host timezone.
6. Scheduled screening ticks during the blackout perform no candidate discovery
   and no LLM call.
7. Non-TTY production startup during the blackout performs reconciliation,
   starts cron, polling, and management-capable services, but its immediate
   startup screening is skipped. TTY startup has no immediate startup screen.
8. CLI `meridian screen` and `meridian candidates` during the blackout report a
   skip and perform no discovery or deployment.
9. Management with zero positions during the blackout completes and its
   screening trigger is skipped without blocking future management cycles.
10. Management with an available slot during the blackout completes all position
    evaluation and action execution before its screening trigger is skipped.
11. Opportunity polling during the blackout performs no candidate discovery,
    scoring, enrichment, screening, or deployment.
12. Telegram `/screen`, TTY `/candidates`, TTY `auto`, numeric candidate
    selection, and free-form deploy intent perform no discovery or screener LLM
    work during the blackout.
13. A direct `executeTool("deploy_position", ...)` call during the blackout is
    blocked before the deploy function and on-chain side effects.
14. A direct lower-level `deployPosition()` call during the blackout is blocked
    before transaction construction or submission.
15. A deploy admitted before 01:00 but whose read-only checks cross 01:00 is
    blocked by the final mutation-boundary gate.
16. A direct deploy outside the blackout still passes through daily-cap, wallet,
    position-count, duplicate, sizing, and all existing safety checks.
17. `_screeningBusy`, `_screeningLastTriggered`, and `timers.screeningLastRun`
    are unchanged by a blackout skip.
18. The scheduled management cycle still runs during the blackout.
19. A management-detected stop loss can execute `close_position` during the
    blackout.
20. A PnL-poller-detected stop loss can execute `close_position` during the
    blackout.
21. Trailing TP, direct TP, OOR-above, and low-yield close paths remain callable
    during the blackout.
22. Manual CLI and Telegram close paths remain callable during the blackout.
23. Claims, swaps, close settlement recording, and pending-close recovery remain
    unaffected.
24. No skipped screening attempt is queued or automatically replayed at 04:00.
25. The next ordinary screening trigger at or after 04:00 may proceed.
26. No new dependency, service, database, daemon, or process lifecycle mechanism
    is added.
27. No production config, process, tmux session, or on-chain state is changed by
    implementing and testing the patch offline.

## Test Plan

### Pure Evaluator Tests

Use injected RFC 3339 instants and assert exact decisions for:

1. `2026-08-07T17:59:59.999Z` -> `00:59:59.999 WIB`, allowed;
2. `2026-08-07T18:00:00.000Z` -> `01:00:00.000 WIB`, blocked;
3. `2026-08-07T20:59:59.999Z` -> `03:59:59.999 WIB`, blocked;
4. `2026-08-07T21:00:00.000Z` -> `04:00:00.000 WIB`, allowed;
5. midday and late-evening allowed cases;
6. consecutive local days;
7. invalid date, invalid number, `NaN`, and infinite input; and
8. host-timezone independence.

Assert exact `policy_id`, `block_code`, timezone, local day, local time, and
`resumes_at` fields.

### Screening Integration Tests

With controlled time and spies, verify:

1. a blocked cycle does not call daily-cap authorization, position scan, wallet
   balance, discovery, enrichment, agent loop, deploy, or Telegram live-message
   creation;
2. scheduled, non-TTY startup, management, opportunity, Telegram, TTY, and CLI
   entry-oriented paths receive the same policy decision;
3. a narrow injected evaluator/clock and read-only screening-state test seam
   prove that busy/cooldown/timer state does not change on a blackout skip;
4. an allowed cycle delegates to the unchanged existing prechecks; and
5. repeated blocked invocations remain side-effect free except bounded skip
   telemetry.

### Deployment Integration Tests

Verify:

1. direct deploy at 01:00 is blocked before daily-cap authorization and the tool
   implementation;
2. deploy at 03:59:59.999 remains blocked;
3. deploy at 04:00 delegates to existing safety checks;
4. a pre-01:00 screening invocation cannot begin transaction work after the
   boundary;
5. a new call made after a prior fail-fast deploy lock releases receives a fresh
   evaluation without adding a deploy queue;
6. direct lower-level `deployPosition()` is blocked during blackout;
7. action audit records the stable block code; and
8. non-deploy tools do not consult or inherit the blackout block.

### Management And Close Regression Tests

Under a controlled blackout instant, verify:

1. `runManagementCycle()` scans and evaluates positions;
2. a confirmed scheduled-management stop loss executes a close;
3. a confirmed PnL-poller stop loss executes a close;
4. direct TP, trailing TP, OOR-above, and low-yield closes execute through their
   existing paths;
5. no-position and post-management screening requests are skipped only after
   management completes;
6. claim and swap actions remain available;
7. manual close remains available;
8. close settlement and pending accounting remain durable; and
9. management and PnL poller cadence configuration is unchanged.

### Verification Commands

The implementation must add focused tests to the existing test suite and pass:

```text
npm run test:syntax
node test/test-screening-blackout.js
npm test
```

If dashboard files are not changed, dashboard build and test commands are not
required by this patch. If implementation unexpectedly touches dashboard
surfaces, the existing dashboard tests and production build become mandatory.

## Implementation Surface

Expected minimum future patch:

| File | Required change |
|---|---|
| `screening-blackout.js` | Add pure Jakarta blackout evaluator and constants |
| `index.js` | Gate autonomous, opportunity, Telegram, and TTY entry-oriented screening paths; add bounded telemetry and test seams |
| `cli.js` | Gate direct candidate discovery; retain executor protection for CLI deploy |
| `tools/executor.js` | Add fresh `deploy_position` blackout authorization before existing entry guards |
| `tools/dlmm.js` | Add direct-call and final pre-mutation deploy-only gates |
| `test/test-screening-blackout.js` | Add boundary, caller, deploy, management, and close regression tests |
| `package.json` | Add the focused test to `test:unit` or the established aggregate test chain |

The implementation should not need to modify `config.js`, `user-config.json`,
`screening-schedule.js`, `state.js`, `lessons.js`, `daily-realized-profit-cap.js`,
management thresholds, dashboard code, systemd units, or tmux lifecycle.

## Rollout Plan

1. Implement and verify with an injected clock; do not wait for the production
   blackout window to test behavior.
2. Run focused and full offline tests.
3. Review the final diff specifically for generic write-tool guards that could
   block closes.
4. Review every current `runScreeningCycle()` caller and direct
   `deploy_position` entry point against the acceptance criteria.
5. Deploy only with separate operator approval.
6. Restart Meridian once through its approved tmux lifecycle so the patch is
   loaded.
7. During the first production blackout, confirm scheduled screening skip
   telemetry and continued management/PnL tick telemetry.
8. Confirm at least one management cycle occurs during the window even if no
   positions are open.
9. If an open position requires an exit, confirm the close path remains active
   and audit the result.
10. At or after 04:00, confirm only the next ordinary trigger screens; do not
    inject a catch-up run.

## Rollback Plan

1. Stop Meridian through the approved tmux lifecycle.
2. Restore the pre-v2.1.17 application revision.
3. Restart exactly one Meridian agent instance.
4. Verify management, PnL polling, screening, Telegram polling, and direct close
   behavior.
5. Do not modify or reconstruct trade history, lessons, state, or open positions
   solely because the entry blackout was removed.

Rollback removes future blackout enforcement. It does not replay entries that
were skipped while v2.1.17 was active.

## Risks And Mitigations

| Risk | Mitigation |
|---|---|
| Host timezone produces wrong boundary | Explicit IANA `Asia/Jakarta` evaluator and cross-`TZ` tests |
| Autonomous gate leaves interactive discovery bypass | Gate Telegram, TTY, CLI, and opportunity discovery with the shared helper |
| Long screening/deploy preparation crosses 01:00 | Executor, lower-level, and final pre-mutation deploy gates |
| Generic write guard blocks emergency closes | Scope executor enforcement only to `deploy_position`; add close regressions |
| Blocked screening suppresses first post-04:00 trigger | Do not update screening busy/cooldown/last-run state on skip |
| 04:00 causes burst or replay | Explicit no-catch-up contract |
| Opportunity poller wastes API work | Mandatory check before daily-cap, discovery, scoring, and enrichment |
| Repeated management triggers create log noise | Bounded one-event-per-rejected-invocation telemetry |
| Historical edge disappears out of sample | Treat evidence as hypothesis and monitor separately after rollout |
| Skipped winning trades reduce profit | Preserve management; restrict blackout to operator-selected 01:00-03:59 window |

## Review Checklist

Before implementation approval, reviewers must confirm:

1. The interval is exactly `[01:00, 04:00)` in `Asia/Jakarta`.
2. The patch blocks screening work, not only deployment.
3. The patch also blocks direct or boundary-crossing deployment.
4. Autonomous callers converge on `runScreeningCycle()` and every non-converging
   interactive or opportunity discovery path has an explicit shared gate.
5. Management and PnL poller do not depend on successful screening admission.
6. `close_position`, claim, swap, and reconciliation are outside blackout
   enforcement.
7. Blackout skips do not mutate screening busy, cooldown, or last-run state.
8. No catch-up screening is introduced at 04:00.
9. Tests prove both blocked entry behavior and successful close behavior during
   the same controlled blackout instant.
10. The implementation remains a small entry-policy patch with no unrelated
    scheduler, config, dashboard, process, or strategy changes.

## PRD Review Record

Review completed on 2026-08-08 against the current v2.1.16 implementation in
`index.js`, `cli.js`, `tools/executor.js`, `tools/dlmm.js`, and
`screening-schedule.js`.

The first draft was revised to close these concrete gaps:

1. The opportunity poller discovers and enriches candidates before calling
   `runScreeningCycle()`; its early blackout check is now mandatory.
2. Telegram `/screen`, Telegram deploy intent, TTY candidates/auto/numeric/free-
   form paths, and CLI `candidates` do not all converge on
   `runScreeningCycle()`; each entry-oriented path now has an explicit shared
   admission requirement.
3. An executor-only check can cross 01:00 during safety or lower-level read-only
   preparation; the PRD now requires a final deploy-only pre-mutation check.
4. Exported `deployPosition()` can be called without the executor; the PRD now
   requires lower-level defense in depth.
5. Existing deploy locks reject concurrent calls rather than queue them; queue-
   based language and tests were removed, and the PRD forbids adding a queue.
6. Only non-TTY production startup performs the current immediate startup
   screening call; the startup acceptance criterion now states that scope.
7. The dedicated telemetry allowlist is now distinguished from the established
   executor action-audit contract.
8. Controlled-clock and read-only state test seams are required so boundary and
   no-state-mutation criteria are directly verifiable.
9. Historical evidence was rechecked: the selected `01:00-03:59` window contains
   seven, not eight, of the twelve reviewed severe stop-loss entries. Gross
   profit, gross loss, and net replay totals were unchanged.

Review conclusion: no unresolved high-severity PRD gap remains. Implementation
review must still verify the exact first transaction-building/signing/submission
boundary in `tools/dlmm.js`; the blackout check belongs immediately before that
boundary and must remain deploy-specific so no close path can inherit it.

## Definition Of Done

The future v2.1.17 patch is complete only when:

1. all acceptance criteria pass;
2. focused and full Meridian tests pass;
3. autonomous, opportunity, Telegram, TTY, and CLI screening performs no entry-
   oriented discovery, enrichment, LLM, or deploy work during the blackout;
4. executor, direct lower-level, and boundary-crossing deploy attempts are
   blocked before mutation;
5. scheduled management and fast PnL polling continue during the blackout;
6. automatic and manual closes remain operational during the blackout;
7. no skipped cycle is replayed at 04:00;
8. telemetry is bounded and contains no secrets; and
9. rollout remains separately approved and operationally reversible.
