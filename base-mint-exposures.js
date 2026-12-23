import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { atomicWriteJson } from "./utils/atomic-write.js";
import { cloneFilterSnapshot } from './filter-snapshot.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PATH_ENV = "BASE_MINT_EXPOSURES_PATH";
const SCHEMA_VERSION = 1;

function processStartIdentity(pid) {
  try {
    const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const startTicks = fields[19];
    return bootId && /^\d+$/.test(startTicks) ? `${bootId}:${startTicks}` : null;
  } catch {
    return null;
  }
}

const PROCESS_START_IDENTITY = processStartIdentity(process.pid);
const PROCESS_TEMP_IDENTITY = PROCESS_START_IDENTITY
  ? crypto.createHash("sha256").update(PROCESS_START_IDENTITY).digest("hex").slice(0, 16)
  : null;

export const EXPOSURE_STATUSES = Object.freeze([
  "reserved",
  "ready_to_submit",
  "submitted",
  "confirmation_pending",
  "confirmed",
  "partial_empty_position",
  "partial_liquidity",
  "failed_pre_submit",
  "failed_confirmed_absent",
  "ambiguous",
]);

export const MIGRATION_STATUSES = Object.freeze(["uninitialized", "seeding", "complete"]);

export const EXPOSURE_ERROR_CODES = Object.freeze({
  UNAVAILABLE: "exposure_ledger_unavailable",
  INVALID: "exposure_ledger_invalid",
  CONFLICT: "exposure_reservation_conflict",
  AMBIGUOUS: "exposure_attempt_ambiguous",
  RECONCILIATION: "exposure_reconciliation_required",
  PERSISTENCE: "exposure_persistence_failed",
});

const STATUS = new Set(EXPOSURE_STATUSES);
const MIGRATION_STATUS = new Set(MIGRATION_STATUSES);
const BLOCKING_STATUSES = new Set([
  "reserved", "ready_to_submit", "submitted", "confirmation_pending",
  "partial_empty_position", "ambiguous",
]);
const CAPITAL_RESERVING_STATUSES = new Set([
  "ready_to_submit", "submitted", "confirmation_pending", "ambiguous",
]);
const POSITION_RESERVING_STATUSES = new Set([
  "ready_to_submit", "submitted", "confirmation_pending", "partial_empty_position", "ambiguous",
]);
const TRANSITIONS = Object.freeze({
  reserved: new Set(["ready_to_submit", "failed_pre_submit"]),
  ready_to_submit: new Set(["submitted", "confirmation_pending", "confirmed", "partial_empty_position", "partial_liquidity", "failed_pre_submit", "failed_confirmed_absent", "ambiguous"]),
  submitted: new Set(["confirmation_pending", "confirmed", "partial_empty_position", "partial_liquidity", "failed_pre_submit", "failed_confirmed_absent", "ambiguous"]),
  confirmation_pending: new Set(["confirmed", "partial_empty_position", "partial_liquidity", "failed_confirmed_absent", "ambiguous"]),
  partial_empty_position: new Set(["confirmed", "partial_liquidity", "failed_confirmed_absent", "ambiguous"]),
  partial_liquidity: new Set(["confirmed"]),
  ambiguous: new Set(["confirmed", "partial_empty_position", "partial_liquidity", "failed_confirmed_absent"]),
  failed_confirmed_absent: new Set(["confirmation_pending", "confirmed"]),
});

export const EXPOSURE_TELEMETRY_FIELDS = Object.freeze([
  "event", "policy_id", "attempt_id", "caller", "active_wallet", "pool_address", "base_mint",
  "exposure_classification", "confirmed_exposure_count_before", "token_created_at", "token_age_hours",
  "age_source", "age_observed_at", "authorized_at", "age_tier", "multiplier", "canonical_sizing_status",
  "canonical_amount_sol", "raw_adjusted_amount_sol", "desired_adjusted_amount_sol", "adjusted_amount_sol",
  "minimum_deploy_sol", "minimum_clamped", "explicit_override", "ledger_status",
  "exposure_ledger_revision", "block_code", "transaction_signatures",
]);
const EXPOSURE_TELEMETRY_FIELD_SET = new Set(EXPOSURE_TELEMETRY_FIELDS);

