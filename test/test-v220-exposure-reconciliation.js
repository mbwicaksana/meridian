import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildFilterSnapshot } from '../filter-snapshot.js';

import {
  completeExposureMigration,
  journalSignedTransaction,
  getLiveReservationSummary,
  loadExposureLedger,
  recordSendObservation,
  reserveBaseMintExposure,
  transitionExposureAttempt,
} from "../base-mint-exposures.js";
const STATE_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "exposure-reconciliation-state-"));
const STATE_PATH = path.join(STATE_DIRECTORY, "state.json");
process.env.MERIDIAN_STATE_PATH = STATE_PATH;
const { getExposureEntryAdmissionStatus, reconcileExposureAdmission } = await import("../tools/dlmm.js");
const { getTrackedPosition, projectReconciledTrackedPosition } = await import("../state.js");

test.beforeEach(() => fs.rmSync(STATE_PATH, { force: true }));
test.after(() => fs.rmSync(STATE_DIRECTORY, { recursive: true, force: true }));

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "exposure-restart-"));
  return {
    ledgerPath: path.join(directory, "ledger.json"),
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
  };
}

function scan(wallet, positions = []) {
  const now = new Date().toISOString();
  return {
    wallet,
    source: "rpc",
    positions,
    total_positions: positions.length,
    complete: true,
    partial: false,
    scan_complete: true,
    error: null,
    scan_error: null,
    source_observed_at: now,
    observed_at: now,
    scan_id: `scan-${wallet}-${now}`,
  };
}

function reserve(ledgerPath, wallet = "wallet-a", overrides = {}) {
  completeExposureMigration({
    wallet,
    scanId: "initial-scan",
    sourceObservedAt: "2026-08-08T00:00:00.000Z",
    completedAt: "2026-08-08T00:00:01.000Z",
    confirmedMints: [],
    ledgerPath,
  });
  reserveBaseMintExposure({
    wallet,
    baseMint: "mint-a",
    attemptId: "attempt-a",
    poolAddress: "pool-a",
    positionAddress: "position-a",
    canonicalAmountSol: 1,
    rawAdjustedAmountSol: 0.5,
    desiredAdjustedAmountSol: 0.5,
    adjustedAmountSol: 0.5,
    minimumDeploySol: 0.5,
    minimumClamped: false,
    submittedLamports: 500_000_000,
    explicitOverride: false,
    policyId: "policy",
    tokenCreatedAt: "2026-08-07T00:00:00.000Z",
    tokenAgeHours: 24,
    ageSource: "source",
    ageObservedAt: "2026-08-08T00:00:01.000Z",
    authorizedAt: "2026-08-08T00:00:01.000Z",
    multiplier: 1,
    ageTier: "gte_24h",
    canonicalSizingStatus: "sized",
    reservedAt: "2026-08-08T00:00:01.000Z",
    ledgerPath,
    ...overrides,
  });
}

function journal(ledgerPath, filterSnapshot = null) {
  journalSignedTransaction({
    filterSnapshot,
    wallet: "wallet-a",
    baseMint: "mint-a",
    attemptId: "attempt-a",
    signature: "signature-a",
    role: "create_and_add_liquidity",
    recentBlockhash: "blockhash-a",
    lastValidBlockHeight: 100,
    journaledAt: "2026-08-08T00:00:02.000Z",
    ledgerPath,
  });
}

function attempt(ledgerPath) {
  return loadExposureLedger({ ledgerPath }).wallets["wallet-a"].mints["mint-a"].attempts["attempt-a"];
}

test("migration commits one injected definitive scan atomically without network work under the ledger lock", async t => {
  const f = fixture();
  t.after(f.cleanup);
  let scanCalls = 0;
  const result = await reconcileExposureAdmission({
    walletAddress: "wallet-a",
    ledgerPath: f.ledgerPath,
    scanPositions: async () => {
      scanCalls++;
      assert.equal(fs.existsSync(`${f.ledgerPath}.lock`), false);
      return scan("wallet-a", [{ position: "position-old", pool: "pool-old", base_mint: "mint-old" }]);
    },
  });
  assert.equal(result.success, true);
  assert.equal(scanCalls, 1);
  const ledger = loadExposureLedger({ ledgerPath: f.ledgerPath });
  assert.equal(ledger.wallets["wallet-a"].migration_status, "complete");
  assert.equal(ledger.wallets["wallet-a"].mints["mint-old"].confirmed_exposure_count, 1);
});

