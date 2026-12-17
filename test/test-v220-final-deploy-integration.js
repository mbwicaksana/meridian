import assert from "node:assert/strict";
import fs from "node:fs";

import {
  applyLiveDeployReservations,
  authorizePreSignSolBalance,
  classifyPositionLiquidity,
  classifyPreSignPolicyTransition,
  positionHasNonzeroLiquidity,
  selectDeployFailureStatus,
  tokenAgeEvidenceFromPoolDetail,
} from "../tools/dlmm.js";
import { applyBaseMintAgeAwareSizing, resolveDeploySizing } from "../deploy-sizing.js";

const mint = "So11111111111111111111111111111111111111112";
const observedAt = "2026-08-08T12:00:00.000Z";

const evidence = tokenAgeEvidenceFromPoolDetail({
  token_x: { address: mint, created_at: Date.parse(observedAt) - 6 * 60 * 60 * 1000 },
}, mint, observedAt);
assert.equal(evidence.base_mint, mint);
assert.equal(evidence.token_age_hours, 6);
assert.equal(evidence.age_source, "meteora_pool_detail");
assert.equal(tokenAgeEvidenceFromPoolDetail({ token_x: { address: "other", created_at: 1 } }, mint, observedAt), null);
assert.equal(tokenAgeEvidenceFromPoolDetail({ token_x: { address: mint, created_at: "bad" } }, mint, observedAt), null);
assert.ok(tokenAgeEvidenceFromPoolDetail({ token_x: { address: mint, created_at: Date.parse(observedAt) / 1000 } }, mint, observedAt));

const doomMint = "Gymbmn9wwMKe4NnmVceyyfpncp9arbwPfSdBsyY9pump";
const doomEvidence = tokenAgeEvidenceFromPoolDetail({
  token_x: { address: doomMint, created_at: 1785781477000 },
}, doomMint, "2026-08-09T00:42:37.000Z");
assert.equal(doomEvidence.token_created_at, "2026-08-03T18:24:37.000Z");
assert.ok(doomEvidence.token_age_hours > 24);

assert.deepEqual(classifyPreSignPolicyTransition({ adjusted_amount_lamports: 2 }, { status: "age_adjusted", adjusted_amount_lamports: 1 }), { action: "rebuild", block_code: null });
assert.deepEqual(classifyPreSignPolicyTransition({ adjusted_amount_lamports: 2 }, { status: "age_adjusted", adjusted_amount_lamports: 1 }, { liquiditySubmissionStarted: true }), { action: "block", block_code: "age_policy_changed_during_submission" });
assert.deepEqual(classifyPreSignPolicyTransition({}, { status: "blocked", block_code: "token_above_maximum_age" }), { action: "block", block_code: "token_above_maximum_age" });

const wallet = "Wallet1111111111111111111111111111111111111";
const adjusted = applyLiveDeployReservations({
  wallet,
  sol: 4,
  sol_price: 80,
  total_usd: 320,
  tokens: [{ symbol: "SOL", balance: 4, usd: 320 }],
}, {
  wallet,
  complete: true,
  partial: false,
  scan_complete: true,
  source_observed_at: observedAt,
  total_positions: 3,
  positions: [0, 1, 2].map(index => ({
    position: `position-${index}`,
    pool: `pool-${index}`,
    base_mint: `mint-${index}`,
  })),
}, { reserved_lamports: 500_000_000, reserved_position_slots: 1 });
assert.equal(adjusted.walletBalance.sol, 3.5);
assert.equal(adjusted.positionScan.total_positions, 4);
assert.equal(adjusted.positionScan.positions[3].valuation_complete, true);
assert.equal(adjusted.positionScan.positions[3]._live_deploy_reservation, true);
const sizing = resolveDeploySizing(adjusted.walletBalance, adjusted.positionScan, {
  activePositionTierSizingEnabled: true,
  maxPositions: 8,
  maxDeployAmount: 2,
  fallbackMaxDeployAmount: 0.7,
  deployAmountSol: 0.5,
  gasReserve: 0.2,
  positionSizePct: 0.35,
}, observedAt);
assert.equal(sizing.status, "active_position_tier_allocation");
assert.equal(sizing.active_positions, 4);
assert.equal(sizing.reserved_position_slots, 1);
assert.equal(sizing.allocation_tier, "retained_capital");
assert.equal(sizing.allocation_divisor, 1);
assert.equal(sizing.deployable_free_sol, 3.3);
assert.equal(sizing.amount_sol, 2);
const adjustedSizing = applyBaseMintAgeAwareSizing(sizing, {
  activeWallet: wallet,
  baseMint: mint,
  confirmedExposureCount: 0,
  tokenAgeEvidence: evidence,
  authorizedAt: observedAt,
  deployAmountSol: 0.5,
  exposureLedgerRevision: 1,
});
assert.equal(adjustedSizing.canonical_sizing_status, "active_position_tier_allocation");
assert.equal(adjustedSizing.canonical_amount_sol, 2);
assert.equal(adjustedSizing.multiplier, 0.5);
assert.equal(adjustedSizing.desired_adjusted_amount_sol, 1);
assert.equal(adjustedSizing.adjusted_amount_sol, 1);
assert.equal(adjustedSizing.applied_count, 1);
assert.equal(adjustedSizing.active_positions, 4);
assert.equal(adjustedSizing.reserved_position_slots, 1);
assert.equal(adjustedSizing.allocation_tier, "retained_capital");
assert.equal(adjustedSizing.allocation_divisor, 1);

