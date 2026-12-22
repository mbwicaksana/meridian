import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  BASE_MINT_EXPOSURES_PATH,
  EXPOSURE_ERROR_CODES,
  ExposureLedgerError,
  acquireWalletDeploymentLease,
  allowlistExposureTelemetry,
  beginExposureMigration,
  classifyBaseMintExposure,
  completeExposureMigration,
  confirmBaseMintExposure,
  createEmptyExposureLedger,
  createScreenExposureReader,
  getExposureLedgerPath,
  getLiveReservationSummary,
  getMigrationStatus,
  journalSignedTransaction,
  listBlockingExposureAttempts,
  loadExposureLedger,
  normalizeEntryProvenance,
  recordSendObservation,
  reserveBaseMintExposure,
  transitionExposureAttempt,
  updateExposureReservationPolicy,
  validateExposureLedger,
  withWalletDeploymentLease,
} from "../base-mint-exposures.js";
import { buildFilterSnapshot } from '../filter-snapshot.js';
import { guardSettings,youngExposureDecision } from '../entry-guards.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODULE_URL = pathToFileURL(path.join(ROOT, "base-mint-exposures.js")).href;
const T0 = "2026-08-08T00:00:00.000Z";
const T1 = "2026-08-08T00:00:01.000Z";
const T2 = "2026-08-08T00:00:02.000Z";
const T3 = "2026-08-08T00:00:03.000Z";
const OPPORTUNITY_PROVENANCE = Object.freeze({
  schema_version: 2,
  entry_source: "opportunity_poller",
  opportunity_trigger_id: "trigger-a",
  opportunity_triggered_at: T0,
  opportunity_candidate_pool: "11111111111111111111111111111111",
  opportunity_candidate_base_mint: "So11111111111111111111111111111111111111112",
  opportunity_evidence_fingerprint: "a".repeat(64),
  opportunity_config_revision: "b".repeat(64),
  opportunity_base_score: 70,
  opportunity_bonus: 5,
  opportunity_boosted_score: 75,
  opportunity_min_score: 65,
  opportunity_score_timeframe: "30m",
  opportunity_score_components: { trading: 80 },
});

const FALLBACK_PROVENANCE = Object.freeze({
  ...OPPORTUNITY_PROVENANCE,
  entry_source: "opportunity_screening_fallback",
  opportunity_candidate_pool: "Vote111111111111111111111111111111111111111",
  opportunity_candidate_base_mint: "Stake11111111111111111111111111111111111111",
  opportunity_original_candidate_pool: OPPORTUNITY_PROVENANCE.opportunity_candidate_pool,
  opportunity_original_candidate_base_mint: OPPORTUNITY_PROVENANCE.opportunity_candidate_base_mint,
  opportunity_exact_candidate_block_class: "transient",
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "base-mint-exposures-"));
  return {
    directory,
    ledgerPath: path.join(directory, "runtime", "base-mint-exposures.json"),
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
  };
}

function migrate(ledgerPath, wallet = "wallet-a", mints = []) {
  beginExposureMigration({ wallet, scanId: `scan-${wallet}`, sourceObservedAt: T0, ledgerPath });
  return completeExposureMigration({ wallet, scanId: `scan-${wallet}`, sourceObservedAt: T0, completedAt: T1, confirmedMints: mints, ledgerPath });
}

function reservation(ledgerPath, overrides = {}) {
  return {
    wallet: "wallet-a",
    baseMint: "mint-a",
    attemptId: "attempt-a",
    poolAddress: "pool-a",
    positionAddress: null,
    canonicalAmountSol: 1.4,
    rawAdjustedAmountSol: 0.35,
    desiredAdjustedAmountSol: 0.35,
    adjustedAmountSol: 0.5,
    minimumDeploySol: 0.5,
    minimumClamped: true,
    submittedLamports: 500_000_000,
    explicitOverride: false,
    policyId: "BASE_MINT_AGE_AWARE_SIZING_V1",
    tokenCreatedAt: "2026-08-07T17:36:00.000Z",
    tokenAgeHours: 6.4,
    ageSource: "meteora_pool_detail",
    ageObservedAt: T1,
    authorizedAt: T1,
    multiplier: 0.25,
    reservedAt: T1,
    ledgerPath,
    ...overrides,
  };
}

function journal(ledgerPath, overrides = {}) {
  return journalSignedTransaction({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a",
    signature: "signature-a", role: "create_position", recentBlockhash: "blockhash-a",
    lastValidBlockHeight: 123, positionAddress: "position-a", journaledAt: T2,
    ledgerPath, ...overrides,
  });
}

function assertCode(fn, code) {
  assert.throws(fn, error => error instanceof ExposureLedgerError && error.code === code);
}