test("restart confirms finalized nonzero expected liquidity exactly once", async t => {
  const f = fixture();
  t.after(f.cleanup);
  reserve(f.ledgerPath);
  journal(f.ledgerPath);
  recordSendObservation({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a",
    outcome: "accepted", observedAt: "2026-08-08T00:00:03.000Z", ledgerPath: f.ledgerPath,
  });
  const activeScan = scan("wallet-a", [{ position: "position-a", pool: "pool-a", base_mint: "mint-a" }]);
  const options = {
    walletAddress: "wallet-a",
    ledgerPath: f.ledgerPath,
    positionScan: activeScan,
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "finalized", err: null }] }),
    inspectExpectedPosition: async () => ({ state: "nonzero" }),
  };
  const first = await reconcileExposureAdmission(options);
  const second = await reconcileExposureAdmission(options);
  assert.equal(first.outcomes[0].outcome, "confirmed");
  assert.deepEqual(second.outcomes, []);
  assert.equal(attempt(f.ledgerPath).status, "confirmed");
  assert.deepEqual(attempt(f.ledgerPath).finalized_signatures, ["signature-a"]);
  assert.deepEqual(attempt(f.ledgerPath).finalized_nonzero_liquidity_evidence, {
    wallet: "wallet-a", pool_address: "pool-a", base_mint: "mint-a",
    position_address: "position-a", observed_at: options.positionScan.observed_at,
  });
  assert.equal(first.telemetry[0].exposure_ledger_revision, first.outcomes[0].revision);
  assert.equal(first.telemetry[0].age_tier, "gte_24h");
  assert.equal(first.telemetry[0].canonical_sizing_status, "sized");
  assert.equal(loadExposureLedger({ ledgerPath: f.ledgerPath }).wallets["wallet-a"].mints["mint-a"].confirmed_exposure_count, 1);
  const confirmedRestart = getLiveReservationSummary({ wallet: "wallet-a", ledgerPath: f.ledgerPath });
  assert.equal(confirmedRestart.reserved_position_slots, 0);
});

test("runtime reconciliation repairs an auto-tracked landed ambiguous deploy and releases its reservation", async t => {
  const f = fixture();
  t.after(f.cleanup);
  reserve(f.ledgerPath, "wallet-a", {
    canonicalAmountSol: 7.35,
    rawAdjustedAmountSol: 7.35,
    desiredAdjustedAmountSol: 7.35,
    adjustedAmountSol: 7.35,
    submittedLamports: 7_350_000_000,
  });
  const filter = buildFilterSnapshot({candidate:{pool:'pool-a',base:{mint:'mint-a'},mcap:348000,price_vs_ath_pct:81.23},
    screeningConfig:{},gmgnConfig:{},capturedAt:'2026-08-08T00:00:01.000Z'});
  assert.throws(() => journal(f.ledgerPath, {...filter,base_mint:'different'}));
  journal(f.ledgerPath,filter);
  recordSendObservation({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a",
    outcome: "accepted", observedAt: "2026-08-08T00:00:03.000Z", ledgerPath: f.ledgerPath,
  });
  transitionExposureAttempt({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "ambiguous",
    at: "2026-08-08T00:00:04.000Z", ledgerPath: f.ledgerPath,
  });
  projectReconciledTrackedPosition("position-a", {
    owner_wallet: "wallet-a",
    pool: "pool-a",
    amount_sol: 0,
  });

  const activeScan = scan("wallet-a", [{ position: "position-a", pool: "pool-a", base_mint: "mint-a" }]);
  const options = {
    walletAddress: "wallet-a",
    ledgerPath: f.ledgerPath,
    positionScan: activeScan,
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "finalized", err: null }] }),
    inspectExpectedPosition: async () => ({ state: "nonzero" }),
  };
  const first = await reconcileExposureAdmission(options);
  const second = await reconcileExposureAdmission(options);

  assert.equal(first.outcomes[0].outcome, "confirmed");
  assert.deepEqual(second.outcomes, []);
  assert.equal(attempt(f.ledgerPath).status, "confirmed");
  const reservations = getLiveReservationSummary({ wallet: "wallet-a", ledgerPath: f.ledgerPath });
  assert.equal(reservations.reserved_lamports, 0);
  assert.equal(reservations.reserved_position_slots, 0);
  const tracked = getTrackedPosition("position-a");
  assert.equal(tracked.base_mint, "mint-a");
  assert.equal(tracked.amount_sol, 7.35);
  assert.equal(tracked.exposure_attempt_id, "attempt-a");
  assert.equal(tracked.filter_snapshot.observed.price_as_pct_of_ath,81.23);
  assert.equal(tracked.signal_snapshot.mcap,348000);
});

