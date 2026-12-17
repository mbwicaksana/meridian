import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-raw-swap-"));
fs.copyFileSync(path.join(root, "user-config.json"), path.join(tempDir, "user-config.json"));
process.env.MERIDIAN_USER_CONFIG_PATH = path.join(tempDir, "user-config.json");
process.env.DRY_RUN = "true";

const {
  applyCloseAutoSwapResult,
  bufferedRawSwapAmount,
  swapBaseToSolWithRetry,
} = await import("../tools/executor.js");
const {
  aggregateRawTokenAccounts,
  normalizeRawSwapAmount,
  swapToken,
} = await import("../tools/wallet.js");

const MANLET_MINT = "HxQhDGYqyjorgogMJx7YbBHADEDxuHhLnMMmr6VYpyn";

assert.equal(bufferedRawSwapAmount("78957551804570"), "78957551804569");
assert.equal(bufferedRawSwapAmount("303808275045965"), "303808275045964");
assert.notEqual(bufferedRawSwapAmount("78957551804570"), "78957551805000");
assert.notEqual(bufferedRawSwapAmount("303808275045965"), "303808275046000");
assert.equal(bufferedRawSwapAmount("1"), null);
assert.equal(bufferedRawSwapAmount("0"), null);
assert.throws(() => bufferedRawSwapAmount("not-an-integer"));
assert.throws(() => normalizeRawSwapAmount("not-an-integer"));
assert.throws(() => normalizeRawSwapAmount("0"));
assert.throws(() => normalizeRawSwapAmount(9007199254740993));
assert.equal(normalizeRawSwapAmount(9007199254740993n), "9007199254740993");

function parsedAccount(mint, amount, decimals = 9) {
  return {
    account: {
      data: {
        parsed: {
          info: {
            mint,
            tokenAmount: { amount, decimals },
          },
        },
      },
    },
  };
}

const aggregated = aggregateRawTokenAccounts([
  { value: [parsedAccount(MANLET_MINT, "78957551804570")] },
  { value: [parsedAccount(MANLET_MINT, "303808275045965")] },
]);
assert.equal(aggregated.get(MANLET_MINT).rawAmount.toString(), "382765826850535");
assert.equal(aggregated.get(MANLET_MINT).decimals, 9);
assert.equal(aggregated.get(MANLET_MINT).accountCount, 2);

await assert.rejects(
  swapToken({ input_mint: MANLET_MINT, output_mint: "SOL", raw_amount: "invalid" }),
  /positive integer string/,
);

const requestedAmounts = [];
let balanceReads = 0;
const changingResult = await swapBaseToSolWithRetry(MANLET_MINT, "regression", {
  attempts: 2,
  delayMs: 0,
  readBalance: async () => {
    balanceReads += 1;
    return { raw_amount: balanceReads === 1 ? "303808275045965" : "78957551804570" };
  },
  executeSwap: async ({ raw_amount }) => {
    requestedAmounts.push(raw_amount);
    return requestedAmounts.length === 1
      ? { success: false, error: "retry" }
      : { success: true, tx: "swap-signature", amount_out: "123" };
  },
});
assert.equal(balanceReads, 2);
assert.deepEqual(requestedAmounts, ["303808275045964", "78957551804569"]);
assert.equal(changingResult.tx, "swap-signature");

let firstAttemptReads = 0;
const firstAttemptResult = await swapBaseToSolWithRetry(MANLET_MINT, "first", {
  attempts: 3,
  delayMs: 0,
  readBalance: async () => {
    firstAttemptReads += 1;
    return { raw_amount: "100" };
  },
  executeSwap: async () => ({ success: true, tx: "first-signature" }),
});
assert.equal(firstAttemptResult.tx, "first-signature");
assert.equal(firstAttemptReads, 1);

let swapsForDust = 0;
const dustResult = await swapBaseToSolWithRetry(MANLET_MINT, "dust", {
  attempts: 1,
  delayMs: 0,
  readBalance: async () => ({ raw_amount: "1" }),
  executeSwap: async () => {
    swapsForDust += 1;
    return { success: true, tx: "unexpected" };
  },
});
assert.equal(swapsForDust, 0);
assert.equal(dustResult.terminal, true);
assert.equal(dustResult.success, false);
assert.equal(dustResult.reason, "token_balance_below_atomic_buffer");
assert.equal(dustResult.skipped, true);
assert.equal(dustResult.error, undefined);

let exhaustedReads = 0;
const exhaustedResult = await swapBaseToSolWithRetry(MANLET_MINT, "exhausted", {
  attempts: 3,
  delayMs: 0,
  readBalance: async () => {
    exhaustedReads += 1;
    return { raw_amount: "100" };
  },
  executeSwap: async () => ({ success: false, error: "provider failed" }),
});
assert.equal(exhaustedReads, 3);
assert.equal(exhaustedResult.success, false);
assert.equal(exhaustedResult.error, "provider failed");

let missingSignatureAttempts = 0;
const missingSignatureResult = await swapBaseToSolWithRetry(MANLET_MINT, "missing signature", {
  attempts: 2,
  delayMs: 0,
  readBalance: async () => ({ raw_amount: "100" }),
  executeSwap: async () => {
    missingSignatureAttempts += 1;
    return { success: true };
  },
});
assert.equal(missingSignatureAttempts, 1);
assert.equal(missingSignatureResult.ambiguous, true);
assert.equal(missingSignatureResult.success, false);
assert.equal(missingSignatureResult.tx, undefined);
assert.equal(missingSignatureResult.error, "missing transaction signature");

const closeSuccess = {};
assert.equal(applyCloseAutoSwapResult(closeSuccess, {
  success: true,
  tx: "swap-signature",
  amount_out: "123",
}, "MANLET"), true);
assert.equal(closeSuccess.auto_swapped, true);
assert.equal(closeSuccess.auto_swap_tx, "swap-signature");
assert.equal(closeSuccess.sol_received, "123");

const closeFailure = {};
assert.equal(applyCloseAutoSwapResult(closeFailure, {
  success: false,
  error: "Insufficient funds",
}, "MANLET"), false);
assert.equal(closeFailure.auto_swapped, false);
assert.equal(closeFailure.auto_swap_error, "Insufficient funds");
assert.equal(closeFailure.auto_swap_note, undefined);

const closeDryRun = {};
assert.equal(applyCloseAutoSwapResult(closeDryRun, { dry_run: true }, "MANLET"), null);
assert.equal(closeDryRun.auto_swapped, false);
assert.equal(closeDryRun.auto_swap_dry_run, true);
assert.equal(closeDryRun.auto_swap_error, undefined);

const executorSource = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
const closeAutoSwapStart = executorSource.indexOf("// Auto-swap base token back to SOL unless user said to hold");
const closeAutoSwapEnd = executorSource.indexOf("} else if (name === \"claim_fees\")", closeAutoSwapStart);
const closeAutoSwapSource = executorSource.slice(closeAutoSwapStart, closeAutoSwapEnd);
assert.ok(closeAutoSwapSource.includes("swapBaseToSolWithRetry(result.base_mint"));
assert.ok(!closeAutoSwapSource.includes("token.usd >= 0.10"), "close auto-swap must not depend on optional USD pricing");
assert.ok(!closeAutoSwapSource.includes("getWalletBalances"), "close auto-swap must use exact raw-balance authority directly");

console.log("raw-unit auto-swap regression tests passed");