export class ExposureLedgerError extends Error {
  constructor(code, message, details = undefined, cause = undefined) {
    super(message, cause ? { cause } : undefined);
    this.name = "ExposureLedgerError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function getExposureLedgerPath(env = process.env) {
  const configured = env[PATH_ENV];
  return path.resolve(MODULE_DIR, configured && configured.trim() ? configured.trim() : "base-mint-exposures.json");
}

export const BASE_MINT_EXPOSURES_PATH = getExposureLedgerPath();

function fail(code, message, details, cause) {
  throw new ExposureLedgerError(code, message, details, cause);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value, required, optional, label) {
  if (!isRecord(value)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label} must be an object`);
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.${key} is required`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.${key} is not allowed`);
  }
}

function text(value, label, nullable = false) {
  if (nullable && value === null) return;
  if (typeof value !== "string" || value.length === 0) fail(EXPOSURE_ERROR_CODES.INVALID, `${label} must be a non-empty string`);
}

function timestamp(value, label, nullable = false) {
  if (nullable && value === null) return;
  text(value, label);
  if (!Number.isFinite(Date.parse(value))) fail(EXPOSURE_ERROR_CODES.INVALID, `${label} must be RFC3339`);
}

function finiteNumber(value, label, { integer = false, minimum = -Infinity, nullable = false } = {}) {
  if (nullable && value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < minimum) {
    fail(EXPOSURE_ERROR_CODES.INVALID, `${label} must be a finite${integer ? " integer" : " number"} >= ${minimum}`);
  }
}

function exactLamports(value, label, { cents = false, nullable = false } = {}) {
  if (nullable && value === null) return null;
  finiteNumber(value, label, { minimum: 0 });
  const rawLamports = value * 1_000_000_000;
  const lamports = Math.round(rawLamports);
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(rawLamports)) * 4;
  if (!Number.isSafeInteger(lamports) || Math.abs(rawLamports - lamports) > tolerance ||
      (cents && lamports % 10_000_000 !== 0)) {
    fail(EXPOSURE_ERROR_CODES.INVALID, `${label} must have exact ${cents ? "cent" : "lamport"} precision`);
  }
  return lamports;
}

export const ENTRY_PROVENANCE_FIELDS = Object.freeze([
  "schema_version", "exposure_attempt_id", "entry_source", "opportunity_trigger_id",
  "opportunity_triggered_at", "opportunity_candidate_pool", "opportunity_candidate_base_mint",
  "opportunity_original_candidate_pool", "opportunity_original_candidate_base_mint",
  "opportunity_exact_candidate_block_class",
  "opportunity_evidence_fingerprint", "opportunity_config_revision", "opportunity_base_score",
  "opportunity_bonus", "opportunity_boosted_score", "opportunity_min_score",
  "opportunity_score_timeframe", "opportunity_score_components", "opportunity_score_observed",
  "opportunity_score_targets",
]);
const ENTRY_PROVENANCE_FIELD_SET = new Set(ENTRY_PROVENANCE_FIELDS);
const ENTRY_SOURCES = new Set(["opportunity_poller", "opportunity_screening_fallback"]);
const OPPORTUNITY_TIMEFRAMES = new Set(["5m", "15m", "30m", "1h", "2h", "4h", "12h", "24h"]);
const SCORE_OBJECT_KEYS = Object.freeze({
  opportunity_score_components: new Set(["trading", "lpActivity", "feeYield", "liquidity"]),
  opportunity_score_observed: new Set(["volumeActiveTvlPct30m", "lpActivity30m", "lpMetric", "feeActiveTvlPct30m", "activeTvlUsd"]),
  opportunity_score_targets: new Set(["targetVolumeActiveTvlPct", "targetLpCount30m", "targetFeeActiveTvlPct30m", "targetActiveLiquidityUsd"]),
});
const BASE58_ID = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SAFE_TOKEN = /^[A-Za-z0-9._:-]{1,48}$/;
const SAFE_TRIGGER_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;

function normalizeScoreObject(value, field) {
  if (!isRecord(value) || Object.keys(value).length > 16) fail(EXPOSURE_ERROR_CODES.INVALID, `${field} must be a bounded flat object`);
  const normalized = {};
  for (const [key, item] of Object.entries(value)) {
    if (!SCORE_OBJECT_KEYS[field].has(key)) fail(EXPOSURE_ERROR_CODES.INVALID, `${field}.${key} is not allowed`);
    if (typeof item === "number" && Number.isFinite(item)) normalized[key] = item;
    else if (typeof item === "boolean") normalized[key] = item;
    else if (typeof item === "string" && SAFE_TOKEN.test(item)) normalized[key] = item;
    else fail(EXPOSURE_ERROR_CODES.INVALID, `${field}.${key} is invalid`);
  }
  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > 2048) fail(EXPOSURE_ERROR_CODES.INVALID, `${field} is too large`);
  return Object.freeze(normalized);
}

export function normalizeEntryProvenance(value, { exposureAttemptId = null } = {}) {
  if (value == null) return null;
  if (!isRecord(value)) fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance must be an object");
  for (const key of Object.keys(value)) {
    if (!ENTRY_PROVENANCE_FIELD_SET.has(key)) fail(EXPOSURE_ERROR_CODES.INVALID, `entryProvenance.${key} is not allowed`);
  }
  const required = [
    "schema_version", "entry_source", "opportunity_trigger_id", "opportunity_triggered_at",
    "opportunity_candidate_pool", "opportunity_candidate_base_mint",
    "opportunity_evidence_fingerprint", "opportunity_config_revision", "opportunity_base_score",
    "opportunity_bonus", "opportunity_boosted_score", "opportunity_min_score",
    "opportunity_score_timeframe",
  ];
  for (const field of required) {
    if (!Object.hasOwn(value, field)) fail(EXPOSURE_ERROR_CODES.INVALID, `entryProvenance.${field} is required`);
  }
  if (value.schema_version !== 2) fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance.schema_version must equal 2");
  if (!ENTRY_SOURCES.has(value.entry_source)) fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance.entry_source is invalid");
  if (!SAFE_TRIGGER_ID.test(value.opportunity_trigger_id || "")) fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance.opportunity_trigger_id is invalid");
  timestamp(value.opportunity_triggered_at, "entryProvenance.opportunity_triggered_at");
  if (value.opportunity_triggered_at.length > 35) fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance.opportunity_triggered_at is too long");
  const fallbackIdentityFields = ["opportunity_original_candidate_pool", "opportunity_original_candidate_base_mint"];
  if (value.entry_source === "opportunity_screening_fallback") {
    for (const field of fallbackIdentityFields) {
      if (!Object.hasOwn(value, field)) fail(EXPOSURE_ERROR_CODES.INVALID, `entryProvenance.${field} is required for fallback provenance`);
    }
    if (!["permanent", "transient"].includes(value.opportunity_exact_candidate_block_class)) {
      fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance.opportunity_exact_candidate_block_class is required for fallback provenance");
    }
  } else if (fallbackIdentityFields.some(field => Object.hasOwn(value, field))) {
    fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance original candidate identity is allowed only for fallback provenance");
  } else if (Object.hasOwn(value, "opportunity_exact_candidate_block_class")) {
    fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance exact candidate block class is allowed only for fallback provenance");
  }
  for (const field of ["opportunity_candidate_pool", "opportunity_candidate_base_mint", ...fallbackIdentityFields]) {
    if (!Object.hasOwn(value, field)) continue;
    if (!BASE58_ID.test(value[field] || "")) fail(EXPOSURE_ERROR_CODES.INVALID, `entryProvenance.${field} is invalid`);
  }
  if (value.entry_source === "opportunity_screening_fallback" &&
      value.opportunity_original_candidate_pool === value.opportunity_candidate_pool &&
      value.opportunity_original_candidate_base_mint === value.opportunity_candidate_base_mint) {
    fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance fallback identity must differ from the original candidate");
  }
  for (const field of ["opportunity_evidence_fingerprint", "opportunity_config_revision"]) {
    if (!SHA256_HEX.test(value[field] || "")) fail(EXPOSURE_ERROR_CODES.INVALID, `entryProvenance.${field} is invalid`);
  }
  for (const field of ["opportunity_base_score", "opportunity_bonus", "opportunity_boosted_score", "opportunity_min_score"]) {
    finiteNumber(value[field], `entryProvenance.${field}`, { minimum: 0 });
    if (value[field] > 100) fail(EXPOSURE_ERROR_CODES.INVALID, `entryProvenance.${field} must be <= 100`);
  }
  if (!OPPORTUNITY_TIMEFRAMES.has(value.opportunity_score_timeframe)) fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance.opportunity_score_timeframe is invalid");
  const suppliedAttemptId = value.exposure_attempt_id ?? null;
  if (suppliedAttemptId !== null && (!SAFE_TRIGGER_ID.test(suppliedAttemptId) || (exposureAttemptId && suppliedAttemptId !== exposureAttemptId))) {
    fail(EXPOSURE_ERROR_CODES.INVALID, "entryProvenance.exposure_attempt_id conflicts with the exposure attempt");
  }
  const normalized = {};
  for (const field of ENTRY_PROVENANCE_FIELDS) {
    if (field === "exposure_attempt_id") {
      if (exposureAttemptId || suppliedAttemptId) normalized[field] = exposureAttemptId || suppliedAttemptId;
    } else if (SCORE_OBJECT_KEYS[field] && value[field] !== undefined) {
      normalized[field] = normalizeScoreObject(value[field], field);
    } else if (value[field] !== undefined) {
      normalized[field] = value[field];
    }
  }
  return Object.freeze(normalized);
}

export function allowlistExposureTelemetry(fields) {
  if (!isRecord(fields)) fail(EXPOSURE_ERROR_CODES.INVALID, "telemetry fields must be an object");
  const safe = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!EXPOSURE_TELEMETRY_FIELD_SET.has(key) || value === undefined) continue;
    if (key === "transaction_signatures") {
      if (Array.isArray(value)) safe[key] = value.filter(item => typeof item === "string").slice(0, 64);
    } else if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
      safe[key] = value;
    }
  }
  return safe;
}

function validateTransaction(tx, label) {
  exactKeys(tx,
    ["signature", "role", "recent_blockhash", "last_valid_block_height", "journaled_at", "send_observations"],
    ['filter_snapshot'], label);
  text(tx.signature, `${label}.signature`);
  text(tx.role, `${label}.role`);
  text(tx.recent_blockhash, `${label}.recent_blockhash`);
  finiteNumber(tx.last_valid_block_height, `${label}.last_valid_block_height`, { integer: true, minimum: 0 });
  timestamp(tx.journaled_at, `${label}.journaled_at`);
  if (!Array.isArray(tx.send_observations)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.send_observations must be an array`);
  tx.send_observations.forEach((observation, index) => {
    exactKeys(observation, ["observed_at", "outcome"], ["detail"], `${label}.send_observations[${index}]`);
    timestamp(observation.observed_at, `${label}.send_observations[${index}].observed_at`);
    text(observation.outcome, `${label}.send_observations[${index}].outcome`);
    if (observation.detail !== undefined && observation.detail !== null) text(observation.detail, `${label}.send_observations[${index}].detail`);
  });
}