test("reconciliation projects absent tracked state and persists fallback provenance", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const provenance = {
    schema_version: 2,
    entry_source: "opportunity_screening_fallback",
    opportunity_trigger_id: "trigger-fallback",
    opportunity_triggered_at: "2026-08-08T00:00:00.000Z",
    opportunity_candidate_pool: "11111111111111111111111111111111",
    opportunity_candidate_base_mint: "So11111111111111111111111111111111111111112",
    opportunity_original_candidate_pool: "Vote111111111111111111111111111111111111111",
    opportunity_original_candidate_base_mint: "Stake11111111111111111111111111111111111111",
    opportunity_exact_candidate_block_class: "transient",
    opportunity_evidence_fingerprint: "a".repeat(64),
    opportunity_config_revision: "b".repeat(64),
    opportunity_base_score: 70,
    opportunity_bonus: 5,
    opportunity_boosted_score: 75,
    opportunity_min_score: 65,
    opportunity_score_timeframe: "30m",
  };
  reserve(f.ledgerPath, "wallet-a", {
    baseMint: provenance.opportunity_candidate_base_mint,
    poolAddress: provenance.opportunity_candidate_pool,
    entryProvenance: provenance,
  });
  journalSignedTransaction({
    wallet: "wallet-a", baseMint: provenance.opportunity_candidate_base_mint, attemptId: "attempt-a",
    signature: "signature-a", role: "create_and_add_liquidity", recentBlockhash: "blockhash-a",
    lastValidBlockHeight: 100, journaledAt: "2026-08-08T00:00:02.000Z", ledgerPath: f.ledgerPath,
  });
  const result = await reconcileExposureAdmission({
    walletAddress: "wallet-a",
    ledgerPath: f.ledgerPath,
    positionScan: scan("wallet-a", [{
      position: "position-a", pool: provenance.opportunity_candidate_pool,
      base_mint: provenance.opportunity_candidate_base_mint,
    }]),
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "finalized", err: null }] }),
    inspectExpectedPosition: async () => ({ state: "nonzero" }),
  });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.outcomes[0].outcome, "confirmed");
  assert.equal(fs.existsSync(STATE_PATH), true);
  const tracked = getTrackedPosition("position-a");
  assert.equal(tracked.owner_wallet, "wallet-a");
  assert.equal(tracked.pool, provenance.opportunity_candidate_pool);
  assert.equal(tracked.entry_source, "opportunity_screening_fallback");
  assert.equal(tracked.opportunity_candidate_base_mint, provenance.opportunity_candidate_base_mint);
  assert.equal(tracked.opportunity_original_candidate_pool, provenance.opportunity_original_candidate_pool);
});

test("restart repairs false confirmed-absent when exact finalized liquidity exists", async t => {
  const f = fixture();
  t.after(f.cleanup);
  reserve(f.ledgerPath);
  journal(f.ledgerPath);
  recordSendObservation({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a",
    outcome: "accepted", observedAt: "2026-08-08T00:00:03.000Z", ledgerPath: f.ledgerPath,
  });
  transitionExposureAttempt({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "failed_confirmed_absent",
    at: "2026-08-08T00:00:04.000Z", ledgerPath: f.ledgerPath,
  });
  const result = await reconcileExposureAdmission({
    walletAddress: "wallet-a",
    ledgerPath: f.ledgerPath,
    positionScan: scan("wallet-a", [{ position: "position-a", pool: "pool-a", base_mint: "mint-a" }]),
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "finalized", err: null }] }),
    inspectExpectedPosition: async () => ({ state: "nonzero" }),
  });
  assert.equal(result.outcomes[0].outcome, "confirmed");
  assert.equal(attempt(f.ledgerPath).status, "confirmed");
  assert.equal(loadExposureLedger({ ledgerPath: f.ledgerPath }).wallets["wallet-a"].mints["mint-a"].confirmed_exposure_count, 1);
});

