# Meridian v2.9.5 — Helius Rate-Limit Error Visibility PRD

## Problem

During the 26 September 2026 SWARM-SOL incident (starting 00:25 WIB / 2026-09-25T17:25Z), the
Helius RPC endpoint returned `429 Too Many Requests: max usage reached` across wallet-balance
reads, the RPC PnL engine, and the exact position-account preflight. The operator-visible
symptoms were generic:

- `Screening pre-check failed: Wallet balance unavailable; screening blocked until a valid RPC snapshot is available`
- `RPC PnL engine failed; falling back to legacy path: 429 Too Many Requests: max usage reached`
- `Position account preflight unavailable: verification_unavailable`
- `SWARM-SOL: close FAILED — Position account preflight unavailable: verification_unavailable (attempt ...)`

Only the second message names the cause. The screening and close messages do not, so an operator
cannot tell at a glance that the correct action is to replace the Helius RPC API key/endpoint.
The close preflight path is the worst case: `verifyTrackedPosition` collapses every RPC failure
(including 429 quota exhaustion) into `verification_unavailable`, hiding the quota root cause on
the exact notification that matters most during a stuck-close incident.

## Goal

Every operator-facing surface (logs, cycle reports, Telegram/Icarus critical-close alerts,
action log) must label Helius quota exhaustion explicitly as `MAX_USAGE_REACHED` so the operator
immediately knows to swap the Helius API key/endpoint.

## Non-goals

- No changes to trading logic, exit rules, stop-loss/trailing policy, or close submission flow.
- No retry/backoff behavior changes beyond preserving existing behavior.
- No API keys are logged, printed, or transmitted in any output.
- No dashboard protocol changes.

## Classification rule (single source of truth)

Add `classifyRpcReadError(error)` in `tools/rpc.js` returning a stable shape:

```text
{ code: "MAX_USAGE_REACHED" | "RPC_TRANSIENT" | "RPC_ERROR", quota: boolean, detail: string }
```

- `MAX_USAGE_REACHED` when the error message/status matches Helius quota exhaustion:
  `429`, `too many requests`, `max usage reached`, `rate limit`, `throughput`, or
  `exceeded` combined with `credits`/`usage`.
- `RPC_TRANSIENT` for other retryable transport failures (timeout, 502/503/504, socket errors,
  account-index overload) — reuse `isRetryableRpcReadError` semantics.
- `RPC_ERROR` otherwise.

`detail` is the sanitized original message. Quota errors never include the RPC URL or API key.
`isRateLimitQuotaError(error)` is exported for callers that only need the boolean.

## Surfaces to change

### 1. Wallet balance (tools/wallet.js)

`getWalletBalances()` already returns `error` in its result. It will classify the error and
attach `error_code: "MAX_USAGE_REACHED"` when the failure is quota exhaustion. The
`[WALLET_ERROR]` log line gains the code: `[WALLET_ERROR] [MAX_USAGE_REACHED] 429 Too Many
Requests: max usage reached`.

### 2. Screening pre-check (index.js)

The thrown message becomes:

```text
Wallet balance unavailable [MAX_USAGE_REACHED] (Helius RPC quota exceeded; replace RPC key/endpoint); screening blocked until a valid RPC snapshot is available
```

Non-quota failures keep the previous message. The existing
`Screening pre-check failed: ${e.message}` format is untouched, so the code rides along into
`screenReport`, `[CRON_ERROR]`, and Telegram screening notifications automatically.

### 3. RPC PnL engine fallback (tools/dlmm.js)

`RPC PnL engine failed; falling back to legacy path: ${error.message}` becomes, for quota
errors: `RPC PnL engine failed [MAX_USAGE_REACHED]; Helius RPC quota exceeded; falling back to
legacy path: ${detail}`. Non-quota errors keep the current format.

### 4. Close preflight (tools/dlmm.js)

`verifyTrackedPosition` currently collapses every failure into `verification_unavailable`. Its
catch will classify the underlying `boundedRecoveryRead`/RPC error. When the cause is quota
exhaustion the reason becomes `verification_unavailable: MAX_USAGE_REACHED` and the resulting
close failure error string becomes:

```text
Position account preflight unavailable: verification_unavailable: MAX_USAGE_REACHED (Helius RPC quota exceeded — replace RPC key/endpoint)
```

This flows into `[CLOSE_WARN]`, the `close FAILED` report line, the Telegram critical-close
alert, and the action-log `error` field without further changes, because all of them render the
close result's `error`/reason string. Non-quota failures keep the existing
`verification_unavailable` string so downstream code that matches on it is unaffected.

### 5. PnL RPC connection

`getPnlRpcConnection()` errors already surface through the PnL engine path above; no separate
change.

## Invariants

1. Classification is read-only: it changes strings, not control flow. Retryability,
   `submission_lifecycle: definite_not_submitted`, fallback ordering, and close safety checks
   behave exactly as before.
2. Every existing literal that downstream code matches on (`verification_unavailable`,
   `definite_not_submitted`, `close FAILED`, `Wallet balance unavailable`) remains present in
   the non-quota path and remains a substring in the quota path where matched today.
3. No secret material (API keys, full URLs) appears in any log, report, or Telegram message.
4. `MAX_USAGE_REACHED` never labels a non-quota failure; timeouts and account-index overload
   must remain `RPC_TRANSIENT`/unchanged messages.

## Tests

New `test/test-v295-rpc-error-visibility.js`:

1. `classifyRpcReadError` returns `MAX_USAGE_REACHED` for: `429 Too Many Requests: max usage
   reached`, `Too many requests`, `rate limit exceeded`, Helius `429` HTTP error objects.
2. It returns non-quota for: `Recovery read timed out`, `account index service overloaded`,
   `404 Not found`, `invalid parameters`.
3. Wallet-balance result carries `error_code: "MAX_USAGE_REACHED"` when the RPC read throws a
   429-shaped error (mocked).
4. Screening pre-check message includes `MAX_USAGE_REACHED` only for quota errors.
5. PnL-engine fallback log prefix includes `[MAX_USAGE_REACHED]` only for quota errors.
6. `verifyTrackedPosition` quota failure produces
   `verification_unavailable: MAX_USAGE_REACHED`; timeout produces plain
   `verification_unavailable`.
7. No output string contains the RPC API key or full RPC URL.

Existing test suite must still pass (notably `test-v214-enforcement-gaps.js`, which asserts the
exact legacy screening message for the non-quota path).

## Rollout

1. Merge code + tests, bump `package.json` (and dashboard `package.json`) to `2.9.5`.
2. Run `node --test test/test-v295-rpc-error-visibility.js` plus the enforcement-gap test.
3. Commit with message `feat(v2.9.5): classify Helius rate-limit errors as MAX_USAGE_REACHED`.
4. Operator replaces the Helius API key in `user-config.json` (rpcUrl) — that key currently
   matches the exhausted key `521443a6-...` in `.env`, so **both** must be updated to the new
   key before restart, or the same quota failure will recur.
5. `pm2 restart meridian`, verify startup banner shows v2.9.5, then watch 10 minutes for
   `[WALLET_ERROR]`/`[POSITIONS_WARN]`/429 lines and confirm none appear.
6. Only after quota-free operation is confirmed does normal trading resume.

## Success criteria

- A Helius quota failure produces at least one operator-visible `MAX_USAGE_REACHED` marker in
  logs/Telegram within one cycle.
- No `MAX_USAGE_REACHED` marker appears for non-quota failures.
- After key replacement and restart, a 10-minute observation shows zero 429/quota errors and
  PM2 reports zero additional restarts.