const ATTEMPT_FIELDS = [
  "attempt_id", "status", "pool_address", "position_address", "reserved_at", "updated_at", "submitted_at",
  "finalized_at", "canonical_amount_sol", "raw_adjusted_amount_sol", "desired_adjusted_amount_sol",
  "adjusted_amount_sol", "minimum_deploy_sol", "minimum_clamped", "submitted_lamports", "explicit_override",
  "policy_id", "token_created_at", "token_age_hours", "age_source", "age_observed_at", "authorized_at",
  "exposure_classification", "confirmed_exposure_count_before", "age_tier", "multiplier",
  "canonical_sizing_status", "signed_transactions", "finalized_signatures", "finalized_nonzero_liquidity_evidence",
];

function validateAttempt(attempt, attemptId, label, identity = null) {
  exactKeys(attempt, ATTEMPT_FIELDS, ["entry_provenance"], label);
  text(attempt.attempt_id, `${label}.attempt_id`);
  if (attempt.attempt_id !== attemptId) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.attempt_id does not match its key`);
  if (!STATUS.has(attempt.status)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.status is invalid`);
  for (const key of ["pool_address", "policy_id", "age_source"]) text(attempt[key], `${label}.${key}`);
  text(attempt.position_address, `${label}.position_address`, true);
  for (const key of ["reserved_at", "updated_at", "token_created_at", "age_observed_at", "authorized_at"]) timestamp(attempt[key], `${label}.${key}`);
  for (const key of ["submitted_at", "finalized_at"]) timestamp(attempt[key], `${label}.${key}`, true);
  const nullablePolicyAmounts = attempt.explicit_override;
  const canonicalLamports = exactLamports(attempt.canonical_amount_sol, `${label}.canonical_amount_sol`, { cents: true, nullable: nullablePolicyAmounts });
  exactLamports(attempt.raw_adjusted_amount_sol, `${label}.raw_adjusted_amount_sol`, { nullable: nullablePolicyAmounts });
  exactLamports(attempt.desired_adjusted_amount_sol, `${label}.desired_adjusted_amount_sol`, { cents: true, nullable: nullablePolicyAmounts });
  const adjustedLamports = exactLamports(attempt.adjusted_amount_sol, `${label}.adjusted_amount_sol`, { cents: true });
  exactLamports(attempt.minimum_deploy_sol, `${label}.minimum_deploy_sol`, { cents: true });
  finiteNumber(attempt.token_age_hours, `${label}.token_age_hours`, { minimum: 0 });
  finiteNumber(attempt.submitted_lamports, `${label}.submitted_lamports`, { integer: true, minimum: 0 });
  if (!Number.isSafeInteger(attempt.submitted_lamports) || attempt.submitted_lamports !== adjustedLamports) {
    fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.submitted_lamports must exactly match adjusted_amount_sol`);
  }
  finiteNumber(attempt.confirmed_exposure_count_before, `${label}.confirmed_exposure_count_before`, { integer: true, minimum: 0 });
  finiteNumber(attempt.multiplier, `${label}.multiplier`, { minimum: 0, nullable: true });
  text(attempt.age_tier, `${label}.age_tier`, true);
  text(attempt.canonical_sizing_status, `${label}.canonical_sizing_status`, true);
  if (attempt.entry_provenance !== undefined) {
    const normalized = normalizeEntryProvenance(attempt.entry_provenance, { exposureAttemptId: attemptId });
    if (JSON.stringify(normalized) !== JSON.stringify(attempt.entry_provenance)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.entry_provenance is not normalized`);
    if (identity && (normalized.opportunity_candidate_pool !== attempt.pool_address || normalized.opportunity_candidate_base_mint !== identity.baseMint)) {
      fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.entry_provenance conflicts with its ledger identity`);
    }
  }
  for (const key of ["minimum_clamped", "explicit_override"]) {
    if (typeof attempt[key] !== "boolean") fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.${key} must be boolean`);
  }
  if (attempt.explicit_override) {
    if (attempt.canonical_amount_sol !== null || attempt.raw_adjusted_amount_sol !== null || attempt.desired_adjusted_amount_sol !== null || attempt.minimum_clamped) {
      fail(EXPOSURE_ERROR_CODES.INVALID, `${label} explicit override amount semantics are invalid`);
    }
  } else if (canonicalLamports !== null && adjustedLamports > canonicalLamports) {
    fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.adjusted_amount_sol exceeds canonical authority`);
  }
  if (!new Set(["first", "repeat"]).has(attempt.exposure_classification)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.exposure_classification is invalid`);
  if (!Array.isArray(attempt.signed_transactions)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.signed_transactions must be an array`);
  const signatures = new Set();
  attempt.signed_transactions.forEach((tx, index) => {
    validateTransaction(tx, `${label}.signed_transactions[${index}]`);
    if (tx.filter_snapshot !== undefined) {
      const snapshot = cloneFilterSnapshot(tx.filter_snapshot);
      if (!snapshot || !attempt.position_address || snapshot.pool !== attempt.pool_address ||
          snapshot.base_mint !== identity?.baseMint || Buffer.byteLength(JSON.stringify(snapshot)) > 32_768) {
        fail(EXPOSURE_ERROR_CODES.INVALID, `${label} signed filter evidence conflicts with reservation`);
      }
    }
    if (signatures.has(tx.signature)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label} has a duplicate transaction signature`);
    signatures.add(tx.signature);
  });
  if (["ready_to_submit", "submitted", "confirmation_pending", "confirmed", "partial_empty_position", "partial_liquidity"].includes(attempt.status) && attempt.signed_transactions.length === 0) {
    fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.${attempt.status} requires a signed transaction journal`);
  }
  const terminalLiquidity = ["confirmed", "partial_liquidity"].includes(attempt.status);
  if (terminalLiquidity) {
    if (!Array.isArray(attempt.finalized_signatures) || attempt.finalized_signatures.length === 0 || attempt.finalized_signatures.length > 64) {
      fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.${attempt.status} requires 1 to 64 finalized signatures`);
    }
    const finalized = new Set();
    for (const signature of attempt.finalized_signatures) {
      text(signature, `${label}.finalized_signatures[]`);
      if (signature.length > 256) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.finalized_signatures[] is too long`);
      if (!signatures.has(signature) || finalized.has(signature)) fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.finalized_signatures are invalid`);
      finalized.add(signature);
    }
    const evidence = attempt.finalized_nonzero_liquidity_evidence;
    exactKeys(evidence, ["wallet", "pool_address", "base_mint", "position_address", "observed_at"], [], `${label}.finalized_nonzero_liquidity_evidence`);
    for (const key of ["wallet", "pool_address", "base_mint", "position_address"]) text(evidence[key], `${label}.finalized_nonzero_liquidity_evidence.${key}`);
    if ([evidence.wallet, evidence.pool_address, evidence.base_mint, evidence.position_address].some(value => value.length > 256)) {
      fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.finalized_nonzero_liquidity_evidence identity is too long`);
    }
    timestamp(evidence.observed_at, `${label}.finalized_nonzero_liquidity_evidence.observed_at`);
    if (evidence.pool_address !== attempt.pool_address || evidence.position_address !== attempt.position_address) {
      fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.finalized_nonzero_liquidity_evidence conflicts with the attempt`);
    }
    if (identity && (evidence.wallet !== identity.wallet || evidence.base_mint !== identity.baseMint)) {
      fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.finalized_nonzero_liquidity_evidence conflicts with its ledger identity`);
    }
  } else if (attempt.finalized_signatures !== null || attempt.finalized_nonzero_liquidity_evidence !== null) {
    fail(EXPOSURE_ERROR_CODES.INVALID, `${label}.${attempt.status} cannot retain finalized nonzero-liquidity evidence`);
  }
}

export function validateExposureLedger(ledger) {
  exactKeys(ledger, ["schema_version", "revision", "wallets"], [], "ledger");
  if (ledger.schema_version !== SCHEMA_VERSION) fail(EXPOSURE_ERROR_CODES.INVALID, `Unsupported exposure ledger schema ${ledger.schema_version}`);
  finiteNumber(ledger.revision, "ledger.revision", { integer: true, minimum: 0 });
  if (!isRecord(ledger.wallets)) fail(EXPOSURE_ERROR_CODES.INVALID, "ledger.wallets must be an object");
  for (const [walletId, wallet] of Object.entries(ledger.wallets)) {
    text(walletId, "wallet key");
    const walletLabel = `ledger.wallets.${walletId}`;
    exactKeys(wallet, ["migration_status", "migration_wallet", "migration_scan_id", "migration_source_observed_at", "migration_completed_at", "mints"], [], walletLabel);
    if (!MIGRATION_STATUS.has(wallet.migration_status)) fail(EXPOSURE_ERROR_CODES.INVALID, `${walletLabel}.migration_status is invalid`);
    text(wallet.migration_wallet, `${walletLabel}.migration_wallet`);
    if (wallet.migration_wallet !== walletId) fail(EXPOSURE_ERROR_CODES.INVALID, `${walletLabel}.migration_wallet does not match its key`);
    text(wallet.migration_scan_id, `${walletLabel}.migration_scan_id`, true);
    timestamp(wallet.migration_source_observed_at, `${walletLabel}.migration_source_observed_at`, true);
    timestamp(wallet.migration_completed_at, `${walletLabel}.migration_completed_at`, true);
    if (wallet.migration_status === "complete" && (!wallet.migration_scan_id || !wallet.migration_source_observed_at || !wallet.migration_completed_at)) {
      fail(EXPOSURE_ERROR_CODES.INVALID, `${walletLabel} has incomplete migration metadata`);
    }
    if (!isRecord(wallet.mints)) fail(EXPOSURE_ERROR_CODES.INVALID, `${walletLabel}.mints must be an object`);
    for (const [mintId, mint] of Object.entries(wallet.mints)) {
      text(mintId, "mint key");
      const mintLabel = `${walletLabel}.mints.${mintId}`;
      exactKeys(mint, ["first_confirmed_at", "last_confirmed_at", "confirmed_exposure_count", "attempt_count", "attempts"], [], mintLabel);
      timestamp(mint.first_confirmed_at, `${mintLabel}.first_confirmed_at`, true);
      timestamp(mint.last_confirmed_at, `${mintLabel}.last_confirmed_at`, true);
      finiteNumber(mint.confirmed_exposure_count, `${mintLabel}.confirmed_exposure_count`, { integer: true, minimum: 0 });
      finiteNumber(mint.attempt_count, `${mintLabel}.attempt_count`, { integer: true, minimum: 0 });
      if (!isRecord(mint.attempts)) fail(EXPOSURE_ERROR_CODES.INVALID, `${mintLabel}.attempts must be an object`);
      if (mint.attempt_count !== Object.keys(mint.attempts).length) fail(EXPOSURE_ERROR_CODES.INVALID, `${mintLabel}.attempt_count is inconsistent`);
      let confirmedCount = 0;
      for (const [attemptId, attempt] of Object.entries(mint.attempts)) {
        validateAttempt(attempt, attemptId, `${mintLabel}.attempts.${attemptId}`, { wallet: walletId, baseMint: mintId });
        if (["confirmed", "partial_liquidity"].includes(attempt.status)) confirmedCount++;
      }
      if (mint.confirmed_exposure_count !== confirmedCount) fail(EXPOSURE_ERROR_CODES.INVALID, `${mintLabel}.confirmed_exposure_count is inconsistent`);
      if ((confirmedCount === 0) !== (mint.first_confirmed_at === null || mint.last_confirmed_at === null)) fail(EXPOSURE_ERROR_CODES.INVALID, `${mintLabel} confirmation timestamps are inconsistent`);
    }
  }
  return ledger;
}

export function createEmptyExposureLedger() {
  return { schema_version: SCHEMA_VERSION, revision: 0, wallets: {} };
}

function ensureStorage(ledgerPath) {
  const directory = path.dirname(ledgerPath);
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
  } catch (error) {
    fail(EXPOSURE_ERROR_CODES.UNAVAILABLE, `Exposure ledger directory is unavailable: ${directory}`, undefined, error);
  }
}

function readLedger(ledgerPath, { create = true } = {}) {
  ensureStorage(ledgerPath);
  let raw;
  try {
    raw = fs.readFileSync(ledgerPath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT" || !create) fail(EXPOSURE_ERROR_CODES.UNAVAILABLE, `Exposure ledger is unavailable: ${ledgerPath}`, undefined, error);
    return createEmptyExposureLedger();
  }
  let ledger;
  try {
    ledger = JSON.parse(raw);
  } catch (error) {
    fail(EXPOSURE_ERROR_CODES.INVALID, `Exposure ledger contains invalid JSON: ${ledgerPath}`, undefined, error);
  }
  return validateExposureLedger(ledger);
}

export function loadExposureLedger(options = {}) {
  return structuredClone(readLedger(path.resolve(options.ledgerPath || getExposureLedgerPath()), { create: options.create !== false }));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function lockOwnerState(owner) {
  const currentIdentity = processStartIdentity(owner.pid);
  if (currentIdentity !== null) return currentIdentity === owner.process_start_identity ? "alive" : "dead";
  return isProcessAlive(owner.pid) ? "unknown" : "dead";
}

function readLock(lockPath) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (!isRecord(lock) || !Number.isInteger(lock.pid) || lock.pid <= 0 ||
        typeof lock.owner_token !== "string" || !lock.owner_token ||
        typeof lock.process_start_identity !== "string" || !lock.process_start_identity) return null;
    return lock;
  } catch {
    return null;
  }
}

function moveOwnedLock(lockPath, expectedOwner, kind) {
  const movedPath = `${lockPath}.${expectedOwner.owner_token}.released`;
  try {
    fs.renameSync(lockPath, movedPath);
  } catch (error) {
    fail(EXPOSURE_ERROR_CODES.PERSISTENCE, `Cannot take ownership of ${kind} for removal`, undefined, error);
  }
  const moved = readLock(movedPath);
  if (!moved || moved.owner_token !== expectedOwner.owner_token || moved.pid !== expectedOwner.pid ||
      moved.process_start_identity !== expectedOwner.process_start_identity) {
    try { fs.renameSync(movedPath, lockPath); } catch {}
    fail(EXPOSURE_ERROR_CODES.PERSISTENCE, `Refusing to remove ${kind} owned by another process`);
  }
  try {
    fs.unlinkSync(movedPath);
  } catch (error) {
    fail(EXPOSURE_ERROR_CODES.PERSISTENCE, `Cannot remove ${kind}`, undefined, error);
  }
}

function acquireFileLock(lockPath, kind) {
  ensureStorage(lockPath);
  if (!PROCESS_START_IDENTITY) fail(EXPOSURE_ERROR_CODES.UNAVAILABLE, `Cannot establish process identity for ${kind}`);
  const ownerToken = crypto.randomUUID();
  const contents = `${JSON.stringify({
    pid: process.pid,
    process_start_identity: PROCESS_START_IDENTITY,
    owner_token: ownerToken,
    acquired_at: new Date().toISOString(),
  })}\n`;
  const acquire = () => {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeFileSync(fd, contents, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    acquire();
  } catch (error) {
    if (error.code !== "EEXIST") fail(EXPOSURE_ERROR_CODES.UNAVAILABLE, `Cannot acquire ${kind}`, undefined, error);
    const recoveryPath = `${lockPath}.reclaim`;
    let recovery;
    try {
      recovery = acquireFileLock(recoveryPath, `${kind} recovery guard`);
      const owner = readLock(lockPath);
      if (!owner || lockOwnerState(owner) !== "dead") fail(EXPOSURE_ERROR_CODES.UNAVAILABLE, `${kind} is already held`, { lock_path: lockPath, owner_pid: owner?.pid ?? null });
      try {
        moveOwnedLock(lockPath, owner, kind);
      } catch (moveError) {
        if (moveError instanceof ExposureLedgerError) {
          fail(EXPOSURE_ERROR_CODES.UNAVAILABLE, `${kind} ownership changed during recovery`, undefined, moveError);
        }
        throw moveError;
      }
      acquire();
    } catch (retryError) {
      if (retryError instanceof ExposureLedgerError) throw retryError;
      fail(EXPOSURE_ERROR_CODES.UNAVAILABLE, `Cannot recover ${kind}`, undefined, retryError);
    } finally {
      recovery?.release();
    }
  }
  let released = false;
  return {
    path: lockPath,
    ownerToken,
    release() {
      if (released) return;
      const owner = readLock(lockPath);
      if (!owner || owner.owner_token !== ownerToken || owner.pid !== process.pid || owner.process_start_identity !== PROCESS_START_IDENTITY) {
        fail(EXPOSURE_ERROR_CODES.PERSISTENCE, `Refusing to release ${kind} owned by another process`);
      }
      moveOwnedLock(lockPath, owner, kind);
      released = true;
    },
  };
}

function cleanupOrphanTemps(ledgerPath) {
  const directory = path.dirname(ledgerPath);
  const escapedBasename = path.basename(ledgerPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ownedTemp = new RegExp(`^\\.${escapedBasename}\\.(\\d+)\\.([a-f0-9]{16})\\.[0-9a-f-]{36}\\.tmp$`);
  try {
    for (const entry of fs.readdirSync(directory).sort()) {
      const match = ownedTemp.exec(entry);
      if (!match) continue;
      const identity = processStartIdentity(Number(match[1]));
      const identityTag = identity ? crypto.createHash("sha256").update(identity).digest("hex").slice(0, 16) : null;
      if (identityTag !== match[2]) fs.unlinkSync(path.join(directory, entry));
    }
  } catch (error) {
    fail(EXPOSURE_ERROR_CODES.PERSISTENCE, "Cannot clean exposure ledger temporary files", undefined, error);
  }
}

function mutateLedger(options, mutation) {
  const ledgerPath = path.resolve(options?.ledgerPath || getExposureLedgerPath());
  const lock = acquireFileLock(`${ledgerPath}.lock`, "exposure ledger lock");
  try {
    cleanupOrphanTemps(ledgerPath);
    const ledger = readLedger(ledgerPath);
    if (options?.expectedRevision !== undefined && options.expectedRevision !== ledger.revision) {
      fail(EXPOSURE_ERROR_CODES.PERSISTENCE, "Exposure ledger revision conflict", { expected_revision: options.expectedRevision, actual_revision: ledger.revision });
    }
    const result = mutation(ledger);
    ledger.revision++;
    validateExposureLedger(ledger);
    try {
      atomicWriteJson(ledgerPath, ledger, 2, PROCESS_TEMP_IDENTITY, {
        strictDirectoryFsync: true,
        ...(options?.fsyncDirectory ? { fsyncDirectory: options.fsyncDirectory } : {}),
      });
      fs.chmodSync(ledgerPath, 0o600);
    } catch (error) {
      if (error instanceof ExposureLedgerError) throw error;
      fail(EXPOSURE_ERROR_CODES.PERSISTENCE, "Exposure ledger persistence failed", undefined, error);
    }
    return { ...result, revision: ledger.revision };
  } finally {
    lock.release();
  }
}

function walletState(ledger, wallet, create = false) {
  text(wallet, "wallet");
  if (!ledger.wallets[wallet] && create) {
    ledger.wallets[wallet] = {
      migration_status: "uninitialized", migration_wallet: wallet, migration_scan_id: null,
      migration_source_observed_at: null, migration_completed_at: null, mints: {},
    };
  }
  return ledger.wallets[wallet] || null;
}

function mintState(wallet, mint, create = false) {
  text(mint, "baseMint");
  if (!wallet.mints[mint] && create) {
    wallet.mints[mint] = { first_confirmed_at: null, last_confirmed_at: null, confirmed_exposure_count: 0, attempt_count: 0, attempts: {} };
  }
  return wallet.mints[mint] || null;
}

export function getMigrationStatus(wallet, options = {}) {
  const state = walletState(loadExposureLedger(options), wallet);
  return state ? {
    migration_status: state.migration_status,
    migration_wallet: state.migration_wallet,
    migration_scan_id: state.migration_scan_id,
    migration_source_observed_at: state.migration_source_observed_at,
    migration_completed_at: state.migration_completed_at,
  } : { migration_status: "uninitialized", migration_wallet: wallet, migration_scan_id: null, migration_source_observed_at: null, migration_completed_at: null };
}

export function beginExposureMigration({ wallet, scanId, sourceObservedAt, ...options }) {
  text(scanId, "scanId");
  timestamp(sourceObservedAt, "sourceObservedAt");
  return mutateLedger(options, ledger => {
    const state = walletState(ledger, wallet, true);
    if (state.migration_status === "complete" && state.migration_scan_id !== scanId) fail(EXPOSURE_ERROR_CODES.CONFLICT, "Wallet exposure migration is already complete");
    state.migration_status = "seeding";
    state.migration_scan_id = scanId;
    state.migration_source_observed_at = sourceObservedAt;
    state.migration_completed_at = null;
    return { migration_status: "seeding", wallet, scan_id: scanId };
  });
}

export function completeExposureMigration({ wallet, scanId, sourceObservedAt, confirmedMints = [], completedAt = new Date().toISOString(), ...options }) {
  text(scanId, "scanId");
  timestamp(sourceObservedAt, "sourceObservedAt");
  timestamp(completedAt, "completedAt");
  if (!Array.isArray(confirmedMints) || confirmedMints.some(mint => typeof mint !== "string" || !mint)) fail(EXPOSURE_ERROR_CODES.INVALID, "confirmedMints must be an array of non-empty strings");
  if (new Set(confirmedMints).size !== confirmedMints.length) fail(EXPOSURE_ERROR_CODES.INVALID, "confirmedMints must be unique");
  return mutateLedger(options, ledger => {
    const state = walletState(ledger, wallet, true);
    if (state.migration_status === "complete") {
      if (state.migration_scan_id !== scanId) fail(EXPOSURE_ERROR_CODES.CONFLICT, "Wallet exposure migration is already complete");
      return { migration_status: "complete", wallet, scan_id: scanId, idempotent: true };
    }
    for (const mintId of confirmedMints) {
      const mint = mintState(state, mintId, true);
      const attemptId = `migration:${scanId}:${mintId}`;
      if (!mint.attempts[attemptId]) {
        mint.attempts[attemptId] = migrationAttempt(wallet, mintId, attemptId, sourceObservedAt, completedAt);
        mint.attempt_count++;
        mint.confirmed_exposure_count++;
        mint.first_confirmed_at ||= completedAt;
        mint.last_confirmed_at = completedAt;
      }
    }
    state.migration_status = "complete";
    state.migration_scan_id = scanId;
    state.migration_source_observed_at = sourceObservedAt;
    state.migration_completed_at = completedAt;
    return { migration_status: "complete", wallet, scan_id: scanId, seeded_mints: confirmedMints.length, idempotent: false };
  });
}

function migrationAttempt(wallet, baseMint, attemptId, observedAt, completedAt) {
  return {
    attempt_id: attemptId, status: "confirmed", pool_address: "migration-current-open-position",
    position_address: `migration:${attemptId}`, reserved_at: completedAt, updated_at: completedAt,
    submitted_at: completedAt, finalized_at: completedAt, canonical_amount_sol: 0,
    raw_adjusted_amount_sol: 0, desired_adjusted_amount_sol: 0, adjusted_amount_sol: 0,
    minimum_deploy_sol: 0, minimum_clamped: false, submitted_lamports: 0, explicit_override: false,
    policy_id: "BASE_MINT_EXPOSURE_MIGRATION_V1", token_created_at: observedAt, token_age_hours: 0,
    age_source: "definitive_active_wallet_scan", age_observed_at: observedAt, authorized_at: completedAt,
    exposure_classification: "first", confirmed_exposure_count_before: 0, age_tier: null, multiplier: null,
    canonical_sizing_status: null,
    signed_transactions: [{ signature: `migration:${attemptId}`, role: "migration_seed", recent_blockhash: "migration",
      last_valid_block_height: 0, journaled_at: completedAt, send_observations: [] }],
    finalized_signatures: [`migration:${attemptId}`],
    finalized_nonzero_liquidity_evidence: {
      wallet, pool_address: "migration-current-open-position", base_mint: baseMint,
      position_address: `migration:${attemptId}`, observed_at: observedAt,
    },
  };
}

// Shortlist optimization only. Lazily validate once per scan, then discard the
// attempt journals. Authorization still uses the live ledger under the lease.
export function createScreenExposureReader(wallet, ledgerPath = getExposureLedgerPath()) {
  let counts;
  return ({wallet:requested,baseMint}) => {
    if (!wallet || requested !== wallet || !baseMint) return null;
    if (counts === undefined) {
      counts = null;
      const state = walletState(readLedger(path.resolve(ledgerPath), {create:false}),wallet);
      if (state?.migration_status === 'complete' && state.migration_wallet === wallet) {
        counts = new Map(Object.entries(state.mints).map(([id,m])=>[id,m.confirmed_exposure_count]));
      }
    }
    return counts && {migration_status:'complete',confirmed_exposure_count:counts.get(baseMint) ?? 0};
  };
}

export function classifyBaseMintExposure({ wallet, baseMint, ...options }) {
  const ledger = loadExposureLedger(options);
  const walletEntry = walletState(ledger, wallet);
  const mint = walletEntry && mintState(walletEntry, baseMint);
  const blocker = mint && Object.values(mint.attempts).find(attempt => BLOCKING_STATUSES.has(attempt.status));
  return {
    classification: (mint?.confirmed_exposure_count || 0) > 0 ? "repeat" : "first",
    confirmed_exposure_count: mint?.confirmed_exposure_count || 0,
    blocking_attempt_id: blocker?.attempt_id || null,
    blocking_status: blocker?.status || null,
    migration_status: walletEntry?.migration_status || "uninitialized",
    revision: ledger.revision,
  };
}

const RESERVATION_REQUIRED = [
  "wallet", "baseMint", "attemptId", "poolAddress", "canonicalAmountSol", "rawAdjustedAmountSol",
  "desiredAdjustedAmountSol", "adjustedAmountSol", "minimumDeploySol", "minimumClamped", "submittedLamports",
  "explicitOverride", "policyId", "tokenCreatedAt", "tokenAgeHours", "ageSource", "ageObservedAt", "authorizedAt", "multiplier",
];

export function reserveBaseMintExposure(input) {
  exactKeys(input, RESERVATION_REQUIRED, ["ageTier", "canonicalSizingStatus", "positionAddress", "entryProvenance", "reservedAt", "dryRun", "ledgerPath", "expectedRevision", "fsyncDirectory"], "reservation");
  if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") fail(EXPOSURE_ERROR_CODES.INVALID, "reservation.dryRun must be boolean");
  if (input.dryRun === true) {
    const classification = classifyBaseMintExposure(input);
    return { ...classification, dry_run: true, reserved: false };
  }
  const now = input.reservedAt || new Date().toISOString();
  timestamp(now, "reservedAt");
  return mutateLedger(input, ledger => {
    const wallet = walletState(ledger, input.wallet, true);
    if (wallet.migration_status !== "complete") fail(EXPOSURE_ERROR_CODES.RECONCILIATION, "Wallet exposure migration is not complete", { migration_status: wallet.migration_status });
    const mint = mintState(wallet, input.baseMint, true);
    if (mint.attempts[input.attemptId]) fail(EXPOSURE_ERROR_CODES.CONFLICT, "Exposure attempt ID already exists", { attempt_id: input.attemptId });
    const blocker = Object.values(mint.attempts).find(attempt => BLOCKING_STATUSES.has(attempt.status));
    if (blocker) {
      const code = blocker.status === "ambiguous" ? EXPOSURE_ERROR_CODES.AMBIGUOUS : blocker.status === "reserved" ? EXPOSURE_ERROR_CODES.CONFLICT : EXPOSURE_ERROR_CODES.RECONCILIATION;
      fail(code, "Base mint has an unresolved exposure attempt", { attempt_id: blocker.attempt_id, status: blocker.status });
    }
    const classification = mint.confirmed_exposure_count > 0 ? "repeat" : "first";
    const attempt = {
      attempt_id: input.attemptId, status: "reserved", pool_address: input.poolAddress,
      position_address: input.positionAddress ?? null, reserved_at: now, updated_at: now, submitted_at: null,
      finalized_at: null, canonical_amount_sol: input.canonicalAmountSol,
      raw_adjusted_amount_sol: input.rawAdjustedAmountSol, desired_adjusted_amount_sol: input.desiredAdjustedAmountSol,
      adjusted_amount_sol: input.adjustedAmountSol, minimum_deploy_sol: input.minimumDeploySol,
      minimum_clamped: input.minimumClamped, submitted_lamports: input.submittedLamports,
      explicit_override: input.explicitOverride, policy_id: input.policyId, token_created_at: input.tokenCreatedAt,
      token_age_hours: input.tokenAgeHours, age_source: input.ageSource, age_observed_at: input.ageObservedAt,
      authorized_at: input.authorizedAt, exposure_classification: classification,
      confirmed_exposure_count_before: mint.confirmed_exposure_count, age_tier: input.ageTier ?? null,
      multiplier: input.multiplier, canonical_sizing_status: input.canonicalSizingStatus ?? null,
      signed_transactions: [], finalized_signatures: null, finalized_nonzero_liquidity_evidence: null,
      ...(input.entryProvenance == null ? {} : {
        entry_provenance: normalizeEntryProvenance(input.entryProvenance, { exposureAttemptId: input.attemptId }),
      }),
    };
    validateAttempt(attempt, input.attemptId, "reservation attempt", { wallet: input.wallet, baseMint: input.baseMint });
    mint.attempts[input.attemptId] = attempt;
    mint.attempt_count++;
    return { attempt: structuredClone(attempt), classification, confirmed_exposure_count_before: mint.confirmed_exposure_count };
  });
}

export function updateExposureReservationPolicy({
  wallet, baseMint, attemptId, policy, expectedRevision, at = new Date().toISOString(), ...options
}) {
  timestamp(at, "at");
  if (!isRecord(policy)) fail(EXPOSURE_ERROR_CODES.INVALID, "policy must be an object");
  return mutateLedger({ ...options, expectedRevision }, ledger => {
    const { attempt, mint } = findAttempt(ledger, wallet, baseMint, attemptId);
    if (!BLOCKING_STATUSES.has(attempt.status)) {
      fail(EXPOSURE_ERROR_CODES.RECONCILIATION, "Exposure attempt is no longer reserving deploy authority", { status: attempt.status });
    }
    if (mint.confirmed_exposure_count !== policy.confirmed_exposure_count) {
      fail(EXPOSURE_ERROR_CODES.CONFLICT, "Exposure classification changed during final authorization");
    }
    const amountBearingJournal = attempt.signed_transactions.some(tx => tx.role !== "create_position");
    if (!BLOCKING_STATUSES.has(attempt.status) || amountBearingJournal) {
      fail(EXPOSURE_ERROR_CODES.RECONCILIATION, "Reservation amount cannot be reauthorized after liquidity signing", { status: attempt.status });
    }
    attempt.canonical_amount_sol = policy.canonical_amount_sol;
    attempt.raw_adjusted_amount_sol = policy.raw_adjusted_amount_sol;
    attempt.desired_adjusted_amount_sol = policy.desired_adjusted_amount_sol;
    attempt.adjusted_amount_sol = policy.adjusted_amount_sol;
    attempt.minimum_deploy_sol = policy.minimum_deploy_sol;
    attempt.minimum_clamped = policy.minimum_clamped;
    attempt.submitted_lamports = policy.adjusted_amount_lamports;
    attempt.explicit_override = policy.explicit_override;
    attempt.policy_id = policy.policy_id;
    attempt.token_created_at = policy.token_created_at;
    attempt.token_age_hours = policy.token_age_hours;
    attempt.age_source = policy.age_source;
    attempt.age_observed_at = policy.age_observed_at;
    attempt.authorized_at = policy.authorized_at;
    attempt.exposure_classification = policy.exposure_classification;
    attempt.confirmed_exposure_count_before = policy.confirmed_exposure_count;
    attempt.age_tier = policy.age_tier ?? null;
    attempt.multiplier = policy.multiplier;
    attempt.canonical_sizing_status = policy.canonical_sizing_status ?? null;
    attempt.updated_at = at;
    validateAttempt(attempt, attemptId, "updated reservation attempt", { wallet, baseMint });
    return { attempt: structuredClone(attempt) };
  });
}

function findAttempt(ledger, walletId, mintId, attemptId) {
  const attempt = ledger.wallets[walletId]?.mints[mintId]?.attempts[attemptId];
  if (!attempt) fail(EXPOSURE_ERROR_CODES.INVALID, "Exposure attempt does not exist", { wallet: walletId, base_mint: mintId, attempt_id: attemptId });
  return { attempt, mint: ledger.wallets[walletId].mints[mintId] };
}

export function journalSignedTransaction({ wallet, baseMint, attemptId, signature, role, recentBlockhash, lastValidBlockHeight, positionAddress, filterSnapshot = null, journaledAt = new Date().toISOString(), ...options }) {
  return mutateLedger(options, ledger => {
    const { attempt } = findAttempt(ledger, wallet, baseMint, attemptId);
    if (!new Set(["reserved", "ready_to_submit", "submitted", "confirmation_pending", "ambiguous"]).has(attempt.status)) fail(EXPOSURE_ERROR_CODES.RECONCILIATION, "Attempt cannot journal a transaction in its current state", { status: attempt.status });
    for (const value of [[signature, "signature"], [role, "role"], [recentBlockhash, "recentBlockhash"]]) text(value[0], value[1]);
    finiteNumber(lastValidBlockHeight, "lastValidBlockHeight", { integer: true, minimum: 0 });
    timestamp(journaledAt, "journaledAt");
    if (attempt.signed_transactions.some(tx => tx.signature === signature)) {
      const existing = attempt.signed_transactions.find(tx => tx.signature === signature);
      if (existing.role !== role || existing.recent_blockhash !== recentBlockhash || existing.last_valid_block_height !== lastValidBlockHeight) fail(EXPOSURE_ERROR_CODES.CONFLICT, "Signature journal conflicts with existing evidence");
      return { attempt: structuredClone(attempt), idempotent: true };
    }
    if (positionAddress !== undefined) {
      text(positionAddress, "positionAddress");
      if (attempt.position_address && attempt.position_address !== positionAddress) fail(EXPOSURE_ERROR_CODES.CONFLICT, "Expected position conflicts with reservation");
      attempt.position_address = positionAddress;
    }
    attempt.signed_transactions.push({ signature, role, recent_blockhash: recentBlockhash, last_valid_block_height: lastValidBlockHeight, journaled_at: journaledAt, send_observations: [],
      ...(filterSnapshot == null ? {} : { filter_snapshot: structuredClone(filterSnapshot) }) });
    if (attempt.status === "reserved") attempt.status = "ready_to_submit";
    attempt.updated_at = journaledAt;
    return { attempt: structuredClone(attempt), idempotent: false };
  });
}

export function recordSendObservation({ wallet, baseMint, attemptId, signature, outcome, detail = null, observedAt = new Date().toISOString(), ...options }) {
  return mutateLedger(options, ledger => {
    const { attempt } = findAttempt(ledger, wallet, baseMint, attemptId);
    const tx = attempt.signed_transactions.find(item => item.signature === signature);
    if (!tx) fail(EXPOSURE_ERROR_CODES.INVALID, "Signature was not journaled before send", { signature });
    text(outcome, "outcome");
    timestamp(observedAt, "observedAt");
    if (detail !== null) text(detail, "detail");
    tx.send_observations.push({ observed_at: observedAt, outcome, ...(detail === null ? {} : { detail }) });
    if (attempt.status === "ready_to_submit") {
      attempt.status = "submitted";
      attempt.submitted_at = observedAt;
    }
    attempt.updated_at = observedAt;
    return { attempt: structuredClone(attempt) };
  });
}

export function transitionExposureAttempt({ wallet, baseMint, attemptId, status, definitePreflightRejection = false, at = new Date().toISOString(), ...options }) {
  if (!STATUS.has(status)) fail(EXPOSURE_ERROR_CODES.INVALID, "Unknown exposure attempt status");
  if (["confirmed", "partial_liquidity"].includes(status)) fail(EXPOSURE_ERROR_CODES.INVALID, "Use confirmBaseMintExposure for nonzero-liquidity finalization");
  timestamp(at, "at");
  return mutateLedger(options, ledger => {
    const { attempt } = findAttempt(ledger, wallet, baseMint, attemptId);
    if (attempt.status === status) return { attempt: structuredClone(attempt), idempotent: true };
    if (attempt.status === "submitted" && status === "failed_pre_submit" &&
        (definitePreflightRejection !== true || attempt.signed_transactions.length !== 1 ||
          attempt.signed_transactions.some(tx => tx.send_observations.some(observation => observation.outcome === "accepted")))) {
      fail(EXPOSURE_ERROR_CODES.RECONCILIATION, "Preflight rejection proof required to release submitted reservation");
    }
    if (!TRANSITIONS[attempt.status]?.has(status)) fail(EXPOSURE_ERROR_CODES.RECONCILIATION, `Invalid exposure transition ${attempt.status} -> ${status}`);
    attempt.status = status;
    attempt.updated_at = at;
    if (status === "confirmation_pending" && attempt.submitted_at === null) attempt.submitted_at = at;
    if (["failed_pre_submit", "failed_confirmed_absent", "partial_empty_position"].includes(status)) attempt.finalized_at = at;
    return { attempt: structuredClone(attempt), idempotent: false };
  });
}

export function confirmBaseMintExposure({ wallet, baseMint, attemptId, positionAddress, finalizedSignatures, liquidityEvidence, finalizedAt = new Date().toISOString(), partial = false, dryRun = false, ...options }) {
  if (typeof dryRun !== "boolean") fail(EXPOSURE_ERROR_CODES.INVALID, "dryRun must be boolean");
  if (dryRun) {
    const ledger = loadExposureLedger(options);
    return { dry_run: true, confirmed: false, revision: ledger.revision };
  }
  text(positionAddress, "positionAddress");
  timestamp(finalizedAt, "finalizedAt");
  if (!Array.isArray(finalizedSignatures) || finalizedSignatures.length === 0 || finalizedSignatures.length > 64 || finalizedSignatures.some(signature => typeof signature !== "string" || !signature)) {
    fail(EXPOSURE_ERROR_CODES.INVALID, "finalizedSignatures must contain 1 to 64 signatures");
  }
  if (new Set(finalizedSignatures).size !== finalizedSignatures.length) fail(EXPOSURE_ERROR_CODES.INVALID, "finalizedSignatures must be unique");
  return mutateLedger(options, ledger => {
    const { attempt, mint } = findAttempt(ledger, wallet, baseMint, attemptId);
    const evidence = liquidityEvidence ?? {
      wallet, poolAddress: attempt.pool_address, baseMint, positionAddress, observedAt: finalizedAt,
    };
    exactKeys(evidence, ["wallet", "poolAddress", "baseMint", "positionAddress", "observedAt"], [], "liquidityEvidence");
    for (const [value, label] of [[evidence.wallet, "wallet"], [evidence.poolAddress, "poolAddress"], [evidence.baseMint, "baseMint"], [evidence.positionAddress, "positionAddress"]]) text(value, `liquidityEvidence.${label}`);
    timestamp(evidence.observedAt, "liquidityEvidence.observedAt");
    if (evidence.wallet !== wallet || evidence.baseMint !== baseMint || evidence.positionAddress !== positionAddress) {
      fail(EXPOSURE_ERROR_CODES.CONFLICT, "Finalized liquidity evidence identity conflicts with confirmation");
    }
    if (attempt.position_address && attempt.position_address !== positionAddress) fail(EXPOSURE_ERROR_CODES.CONFLICT, "Finalized position does not match expected position");
    const journaled = new Set(attempt.signed_transactions.map(tx => tx.signature));
    if (finalizedSignatures.some(signature => !journaled.has(signature))) fail(EXPOSURE_ERROR_CODES.INVALID, "A finalized signature was not journaled before send");
    if (evidence.poolAddress !== attempt.pool_address) fail(EXPOSURE_ERROR_CODES.CONFLICT, "Finalized liquidity evidence pool conflicts with attempt");
    if (attempt.status === "confirmed" || (attempt.status === "partial_liquidity" && partial)) {
      const persistedEvidence = JSON.stringify(attempt.finalized_nonzero_liquidity_evidence);
      const suppliedEvidence = JSON.stringify({ wallet, pool_address: evidence.poolAddress, base_mint: baseMint, position_address: positionAddress, observed_at: evidence.observedAt });
      if (JSON.stringify(attempt.finalized_signatures) !== JSON.stringify(finalizedSignatures) || persistedEvidence !== suppliedEvidence) {
        fail(EXPOSURE_ERROR_CODES.CONFLICT, "Finalized liquidity evidence conflicts with persisted terminal evidence");
      }
      return { attempt: structuredClone(attempt), confirmed_exposure_count: mint.confirmed_exposure_count, idempotent: true };
    }
    if (!TRANSITIONS[attempt.status]?.has(partial ? "partial_liquidity" : "confirmed")) fail(EXPOSURE_ERROR_CODES.RECONCILIATION, "Attempt cannot be confirmed in its current state", { status: attempt.status });
    const alreadyCounted = attempt.status === "partial_liquidity";
    attempt.position_address = positionAddress;
    attempt.status = partial ? "partial_liquidity" : "confirmed";
    attempt.updated_at = finalizedAt;
    attempt.finalized_at = finalizedAt;
    attempt.finalized_signatures = [...finalizedSignatures];
    attempt.finalized_nonzero_liquidity_evidence = {
      wallet, pool_address: evidence.poolAddress, base_mint: baseMint,
      position_address: positionAddress, observed_at: evidence.observedAt,
    };
    if (!alreadyCounted) {
      mint.confirmed_exposure_count++;
      mint.first_confirmed_at ||= finalizedAt;
      mint.last_confirmed_at = finalizedAt;
    }
    return { attempt: structuredClone(attempt), confirmed_exposure_count: mint.confirmed_exposure_count, idempotent: false };
  });
}

export function getLiveReservationSummary({ wallet, ...options }) {
  const ledger = loadExposureLedger(options);
  const state = walletState(ledger, wallet);
  const attempts = [];
  if (state) {
    for (const [baseMint, mint] of Object.entries(state.mints)) {
      for (const attempt of Object.values(mint.attempts)) {
        if (BLOCKING_STATUSES.has(attempt.status)) attempts.push({
          wallet, base_mint: baseMint, attempt_id: attempt.attempt_id, status: attempt.status,
          pool_address: attempt.pool_address, position_address: attempt.position_address,
          adjusted_amount_sol: attempt.adjusted_amount_sol, submitted_lamports: attempt.submitted_lamports,
          reserves_capital: CAPITAL_RESERVING_STATUSES.has(attempt.status),
          reserves_position_slot: POSITION_RESERVING_STATUSES.has(attempt.status),
        });
      }
    }
  }
  attempts.sort((a, b) => a.attempt_id.localeCompare(b.attempt_id));
  return {
    wallet, revision: ledger.revision, attempts, migration_status: state?.migration_status ?? 'uninitialized',
    reserved_lamports: attempts.filter(attempt => attempt.reserves_capital).reduce((sum, attempt) => sum + attempt.submitted_lamports, 0),
    reserved_position_slots: attempts.filter(attempt => attempt.reserves_position_slot).length,
  };
}

export function listBlockingExposureAttempts({ wallet, ...options }) {
  const ledger = loadExposureLedger(options);
  const state = walletState(ledger, wallet);
  const attempts = [];
  if (state) {
    for (const [baseMint, mint] of Object.entries(state.mints)) {
      for (const attempt of Object.values(mint.attempts)) {
        if (BLOCKING_STATUSES.has(attempt.status)) attempts.push({
          wallet,
          base_mint: baseMint,
          ...structuredClone(attempt),
        });
      }
    }
  }
  attempts.sort((a, b) => a.attempt_id.localeCompare(b.attempt_id));
  return { wallet, revision: ledger.revision, attempts };
}

export function listReconcilableExposureAttempts({ wallet, ...options }) {
  const ledger = loadExposureLedger(options);
  const state = walletState(ledger, wallet);
  const attempts = [];
  if (state) {
    for (const [baseMint, mint] of Object.entries(state.mints)) {
      for (const attempt of Object.values(mint.attempts)) {
        if (BLOCKING_STATUSES.has(attempt.status) || attempt.status === "failed_confirmed_absent") {
          attempts.push({ wallet, base_mint: baseMint, ...structuredClone(attempt) });
        }
      }
    }
  }
  attempts.sort((a, b) => a.attempt_id.localeCompare(b.attempt_id));
  return { wallet, revision: ledger.revision, attempts };
}

export function findExposureAttemptByPosition({ wallet, positionAddress, ...options }) {
  text(positionAddress, "positionAddress");
  const ledger = loadExposureLedger(options);
  const state = walletState(ledger, wallet);
  if (!state) return null;
  for (const [baseMint, mint] of Object.entries(state.mints)) {
    for (const attempt of Object.values(mint.attempts)) {
      if (attempt.position_address === positionAddress) {
        return { wallet, base_mint: baseMint, ledger_revision: ledger.revision, ...structuredClone(attempt) };
      }
    }
  }
  return null;
}

export function acquireWalletDeploymentLease(wallet, options = {}) {
  text(wallet, "wallet");
  const ledgerPath = path.resolve(options.ledgerPath || getExposureLedgerPath());
  const leaseDirectory = `${ledgerPath}.leases`;
  ensureStorage(path.join(leaseDirectory, "placeholder"));
  const walletHash = crypto.createHash("sha256").update(wallet).digest("hex");
  return acquireFileLock(path.join(leaseDirectory, `${walletHash}.lock`), "wallet deployment lease");
}

export function withWalletDeploymentLease(wallet, fn, options = {}) {
  if (typeof fn !== "function") fail(EXPOSURE_ERROR_CODES.INVALID, "Wallet lease callback must be a function");
  const lease = acquireWalletDeploymentLease(wallet, options);
  try {
    return fn(lease);
  } finally {
    lease.release();
  }
}
