import assert from "node:assert";
import fs from "node:fs";

process.env.DRY_RUN = "true";

const { evaluateGuardClosePreflight } = await import("../tools/executor.js");
const {
  classifyCloseSubmission,
  closeSignatureFromError,
  isDefinitePreSubmitSimulationFailure,
  signatureFromSignedTransaction,
  evaluateCloseRetryReconciliation,
  evaluateExactCloseAccountVerification,
  reconcileAmbiguousCloseSubmission,
} = await import("../tools/dlmm.js");
const NOW = Date.parse("2026-07-23T12:00:00.000Z");
const POSITION = "position-1";
const REVISION = "guard-revision-1";
const RANGE = "100:150:80";

function guardConfig(overrides = {}) {
  return {
    continuingDeteriorationMode: "live",
    _revision: REVISION,
    farBelowWatchMovePct: 10,
    farBelowMinTokenInventoryPct: 90,
    farBelowConfirmTicks: 2,
    farBelowFastWindowMinutes: 5,
    farBelowFastAdditionalMovePctPoints: 8,
    farBelowFastPnlDropPctPoints: 10,
    farBelowSustainedWindowMinutes: 30,
    farBelowSustainedAdditionalMovePctPoints: 12,
    farBelowSustainedPnlDropPctPoints: 12,
    ...overrides,
  };
}

function args(overrides = {}) {
  return {
    position_address: POSITION,
    reason: "opaque human description",
    trigger_snapshot: {
      trigger_branch: "CONTINUING_DETERIORATION_BELOW_FAST",
      trigger_id: "trigger-1",
      trigger_episode_id: "episode-1",
      trigger_range_signature: RANGE,
      trigger_config_revision: REVISION,
      ...overrides,
    },
  };
}

function tracked(overrides = {}) {
  return {
    far_below_episode_id: "episode-1",
    far_below_range_signature: RANGE,
    far_below_config_revision: REVISION,
    far_below_baseline_at: new Date(NOW - 2 * 60000).toISOString(),
    far_below_baseline_move_pct: 3,
    far_below_baseline_pnl_pct: -10,
    far_below_baseline_worst_move_pct: 14,
    far_below_baseline_worst_pnl_pct: -24,
    far_below_baseline_adverse_update_count: 2,
    far_below_last_meaningful_recovery_at: null,
    ...overrides,
  };
}

function position(overrides = {}) {
  return {
    position: POSITION,
    active_bin: 80,
    lower_bin: 100,
    upper_bin: 150,
    bin_step: 80,
    pnl_pct: -25,
    pnl_pct_suspicious: false,
    deposits_missing_raw: false,
    price_missing_raw: false,
    token_value_usd: 99,
    sol_value_usd: 1,
    pnl_inputs_raw: {
      x_human: 99,
      y_human: 1,
      price_x_usd: 1,
      sol_usd: 1,
    },
    observed_at: new Date(NOW).toISOString(),
    ...overrides,
  };
}

function scan(positions = [position()], overrides = {}) {
  return {
    positions,
    total_positions: positions.length,
    source: "rpc",
    complete: true,
    partial: false,
    observed_at: new Date(NOW).toISOString(),
    source_observed_at: new Date(Date.now() + 1000).toISOString(),
    scan_complete: true,
    scan_error: null,
    ...overrides,
  };
}

function evaluate(overrides = {}) {
  return evaluateGuardClosePreflight({
    args: overrides.args ?? args(),
    tracked: overrides.tracked ?? tracked(),
    scan: overrides.scan ?? scan(),
    guardConfig: overrides.guardConfig ?? guardConfig(),
    minSafeBinsBelow: 35,
    minBinStep: 60,
    maxBinStep: 100,
    pollIntervalSec: 10,
    now: NOW,
  });
}

