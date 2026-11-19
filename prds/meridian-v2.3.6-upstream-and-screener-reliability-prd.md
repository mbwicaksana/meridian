# Meridian v2.3.6 Upstream and Screener Reliability PRD

## Status

- Release: v2.3.6 reliability patch
- Decision date: 2026-09-09
- Config migration: `smartWalletRefreshDelayMs` from 1200 to 2500
- Persistent schema migration: none

## Problem

LPAgent study currently sends its two dependent API reads in parallel and does
not retry transient failures. Smart-wallet refresh records a failed pool once
and never revisits it during the run. The installed 1200ms inter-pool delay also
creates avoidable upstream pressure. Separately, normal screening presents every
deploy error to the model as equivalent even though local input errors,
definitive candidate failures, transient infrastructure failures, and uncertain
on-chain submissions require different next actions.

## Goal

Reduce false screening and refresh failures caused by temporary upstream or
transaction-state uncertainty without weakening entry filters, creating
unbounded waits, or risking a second deploy while the first may have landed.

## Non-Goals

1. Changing entry thresholds, sizing, ranges, exits, or opportunity scoring.
2. Making LPAgent data a mandatory autonomous deploy gate.
3. Retrying non-transient LPAgent HTTP 4xx responses.
4. Retrying an on-chain deployment with a new signature outside the existing
   transaction-layer expired-unlanded policy.
5. Guaranteeing that every API request or smart-wallet pool study succeeds.
6. Changing smart-wallet qualification or ranking formulas.

## Policy

### LPAgent Requests

1. `/top-lp/:pool` must complete before `/study-top-lp/:pool` begins.
2. Each endpoint gets one initial attempt plus at most four retries.
3. Retry waits are exactly 2s, 5s, 12s, and 25s after failures 1-4.
4. Retry only HTTP 5xx, network errors, and request timeouts.
5. Ordinary 4xx responses, including 429, fail immediately and preserve the
   existing operator-facing rate-limit message.
6. Every attempt has a 30-second timeout.
7. A retry helper accepts injected fetch/sleep functions for deterministic,
   network-free tests.

### Smart-Wallet Refresh

1. First-pass pool studies remain sequential.
2. Pools that fail first pass are retained in original order.
3. After first pass completes, each failed pool receives exactly one second-pass
   `studyTopLPers` call.
4. A recovered pool contributes exactly once to wallet aggregation.
5. Final `study.success` and `study.failed` count unique pool outcomes, not
   attempts.
6. Report telemetry exposes first-pass failures, second-pass attempts,
   recoveries, and second-pass failures.
7. The configured delay runs between all pool study calls, including second
   pass; no unnecessary final delay is required.
8. Installed, example, and compiled fallback delay is 2500ms.

### Normal Screener Deploy Failure Classification

Every `deploy_position` result exposed to the normal screener must carry one of:

- `none`: successful deploy.
- `local_correctable`: invalid local arguments/preflight marked
  `retryable_same_pool`; same-pool correction is allowed and does not consume the
  deploy soft cap.
- `confirmation_pending`: ambiguous/partial submission or finalized-position
  confirmation pending; all further deploy calls in that agent session are
  blocked.
- `permanent`: definitive candidate-specific rejection; trying the next ranked
  candidate is allowed.
- `transient`: definitive infrastructure/policy availability failure with no
  potentially landed transaction; trying the next ranked candidate is allowed.

The classification also carries `same_pool_retry_allowed`,
`next_candidate_allowed`, and `stop_deploy_session`. Classification is derived
locally from structured result fields; model prose is never authority.

## Safety Invariants

1. LPAgent retry budgets and sleeps are bounded.
2. Sequential endpoint order cannot issue the second request if the first
   endpoint exhausts or fails permanently.
3. Smart-wallet second pass never repeats successful first-pass pools.
4. A pool contributes no duplicate LPer evidence.
5. Existing refresh lock ownership remains unchanged.
6. Confirmation-pending deploy state prevents any second pool deployment in the
   same agent session.
7. Local-correctable errors remain the only class allowed to retry the same
   pool without consuming the deploy soft cap.
8. Classification does not alter transaction-layer blockhash replacement or
   exposure reconciliation.
9. No credentials or upstream response bodies are added to logs.

## Implementation Scope

1. Add bounded sequential request behavior to `tools/study.js`.
2. Add failed-pool second pass and telemetry to `smart-wallet-refresh.js`.
3. Set smart-wallet refresh delay to 2500ms in compiled, installed, and example
   configuration.
4. Add a pure deploy-result classifier and integrate it into `agent.js` and the
   normal screening prompt in `index.js`.
5. Add focused network-free tests and wire them into the full suite.
6. Update active reliability documentation/changelog.

## Test Matrix

1. LPAgent success uses exactly two calls in top-LP then study order.
2. A retryable endpoint succeeds after the expected exact waits.
3. Five consecutive retryable failures exhaust after one initial plus four
   retries.
4. 4xx/429 does not retry; timeout/network/5xx does retry.
5. The second endpoint is never called when the first fails terminally.
6. Smart-wallet second pass retries only first-pass failures, preserves order,
   and avoids duplicate successful evidence.
7. Smart-wallet report counters reflect unique final outcomes and recovery.
8. Runtime/example/default smart-wallet delay is exactly 2500ms.
9. Deploy result classes cover success, local-correctable,
   confirmation-pending, permanent, and transient fixtures.
10. Confirmation-pending state blocks subsequent deploy tool calls in-session.
11. Permanent/transient failures permit next-candidate fallback.
12. Existing deploy budget, duplicate-pool lock, opportunity orchestration,
   exposure reconciliation, and blockhash reliability tests remain green.

## Acceptance Criteria

1. Every implementation-scope item and test-matrix item is covered.
2. Focused tests and full `npm test` pass.
3. `git diff --check` passes.
4. Review confirms no unbounded retry, duplicate aggregation, or deploy-after-
   ambiguity path.
5. Only scoped changes are staged and committed; unrelated worktree changes
   remain untouched.
6. Meridian restarts through tmux and startup logs show LIVE mode and healthy
   pollers without startup errors.