const legacySizing = resolveDeploySizing({ ...adjusted.walletBalance, sol: 4 }, {
  ...adjusted.positionScan,
  total_positions: 3,
  positions: adjusted.positionScan.positions.slice(0, 3),
}, {
  activePositionTierSizingEnabled: false,
  maxPositions: 4,
  maxDeployAmount: 10,
  fallbackMaxDeployAmount: 0.7,
  deployAmountSol: 0.5,
  gasReserve: 0.1,
  positionSizePct: 1,
}, observedAt);
assert.equal(legacySizing.status, "remaining_slots_allocation");
assert.equal(legacySizing.allocation_divisor, 1);
assert.equal(legacySizing.amount_sol, 3.9);
const legacyPolicy = applyBaseMintAgeAwareSizing(legacySizing, {
  firstExposureSizing: { enabled: false, tokenAgeHoursBelow: 24, sizeMultiplier: 0.5 },
  activeWallet: wallet,
  baseMint: mint,
  confirmedExposureCount: 0,
  tokenAgeEvidence: evidence,
  authorizedAt: observedAt,
  deployAmountSol: 0.5,
  exposureLedgerRevision: 1,
  ageAwareSizingEnabled: false,
});
assert.equal(legacyPolicy.status, "canonical_passthrough");
assert.equal(legacyPolicy.multiplier, 1);
assert.equal(legacyPolicy.canonical_amount_sol, 3.9);
assert.equal(legacyPolicy.adjusted_amount_sol, 3.9);
assert.equal(legacyPolicy.raw_adjusted_amount_sol, 3.9);

const threePositionSizing = resolveDeploySizing({ ...adjusted.walletBalance, sol: 4 }, {
  ...adjusted.positionScan,
  total_positions: 2,
  positions: adjusted.positionScan.positions.slice(0, 2),
}, {
  activePositionTierSizingEnabled: false,
  maxPositions: 3,
  maxDeployAmount: 10,
  fallbackMaxDeployAmount: 0.7,
  deployAmountSol: 0.5,
  gasReserve: 0.1,
  positionSizePct: 1,
}, observedAt);
assert.equal(threePositionSizing.status, "remaining_slots_allocation");
assert.equal(threePositionSizing.allocation_divisor, 1);
assert.equal(threePositionSizing.amount_sol, 3.9);
const twoPositionSizing = resolveDeploySizing({ ...adjusted.walletBalance, sol: 4 }, {
  ...adjusted.positionScan,
  total_positions: 1,
  positions: adjusted.positionScan.positions.slice(0, 1),
}, {
  activePositionTierSizingEnabled: false,
  maxPositions: 2,
  maxDeployAmount: 10,
  fallbackMaxDeployAmount: 0.7,
  deployAmountSol: 0.5,
  gasReserve: 0.1,
  positionSizePct: 1,
}, observedAt);
assert.equal(twoPositionSizing.status, "remaining_slots_allocation");
assert.equal(twoPositionSizing.allocation_divisor, 1);
assert.equal(twoPositionSizing.amount_sol, 3.9);
const twoPositionPolicy = applyBaseMintAgeAwareSizing(twoPositionSizing, {
  activeWallet: wallet,
  baseMint: mint,
  confirmedExposureCount: 0,
  tokenAgeEvidence: evidence,
  authorizedAt: observedAt,
  deployAmountSol: 0.5,
  exposureLedgerRevision: 1,
  ageAwareSizingEnabled: false,
});
assert.equal(twoPositionPolicy.status, "age_adjusted");
assert.equal(twoPositionPolicy.adjusted_amount_sol, 1.95);
for (const [hours, count] of [[6, 0], [12, 0], [12, 1], [24, 0], [24, 1]]) {
  const at = new Date(Date.parse(observedAt) + hours * 60 * 60 * 1000).toISOString();
  const policy = applyBaseMintAgeAwareSizing(legacySizing, {
    activeWallet: wallet,
    baseMint: mint,
    confirmedExposureCount: count,
    tokenAgeEvidence: { ...evidence, token_created_at: observedAt, token_age_hours: hours, age_observed_at: at },
    authorizedAt: at,
    deployAmountSol: 0.5,
    exposureLedgerRevision: 1,
    ageAwareSizingEnabled: false,
  });
  const reduced = count === 0 && hours < 24;
  assert.equal(policy.status, reduced ? "age_adjusted" : "canonical_passthrough");
  assert.equal(policy.multiplier, reduced ? 0.5 : 1);
  assert.equal(policy.adjusted_amount_sol, reduced ? 1.95 : 3.9);
  assert.equal(policy.exposure_classification, count === 0 ? "first" : "repeat");
}