assert.deepStrictEqual(evaluate().code, "pass");
assert.strictEqual(evaluate({ args: args({ trigger_branch: "fast" }) }).code, "blocked_invalid_branch");
assert.strictEqual(evaluate({ args: { ...args(), reason: "CONTINUING_DETERIORATION_BELOW_FAST", trigger_snapshot: {} } }).code, "blocked_invalid_branch");
assert.strictEqual(evaluate({ args: args({ trigger_episode_id: null }) }).code, "blocked_missing_identity");
assert.strictEqual(evaluate({ scan: scan([], { complete: false, partial: true }) }).code, "blocked_stale_or_unreliable");
assert.strictEqual(evaluate({ scan: scan([]) }).code, "already_closed");
assert.strictEqual(evaluate({ scan: scan([position({ lower_bin: 101 })]) }).code, "blocked_episode_mismatch");
assert.strictEqual(evaluate({ guardConfig: guardConfig({ _revision: "new-revision" }) }).code, "blocked_episode_mismatch");
assert.strictEqual(evaluate({ scan: scan([position({ observed_at: new Date(NOW - 180000).toISOString() })]) }).code, "blocked_stale_or_unreliable");
assert.strictEqual(evaluate({ scan: scan([position({ pnl_inputs_raw: null })]) }).code, "blocked_stale_or_unreliable");
assert.strictEqual(evaluate({ tracked: tracked({ far_below_baseline_move_pct: 10 }) }).code, "blocked_conditions_changed");
assert.strictEqual(evaluate({ tracked: tracked({
  far_below_baseline_at: new Date(NOW - 6 * 60000).toISOString(),
  far_below_fast_candidate_created_at: new Date(NOW - 5 * 60000).toISOString(),
}) }).code, "pass");
assert.strictEqual(evaluate({ tracked: tracked({
  far_below_last_meaningful_recovery_at: new Date(NOW - 60000).toISOString(),
}) }).code, "blocked_conditions_changed");

assert.deepStrictEqual(
  evaluateCloseRetryReconciliation(scan([]), POSITION),
  { outcome: "already_closed", retry: false },
);
assert.deepStrictEqual(
  evaluateCloseRetryReconciliation(scan([position()]), POSITION),
  { outcome: "still_open", retry: false },
);
assert.deepStrictEqual(
  evaluateCloseRetryReconciliation(scan([], { complete: false, partial: true }), POSITION),
  { outcome: "unverifiable", retry: false },
);
assert.deepStrictEqual(
  evaluateCloseRetryReconciliation({ error: "RPC failed", positions: [] }, POSITION),
  { outcome: "unverifiable", retry: false },
);
assert.deepStrictEqual(
  evaluateExactCloseAccountVerification(null),
  { outcome: "already_closed", retry: false },
);
assert.deepStrictEqual(
  evaluateExactCloseAccountVerification({ owner: "dlmm" }),
  { outcome: "still_open", retry: false },
);

assert.strictEqual(classifyCloseSubmission(), "definite_not_submitted");
assert.strictEqual(classifyCloseSubmission({ submissionStarted: true }), "ambiguous_submission");
assert.strictEqual(classifyCloseSubmission({ submissionStarted: true, confirmedFailure: true }), "submitted_confirmed_failure");
const simulationError = new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x178e");
assert.strictEqual(isDefinitePreSubmitSimulationFailure(simulationError), true);
assert.strictEqual(isDefinitePreSubmitSimulationFailure(new Error("timeout")), false);
assert.strictEqual(
  classifyCloseSubmission({ submissionStarted: true, definiteNotSubmitted: isDefinitePreSubmitSimulationFailure(simulationError) }),
  "definite_not_submitted",
);
const expiredSignature = "4CKWddPDPTiCzczDCrA5gdAesQWxTgpbvqFExfT9VdgWV1AkknY5c15JPkQx7qiQL2MNYfsCEUTPXp5VPkjQCYGe";
assert.strictEqual(
  closeSignatureFromError(new Error(`Signature ${expiredSignature} has expired: block height exceeded.`)),
  expiredSignature,
);
assert.strictEqual(closeSignatureFromError(new Error("Signature not-base58 has expired")), null);
assert.strictEqual(signatureFromSignedTransaction("not-base64-transaction"), null);

const reconciliationOrder = [];
const timeoutReconciliation = await reconcileAmbiguousCloseSubmission({
  positionAddress: POSITION,
  signature: "signature-1",
  getSignatureStatus: async () => {
    reconciliationOrder.push("status");
    return null;
  },
  scanPositions: async () => {
    reconciliationOrder.push("scan");
    return scan([position()]);
  },
});
assert.deepStrictEqual(reconciliationOrder, ["status", "scan"]);
assert.strictEqual(timeoutReconciliation.outcome, "reconciliation_pending");
assert.strictEqual(timeoutReconciliation.position_reconciliation.retry, false);

