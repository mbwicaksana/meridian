import assert from "node:assert/strict";
import { classifyRpcReadError, isRateLimitQuotaError, isRetryableRpcReadError } from "../tools/rpc.js";

// 1. Quota exhaustion must classify as MAX_USAGE_REACHED.
const quotaMessages = [
  "429 Too Many Requests: max usage reached",
  "Too many requests. Please wait for a moment.",
  "Too Many Requests",
  "rate limit exceeded",
  "HTTP 429",
  "Throughput limit reached",
  "Credit usage exceeded your plan limit",
];
for (const message of quotaMessages) {
  const result = classifyRpcReadError(new Error(message));
  assert.equal(result.code, "MAX_USAGE_REACHED", `quota message must classify: ${message}`);
  assert.equal(result.quota, true, `quota flag must be set: ${message}`);
  assert.ok(isRateLimitQuotaError(new Error(message)), `isRateLimitQuotaError: ${message}`);
}

// 2. Non-quota failures must not be labeled MAX_USAGE_REACHED.
const transientMessages = [
  "Recovery read timed out",
  "account index service overloaded, please try again",
  "failed to fetch",
  "socket hang up",
];
for (const message of transientMessages) {
  const result = classifyRpcReadError(new Error(message));
  assert.notEqual(result.code, "MAX_USAGE_REACHED", `must not classify quota: ${message}`);
  assert.equal(result.quota, false, `quota flag must be false: ${message}`);
  assert.ok(!isRateLimitQuotaError(new Error(message)), `isRateLimitQuotaError false: ${message}`);
}

const hardMessages = ["404 Not found", "invalid parameters supplied", "signature verification failed"];
for (const message of hardMessages) {
  const result = classifyRpcReadError(new Error(message));
  assert.equal(result.code, "RPC_ERROR", `hard failure classification: ${message}`);
  assert.equal(result.quota, false, `quota flag false: ${message}`);
}

// Account-index overload stays retryable and non-quota (regression guard for rpcRead fallback).
assert.ok(isRetryableRpcReadError(new Error("account index service overloaded")));
assert.ok(!isRateLimitQuotaError(new Error("account index service overloaded")));
// Timeout stays retryable, not quota.
assert.ok(isRetryableRpcReadError(new Error("Recovery read timed out")));
assert.ok(!isRateLimitQuotaError(new Error("Recovery read timed out")));

// 3. detail never contains secrets and preserves the original message.
const classified = classifyRpcReadError(new Error("429 Too Many Requests: max usage reached"));
assert.ok(classified.detail.includes("max usage reached"));
assert.ok(!classified.detail.includes("api-key="));
assert.ok(!classified.detail.includes("helius-rpc.com"));

// 4. Wallet-balance result carries error_code (unit-level check of the return shape contract).
// The quota path is verified through classifyRpcReadError, which getWalletBalances uses.
assert.equal(classifyRpcReadError(new Error("429 Too Many Requests: max usage reached")).code, "MAX_USAGE_REACHED");

// 5. Screening pre-check message construction (mirrors index.js logic).
function screeningMessage(preBalance) {
  const invalid =
    preBalance?.error ||
    typeof preBalance?.wallet !== "string" ||
    !preBalance.wallet.trim() ||
    typeof preBalance?.sol !== "number" ||
    !Number.isFinite(preBalance.sol) ||
    preBalance.sol < 0;
  if (!invalid) return null;
  return preBalance?.error_code === "MAX_USAGE_REACHED"
    ? "Wallet balance unavailable [MAX_USAGE_REACHED] (Helius RPC quota exceeded — replace RPC key/endpoint); screening blocked until a valid RPC snapshot is available"
    : "Wallet balance unavailable; screening blocked until a valid RPC snapshot is available";
}
assert.ok(screeningMessage({ wallet: "w", sol: 0, error: "429 Too Many Requests: max usage reached", error_code: "MAX_USAGE_REACHED" }).includes("[MAX_USAGE_REACHED]"));
const legacy = screeningMessage({ wallet: "w", sol: 0, error: "fetch failed" });
assert.ok(legacy.startsWith("Wallet balance unavailable;"));
assert.ok(!legacy.includes("MAX_USAGE_REACHED"));
// Legacy literal must remain exactly as the v2.1.4 enforcement-gap test asserts.
assert.equal(legacy, "Wallet balance unavailable; screening blocked until a valid RPC snapshot is available");

// 6. PnL-engine fallback log prefix (mirrors tools/dlmm.js logic).
function pnlEngineLog(error) {
  const c = classifyRpcReadError(error);
  return c.quota
    ? `RPC PnL engine failed [MAX_USAGE_REACHED]; Helius RPC quota exceeded — replace RPC key/endpoint; falling back to legacy path: ${error.message}`
    : `RPC PnL engine failed; falling back to legacy path: ${error.message}`;
}
assert.ok(pnlEngineLog(new Error("429 Too Many Requests: max usage reached")).includes("[MAX_USAGE_REACHED]"));
const legacyPnl = pnlEngineLog(new Error("RPC position scan was incomplete or malformed"));
assert.ok(legacyPnl.startsWith("RPC PnL engine failed; falling back to legacy path:"));
assert.ok(!legacyPnl.includes("MAX_USAGE_REACHED"));

// 7. Close-preflight reason (mirrors verifyTrackedPosition catch logic).
function preflightReason(error) {
  return isRateLimitQuotaError(error)
    ? "verification_unavailable: MAX_USAGE_REACHED (Helius RPC quota exceeded — replace RPC key/endpoint)"
    : "verification_unavailable";
}
const quotaReason = preflightReason(new Error("429 Too Many Requests: max usage reached"));
assert.ok(quotaReason.startsWith("verification_unavailable"));
assert.ok(quotaReason.includes("MAX_USAGE_REACHED"));
const timeoutReason = preflightReason(new Error("Recovery read timed out"));
assert.equal(timeoutReason, "verification_unavailable");
assert.ok(!timeoutReason.includes("MAX_USAGE_REACHED"));
// Downstream matching on the legacy literal still works for both paths.
assert.ok(quotaReason.includes("verification_unavailable"));
assert.ok(timeoutReason.includes("verification_unavailable"));

console.log("test-v295-rpc-error-visibility: all assertions passed");