test("exact position evidence makes false confirmed-absent blocking while liquidity is uncertain", async t => {
  const f = fixture();
  t.after(f.cleanup);
  reserve(f.ledgerPath);
  journal(f.ledgerPath);
  transitionExposureAttempt({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "failed_confirmed_absent",
    at: "2026-08-08T00:00:04.000Z", ledgerPath: f.ledgerPath,
  });
  const result = await reconcileExposureAdmission({
    walletAddress: "wallet-a",
    ledgerPath: f.ledgerPath,
    positionScan: scan("wallet-a", [{ position: "position-a", pool: "pool-a", base_mint: "mint-a" }]),
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "finalized", err: null }] }),
    inspectExpectedPosition: async () => ({ state: "uncertain", reason: "rpc_lag" }),
  });
  assert.equal(result.outcomes[0].outcome, "uncertain");
  assert.equal(attempt(f.ledgerPath).status, "confirmation_pending");
  assert.equal(getLiveReservationSummary({ wallet: "wallet-a", ledgerPath: f.ledgerPath }).reserved_position_slots, 1);
});

test("reconciliation never demotes a finalized wide-range empty position to confirmed absent", async t => {
  const f = fixture();
  t.after(f.cleanup);
  reserve(f.ledgerPath);
  journal(f.ledgerPath);
  transitionExposureAttempt({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "partial_empty_position",
    at: "2026-08-08T00:00:03.000Z", ledgerPath: f.ledgerPath,
  });
  const result = await reconcileExposureAdmission({
    walletAddress: "wallet-a", ledgerPath: f.ledgerPath, positionScan: scan("wallet-a"),
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"] } }] }),
    inspectExpectedPosition: async () => ({ state: "absent" }),
  });
  assert.equal(result.outcomes[0].outcome, "uncertain");
  assert.equal(attempt(f.ledgerPath).status, "partial_empty_position");
});

test("restart releases definitively absent expired attempts and preserves uncertainty", async t => {
  const expired = fixture();
  const uncertain = fixture();
  t.after(expired.cleanup);
  t.after(uncertain.cleanup);
  for (const f of [expired, uncertain]) {
    reserve(f.ledgerPath);
    journal(f.ledgerPath);
    transitionExposureAttempt({
      wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "ambiguous",
      at: "2026-08-08T00:00:03.000Z", ledgerPath: f.ledgerPath,
    });
  }
  const common = {
    walletAddress: "wallet-a",
    positionScan: scan("wallet-a"),
    getSignatureStatuses: async () => ({ value: [null] }),
    inspectExpectedPosition: async () => ({ state: "absent" }),
  };
  const released = await reconcileExposureAdmission({ ...common, ledgerPath: expired.ledgerPath, getBlockHeight: async () => 101, getTransaction: async () => null });
  const preserved = await reconcileExposureAdmission({ ...common, ledgerPath: uncertain.ledgerPath, getBlockHeight: async () => 100 });
  assert.equal(released.outcomes[0].outcome, "released_confirmed_absent");
  assert.equal(attempt(expired.ledgerPath).status, "failed_confirmed_absent");
  assert.equal(preserved.outcomes[0].outcome, "uncertain");
  assert.equal(attempt(uncertain.ledgerPath).status, "ambiguous");
  const unresolvedRestart = getLiveReservationSummary({ wallet: "wallet-a", ledgerPath: uncertain.ledgerPath });
  assert.equal(unresolvedRestart.reserved_position_slots, 1);
  const resolvedRestart = getLiveReservationSummary({ wallet: "wallet-a", ledgerPath: expired.ledgerPath });
  assert.equal(resolvedRestart.reserved_position_slots, 0);
});

test("startup reconciliation failure disables only entry admission", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const result = await reconcileExposureAdmission({
    startup: true,
    walletAddress: "wallet-a",
    ledgerPath: f.ledgerPath,
    scanPositions: async () => ({ wallet: "wallet-a", source: "rpc", positions: [], complete: false }),
  });
  assert.equal(result.success, false);
  assert.equal(getExposureEntryAdmissionStatus().enabled, false);
  assert.equal(getExposureEntryAdmissionStatus().block_code, "exposure_reconciliation_required");
});

test("runtime reconciliation can restore entry admission after startup failure", async t => {
  const f = fixture();
  t.after(f.cleanup);
  await reconcileExposureAdmission({
    startup: true,
    walletAddress: "wallet-a",
    ledgerPath: f.ledgerPath,
    scanPositions: async () => ({ wallet: "wallet-a", source: "rpc", positions: [], complete: false }),
  });
  assert.equal(getExposureEntryAdmissionStatus().enabled, false);

  const result = await reconcileExposureAdmission({
    walletAddress: "wallet-a",
    updateAdmission: true,
    ledgerPath: f.ledgerPath,
    positionScan: scan("wallet-a"),
  });
  assert.equal(result.success, true);
  assert.equal(getExposureEntryAdmissionStatus().enabled, true);
});