const definitiveFailure = await reconcileAmbiguousCloseSubmission({
  positionAddress: POSITION,
  signatures: ["signature-1", "signature-2"],
  getSignatureStatus: async () => ({ err: { BlockhashNotFound: true }, confirmationStatus: "finalized" }),
  scanPositions: async () => scan([position()]),
});
assert.strictEqual(definitiveFailure.outcome, "definitive_failure_still_open");
assert.strictEqual(definitiveFailure.retry, true);

const expiredUnlanded = await reconcileAmbiguousCloseSubmission({
  positionAddress: POSITION,
  signatures: [expiredSignature],
  expiredSignatures: [expiredSignature],
  getSignatureStatus: async () => null,
  getTransaction: async () => null,
  scanPositions: async () => scan([position()]),
});
assert.strictEqual(expiredUnlanded.outcome, "definitive_failure_still_open");
assert.strictEqual(expiredUnlanded.retry, true);

const unprovenNullStatus = await reconcileAmbiguousCloseSubmission({
  positionAddress: POSITION,
  signatures: [expiredSignature],
  getSignatureStatus: async () => null,
  getTransaction: async () => null,
  scanPositions: async () => scan([position()]),
});
assert.strictEqual(unprovenNullStatus.outcome, "reconciliation_pending");

const partialExecution = await reconcileAmbiguousCloseSubmission({
  positionAddress: POSITION,
  signatures: ["signature-1", "signature-2"],
  getSignatureStatus: async (signature) => signature === "signature-1"
    ? { err: null, confirmationStatus: "finalized" }
    : { err: { BlockhashNotFound: true }, confirmationStatus: "finalized" },
  scanPositions: async () => scan([position()]),
});
assert.strictEqual(partialExecution.outcome, "reconciliation_pending");
assert.strictEqual(partialExecution.retry, false);

let submissions = 0;
const submitOnceThenTimeout = async () => {
  submissions += 1;
  throw Object.assign(new Error("timeout"), { submissionStarted: true });
};
await submitOnceThenTimeout().catch(async (error) => {
  assert.strictEqual(classifyCloseSubmission({ submissionStarted: error.submissionStarted }), "ambiguous_submission");
  await reconcileAmbiguousCloseSubmission({
    positionAddress: POSITION,
    getSignatureStatus: async () => null,
    scanPositions: async () => scan([position()]),
  });
});
assert.strictEqual(submissions, 1, "ambiguous timeout must not cause a second submission");

const dlmmSource = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
const publicCloseBody = dlmmSource.slice(
  dlmmSource.indexOf("export async function closePosition"),
  dlmmSource.indexOf("async function _closePositionInner"),
);
assert.strictEqual(
  (publicCloseBody.match(/_closePositionInner\(/g) || []).length,
  1,
  "public close execution must make exactly one internal submission attempt",
);
assert.strictEqual(publicCloseBody.includes("for (let attempt"), false, "ambiguous close execution must not retry");
const localCloseBody = dlmmSource.slice(
  dlmmSource.indexOf("// ─── Step 1: Claim Fees"),
  dlmmSource.indexOf("// ─── Helpers"),
);
assert.ok(localCloseBody.includes("if (claimSubmissionStarted) throw e;"), "ambiguous claim must abort before close submission");
assert.ok(localCloseBody.includes("throw new Error(`Position liquidity preflight unavailable:"), "failed liquidity reads must abort instead of assuming an empty position");
assert.ok(localCloseBody.indexOf("Position liquidity preflight unavailable") < localCloseBody.indexOf("pool.closePosition({"), "liquidity preflight must fail before direct close construction");
assert.ok(localCloseBody.includes("submittedClaimSignatures"), "claim signatures must be tracked separately");
assert.ok(localCloseBody.includes("submittedCloseSignatures"), "close signatures must be tracked separately");
assert.ok(localCloseBody.includes("verifyExactPositionClosed(position_address)"), "close verification must query the exact finalized position account");
assert.ok(localCloseBody.includes("closeSignatureFromError(error)"), "expired close signature must be retained");
assert.ok(dlmmSource.includes("idempotencyKey: `close:${position_address}:${closeAttemptId}:10000`"), "relay idempotency must be attempt-scoped");
assert.ok(dlmmSource.includes("Position account preflight unavailable"), "preflight RPC errors must fail before submission");
assert.ok(dlmmSource.includes("closedApiSupplied ? await recordPerformance"), "provisional cached settlement must not be durably recorded");
assert.ok(dlmmSource.includes("closeSigned.map(signatureFromSignedTransaction)"), "relay close signatures must derive from close-phase signed bytes");

console.log("close remediation tests passed");