async function childReserve(ledgerPath, baseMint, attemptId) {
  const source = `
    import { reserveBaseMintExposure } from ${JSON.stringify(MODULE_URL)};
    const [ledgerPath, baseMint, attemptId] = process.argv.slice(1);
    const now = "${T2}";
    try {
      const result = reserveBaseMintExposure({
        wallet: "wallet-a", baseMint, attemptId, poolAddress: "pool-" + baseMint,
        canonicalAmountSol: 1, rawAdjustedAmountSol: 0.5, desiredAdjustedAmountSol: 0.5,
        adjustedAmountSol: 0.5, minimumDeploySol: 0.5, minimumClamped: false,
        submittedLamports: 500000000, explicitOverride: false,
        policyId: "BASE_MINT_AGE_AWARE_SIZING_V1", tokenCreatedAt: "2026-08-07T00:00:00.000Z",
        tokenAgeHours: 24, ageSource: "meteora_pool_detail", ageObservedAt: now,
        authorizedAt: now, multiplier: 1, reservedAt: now, ledgerPath,
      });
      process.stdout.write(JSON.stringify({ ok: true, classification: result.classification }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error.code }));
    }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source, ledgerPath, baseMint, attemptId], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) reject(new Error(`child exited ${code}: ${stderr}`));
      else resolve(JSON.parse(stdout));
    });
  });
}

test("canonical path is module-relative, absolute, cwd-independent, and env-overridable", () => {
  assert.equal(BASE_MINT_EXPOSURES_PATH, path.join(ROOT, "base-mint-exposures.json"));
  assert.equal(path.isAbsolute(BASE_MINT_EXPOSURES_PATH), true);
  assert.equal(getExposureLedgerPath({ BASE_MINT_EXPOSURES_PATH: "var/exposures.json" }), path.join(ROOT, "var/exposures.json"));
  assert.equal(getExposureLedgerPath({ BASE_MINT_EXPOSURES_PATH: "/tmp/exposures.json" }), "/tmp/exposures.json");
});

test("empty ledger has strict schema and unknown or malformed fields fail closed", () => {
  assert.deepEqual(validateExposureLedger(createEmptyExposureLedger()), { schema_version: 1, revision: 0, wallets: {} });
  assertCode(() => validateExposureLedger({ ...createEmptyExposureLedger(), extra: true }), EXPOSURE_ERROR_CODES.INVALID);
  assertCode(() => validateExposureLedger({ schema_version: 2, revision: 0, wallets: {} }), EXPOSURE_ERROR_CODES.INVALID);
  assertCode(() => validateExposureLedger({ schema_version: 1, revision: -1, wallets: {} }), EXPOSURE_ERROR_CODES.INVALID);
});

test("entry provenance is strictly normalized and optional for existing v1 ledgers", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  const legacy = reserveBaseMintExposure(reservation(f.ledgerPath));
  assert.equal(Object.hasOwn(legacy.attempt, "entry_provenance"), false);
  transitionExposureAttempt({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "failed_pre_submit", at: T2, ledgerPath: f.ledgerPath });
  const persisted = reserveBaseMintExposure(reservation(f.ledgerPath, {
    baseMint: OPPORTUNITY_PROVENANCE.opportunity_candidate_base_mint,
    poolAddress: OPPORTUNITY_PROVENANCE.opportunity_candidate_pool,
    attemptId: "attempt-provenance",
    entryProvenance: OPPORTUNITY_PROVENANCE,
  }));
  assert.deepEqual(persisted.attempt.entry_provenance, {
    ...OPPORTUNITY_PROVENANCE,
    exposure_attempt_id: "attempt-provenance",
  });
  assertCode(() => normalizeEntryProvenance({ ...OPPORTUNITY_PROVENANCE, model_note: "untrusted" }), EXPOSURE_ERROR_CODES.INVALID);
  assertCode(() => normalizeEntryProvenance({ ...OPPORTUNITY_PROVENANCE, opportunity_bonus: "5" }), EXPOSURE_ERROR_CODES.INVALID);
});

test("fallback provenance binds actual fallback identity and persists without lightning source", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  const persisted = reserveBaseMintExposure(reservation(f.ledgerPath, {
    baseMint: FALLBACK_PROVENANCE.opportunity_candidate_base_mint,
    poolAddress: FALLBACK_PROVENANCE.opportunity_candidate_pool,
    attemptId: "attempt-fallback",
    entryProvenance: FALLBACK_PROVENANCE,
  }));
  assert.equal(persisted.attempt.pool_address, FALLBACK_PROVENANCE.opportunity_candidate_pool);
  assert.equal(persisted.attempt.entry_provenance.opportunity_candidate_base_mint, FALLBACK_PROVENANCE.opportunity_candidate_base_mint);
  assert.equal(persisted.attempt.entry_provenance.entry_source, "opportunity_screening_fallback");
  assert.notEqual(persisted.attempt.entry_provenance.entry_source, "opportunity_poller");
  assert.equal(loadExposureLedger({ ledgerPath: f.ledgerPath }).wallets["wallet-a"]
    .mints[FALLBACK_PROVENANCE.opportunity_candidate_base_mint].attempts["attempt-fallback"]
    .entry_provenance.opportunity_original_candidate_pool, OPPORTUNITY_PROVENANCE.opportunity_candidate_pool);
  transitionExposureAttempt({
    wallet: "wallet-a",
    baseMint: FALLBACK_PROVENANCE.opportunity_candidate_base_mint,
    attemptId: "attempt-fallback",
    status: "failed_pre_submit",
    at: T2,
    ledgerPath: f.ledgerPath,
  });
  assertCode(() => reserveBaseMintExposure(reservation(f.ledgerPath, {
    baseMint: FALLBACK_PROVENANCE.opportunity_candidate_base_mint,
    poolAddress: OPPORTUNITY_PROVENANCE.opportunity_candidate_pool,
    attemptId: "attempt-fallback-mismatch",
    entryProvenance: FALLBACK_PROVENANCE,
  })), EXPOSURE_ERROR_CODES.INVALID);
  assertCode(() => normalizeEntryProvenance({
    ...FALLBACK_PROVENANCE,
    opportunity_original_candidate_pool: undefined,
  }), EXPOSURE_ERROR_CODES.INVALID);
  assertCode(() => normalizeEntryProvenance({
    ...FALLBACK_PROVENANCE,
    opportunity_original_candidate_pool: FALLBACK_PROVENANCE.opportunity_candidate_pool,
    opportunity_original_candidate_base_mint: FALLBACK_PROVENANCE.opportunity_candidate_base_mint,
  }), EXPOSURE_ERROR_CODES.INVALID);
});

test("missing ledger reads empty, but corrupt, truncated, schema-mismatched, and unavailable ledgers fail closed", t => {
  const f = fixture();
  t.after(f.cleanup);
  assert.deepEqual(loadExposureLedger({ ledgerPath: f.ledgerPath }), createEmptyExposureLedger());
  fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
  for (const contents of ["{", "null", JSON.stringify({ schema_version: 99, revision: 0, wallets: {} })]) {
    fs.writeFileSync(f.ledgerPath, contents);
    assertCode(() => loadExposureLedger({ ledgerPath: f.ledgerPath }), EXPOSURE_ERROR_CODES.INVALID);
  }
  const unavailable = path.join(f.directory, "not-a-directory");
  fs.writeFileSync(unavailable, "x");
  assertCode(() => loadExposureLedger({ ledgerPath: path.join(unavailable, "ledger.json") }), EXPOSURE_ERROR_CODES.UNAVAILABLE);
});

test("writes use 0700 directory, 0600 ledger and lock permissions and remove lock/temp artifacts", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  const directoryMode = fs.statSync(path.dirname(f.ledgerPath)).mode & 0o777;
  const fileMode = fs.statSync(f.ledgerPath).mode & 0o777;
  assert.equal(directoryMode, 0o700);
  assert.equal(fileMode, 0o600);
  assert.equal(fs.existsSync(`${f.ledgerPath}.lock`), false);
  assert.deepEqual(fs.readdirSync(path.dirname(f.ledgerPath)).filter(name => name.endsWith(".tmp")), []);
});

test("revision CAS advances monotonically and stale expected revision preserves current data", t => {
  const f = fixture();
  t.after(f.cleanup);
  const seeding = beginExposureMigration({ wallet: "wallet-a", scanId: "scan-a", sourceObservedAt: T0, ledgerPath: f.ledgerPath, expectedRevision: 0 });
  assert.equal(seeding.revision, 1);
  assertCode(() => completeExposureMigration({
    wallet: "wallet-a", scanId: "scan-a", sourceObservedAt: T0, completedAt: T1,
    ledgerPath: f.ledgerPath, expectedRevision: 0,
  }), EXPOSURE_ERROR_CODES.PERSISTENCE);
  assert.equal(loadExposureLedger({ ledgerPath: f.ledgerPath }).revision, 1);
  assert.equal(getMigrationStatus("wallet-a", { ledgerPath: f.ledgerPath }).migration_status, "seeding");
});

test("migration records uninitialized, seeding, complete and idempotently seeds exact mints", t => {
  const f = fixture();
  t.after(f.cleanup);
  assert.equal(getMigrationStatus("wallet-a", { ledgerPath: f.ledgerPath }).migration_status, "uninitialized");
  beginExposureMigration({ wallet: "wallet-a", scanId: "scan-a", sourceObservedAt: T0, ledgerPath: f.ledgerPath });
  assert.equal(getMigrationStatus("wallet-a", { ledgerPath: f.ledgerPath }).migration_status, "seeding");
  const first = completeExposureMigration({ wallet: "wallet-a", scanId: "scan-a", sourceObservedAt: T0, completedAt: T1, confirmedMints: ["mint-old"], ledgerPath: f.ledgerPath });
  const replay = completeExposureMigration({ wallet: "wallet-a", scanId: "scan-a", sourceObservedAt: T0, completedAt: T1, confirmedMints: ["mint-old"], ledgerPath: f.ledgerPath });
  assert.equal(first.idempotent, false);
  assert.equal(replay.idempotent, true);
  assert.equal(classifyBaseMintExposure({ wallet: "wallet-a", baseMint: "mint-old", ledgerPath: f.ledgerPath }).classification, "repeat");
  assert.equal(classifyBaseMintExposure({ wallet: "wallet-a", baseMint: "mint-new", ledgerPath: f.ledgerPath }).classification, "first");
});

test("reservation requires completed wallet migration and classifies by wallet plus exact mint", t => {
  const f = fixture();
  t.after(f.cleanup);
  assertCode(() => reserveBaseMintExposure(reservation(f.ledgerPath)), EXPOSURE_ERROR_CODES.RECONCILIATION);
  migrate(f.ledgerPath, "wallet-a", ["mint-a"]);
  migrate(f.ledgerPath, "wallet-b", []);
  const repeat = reserveBaseMintExposure(reservation(f.ledgerPath));
  const firstOtherWallet = reserveBaseMintExposure(reservation(f.ledgerPath, {
    wallet: "wallet-b", attemptId: "attempt-b", poolAddress: "another-pool",
  }));
  assert.equal(repeat.classification, "repeat");
  assert.equal(firstOtherWallet.classification, "first");
  assert.equal(repeat.attempt.exposure_classification, "repeat");
  assert.equal(repeat.attempt.confirmed_exposure_count_before, 1);
});

test("failed pre-submit releases same-mint blocker without establishing exposure", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  reserveBaseMintExposure(reservation(f.ledgerPath));
  transitionExposureAttempt({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "failed_pre_submit", at: T2, ledgerPath: f.ledgerPath });
  const next = reserveBaseMintExposure(reservation(f.ledgerPath, { attemptId: "attempt-b", reservedAt: T3 }));
  assert.equal(next.classification, "first");
  assert.equal(next.confirmed_exposure_count_before, 0);
});

test('the calendar anchor and distinct refreshed quotes survive signed journal recovery without counting a submission as exposure',t=>{
  const f=fixture();t.after(f.cleanup);
  migrate(f.ledgerPath,'wallet-a',['mint-old']);
  const wallet='wallet-a',baseMint='mint-a';
  const check=createScreenExposureReader(wallet,f.ledgerPath);
  assert.equal(check({wallet,baseMint:'mint-old'}).confirmed_exposure_count,1);
  assert.equal(check({wallet:'wallet-b',baseMint}),null);
  reserveBaseMintExposure(reservation(f.ledgerPath,{canonicalSizingStatus:'wallet_calendar_allocation',canonicalAmountSol:10,
    rawAdjustedAmountSol:5,desiredAdjustedAmountSol:5,adjustedAmountSol:4.99,submittedLamports:4990000000,
    multiplier:.5,minimumClamped:false,positionAddress:'position-a'}));
  const filterSnapshot=buildFilterSnapshot({candidate:{pool:'pool-a',base:{mint:baseMint}},capturedAt:T1,
    screeningConfig:{fixedSlotAllocation:{enabled:true},youngLowMarketCapGuard:{mode:'live'}}});
  Object.assign(filterSnapshot.observed,{calendar_captured_at:T0,calendar_balance_lamports:30e9,calendar_slot_sol:10,
    calendar_slot_count:3,calendar_cap_sol:10,calendar_gas_reserve_sol:.15,calendar_available_limit_sol:4.99,calendar_final_sol:4.99,
    guard_young_first:true,guard_young_low_mcap_hit:false,guard_young_mcap_usd:235000,guard_young_mcap_at:T2});
  journal(f.ledgerPath,{filterSnapshot,role:'create_and_add_liquidity'});
  Object.assign(filterSnapshot.observed,{guard_young_mcap_usd:226000,guard_young_mcap_at:T3});
  journal(f.ledgerPath,{filterSnapshot,signature:'signature-b',role:'create_and_add_liquidity',recentBlockhash:'blockhash-b',journaledAt:T3});
  const m=loadExposureLedger({ledgerPath:f.ledgerPath}).wallets[wallet].mints[baseMint];
  assert.equal(createScreenExposureReader(wallet,f.ledgerPath)({wallet,baseMint}).confirmed_exposure_count,0);
  const txs=m.attempts['attempt-a'].signed_transactions;
  assert.deepEqual(txs.map(s=>s.filter_snapshot.observed.guard_young_mcap_usd),[235000,226000]);
  assert.ok(txs.every(s=>s.filter_snapshot.observed.calendar_captured_at===T0 && s.filter_snapshot.observed.calendar_final_sol===4.99));
  assert.equal(getLiveReservationSummary({ledgerPath:f.ledgerPath,wallet}).reserved_lamports,4990000000);
});

test("reservation policy refresh atomically updates amount and revision", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  const reserved = reserveBaseMintExposure(reservation(f.ledgerPath));
  const updated = updateExposureReservationPolicy({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", expectedRevision: reserved.revision,
    at: T2, ledgerPath: f.ledgerPath,
    policy: {
      canonical_amount_sol: 1.4, raw_adjusted_amount_sol: 0.7, desired_adjusted_amount_sol: 0.7,
      adjusted_amount_sol: 0.7, adjusted_amount_lamports: 700_000_000, minimum_deploy_sol: 0.5,
      minimum_clamped: false, explicit_override: false, policy_id: "BASE_MINT_AGE_AWARE_SIZING_V1",
      token_created_at: "2026-08-07T12:00:00.000Z", token_age_hours: 12,
      age_source: "meteora_pool_detail", age_observed_at: T2, authorized_at: T2,
      exposure_classification: "first", confirmed_exposure_count: 0, multiplier: 0.5,
    },
  });
  assert.equal(updated.attempt.submitted_lamports, 700_000_000);
  assert.equal(updated.attempt.authorized_at, T2);
  assert.equal(updated.revision, reserved.revision + 1);
  assertCode(() => updateExposureReservationPolicy({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", expectedRevision: reserved.revision,
    at: T3, ledgerPath: f.ledgerPath, policy: {},
  }), EXPOSURE_ERROR_CODES.PERSISTENCE);
});

test("dry-run reservation and confirmation never mutate exposure history", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  const revision = loadExposureLedger({ ledgerPath: f.ledgerPath }).revision;
  const reserved = reserveBaseMintExposure(reservation(f.ledgerPath, { dryRun: true }));
  const confirmed = confirmBaseMintExposure({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "position-a",
    finalizedSignatures: ["signature-a"], dryRun: true, ledgerPath: f.ledgerPath,
  });
  assert.equal(reserved.reserved, false);
  assert.equal(reserved.classification, "first");
  assert.equal(confirmed.confirmed, false);
  assert.equal(loadExposureLedger({ ledgerPath: f.ledgerPath }).revision, revision);
  assert.equal(classifyBaseMintExposure({ wallet: "wallet-a", baseMint: "mint-a", ledgerPath: f.ledgerPath }).confirmed_exposure_count, 0);
});

test("reserved, submitted, ambiguous, and partial-empty attempts block with stable codes", t => {
  const cases = [
    ["reserved", EXPOSURE_ERROR_CODES.CONFLICT],
    ["submitted", EXPOSURE_ERROR_CODES.RECONCILIATION],
    ["ambiguous", EXPOSURE_ERROR_CODES.AMBIGUOUS],
    ["partial_empty_position", EXPOSURE_ERROR_CODES.RECONCILIATION],
  ];
  for (const [status, code] of cases) {
    const f = fixture();
    t.after(f.cleanup);
    migrate(f.ledgerPath);
    reserveBaseMintExposure(reservation(f.ledgerPath));
    if (status !== "reserved") {
      journal(f.ledgerPath);
      if (status === "submitted") recordSendObservation({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a", outcome: "accepted", observedAt: T3, ledgerPath: f.ledgerPath });
      if (status === "ambiguous") transitionExposureAttempt({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status, at: T3, ledgerPath: f.ledgerPath });
      if (status === "partial_empty_position") {
        recordSendObservation({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a", outcome: "accepted", observedAt: T3, ledgerPath: f.ledgerPath });
        transitionExposureAttempt({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status, at: T3, ledgerPath: f.ledgerPath });
      }
    }
    assertCode(() => reserveBaseMintExposure(reservation(f.ledgerPath, { attemptId: "retry" })), code);
  }
});

test("signed transaction is durable before send and every send signature must be journaled", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  reserveBaseMintExposure(reservation(f.ledgerPath));
  const ready = journal(f.ledgerPath);
  assert.equal(ready.attempt.status, "ready_to_submit");
  assert.equal(ready.attempt.signed_transactions[0].signature, "signature-a");
  assertCode(() => recordSendObservation({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "not-journaled",
    outcome: "accepted", observedAt: T3, ledgerPath: f.ledgerPath,
  }), EXPOSURE_ERROR_CODES.INVALID);
  const submitted = recordSendObservation({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a",
    outcome: "accepted", detail: "rpc-node-1", observedAt: T3, ledgerPath: f.ledgerPath,
  });
  assert.equal(submitted.attempt.status, "submitted");
  assert.equal(submitted.attempt.signed_transactions[0].send_observations[0].outcome, "accepted");
  const staged = journal(f.ledgerPath, {
    signature: "signature-b", role: "add_liquidity", recentBlockhash: "blockhash-b",
    lastValidBlockHeight: 124, journaledAt: T3,
  });
  assert.equal(staged.attempt.status, "submitted");
  assert.deepEqual(staged.attempt.signed_transactions.map(tx => tx.signature), ["signature-a", "signature-b"]);
});

test("finalized nonzero liquidity confirms exactly once and survives restart", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  reserveBaseMintExposure(reservation(f.ledgerPath));
  journal(f.ledgerPath);
  recordSendObservation({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a", outcome: "accepted", observedAt: T3, ledgerPath: f.ledgerPath });
  const first = confirmBaseMintExposure({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "position-a", finalizedSignatures: ["signature-a"], finalizedAt: T3, ledgerPath: f.ledgerPath });
  const replay = confirmBaseMintExposure({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "position-a", finalizedSignatures: ["signature-a"], finalizedAt: T3, ledgerPath: f.ledgerPath });
  assert.equal(first.confirmed_exposure_count, 1);
  assert.equal(first.idempotent, false);
  assert.equal(replay.confirmed_exposure_count, 1);
  assert.equal(replay.idempotent, true);
  const persisted = attempt => loadExposureLedger({ ledgerPath: f.ledgerPath }).wallets["wallet-a"].mints["mint-a"].attempts[attempt];
  assert.deepEqual(persisted("attempt-a").finalized_signatures, ["signature-a"]);
  assert.deepEqual(persisted("attempt-a").finalized_nonzero_liquidity_evidence, {
    wallet: "wallet-a", pool_address: "pool-a", base_mint: "mint-a",
    position_address: "position-a", observed_at: T3,
  });
  assertCode(() => confirmBaseMintExposure({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "another-position",
    finalizedSignatures: ["signature-a"], finalizedAt: T3, ledgerPath: f.ledgerPath,
  }), EXPOSURE_ERROR_CODES.CONFLICT);
  assertCode(() => confirmBaseMintExposure({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "position-a",
    finalizedSignatures: ["not-journaled"], finalizedAt: T3, ledgerPath: f.ledgerPath,
  }), EXPOSURE_ERROR_CODES.INVALID);
  assert.equal(classifyBaseMintExposure({ wallet: "wallet-a", baseMint: "mint-a", ledgerPath: f.ledgerPath }).classification, "repeat");
});

test("blocking attempt listing returns restart evidence without mutating the ledger", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  reserveBaseMintExposure(reservation(f.ledgerPath));
  journal(f.ledgerPath);
  const revision = loadExposureLedger({ ledgerPath: f.ledgerPath }).revision;
  const listed = listBlockingExposureAttempts({ wallet: "wallet-a", ledgerPath: f.ledgerPath });
  assert.equal(listed.revision, revision);
  assert.equal(listed.attempts.length, 1);
  assert.equal(listed.attempts[0].base_mint, "mint-a");
  assert.equal(listed.attempts[0].status, "ready_to_submit");
  assert.equal(loadExposureLedger({ ledgerPath: f.ledgerPath }).revision, revision);
});

test("confirmation requires expected position and a pre-send journaled finalized signature", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  reserveBaseMintExposure(reservation(f.ledgerPath));
  journal(f.ledgerPath);
  recordSendObservation({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a", outcome: "accepted", observedAt: T3, ledgerPath: f.ledgerPath });
  assertCode(() => confirmBaseMintExposure({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "wrong-position",
    finalizedSignatures: ["signature-a"], finalizedAt: T3, ledgerPath: f.ledgerPath,
  }), EXPOSURE_ERROR_CODES.CONFLICT);
  assertCode(() => confirmBaseMintExposure({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "position-a",
    finalizedSignatures: ["unknown-signature"], finalizedAt: T3, ledgerPath: f.ledgerPath,
  }), EXPOSURE_ERROR_CODES.INVALID);
});

test('ten confirmed entries across pools exhaust one wallet cap; a replacement does not consume an extra entry',t=>{
  const f=fixture();t.after(f.cleanup);
  const wallet='wallet-a',baseMint='mint-a',ledgerPath=f.ledgerPath;
  migrate(ledgerPath,wallet);migrate(ledgerPath,'wallet-b');
  const cap=guardSettings({youngRepeatExposureCap:{mode:'live'}}).youngRepeatExposureCap;
  const read=(address=wallet)=>createScreenExposureReader(address,ledgerPath)({wallet:address,baseMint}).confirmed_exposure_count;
  for(let n=0;n<10;n++) {
    const ids={wallet,baseMint,ledgerPath,attemptId:`attempt-${n}`,positionAddress:`position-${n}`};
    const reserved=reserveBaseMintExposure(reservation(ledgerPath,{...ids,poolAddress:`pool-${n%2}`}));
    assert.equal(youngExposureDecision(cap,{count:read(),age:22}).block,null);
    const current=journal(ledgerPath,{...ids,signature:`sig-${n}`,expectedRevision:reserved.revision,role:'create_and_add_liquidity'});
    let landed=`sig-${n}`;
    if (n===9) {
      landed='replacement';
      assertCode(()=>journal(ledgerPath,{...ids,signature:landed,expectedRevision:reserved.revision}),EXPOSURE_ERROR_CODES.PERSISTENCE);
      journal(ledgerPath,{...ids,signature:landed,expectedRevision:current.revision,role:'create_and_add_liquidity',recentBlockhash:'replacement-hash'});
    }
    assert.equal(read(),n);
    confirmBaseMintExposure({...ids,finalizedSignatures:[landed],finalizedAt:T3});
  }
  assert.equal(read(),10);
  assert.equal(youngExposureDecision(cap,{count:read(),age:23.999}).block.block_code,'youngRepeatExposureCap');
  assert.equal(read('wallet-b'),0);
  assert.equal(youngExposureDecision(cap,{count:read(),age:24}).block,null);
});

test("live reservation summary counts capital and slots by lifecycle status", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  reserveBaseMintExposure(reservation(f.ledgerPath));
  let summary = getLiveReservationSummary({ wallet: "wallet-a", ledgerPath: f.ledgerPath });
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.reserved_lamports, 0);
  assert.equal(summary.reserved_position_slots, 0);
  journal(f.ledgerPath);
  summary = getLiveReservationSummary({ wallet: "wallet-a", ledgerPath: f.ledgerPath });
  assert.equal(summary.reserved_lamports, 500_000_000);
  assert.equal(summary.reserved_position_slots, 1);
  recordSendObservation({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a", outcome: "accepted", observedAt: T3, ledgerPath: f.ledgerPath });
  transitionExposureAttempt({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "partial_empty_position", at: T3, ledgerPath: f.ledgerPath });
  summary = getLiveReservationSummary({ wallet: "wallet-a", ledgerPath: f.ledgerPath });
  assert.equal(summary.reserved_lamports, 0);
  assert.equal(summary.reserved_position_slots, 1);
});

test("wallet lease is fail-fast, owner-token safe, isolated by wallet, and reusable", t => {
  const f = fixture();
  t.after(f.cleanup);
  const first = acquireWalletDeploymentLease("wallet-a", { ledgerPath: f.ledgerPath });
  assert.equal(fs.statSync(first.path).mode & 0o777, 0o600);
  assertCode(() => acquireWalletDeploymentLease("wallet-a", { ledgerPath: f.ledgerPath }), EXPOSURE_ERROR_CODES.UNAVAILABLE);
  const other = acquireWalletDeploymentLease("wallet-b", { ledgerPath: f.ledgerPath });
  other.release();
  first.release();
  assert.equal(withWalletDeploymentLease("wallet-a", () => "held", { ledgerPath: f.ledgerPath }), "held");
});

test("dead ledger lock and dead wallet lease owners are recovered", t => {
  const f = fixture();
  t.after(f.cleanup);
  fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
  fs.writeFileSync(`${f.ledgerPath}.lock`, JSON.stringify({ pid: 9_999_999, process_start_identity: "dead-start", owner_token: "dead", acquired_at: T0 }), { mode: 0o600 });
  migrate(f.ledgerPath);
  const lease = acquireWalletDeploymentLease("wallet-a", { ledgerPath: f.ledgerPath });
  const leasePath = lease.path;
  lease.release();
  fs.writeFileSync(leasePath, JSON.stringify({ pid: 9_999_999, process_start_identity: "dead-start", owner_token: "dead", acquired_at: T0 }), { mode: 0o600 });
  const recovered = acquireWalletDeploymentLease("wallet-a", { ledgerPath: f.ledgerPath });
  recovered.release();
});

test("malformed lock ownership fails closed instead of being stolen", t => {
  const f = fixture();
  t.after(f.cleanup);
  fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
  fs.writeFileSync(`${f.ledgerPath}.lock`, "not-owner-evidence", { mode: 0o600 });
  assertCode(() => migrate(f.ledgerPath), EXPOSURE_ERROR_CODES.UNAVAILABLE);
  assert.equal(fs.readFileSync(`${f.ledgerPath}.lock`, "utf8"), "not-owner-evidence");
});

test("orphan atomic-write temporary files are deterministically removed before mutation", t => {
  const f = fixture();
  t.after(f.cleanup);
  fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
  const orphan = path.join(path.dirname(f.ledgerPath), `.${path.basename(f.ledgerPath)}.9999999.0123456789abcdef.00000000-0000-4000-8000-000000000000.tmp`);
  const unrelated = path.join(path.dirname(f.ledgerPath), `.${path.basename(f.ledgerPath)}.operator-backup.tmp`);
  fs.writeFileSync(orphan, "partial");
  fs.writeFileSync(unrelated, "do-not-delete");
  migrate(f.ledgerPath);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "do-not-delete");
});

test("PID reuse evidence is reclaimed but owner-safe release preserves replacement locks", t => {
  const f = fixture();
  t.after(f.cleanup);
  fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
  fs.writeFileSync(`${f.ledgerPath}.lock`, JSON.stringify({
    pid: process.pid, process_start_identity: "different-process-start", owner_token: "stale", acquired_at: T0,
  }), { mode: 0o600 });
  migrate(f.ledgerPath);

  const lease = acquireWalletDeploymentLease("wallet-a", { ledgerPath: f.ledgerPath });
  const replacement = { pid: process.pid, process_start_identity: "replacement", owner_token: "replacement", acquired_at: T1 };
  fs.writeFileSync(lease.path, JSON.stringify(replacement));
  assertCode(() => lease.release(), EXPOSURE_ERROR_CODES.PERSISTENCE);
  assert.deepEqual(JSON.parse(fs.readFileSync(lease.path, "utf8")), replacement);
});

test("explicit reservations preserve normative nulls and amount/lamport precision is exact", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  const explicit = reserveBaseMintExposure(reservation(f.ledgerPath, {
    canonicalAmountSol: null,
    rawAdjustedAmountSol: null,
    desiredAdjustedAmountSol: null,
    adjustedAmountSol: 0.5,
    minimumClamped: false,
    explicitOverride: true,
  }));
  assert.equal(explicit.attempt.canonical_amount_sol, null);
  assert.equal(explicit.attempt.raw_adjusted_amount_sol, null);
  assert.equal(explicit.attempt.desired_adjusted_amount_sol, null);

  transitionExposureAttempt({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "failed_pre_submit", at: T2, ledgerPath: f.ledgerPath });
  assertCode(() => reserveBaseMintExposure(reservation(f.ledgerPath, {
    attemptId: "bad-cents", adjustedAmountSol: 0.501, submittedLamports: 501_000_000,
  })), EXPOSURE_ERROR_CODES.INVALID);
  assertCode(() => reserveBaseMintExposure(reservation(f.ledgerPath, {
    attemptId: "bad-lamports", submittedLamports: 500_000_001,
  })), EXPOSURE_ERROR_CODES.INVALID);
});

test("cent precision accepts legacy passthrough amounts despite binary float noise", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  for (const [index, amount] of [2.11, 2.14].entries()) {
    const reserved = reserveBaseMintExposure(reservation(f.ledgerPath, {
      baseMint: `mint-${index}`,
      attemptId: `legacy-${index}`,
      canonicalAmountSol: amount,
      rawAdjustedAmountSol: amount,
      desiredAdjustedAmountSol: amount,
      adjustedAmountSol: amount,
      minimumClamped: false,
      submittedLamports: Math.round(amount * 1_000_000_000),
      multiplier: 1,
    }));
    assert.equal(reserved.attempt.canonical_amount_sol, amount);
    assert.equal(reserved.attempt.submitted_lamports, Math.round(amount * 1_000_000_000));
  }
});

test("boundary reauthorization is CAS-protected and forbidden after transaction journaling", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  const reserved = reserveBaseMintExposure(reservation(f.ledgerPath));
  const policy = {
    confirmed_exposure_count: 0,
    canonical_amount_sol: 1.4,
    raw_adjusted_amount_sol: 0.7,
    desired_adjusted_amount_sol: 0.7,
    adjusted_amount_sol: 0.7,
    minimum_deploy_sol: 0.5,
    minimum_clamped: false,
    adjusted_amount_lamports: 700_000_000,
    explicit_override: false,
    policy_id: "BASE_MINT_AGE_AWARE_SIZING_V1",
    token_created_at: "2026-08-07T12:00:00.000Z",
    token_age_hours: 12,
    age_source: "meteora_pool_detail",
    age_observed_at: T2,
    authorized_at: T2,
    exposure_classification: "first",
    multiplier: 0.5,
  };
  assertCode(() => updateExposureReservationPolicy({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", policy,
    expectedRevision: reserved.revision - 1, ledgerPath: f.ledgerPath,
  }), EXPOSURE_ERROR_CODES.PERSISTENCE);
  const updated = updateExposureReservationPolicy({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", policy,
    expectedRevision: reserved.revision, at: T2, ledgerPath: f.ledgerPath,
  });
  assert.equal(updated.attempt.submitted_lamports, 700_000_000);
  assert.equal(updated.attempt.authorized_at, T2);
  journal(f.ledgerPath, { role: "create_and_add_liquidity", journaledAt: T3 });
  assertCode(() => updateExposureReservationPolicy({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", policy,
    expectedRevision: loadExposureLedger({ ledgerPath: f.ledgerPath }).revision, ledgerPath: f.ledgerPath,
  }), EXPOSURE_ERROR_CODES.RECONCILIATION);
});

test("wide-range finalized states transition legally and exposure increments only once", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  reserveBaseMintExposure(reservation(f.ledgerPath));
  journal(f.ledgerPath);
  transitionExposureAttempt({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", status: "partial_empty_position", at: T2, ledgerPath: f.ledgerPath });
  const partial = confirmBaseMintExposure({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "position-a",
    finalizedSignatures: ["signature-a"], finalizedAt: T3, partial: true, ledgerPath: f.ledgerPath,
  });
  const completed = confirmBaseMintExposure({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "position-a",
    finalizedSignatures: ["signature-a"], finalizedAt: T3, partial: false, ledgerPath: f.ledgerPath,
  });
  assert.equal(partial.confirmed_exposure_count, 1);
  assert.equal(completed.confirmed_exposure_count, 1);
  assert.equal(completed.attempt.status, "confirmed");
});

test("terminal liquidity validator requires bounded exact signatures and ledger identity evidence", t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  reserveBaseMintExposure(reservation(f.ledgerPath));
  journal(f.ledgerPath);
  recordSendObservation({ wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", signature: "signature-a", outcome: "accepted", observedAt: T3, ledgerPath: f.ledgerPath });
  confirmBaseMintExposure({
    wallet: "wallet-a", baseMint: "mint-a", attemptId: "attempt-a", positionAddress: "position-a",
    finalizedSignatures: ["signature-a"], finalizedAt: T3, ledgerPath: f.ledgerPath,
  });
  const ledger = loadExposureLedger({ ledgerPath: f.ledgerPath });
  const attempt = ledger.wallets["wallet-a"].mints["mint-a"].attempts["attempt-a"];
  attempt.finalized_signatures = ["not-journaled"];
  assertCode(() => validateExposureLedger(ledger), EXPOSURE_ERROR_CODES.INVALID);
  attempt.finalized_signatures = ["signature-a"];
  attempt.finalized_nonzero_liquidity_evidence.wallet = "wallet-b";
  assertCode(() => validateExposureLedger(ledger), EXPOSURE_ERROR_CODES.INVALID);
});

test("exposure persistence reports parent-directory fsync failure", t => {
  const f = fixture();
  t.after(f.cleanup);
  assertCode(() => beginExposureMigration({
    wallet: "wallet-a", scanId: "scan-a", sourceObservedAt: T0, ledgerPath: f.ledgerPath,
    fsyncDirectory: () => { throw new Error("injected directory fsync failure"); },
  }), EXPOSURE_ERROR_CODES.PERSISTENCE);
});

test("telemetry helper emits only bounded allowlisted scalar fields", () => {
  assert.deepEqual(allowlistExposureTelemetry({
    event: "BASE_MINT_EXPOSURE_RESERVED",
    base_mint: "mint-a",
    private_key: "secret",
    raw_config: { secret: true },
    transaction_signatures: ["a", 2, ...Array(70).fill("b")],
  }), {
    event: "BASE_MINT_EXPOSURE_RESERVED",
    base_mint: "mint-a",
    transaction_signatures: ["a", ...Array(63).fill("b")],
  });
});

test("concurrent same-mint processes produce one reservation winner", async t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  const results = await Promise.all([
    childReserve(f.ledgerPath, "mint-race", "attempt-1"),
    childReserve(f.ledgerPath, "mint-race", "attempt-2"),
  ]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.filter(result => [EXPOSURE_ERROR_CODES.CONFLICT, EXPOSURE_ERROR_CODES.UNAVAILABLE].includes(result.code)).length, 1);
  const ledger = loadExposureLedger({ ledgerPath: f.ledgerPath });
  assert.equal(ledger.wallets["wallet-a"].mints["mint-race"].attempt_count, 1);
});

test("concurrent different-mint processes preserve both updates or fail fast without corruption", async t => {
  const f = fixture();
  t.after(f.cleanup);
  migrate(f.ledgerPath);
  const results = await Promise.all([
    childReserve(f.ledgerPath, "mint-one", "attempt-1"),
    childReserve(f.ledgerPath, "mint-two", "attempt-2"),
  ]);
  const successes = results.filter(result => result.ok).length;
  assert.ok(successes >= 1, "at least one fail-fast contender must commit");
  for (const result of results.filter(result => !result.ok)) assert.equal(result.code, EXPOSURE_ERROR_CODES.UNAVAILABLE);
  const ledger = loadExposureLedger({ ledgerPath: f.ledgerPath });
  const persisted = ["mint-one", "mint-two"].filter(mint => ledger.wallets["wallet-a"].mints[mint]);
  assert.equal(persisted.length, successes);
  if (successes === 2) assert.deepEqual(persisted.sort(), ["mint-one", "mint-two"]);
});