const reservations = {
  attempts: [
    { attempt_id: "current", reserves_capital: true, submitted_lamports: 500_000_000 },
    { attempt_id: "other", reserves_capital: true, submitted_lamports: 700_000_000 },
    { attempt_id: "empty", reserves_capital: false, submitted_lamports: 900_000_000 },
  ],
};
assert.equal(authorizePreSignSolBalance({ walletSol: 1.4, requiredSol: 0.5, gasReserveSol: 0.2, reservations, attemptId: "current" }), true);
assert.equal(authorizePreSignSolBalance({ walletSol: 1.39, requiredSol: 0.5, gasReserveSol: 0.2, reservations, attemptId: "current" }), false);
assert.equal(authorizePreSignSolBalance({ walletSol: 1.4, requiredSol: 0.5, gasReserveSol: 0.2, reservations, attemptId: "explicit-current" }), false);

assert.equal(selectDeployFailureStatus({ finalizedFailure: true, submissionStarted: true, emptyPositionFinalized: true }), "partial_empty_position");
assert.equal(selectDeployFailureStatus({ finalizedFailure: true, submissionStarted: true, emptyPositionFinalized: false }), "failed_confirmed_absent");

assert.equal(positionHasNonzeroLiquidity({ positionData: { positionBinData: [{ positionLiquidity: "1" }] } }), true);
assert.equal(positionHasNonzeroLiquidity({ positionData: { totalXAmount: "0", totalYAmount: "2" } }), true);
assert.equal(positionHasNonzeroLiquidity({ positionData: { positionBinData: [], totalXAmount: "0", totalYAmount: "0" } }), false);
assert.equal(classifyPositionLiquidity(null), "uncertain");
assert.equal(classifyPositionLiquidity({ positionData: null }), "uncertain");
assert.equal(classifyPositionLiquidity({ positionData: { positionBinData: [], totalXAmount: "0", totalYAmount: "0" } }), "zero");
assert.equal(classifyPositionLiquidity({ positionData: { totalYAmount: "2" } }), "nonzero");

const source = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
const submitStart = source.indexOf("const submitTransaction = async");
const submitEnd = source.indexOf("try {\n    const txHashes", submitStart);
const submit = source.slice(submitStart, submitEnd);
assert.ok(submit.indexOf("journalSignedTransaction") < submit.indexOf("broadcastAndConfirmDeployTransaction"));
assert.ok(submit.indexOf("assertSubmitBalance") < submit.indexOf("journalSignedTransaction"));
assert.ok(submit.includes("broadcastAndConfirmDeployTransaction"));
assert.ok(submit.includes('getLatestBlockhash("confirmed")'));
assert.ok(submit.includes("DEPLOY_STANDARD_MAX_REPLACEMENTS"));
assert.ok(submit.includes('role === "create_and_add_liquidity"'));
assert.ok(submit.includes("classifyExpiredUnlandedDeployEvidence"));
assert.match(source, /getAccountInfo\(newPosition\.publicKey, "finalized"\)/);
assert.match(source, /block_code = "sizing_config_changed"/);
assert.match(source, /ageAwareSizingEnabled: sizingConfig\.activePositionTierSizingEnabled/);
assert.match(source, /gasReserveSol: sizingConfig\.gasReserve/);
assert.ok(source.indexOf("const finalSizingConfig = sizingConfigFrom(config)") < source.indexOf("const raw = signDeployTransaction"));
const confirmationIndex = source.indexOf("const confirmation = confirmBaseMintExposure", submitEnd);
const projectionIndex = source.indexOf("projectConfirmedPosition(finalizedPosition);", confirmationIndex);
assert.ok(confirmationIndex > submitEnd && projectionIndex > confirmationIndex);
assert.ok(source.indexOf('finalizedPosition.state !== "nonzero"', submitEnd) < confirmationIndex);
assert.ok(source.includes('block_code: "finalized_position_pending"'));
assert.ok(source.includes("exposure_attempt_id: attemptId"));
assert.ok(source.includes("opportunity_trigger_id: entryProvenance?.opportunity_trigger_id"));
assert.ok(source.includes("entryProvenance,"));
assert.ok(source.includes("entry_provenance: entryProvenance"));
assert.ok(source.includes("projectTrackedPosition(attempt.position_address"));
assert.ok(source.includes("entry_provenance: attempt.entry_provenance"));
assert.ok(source.includes("sizing_decision_id: sizingDecisionId"));
assert.ok(source.includes("event: \"deploy_sizing\",\n    sizing_decision_id: sizingDecisionId"));
const preSignStart = source.indexOf("const assertSubmitBalance");
assert.ok(source.indexOf("assertDeployOutsideBlackout()", preSignStart) < source.indexOf("getWalletBalances()", preSignStart));

console.log("v2.2.0 final deploy integration behavioral tests passed");
