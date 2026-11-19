# Meridian v2.2.4 Raw-Unit Auto-Swap Remediation PRD

## Status

- Owner: Meridian
- Target version: 2.2.4
- Created: 2026-08-10
- Status: implemented, reviewed, and verified; production rollout pending
- Scope: make post-close and post-claim token-to-SOL auto-swaps use fresh raw
  token units and report their outcome truthfully

## SemVer Decision

The target version is `2.2.4`, advancing from `2.2.3`. This is a PATCH release
because it corrects amount precision and result reporting in the existing
auto-swap workflow without changing tool schemas, trading policy, dependencies,
or operator controls.

## Incident

Two recent `MANLET-SOL` closes succeeded on-chain but their subsequent Jupiter
orders failed with `Insufficient funds`.

MANLET uses nine decimals. Meridian read each exact RPC balance, converted it to
a JavaScript UI number, rounded that number to six decimals for wallet display,
and reused the rounded display value as the sell-all transaction authority.

```text
2026-08-09 actual:    78957.551804570
Meridian requested:  78957.551805000
Excess:              430 atomic units

2026-08-10 actual:    303808.275045965
Meridian requested:  303808.275046000
Excess:              35 atomic units
```

All three retries reused the same stale rounded amount. After exhaustion, the
executor still set `auto_swapped=true` even though no swap transaction existed.

RPC investigation confirmed that this MANLET mint is a standard nine-decimal
SPL Token mint with one wallet token account and no Token-2022 extensions. The
incident therefore does not require Token-2022-specific remediation.

## Goals

1. Separate display balances from transaction-authoritative balances.
2. Preserve token amounts from RPC as base-10 raw integer strings.
3. Re-read the current raw token balance before every auto-swap attempt.
4. Submit at most the fresh spendable raw balance minus one atomic unit.
5. Never round a UI balance and convert it back into a sell-all raw amount.
6. Mark an auto-swap successful only when the swap result is successful and has
   a transaction signature.
7. Preserve existing close, claim, value-threshold, retry-count, and manual-swap
   behavior.
8. Emit enough failure information for operators to see that token inventory
   remains unswapped.

## Non-Goals

1. Changing close-position or claim-fee transactions.
2. Changing the `$0.10` auto-swap eligibility threshold.
3. Adding a durable background residual-token queue.
4. Consolidating multiple token accounts.
5. Adding Token-2022 transfer-fee support beyond preserving exact raw balances.
6. Changing Jupiter provider, routing, referral fees, or slippage behavior.
7. Changing explicit manual `swap_token` UI-amount semantics.
8. Automatically swapping existing residual inventory during rollout.
9. Adding a dependency or external service.

## Authoritative Policy

### Balance representation

RPC token-account data is authoritative:

```text
rawBalance = sum(BigInt(tokenAmount.amount))
decimals   = tokenAmount.decimals
uiBalance  = rawBalance / 10^decimals
```

`rawBalance` must remain a decimal integer string or `BigInt` through the
automatic transaction path. JavaScript `Number` and rounded UI fields are never
transaction authority.

Wallet presentation may continue to round `balance` to six decimals, but each
token entry must also expose:

```text
raw_amount: exact aggregate raw integer string
decimals:   RPC mint decimals
```

### Automatic sell-all amount

Immediately before every automatic swap attempt:

```text
freshRawBalance = read exact aggregate raw balance for base mint

if freshRawBalance <= 1:
    stop with token_balance_below_atomic_buffer

rawSwapAmount = freshRawBalance - 1
```

The one-unit buffer is denominated in the token's smallest unit. For a
nine-decimal token it leaves `0.000000001` token. This prevents an exact-balance
race while leaving economically negligible dust.

The Jupiter `amount` query parameter must receive `rawSwapAmount.toString()`
directly. It must not pass through floating-point multiplication.

### Retry behavior

The existing attempt count and delay remain unchanged. Every retry must:

1. read the current raw balance again;
2. recompute the one-unit buffer;
3. build a new Jupiter order using that fresh raw amount; and
4. stop immediately after a result with `success=true` and a transaction
   signature.

Retries must not reuse a pre-close wallet snapshot or prior attempt amount.

### Result reporting

For close auto-swap:

```text
success + tx -> auto_swapped=true, auto_swap_tx=<signature>
otherwise    -> auto_swapped=false, auto_swap_error=<reason>
```

`auto_swap_note` may tell the model not to issue another swap only after verified
success. Failure must be logged explicitly and must not change the successful
status of the already-completed position close.

Claim auto-swap must use the same raw-unit retry authority and explicitly log an
exhausted failure. Existing claim result fields remain unchanged.

## Safety Invariants

1. A failed auto-swap never changes close success into close failure.
2. A successful close is never submitted again because its auto-swap failed.
3. Auto-swap input mint remains the exact `base_mint` returned by close or claim.
4. Auto-swap output remains SOL.
5. The raw requested amount is positive and contains decimal digits only.
6. The raw requested amount is strictly less than the fresh raw balance.
7. Manual `swap_token` continues to accept a positive UI amount and apply its
   existing safety checks.
8. Display rounding cannot influence a transaction amount.
9. DRY_RUN sends no transaction.

## Failure Behavior

| Condition | Required result |
|---|---|
| Wallet unavailable | attempt fails with explicit error |
| Mint invalid | attempt fails with explicit error |
| RPC balance read fails | attempt fails; next configured retry refreshes again |
| No positive account for mint | attempt fails as zero balance |
| Fresh raw balance `<= 1` | do not request a Jupiter order |
| Invalid raw amount | fail before Jupiter order |
| Jupiter order or execute fails | retry from a fresh raw balance |
| All retries fail | return failure and log final error |
| Close auto-swap exhausts retries | `auto_swapped=false`; preserve close success |

## Acceptance Criteria

1. RPC raw amounts are aggregated with `BigInt`, not floating-point arithmetic.
2. Wallet token entries expose exact `raw_amount` and `decimals` while preserving
   the existing display `balance` field.
3. MANLET raw balance `78957551804570` produces request `78957551804569`.
4. MANLET raw balance `303808275045965` produces request `303808275045964`.
5. Neither regression case produces the formerly rounded-up request.
6. Each auto-swap retry invokes a new raw-balance read.
7. A changed balance between attempts changes the next requested raw amount.
8. A balance of one atomic unit or less never reaches Jupiter.
9. A successful swap stops retries and returns its transaction signature.
10. Exhausted close auto-swap retries set `auto_swapped=false` and preserve an
    actionable error.
11. Verified close auto-swap success sets `auto_swapped=true` and records the
    transaction signature.
12. Claim auto-swap uses the same refreshed raw-unit helper.
13. Manual UI-amount swaps remain supported.
14. Existing close and claim success semantics remain unchanged.

## Test Requirements

Deterministic tests must cover:

1. both exact MANLET incident balances;
2. one-atomic-unit safety buffer;
3. zero and one-unit balances;
4. invalid raw amount rejection;
5. refresh on every retry with a changing balance;
6. successful first-attempt termination;
7. exhausted retry failure;
8. truthful close auto-swap success and failure assignment; and
9. syntax plus the existing wallet and executor safety suites.

Before rollout, run the focused tests, full Meridian test suite, syntax checks,
and `git diff --check`.

## Rollout Plan

1. Implement and test raw-unit authority without touching runtime inventory.
2. Review the final diff against every acceptance criterion in this PRD.
3. Commit only the PRD, implementation, tests, and required release surfaces.
4. Restart Meridian through the established tmux production command.
5. Verify version, LIVE mode, wallet identity, open-position count, P&L poller,
   management schedule, screening schedule, and Telegram polling.
6. Inspect the next production auto-swap for fresh raw amount and transaction
   signature.

## Rollback Plan

Revert the v2.2.4 commit and restart Meridian through tmux. Rollback must not
reopen positions, rewrite close records, delete residual tokens, or initiate a
manual swap. Any residual inventory remains under operator control.

## Release Gate

Rollout is allowed only when:

1. every acceptance criterion is implemented or explicitly proven unchanged;
2. both historical MANLET amounts pass deterministic regression tests;
3. no auto-swap transaction amount depends on rounded `token.balance`;
4. failure can no longer set `auto_swapped=true`;
5. focused and full tests pass;
6. the staged diff contains no unrelated worktree changes; and
7. the restart command and post-restart health checks succeed.
