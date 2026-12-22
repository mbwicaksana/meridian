/**
 * Persistent agent state — stored in state.json.
 *
 * Tracks position metadata that isn't available on-chain:
 * - When a position was deployed
 * - Strategy and bin config used
 * - When it first went out of range
 * - Actions taken (claims, rebalances)
 */

import fs from "fs";
import { effectiveTrailingTrigger, normalizeTrailingTiers, legacyTrailingTiers } from "./trailing-tiers.js";
import path from "path";
import { fileURLToPath } from "url";
import { log } from "./logger.js";
import { cloneFilterSnapshot, signalSnapshotFromFilter } from "./filter-snapshot.js";
import { findExposureAttemptByPosition } from "./base-mint-exposures.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const STATE_FILE = process.env.MERIDIAN_STATE_PATH || path.join(__dirname, "state.json");
const STATE_FILE_TMP = `${STATE_FILE}.tmp`;

const MAX_RECENT_EVENTS = 20;
const MAX_INSTRUCTION_LENGTH = 280;

export const POSITION_POLICY_EVIDENCE_FIELDS = Object.freeze([
  "base_mint",
  "token_created_at",
  "token_age_hours_at_deploy",
  "token_age_source",
  "token_age_observed_at",
  "age_sizing_authorized_at",
  "exposure_classification",
  "confirmed_exposure_count_before",
  "age_sizing_policy_id",
  "age_sizing_multiplier",
  "young_token_risk_sizing",
  "canonical_amount_sol",
  "raw_adjusted_amount_sol",
  "desired_adjusted_amount_sol",
  "adjusted_amount_sol",
  "minimum_deploy_sol",
  "minimum_clamped",
  "explicit_override",
  "explicit_amount_sol",
  "exposure_attempt_id",
  "exposure_ledger_revision",
  "entry_provenance_schema_version",
  "entry_source",
  "opportunity_trigger_id",
  "opportunity_triggered_at",
  "opportunity_candidate_pool",
  "opportunity_candidate_base_mint",
  "opportunity_original_candidate_pool",
  "opportunity_original_candidate_base_mint",
  "opportunity_exact_candidate_block_class",
  "opportunity_evidence_fingerprint",
  "opportunity_config_revision",
  "opportunity_base_score",
  "opportunity_bonus",
  "opportunity_boosted_score",
  "opportunity_min_score",
  "opportunity_score_timeframe",
  "opportunity_score_components",
  "opportunity_score_observed",
  "opportunity_score_targets",
]);

function policyEvidence(values) {
  return Object.fromEntries(POSITION_POLICY_EVIDENCE_FIELDS.map((field) => [
    field,
    values[field] ?? null,
  ]));
}

function hasPolicyEvidence(values) {
  return POSITION_POLICY_EVIDENCE_FIELDS.some((field) => values[field] != null);
}

function availablePolicyEvidence(values) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value != null));
}

function trackedEntryProvenance(entryProvenance) {
  if (!entryProvenance) return {};
  return {
    entry_provenance_schema_version: entryProvenance.schema_version,
    ...Object.fromEntries(Object.entries(entryProvenance).filter(([key]) => key !== "schema_version" && key !== "exposure_attempt_id")),
  };
}

const STOP_LOSS_CONFIRMATION_DEFAULTS = Object.freeze({
  pending_stop_loss_count: 0,
  pending_stop_loss_observation_id: null,
  pending_stop_loss_observed_at: null,
});

function resetStopLossConfirmation(pos) {
  Object.assign(pos, STOP_LOSS_CONFIRMATION_DEFAULTS);
}

/**
 * v2.7.0: the shape of a position's P&L path, accumulated from ticks the agent
 * already processes.
 *
 * `peak_pnl_pct` and `lowest_pnl_pct` record how far a position travelled but
 * not when, for how long, or whether it recovered. Establishing that for one
 * close previously required replaying the snapshot logs. These fields are
 * observability only and feed no trading decision.
 */
export const PATH_SUMMARY_DEFAULTS = Object.freeze({
  path_peak_at_minute: null,
  path_trough_at_minute: null,
  path_minutes_below_5pct: 0,
  path_minutes_below_10pct: 0,
  path_max_drop_5min_pp: null,
  path_last_pnl_pct: null,
  path_last_observed_at: null,
  path_ticks_observed: 0,
  path_ticks_rejected_suspicious: 0,
  /** Bounded ring of recent samples, used only to measure a five-minute fall. */
  path_recent_samples: null,
});

function resetPathSummary(pos) {
  Object.assign(pos, PATH_SUMMARY_DEFAULTS, { path_recent_samples: null });
}

const PATH_SAMPLE_WINDOW_MS = 5 * 60_000;
const PATH_SAMPLE_LIMIT = 200;

/**
 * Fold one observation into the running path summary.
 *
 * Suspicious ticks are refused for the same reason
 * `updateLowestPnlObservation` refuses them: a feed failure reads as a total
 * loss and would otherwise dominate every field here.
 */
export function observePathSample(pos, pnlPct, observedAtMs, deployedAtMs) {
  if (!pos) return false;
  const pct = Number(pnlPct);
  if (!Number.isFinite(pct)) return false;
  const at = Number(observedAtMs);
  const deployed = Number(deployedAtMs);
  if (!Number.isFinite(at) || !Number.isFinite(deployed) || at < deployed) return false;

  const minute = (at - deployed) / 60000;
  const previousAt = Number(pos.path_last_observed_at);
  const previousPct = Number(pos.path_last_pnl_pct);
  // The interval between two observations belongs to the earlier one: the
  // position held that value until the next reading arrived. Crediting the
  // interval to the current value would misdate every span by one tick.
  // A restart can leave an hour between readings; that gap is not evidence of
  // anything, so it is clamped rather than counted in full.
  const elapsedMinutes = Number.isFinite(previousAt) && at > previousAt
    ? Math.min((at - previousAt) / 60000, 10)
    : 0;

  if (Number.isFinite(previousPct) && elapsedMinutes > 0) {
    if (previousPct <= -5) {
      pos.path_minutes_below_5pct = (Number(pos.path_minutes_below_5pct) || 0) + elapsedMinutes;
    }
    if (previousPct <= -10) {
      pos.path_minutes_below_10pct = (Number(pos.path_minutes_below_10pct) || 0) + elapsedMinutes;
    }
  }

  const currentPeak = Number(pos.peak_pnl_pct);
  if (pos.path_peak_at_minute == null || (Number.isFinite(currentPeak) && pct >= currentPeak)) {
    if (pos.path_peak_at_minute == null || pct >= currentPeak) pos.path_peak_at_minute = minute;
  }
  const currentTrough = Number(pos.lowest_pnl_pct);
  if (pos.path_trough_at_minute == null || (Number.isFinite(currentTrough) && pct <= currentTrough)) {
    if (pos.path_trough_at_minute == null || pct <= currentTrough) pos.path_trough_at_minute = minute;
  }

  const samples = Array.isArray(pos.path_recent_samples) ? pos.path_recent_samples : [];
  samples.push([at, pct]);
  while (samples.length > PATH_SAMPLE_LIMIT) samples.shift();
  while (samples.length > 1 && at - samples[0][0] > PATH_SAMPLE_WINDOW_MS) samples.shift();
  for (const [sampleAt, samplePct] of samples) {
    if (at - sampleAt > PATH_SAMPLE_WINDOW_MS) continue;
    const drop = samplePct - pct;
    const recorded = Number(pos.path_max_drop_5min_pp);
    if (drop > 0 && (!Number.isFinite(recorded) || drop > recorded)) pos.path_max_drop_5min_pp = drop;
  }
  pos.path_recent_samples = samples;

  pos.path_last_pnl_pct = pct;
  pos.path_last_observed_at = at;
  pos.path_ticks_observed = (Number(pos.path_ticks_observed) || 0) + 1;
  return true;
}

/** The persisted shape of a closed position's path, or null when unobserved. */
export function buildPathSummary(pos) {
  if (!pos) return null;
  const observed = Number(pos.path_ticks_observed) || 0;
  if (observed <= 0) return null;
  const trough = Number(pos.lowest_pnl_pct);
  const last = Number(pos.path_last_pnl_pct);
  const round = (value, digits = 2) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
  return {
    schema_version: 1,
    peak_at_minute: round(Number(pos.path_peak_at_minute), 1),
    trough_at_minute: round(Number(pos.path_trough_at_minute), 1),
    minutes_below_5pct: round(Number(pos.path_minutes_below_5pct) || 0, 1),
    minutes_below_10pct: round(Number(pos.path_minutes_below_10pct) || 0, 1),
    max_drop_5min_pp: round(Number(pos.path_max_drop_5min_pp)),
    // Measured at close, so a position that never recovered reports zero.
    recovery_from_trough_pp: Number.isFinite(trough) && Number.isFinite(last)
      ? round(Math.max(0, last - trough)) : null,
    ticks_observed: observed,
    ticks_rejected_suspicious: Number(pos.path_ticks_rejected_suspicious) || 0,
  };
}

export const FAR_BELOW_STATE_DEFAULTS = Object.freeze({
  far_below_schema_version: 1,
  far_below_state: "INACTIVE",
  far_below_episode_id: null,
  far_below_range_signature: null,
  far_below_config_revision: null,
  far_below_started_at: null,
  far_below_entry_tick_id: null,
  far_below_entry_move_pct: null,
  far_below_entry_pnl_pct: null,
  far_below_baseline_at: null,
  far_below_baseline_tick_id: null,
  far_below_baseline_move_pct: null,
  far_below_baseline_pnl_pct: null,
  far_below_baseline_worst_tick_id: null,
  far_below_baseline_worst_move_pct: null,
  far_below_baseline_worst_pnl_pct: null,
  far_below_worst_tick_id: null,
  far_below_worst_move_pct: null,
  far_below_worst_pnl_pct: null,
  far_below_last_meaningful_recovery_at: null,
  far_below_recovery_confirm_count: 0,
  far_below_boundary_clear_confirm_count: 0,
  far_below_recovery_last_observation_id: null,
  far_below_boundary_confirm_count: 0,
  far_below_boundary_last_observation_id: null,
  far_below_adverse_update_count: 0,
  far_below_baseline_adverse_update_count: 0,
  far_below_last_observation_fingerprint: null,
  far_below_last_adverse_observation_id: null,
  far_below_last_adverse_active_bin: null,
  far_below_last_adverse_move_pct: null,
  far_below_last_adverse_pnl_pct: null,
  far_below_last_observation_id: null,
  far_below_last_observation_tick_id: null,
  far_below_last_observed_at: null,
  far_below_last_observation_at: null,
  far_below_pending_branch: null,
  far_below_pending_branch_confirm_count: 0,
  far_below_pending_branch_started_at: null,
  far_below_trigger_emitted_branch: null,
  far_below_trigger_emitted_baseline_tick_id: null,
  far_below_fast_candidate_created_at: null,
  far_below_fast_candidate_expired: false,
});
const _FAR_BELOW_FIELDS = Object.freeze(Object.keys(FAR_BELOW_STATE_DEFAULTS));
const _FAR_BELOW_FIELD_SET = new Set(_FAR_BELOW_FIELDS);
const FAR_BELOW_BRANCHES = new Set([
  "CONTINUING_DETERIORATION_BELOW_FAST",
  "CONTINUING_DETERIORATION_BELOW_SUSTAINED",
]);

function isIsoTimestamp(value) {
  return typeof value === "string" && value.length > 0 && Number.isFinite(new Date(value).getTime());
}

export function validateFarBelowState(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { valid: false, errors: ["guard state must be an object"] };
  }
  const errors = [];
  for (const key of Object.keys(candidate)) {
    if (!_FAR_BELOW_FIELD_SET.has(key)) errors.push(`unknown guard state key: ${key}`);
  }
  if (candidate.far_below_schema_version !== 1) errors.push("far_below_schema_version must equal 1");
  if (!["INACTIVE", "WATCHING_FAR_BELOW"].includes(candidate.far_below_state)) errors.push("invalid far_below_state");
  for (const key of _FAR_BELOW_FIELDS.filter((field) => field.endsWith("_count"))) {
    if (!Number.isSafeInteger(candidate[key]) || candidate[key] < 0) errors.push(`${key} must be a non-negative safe integer`);
  }
  for (const key of _FAR_BELOW_FIELDS.filter((field) => field.endsWith("_pct"))) {
    if (candidate[key] != null && !Number.isFinite(candidate[key])) errors.push(`${key} must be finite or null`);
  }
  for (const key of _FAR_BELOW_FIELDS.filter((field) => field.endsWith("_at"))) {
    if (candidate[key] != null && !isIsoTimestamp(candidate[key])) errors.push(`${key} must be an ISO timestamp or null`);
  }
  const stringFields = _FAR_BELOW_FIELDS.filter((field) =>
    field.endsWith("_id") || field.endsWith("_signature") || field.endsWith("_revision") || field.endsWith("_fingerprint") || field === "far_below_pending_branch",
  );
  for (const key of stringFields) {
    if (candidate[key] != null && (typeof candidate[key] !== "string" || !candidate[key])) errors.push(`${key} must be a non-empty string or null`);
  }
  if (typeof candidate.far_below_fast_candidate_expired !== "boolean") errors.push("far_below_fast_candidate_expired must be boolean");
  if (candidate.far_below_last_adverse_active_bin != null && !Number.isSafeInteger(candidate.far_below_last_adverse_active_bin)) {
    errors.push("far_below_last_adverse_active_bin must be a safe integer or null");
  }
  if (candidate.far_below_pending_branch == null) {
    if (candidate.far_below_pending_branch_confirm_count !== 0 || candidate.far_below_pending_branch_started_at != null) {
      errors.push("empty pending branch must have zero count and no start timestamp");
    }
  } else if (!FAR_BELOW_BRANCHES.has(candidate.far_below_pending_branch) || candidate.far_below_pending_branch_confirm_count < 1 || !isIsoTimestamp(candidate.far_below_pending_branch_started_at)) {
    errors.push("pending branch requires a canonical branch, positive count, and start timestamp");
  }
  if (candidate.far_below_state === "WATCHING_FAR_BELOW") {
    for (const key of ["far_below_episode_id", "far_below_range_signature", "far_below_config_revision"]) {
      if (typeof candidate[key] !== "string" || !candidate[key]) errors.push(`${key} is required while watching`);
    }
    if (!isIsoTimestamp(candidate.far_below_started_at) || !isIsoTimestamp(candidate.far_below_baseline_at)) errors.push("watch and baseline timestamps are required while watching");
  }
  return { valid: errors.length === 0, errors };
}

function sanitizeStoredText(text, maxLen = MAX_INSTRUCTION_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

function load() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!state || typeof state.positions !== "object" || state.positions == null || Array.isArray(state.positions)) {
      throw new Error("Invalid state position registry");
    }
    return state;
  } catch (err) {
    if (err.code === "ENOENT") return { positions: {}, recentEvents: [], lastUpdated: null };
    log("state_error", `Failed to read state.json: ${err.message}`);
    // Never let a mutation replace unreadable existing state with an empty registry.
    throw err;
  }
}

function save(state) {
  try {
    state.lastUpdated = new Date().toISOString();
    fs.writeFileSync(STATE_FILE_TMP, JSON.stringify(state, null, 2));
    let fd;
    try {
      fd = fs.openSync(STATE_FILE_TMP, "r");
      fs.fsyncSync(fd);
    } catch { /* best-effort fsync */ }
    finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    fs.renameSync(STATE_FILE_TMP, STATE_FILE);
  } catch (error) {
    log("state_error", `Failed to persist state.json: ${error.message}`);
    throw error;
  }
}

// ─── Pruning ───────────────────────────────────────────────────

const PRUNE_AGE_MS = 7 * 24 * 60 * 60_000; // 7 days

/**
 * Remove positions closed more than 7 days ago to prevent state.json bloat.
 */
export function pruneClosedPositions({ retainPositions = [] } = {}) {
  const state = load();
  const now = Date.now();
  const retained = new Set(retainPositions);
  let pruned = 0;
  for (const [addr, pos] of Object.entries(state.positions)) {
    if (!pos.closed || retained.has(addr)) continue;
    const closedAt = pos.closed_at ? new Date(pos.closed_at).getTime() : 0;
    if (closedAt > 0 && now - closedAt > PRUNE_AGE_MS) {
      delete state.positions[addr];
      pruned++;
    }
  }
  if (pruned > 0) {
    save(state);
    log("state", `Pruned ${pruned} closed position(s) older than 7 days`);
  }
  return pruned;
}

// ─── Position Registry ─────────────────────────────────────────

/**
 * Record a newly deployed position.
 */
export function trackPosition({
  position,
  owner_wallet = null,
  base_mint = null,
  pool,
  pool_name,
  strategy,
  bin_range = {},
  amount_sol,
  amount_x = 0,
  active_bin,
  bin_step,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  signal_snapshot = null,
  filter_snapshot = null,
  token_created_at = null,
  token_age_hours_at_deploy = null,
  token_age_source = null,
  token_age_observed_at = null,
  age_sizing_authorized_at = null,
  exposure_classification = null,
  confirmed_exposure_count_before = null,
  age_sizing_policy_id = null,
  age_sizing_multiplier = null,
  young_token_risk_sizing = null,
  canonical_amount_sol = null,
  raw_adjusted_amount_sol = null,
  desired_adjusted_amount_sol = null,
  adjusted_amount_sol = null,
  minimum_deploy_sol = null,
  minimum_clamped = null,
  explicit_override = null,
  explicit_amount_sol = null,
  exposure_attempt_id = null,
  exposure_ledger_revision = null,
  entry_provenance = null,
  deployed_at = null,
  _wideRangeIncomplete = false,
  _wideRangeFinalize = false,
}) {
  if (position == null || String(position).trim() === "") return false;
  const normalizedOwner = typeof owner_wallet === "string" && owner_wallet.trim()
    ? owner_wallet.trim()
    : null;
  const state = load();
  const suppliedPolicyEvidence = policyEvidence({
    base_mint,
    token_created_at,
    token_age_hours_at_deploy,
    token_age_source,
    token_age_observed_at,
    age_sizing_authorized_at,
    exposure_classification,
    confirmed_exposure_count_before,
    age_sizing_policy_id,
    age_sizing_multiplier,
    young_token_risk_sizing,
    canonical_amount_sol,
    raw_adjusted_amount_sol,
    desired_adjusted_amount_sol,
    adjusted_amount_sol,
    minimum_deploy_sol,
    minimum_clamped,
    explicit_override,
    explicit_amount_sol,
    exposure_attempt_id,
    exposure_ledger_revision,
    ...trackedEntryProvenance(entry_provenance),
  });
  const validatedFilterSnapshot = cloneFilterSnapshot(filter_snapshot);
  if (filter_snapshot != null && validatedFilterSnapshot == null) {
    log("state_warn", `Dropped invalid filter snapshot for ${position}`);
  }
  let validatedSignalSnapshot = null;
  try {
    validatedSignalSnapshot = signal_snapshot == null ? null : JSON.parse(JSON.stringify(signal_snapshot));
  } catch {
    log("state_warn", `Dropped invalid signal snapshot for ${position}`);
  }

  // Don't silently overwrite an existing OPEN position — merge instead
  const existing = state.positions[position];
  if (existing && !existing.closed) {
    if (existing.owner_wallet && normalizedOwner && existing.owner_wallet !== normalizedOwner) {
      log("state_warn", `Refusing to re-track ${position} under a different owner wallet`);
      return false;
    }
    if (!existing.owner_wallet && normalizedOwner) existing.owner_wallet = normalizedOwner;
    if (_wideRangeFinalize && existing.wide_range_incomplete === true) {
      existing.amount_sol = amount_sol;
      existing.amount_x = amount_x;
      existing.initial_value_usd = initial_value_usd;
      existing.wide_range_incomplete = false;
      if (hasPolicyEvidence(suppliedPolicyEvidence)) Object.assign(existing, availablePolicyEvidence(suppliedPolicyEvidence));
      if (existing.filter_snapshot == null && validatedFilterSnapshot != null) {
        existing.filter_snapshot = validatedFilterSnapshot;
      }
      if (existing.signal_snapshot == null && validatedSignalSnapshot != null) {
        existing.signal_snapshot = validatedSignalSnapshot;
      }
      save(state);
      log("state", `Finalized wide-range position: ${position} in pool ${pool}`);
      return true;
    }
    log("state", `Position ${position} already tracked and open — merging deploy metadata, preserving runtime state`);
    existing.pool = pool;
    existing.pool_name = pool_name;
    existing.strategy = strategy;
    existing.bin_range = bin_range;
    existing.amount_sol = amount_sol;
    existing.amount_x = amount_x;
    existing.active_bin_at_deploy = active_bin;
    existing.bin_step = bin_step;
    existing.volatility = volatility;
    existing.fee_tvl_ratio = fee_tvl_ratio;
    existing.initial_fee_tvl_24h = fee_tvl_ratio;
    existing.organic_score = organic_score;
    existing.initial_value_usd = initial_value_usd;
    if (hasPolicyEvidence(suppliedPolicyEvidence)) Object.assign(existing, availablePolicyEvidence(suppliedPolicyEvidence));
    if (existing.signal_snapshot == null && validatedSignalSnapshot != null) {
      existing.signal_snapshot = validatedSignalSnapshot;
    }
    if (existing.filter_snapshot == null && validatedFilterSnapshot != null) {
      existing.filter_snapshot = validatedFilterSnapshot;
    }
    existing.deployed_at = new Date().toISOString();
    existing.out_of_range_since = null;
    // A new range starts its own out-of-range history, like peak and trailing.
    existing.out_of_range_minutes_total = 0;
    existing.out_of_range_excursions = 0;
    resetPathSummary(existing);
    existing.rebalance_count = (existing.rebalance_count ?? 0) + 1;
    // Reset peak/trailing/exit state — new range must not inherit stale peak from old range
    existing.peak_pnl_pct = 0;
    existing.peak_pnl_usd = 0;
    existing.lowest_pnl_pct = 0;
    existing.lowest_pnl_usd = 0;
    existing.pending_peak_pnl_pct = null;
    existing.pending_peak_confirm_count = 0;
    existing.pending_peak_started_at = null;
    existing.pending_peak_observation_id = null;
    existing.pending_exit_action = null;
    existing.pending_exit_count = 0;
    existing.pending_exit_started_at = null;
    resetStopLossConfirmation(existing);
    existing.pending_trailing_current_pnl_pct = null;
    existing.pending_trailing_peak_pnl_pct = null;
    existing.pending_trailing_drop_pct = null;
    existing.pending_trailing_started_at = null;
    existing.pending_trailing_confirm_count = 0;
    existing.pending_trailing_observation_id = null;
    existing.confirmed_trailing_exit_reason = null;
    existing.confirmed_trailing_exit_until = null;
    existing.trailing_active = false;
    existing.trailing_stop_floor_pct = null;
    // v2.1.15: reset positive-exit authority state on lifecycle change
    existing.peak_authority_version = null;
    existing.lifecycle_generation = (existing.lifecycle_generation ?? 0) + 1;
    delete existing.close_fee_retry;
    existing.close_intent_active = false;
    existing.pending_direct_tp_confirm_count = 0;
    existing.pending_direct_tp_started_at = null;
    existing.pending_direct_tp_pnl_pct = null;
    existing.pending_direct_tp_observation_id = null;
    Object.assign(existing, FAR_BELOW_STATE_DEFAULTS);
    pushEvent(state, { action: "deploy", position, pool_name: pool_name || pool });
    save(state);
    log("state", `Re-tracked open position: ${position} in pool ${pool} (rebalance #${existing.rebalance_count})`);
    return true;
  }

  state.positions[position] = {
    position,
    owner_wallet: normalizedOwner,
    ...suppliedPolicyEvidence,
    pool,
    pool_name,
    strategy,
    bin_range,
    amount_sol,
    amount_x,
    active_bin_at_deploy: active_bin,
    bin_step,
    volatility,
    fee_tvl_ratio,
    initial_fee_tvl_24h: fee_tvl_ratio,
    organic_score,
    initial_value_usd,
    signal_snapshot: validatedSignalSnapshot,
    filter_snapshot: validatedFilterSnapshot,
    wide_range_incomplete: _wideRangeIncomplete === true,
    deployed_at: deployed_at || new Date().toISOString(),
    out_of_range_since: null,
    out_of_range_minutes_total: 0,
    out_of_range_excursions: 0,
    ...PATH_SUMMARY_DEFAULTS,
    last_claim_at: null,
    total_fees_claimed_usd: 0,
    rebalance_count: 0,
    closed: false,
    closed_at: null,
    notes: [],
    peak_pnl_pct: 0,
    peak_pnl_usd: 0,
    lowest_pnl_pct: 0,
    lowest_pnl_usd: 0,
    pending_peak_pnl_pct: null,
    pending_peak_confirm_count: 0,
    pending_peak_started_at: null,
    pending_peak_observation_id: null,
    pending_exit_action: null,
    pending_exit_count: 0,
    pending_exit_started_at: null,
    ...STOP_LOSS_CONFIRMATION_DEFAULTS,
    pending_trailing_current_pnl_pct: null,
    pending_trailing_peak_pnl_pct: null,
    pending_trailing_drop_pct: null,
    pending_trailing_started_at: null,
    confirmed_trailing_exit_reason: null,
    confirmed_trailing_exit_until: null,
    trailing_active: false,
    trailing_stop_floor_pct: null,
    pending_close_trigger: null,
    last_close_trigger: null,
    // v2.1.15 positive-exit authority state
    peak_authority_version: null,
    lifecycle_generation: 0,
    close_intent_active: false,
    pending_direct_tp_confirm_count: 0,
    pending_direct_tp_started_at: null,
    pending_direct_tp_observation_id: null,
    pending_trailing_confirm_count: 0,
    pending_trailing_observation_id: null,
    // v2.1.0 continuing-deterioration guard state
    ...FAR_BELOW_STATE_DEFAULTS,
  };
  pushEvent(state, { action: "deploy", position, pool_name: pool_name || pool });
  save(state);
  log("state", `Tracked new position: ${position} in pool ${pool}`);
  return true;
}

// Only finish the pending observation of this exact confirmed entry. Never re-track
// a position, replace another snapshot, or touch a close already in progress.
export function isVolumeShadowPending({ position, pool, mint, attemptId, capturedAt }, state = load()) {
  const pos = state.positions[position];
  const snapshot = pos?.filter_snapshot;
  return !!pos && !pos.closed && !pos.close_intent_active && !pos.pending_close_trigger &&
    !!attemptId && pos.exposure_attempt_id === attemptId && pos.pool === pool && pos.base_mint === mint &&
    !!snapshot && snapshot.pool === pool && snapshot.base_mint === mint && snapshot.captured_at === capturedAt &&
    snapshot.observed?.volume_shadow_status === 'pending';
}

export function saveVolumeShadow(identity, result) {
  const state = load();
  if (!isVolumeShadowPending(identity, state)) return false;
  const o = state.positions[identity.position].filter_snapshot.observed;
  for (const key of ['volume_shadow_status', 'volume_shadow_retries', 'token_volume_fetched_at', 'token_volume_30m_candles',
    'token_volume_mcap_30m_would_reject', 'pool_token_volume_share_30m_would_reject',
    'token_volume_30m_usd', 'token_volume_mcap_pct_30m', 'pool_token_volume_share_pct_30m']) o[key] = result[key] ?? null;
  save(state);
  return true;
}

export function repairTrackedDeployMetadata(position, values = {}) {
  const state = load();
  const existing = state.positions[position];
  if (!existing) return false;
  let changed = false;
  const fill = (key, value) => {
    if ((existing[key] === null || existing[key] === undefined) && value !== null && value !== undefined) {
      existing[key] = value;
      changed = true;
    }
  };
  fill("owner_wallet", values.owner_wallet);
  fill("pool", values.pool);
  fill("pool_name", values.pool_name);
  fill("deployed_at", values.deployed_at);
  // v2.9.2: capture deploy-time prices for depositsMissing fallback PnL
  if (!(Number(existing.deploy_price_x_usd) > 0) && Number(values.deploy_price_x_usd) > 0) {
    existing.deploy_price_x_usd = Number(values.deploy_price_x_usd);
    changed = true;
  }
  if (!(Number(existing.deploy_sol_usd) > 0) && Number(values.deploy_sol_usd) > 0) {
    existing.deploy_sol_usd = Number(values.deploy_sol_usd);
    changed = true;
  }
  if (!(Number(existing.amount_sol) > 0) && Number(values.amount_sol) > 0) {
    existing.amount_sol = Number(values.amount_sol);
    changed = true;
  }
  let entryProvenance = values.entry_provenance;
  if (!entryProvenance && values.exposure_attempt_id && existing.owner_wallet) {
    try {
      const attempt = findExposureAttemptByPosition({ wallet: existing.owner_wallet, positionAddress: position });
      if (attempt?.attempt_id === values.exposure_attempt_id &&
          (attempt.status === "confirmed" || attempt.status === "partial_liquidity")) {
        entryProvenance = attempt.entry_provenance;
      }
    } catch { /* existing repair remains available when the exposure ledger is unavailable */ }
  }
  const repairValues = { ...values, ...trackedEntryProvenance(entryProvenance) };
  for (const key of [
    "base_mint", "token_created_at", "token_age_hours_at_deploy", "token_age_source",
    "token_age_observed_at", "age_sizing_authorized_at", "exposure_classification",
    "confirmed_exposure_count_before", "age_sizing_policy_id", "age_sizing_multiplier",
    "young_token_risk_sizing",
    "canonical_amount_sol", "raw_adjusted_amount_sol", "desired_adjusted_amount_sol",
    "adjusted_amount_sol", "minimum_deploy_sol", "minimum_clamped", "explicit_override",
    "explicit_amount_sol", "exposure_attempt_id", "exposure_ledger_revision",
    "entry_provenance_schema_version", "entry_source", "opportunity_trigger_id",
    "opportunity_triggered_at", "opportunity_candidate_pool", "opportunity_candidate_base_mint",
    "opportunity_original_candidate_pool", "opportunity_original_candidate_base_mint", "opportunity_exact_candidate_block_class",
    "opportunity_evidence_fingerprint", "opportunity_config_revision", "opportunity_base_score",
    "opportunity_bonus", "opportunity_boosted_score", "opportunity_min_score",
    "opportunity_score_timeframe", "opportunity_score_components", "opportunity_score_observed",
    "opportunity_score_targets",
  ]) fill(key, repairValues[key]);
  if (!changed) return false;
  save(state);
  log("state", `Repaired deploy metadata for ${position}`);
  return true;
}

export function projectReconciledTrackedPosition(position, values = {}) {
  if (position == null || String(position).trim() === "") return { success: false, reason: "invalid_position" };
  const state = load();
  const created = !state.positions[position];
  const existing = state.positions[position];
  const snapshot = cloneFilterSnapshot(values.filter_snapshot);
  if (existing && (existing.closed || ['owner_wallet','pool','base_mint','exposure_attempt_id'].some(k =>
      existing[k] != null && values[k] != null && existing[k] !== values[k]))) return { success: false, reason: 'projection_identity_conflict' };
  if (values.filter_snapshot && (!snapshot || !values.exposure_attempt_id || snapshot.pool !== values.pool || snapshot.base_mint !== values.base_mint)) {
    return { success: false, reason: 'projection_filter_conflict' };
  }
  if (created) {
    state.positions[position] = {
      position,
      owner_wallet: values.owner_wallet ?? null,
      pool: values.pool ?? null,
      pool_name: values.pool_name ?? values.pool ?? null,
      strategy: values.strategy ?? "reconciled_deploy",
      bin_range: values.bin_range ?? {},
      amount_sol: values.amount_sol ?? 0,
      amount_x: values.amount_x ?? 0,
      deployed_at: values.deployed_at ?? new Date().toISOString(),
      out_of_range_since: null,
      last_claim_at: null,
      total_fees_claimed_usd: 0,
      rebalance_count: 0,
      closed: false,
      closed_at: null,
      notes: [],
      ...STOP_LOSS_CONFIRMATION_DEFAULTS,
      ...FAR_BELOW_STATE_DEFAULTS,
    };
  }
  if (snapshot && !state.positions[position].filter_snapshot) {
    const target = state.positions[position];
    target.filter_snapshot = snapshot;
    target.signal_snapshot ??= signalSnapshotFromFilter(snapshot);
    target.bin_step ??= snapshot.observed.bin_step;
    target.organic_score ??= snapshot.observed.organic_score;
    target.volatility ??= snapshot.observed.volatility;
    target.fee_tvl_ratio ??= snapshot.observed.fee_active_tvl_ratio;
    save(state);
  } else if (created) save(state);
  repairTrackedDeployMetadata(position, {
    ...values,
  });
  const projected = getTrackedPosition(position);
  const provenance = trackedEntryProvenance(values.entry_provenance);
  const required = {
    owner_wallet: values.owner_wallet,
    pool: values.pool,
    base_mint: values.base_mint,
    exposure_attempt_id: values.exposure_attempt_id,
    ...provenance,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => value != null)
    .filter(([key, value]) => JSON.stringify(projected?.[key]) !== JSON.stringify(value))
    .map(([key]) => key);
  return missing.length === 0
    ? { success: true, created, position: projected }
    : { success: false, reason: "projection_verification_failed", missing_fields: missing };
}

/**
 * Mark a position as out of range (sets timestamp on first detection).
 */
export function markOutOfRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  if (!pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    save(state);
    log("state", `Position ${position_address} marked out of range`);
  }
}

/**
 * Mark a position as back in range (clears OOR timestamp).
 *
 * v2.7.0: the completed excursion is accumulated before the timestamp is
 * cleared. Settlement previously derived out-of-range time from
 * `out_of_range_since` alone, so an excursion that ended before close was
 * counted as zero. The accumulator is observability only; `minutesOutOfRange`
 * and the exit rules that read it are unchanged.
 */
export function markInRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  if (pos.out_of_range_since) {
    const startedAt = new Date(pos.out_of_range_since).getTime();
    const elapsedMinutes = Number.isFinite(startedAt)
      ? Math.max(0, (Date.now() - startedAt) / 60000)
      : 0;
    const previousTotal = Number(pos.out_of_range_minutes_total);
    pos.out_of_range_minutes_total = (Number.isFinite(previousTotal) ? previousTotal : 0) + elapsedMinutes;
    const previousCount = Number(pos.out_of_range_excursions);
    pos.out_of_range_excursions = (Number.isFinite(previousCount) ? previousCount : 0) + 1;
    pos.out_of_range_since = null;
    save(state);
    log("state", `Position ${position_address} back in range after ${elapsedMinutes.toFixed(1)}m`);
  }
}

/**
 * Total minutes a position has spent outside its range, including an excursion
 * still open right now. Observability only: the exit rules read
 * `minutesOutOfRange`, which measures only the current excursion.
 */
export function totalMinutesOutOfRange(position_address, now = Date.now()) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return { total_minutes: 0, excursions: 0, open_excursion_minutes: 0 };
  return summariseOutOfRange(pos, now);
}

/** Shared derivation so state readers and settlement cannot disagree. */
export function summariseOutOfRange(pos, now = Date.now()) {
  const accumulated = Number(pos?.out_of_range_minutes_total);
  const completed = Number.isFinite(accumulated) && accumulated > 0 ? accumulated : 0;
  const countRaw = Number(pos?.out_of_range_excursions);
  const excursions = Number.isInteger(countRaw) && countRaw > 0 ? countRaw : 0;
  let open = 0;
  if (pos?.out_of_range_since) {
    const startedAt = new Date(pos.out_of_range_since).getTime();
    if (Number.isFinite(startedAt)) open = Math.max(0, (now - startedAt) / 60000);
  }
  return {
    total_minutes: completed + open,
    excursions: excursions + (open > 0 ? 1 : 0),
    open_excursion_minutes: open,
  };
}

/**
 * How many minutes has a position been out of range?
 * Returns 0 if currently in range.
 */
export function minutesOutOfRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !pos.out_of_range_since) return 0;
  const ms = Date.now() - new Date(pos.out_of_range_since).getTime();
  return Math.floor(ms / 60000);
}

// ─── v2.1.0: Continuing-deterioration guard state helpers ──────────

/** Clear all far_below_* fields on a position (watch cleared). */
export function clearFarBelowWatch(position_address) {
  const result = mutateFarBelowWatch(position_address, FAR_BELOW_STATE_DEFAULTS);
  if (result.status === "persisted") log("state", `Position ${position_address} far-below watch cleared`);
  return result.status === "persisted";
}

/**
 * Update far_below_* fields on a position from a patch object.
 * Only writes if at least one value changed.
 * Returns true if the patch was persisted.
 */
export function mutateFarBelowWatch(position_address, patch, options = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { status: "error", code: "invalid_patch", errors: ["patch must be an object"] };
  }
  try {
    const unknownKeys = Object.keys(patch).filter((key) => !_FAR_BELOW_FIELD_SET.has(key));
    if (unknownKeys.length) {
      return { status: "error", code: "unknown_keys", errors: unknownKeys.map((key) => `unknown guard state key: ${key}`) };
    }
    const state = load();
    const pos = state.positions?.[position_address];
    if (!pos || pos.closed) return { status: "error", code: pos?.closed ? "position_closed" : "position_not_found", errors: [] };

    const current = Object.fromEntries(_FAR_BELOW_FIELDS.map((key) => [key, pos[key] ?? FAR_BELOW_STATE_DEFAULTS[key]]));
    if (Object.hasOwn(options, "expectedObservationId") && current.far_below_last_observation_id !== options.expectedObservationId) {
      return { status: "error", code: "stale_observation", errors: ["expected observation identity does not match persisted state"], state: current };
    }
    const resulting = { ...current, ...patch };
    const validation = validateFarBelowState(resulting);
    if (!validation.valid) return { status: "error", code: "invalid_resulting_state", errors: validation.errors, state: current };
    if (_FAR_BELOW_FIELDS.every((key) => Object.is(current[key], resulting[key]))) {
      return { status: "unchanged", state: current };
    }
    Object.assign(pos, resulting);
    save(state);
    return { status: "persisted", state: resulting };
  } catch (error) {
    log("state_error", `Failed to update far-below watch for ${position_address ?? "unknown"}: ${error.message}`);
    return { status: "error", code: "persistence_error", errors: [error.message] };
  }
}

export function updateFarBelowWatch(position_address, patch) {
  return mutateFarBelowWatch(position_address, patch).status === "persisted";
}

/** Get the far_below watch state for a position. */
export function getFarBelowWatch(position_address) {
  const result = readValidatedFarBelowWatch(position_address);
  return result.status === "valid" || result.status === "cleared" ? result.state : null;
}

/** Read and validate persisted guard state, clearing only that state when incompatible. */
export function readValidatedFarBelowWatch(position_address, { rangeSignature, configRevision } = {}) {
  try {
    const state = load();
    const pos = state.positions?.[position_address];
    if (!pos) return { status: "error", code: "position_not_found", state: null };
    const result = Object.fromEntries(_FAR_BELOW_FIELDS.map((key) => [key, pos[key] ?? FAR_BELOW_STATE_DEFAULTS[key]]));
    const validation = validateFarBelowState(result);
    let reason = validation.valid ? null : "malformed";
    if (!reason && pos.closed && result.far_below_state !== "INACTIVE") reason = "closed";
    if (!reason && rangeSignature != null && result.far_below_state !== "INACTIVE" && result.far_below_range_signature !== rangeSignature) reason = "wrong_range";
    if (!reason && configRevision != null && result.far_below_state !== "INACTIVE" && result.far_below_config_revision !== configRevision) reason = "wrong_revision";
    if (!reason) return { status: "valid", state: result, errors: [] };

    Object.assign(pos, FAR_BELOW_STATE_DEFAULTS);
    save(state);
    log("state_warn", `Cleared invalid far-below state for ${position_address}: ${reason}`);
    return { status: "cleared", code: reason, state: { ...FAR_BELOW_STATE_DEFAULTS }, errors: validation.errors };
  } catch (error) {
    log("state_error", `Failed to get far-below watch for ${position_address ?? "unknown"}: ${error.message}`);
    return { status: "error", code: "persistence_error", state: null, errors: [error.message] };
  }
}

/**
 * Record a fee claim event.
 */
export function recordClaim(position_address, fees_usd) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  pos.last_claim_at = new Date().toISOString();
  pos.total_fees_claimed_usd = (pos.total_fees_claimed_usd || 0) + (fees_usd || 0);
  (pos.notes ??= []).push(`Claimed ~$${fees_usd?.toFixed(2) || "?"} fees at ${pos.last_claim_at}`);
  save(state);
}

/**
 * Append to the recent events log (shown in every prompt).
 */
function pushEvent(state, event) {
  if (!state.recentEvents) state.recentEvents = [];
  state.recentEvents.push({ ts: new Date().toISOString(), ...event });
  if (state.recentEvents.length > MAX_RECENT_EVENTS) {
    state.recentEvents = state.recentEvents.slice(-MAX_RECENT_EVENTS);
  }
}

// A retry is a fee hint only. It never carries authority to send a transaction.
export function setCloseFeeRetry(expected, retry) {
  const state = load();
  const pos = state.positions[expected.position];
  if (!pos || pos.closed || ['position','pool','owner_wallet','deployed_at','lifecycle_generation','exposure_attempt_id']
      .some(key => (pos[key] ?? null) !== (expected[key] ?? null)) ||
      pos.bin_range?.min !== expected.bin_range?.min || pos.bin_range?.max !== expected.bin_range?.max) return false;
  if (retry == null) {
    if (!pos.close_fee_retry || pos.close_fee_retry.signature !== expected.close_fee_retry?.signature) return false;
    delete pos.close_fee_retry;
  } else {
    if (!Number.isSafeInteger(retry.microLamports) || retry.microLamports <= 0 || !retry.kind || !retry.signature) return false;
    if (pos.close_fee_retry?.signature === retry.signature) return false;
    pos.close_fee_retry = { kind: retry.kind, microLamports: retry.microLamports, signature: retry.signature };
  }
  save(state);
  return true;
}

/**
 * Mark a position as closed.
 */
export function recordClose(position_address, reason, expectedTracked = null) {
  const state = load();
  const pos = state.positions[position_address];
  if (expectedTracked && (!pos || ["position", "owner_wallet", "pool", "deployed_at", "lifecycle_generation", "exposure_attempt_id"]
    .some(key => (pos[key] ?? null) !== (expectedTracked[key] ?? null)) ||
    pos.bin_range?.min !== expectedTracked.bin_range?.min || pos.bin_range?.max !== expectedTracked.bin_range?.max)) {
    throw new Error("Close lifecycle changed before state commit");
  }
  if (!pos) return;
  const nextReason = String(reason || "closed");

  if (pos.closed) {
    const lastNote = Array.isArray(pos.notes) && pos.notes.length > 0 ? String(pos.notes[pos.notes.length - 1]) : "";
    const alreadyAutoClosed = pos.close_reason === "state_sync_verified_absence"
      || (pos.close_reason == null && lastNote.includes("Auto-closed during state sync"));
    if (!alreadyAutoClosed) return;

    const note = `Closed at ${pos.closed_at || new Date().toISOString()}: ${nextReason}`;
    if (lastNote.includes("Auto-closed during state sync")) pos.notes[pos.notes.length - 1] = note;
    else (pos.notes ??= []).push(note);
    pos.close_reason = nextReason;
    pos.last_close_trigger = pos.pending_close_trigger || pos.last_close_trigger || null;
    pos.pending_close_trigger = null;
    resetStopLossConfirmation(pos);
    save(state);
    log("state", `Position ${position_address} close reason updated after sync auto-close: ${nextReason}`);
    return;
  }

  pos.closed = true;
  delete pos.close_fee_retry;
  pos.close_reason = nextReason;
  pos.last_close_trigger = pos.pending_close_trigger || null;
  pos.pending_close_trigger = null;
  resetStopLossConfirmation(pos);
  pos.closed_at = new Date().toISOString();
  (pos.notes ??= []).push(`Closed at ${pos.closed_at}: ${nextReason}`);
  pushEvent(state, { action: "close", position: position_address, pool_name: pos.pool_name || pos.pool, reason: nextReason });
  save(state);
  log("state", `Position ${position_address} marked closed: ${nextReason}`);
}

export function setPendingCloseTrigger(position_address, trigger = null) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  const next = trigger == null ? null : String(trigger).trim() || null;
  if ((pos.pending_close_trigger || null) === next) return;
  if (next === "LOW_YIELD_CHECK") {
    log("state", `LOW_YIELD_CHECK armed: ${pos.pool_name || pos.pool} (${position_address.slice(0, 8)})`);
  }
  if (next === "STAGNATION_CHECK") {
    log("state", `STAGNATION_CHECK armed: ${pos.pool_name || pos.pool} (${position_address.slice(0, 8)})`);
  }
  pos.pending_close_trigger = next;
  save(state);
}

/**
 * Record a rebalance (close + redeploy).
 */
export function recordRebalance(old_position, new_position) {
  const state = load();
  const old = state.positions[old_position];
  if (old) {
    old.closed = true;
    old.closed_at = new Date().toISOString();
    resetStopLossConfirmation(old);
    (old.notes ??= []).push(`Rebalanced into ${new_position} at ${old.closed_at}`);
  }
  const newPos = state.positions[new_position];
  if (newPos) {
    newPos.rebalance_count = (old?.rebalance_count || 0) + 1;
    resetStopLossConfirmation(newPos);
    (newPos.notes ??= []).push(`Rebalanced from ${old_position}`);
  }
  save(state);
}

/**
 * Set a persistent instruction for a position (e.g. "hold until 5% profit").
 * Overwrites any previous instruction. Pass null to clear.
 */
export function setPositionInstruction(position_address, instruction) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return false;
  pos.instruction = sanitizeStoredText(instruction);
  save(state);
  log("state", `Position ${position_address} instruction set: ${pos.instruction}`);
  return true;
}

export function queuePeakConfirmation(position_address, candidatePnlPct, options = {}) {
  if (candidatePnlPct == null) return false;
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;

  const currentPeak = pos.peak_pnl_pct ?? 0;
  if (candidatePnlPct <= currentPeak) return false;

  if (options.immediate) {
    pos.peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_started_at = null;
    save(state);
    log("state", `Position ${position_address} peak PnL accepted at ${candidatePnlPct.toFixed(2)}% from relay poll`);
    return true;
  }

  const changed =
    pos.pending_peak_pnl_pct == null ||
    candidatePnlPct > pos.pending_peak_pnl_pct;

  if (!changed) return false;

  pos.pending_peak_pnl_pct = candidatePnlPct;
  pos.pending_peak_started_at = new Date().toISOString();
  save(state);
  log("state", `Position ${position_address} peak candidate ${candidatePnlPct.toFixed(2)}% queued for 15s confirmation`);
  return true;
}

export function confirmPeak(position_address, candidatePnlPct, confirmTicks = 2) {
  if (candidatePnlPct == null) return false;
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;

  const currentPeak = pos.peak_pnl_pct ?? 0;
  if (candidatePnlPct <= currentPeak) {
    if (pos.pending_peak_pnl_pct != null) {
      pos.pending_peak_pnl_pct = null;
      pos.pending_peak_confirm_count = 0;
      save(state);
    }
    return false;
  }

  if (pos.pending_peak_pnl_pct != null && candidatePnlPct >= pos.pending_peak_pnl_pct) {
    pos.pending_peak_confirm_count = (pos.pending_peak_confirm_count ?? 1) + 1;
    pos.pending_peak_pnl_pct = candidatePnlPct;
  } else {
    pos.pending_peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_confirm_count = 1;
    pos.pending_peak_started_at = new Date().toISOString();
  }

  if (pos.pending_peak_confirm_count >= confirmTicks) {
    pos.peak_pnl_pct = Math.max(currentPeak, pos.pending_peak_pnl_pct);
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_confirm_count = 0;
    pos.pending_peak_started_at = null;
    save(state);
    log("state", `Position ${position_address} peak PnL confirmed at ${pos.peak_pnl_pct.toFixed(2)}% (${confirmTicks} ticks)`);
    return true;
  }

  save(state);
  return false;
}

// ─── v2.1.15 Positive Exit Valuation Integrity ───────────────────
//
// The functions below implement the shared positive-exit authority contract
// defined in prds/meridian-v2.1.15-positive-exit-valuation-integrity-prd.md.
// They classify observations before mutating peak state, require coherent
// peak confirmation, apply cross-source divergence checks, and serialize
// close intents per position lifecycle.

import {
  PEAK_AUTHORITY_VERSION,
  OBSERVATION_FRESHNESS_MS,
  validateConfirmTicks,
  isStructurallyEligible,
  classifyCrossSource,
  classifyTrailingCrossSource,
  isCoherent,
} from "./positive-exit-authority.js";

function clearPendingPeak(pos) {
  const changed = pos.pending_peak_pnl_pct != null
    || Number(pos.pending_peak_confirm_count ?? 0) > 0
    || pos.pending_peak_started_at != null
    || pos.pending_peak_observation_id != null;
  pos.pending_peak_pnl_pct = null;
  pos.pending_peak_confirm_count = 0;
  pos.pending_peak_started_at = null;
  pos.pending_peak_observation_id = null;
  return changed ? "cleared" : "unchanged";
}

function clearPendingTrailing(pos) {
  const changed = pos.pending_trailing_current_pnl_pct != null
    || pos.pending_trailing_peak_pnl_pct != null
    || pos.pending_trailing_drop_pct != null
    || pos.pending_trailing_started_at != null
    || Number(pos.pending_trailing_confirm_count ?? 0) > 0
    || pos.pending_trailing_observation_id != null;
  pos.pending_trailing_current_pnl_pct = null;
  pos.pending_trailing_peak_pnl_pct = null;
  pos.pending_trailing_drop_pct = null;
  pos.pending_trailing_started_at = null;
  pos.pending_trailing_confirm_count = 0;
  pos.pending_trailing_observation_id = null;
  return changed ? "cleared" : "unchanged";
}

/**
 * v2.1.15: Classify and confirm a peak candidate with coherence and
 * cross-source authority.  Replaces the legacy confirmPeak() for positive
 * exits.  The legacy function remains as a fallback but must not be used
 * for new positive-exit decisions once v2.1.15 is active.
 *
 * Returns { confirmed, blocked, reason, audit }.
 */
export function confirmPeakV215(position_address, observation, pnlConfig, mgmtConfig) {
  const candidatePnlPct = Number(observation?.pnl_pct);
  const candidatePnlUsd = Number(observation?.pnl_true_usd ?? (observation?.pnl_currency === 'SOL' ? NaN : observation?.pnl_usd));
  if (!Number.isFinite(candidatePnlPct)) {
    return { confirmed: false, blocked: false, reason: "invalid_candidate" };
  }

  const confirmTicks = validateConfirmTicks(pnlConfig?.confirmTicks);
  const confirmationFreshnessMs = observation?.scan_source === "portfolio"
    ? Math.max(OBSERVATION_FRESHNESS_MS, 45_000)
    : OBSERVATION_FRESHNESS_MS;
  const maxJump = Number(pnlConfig?.maxPnlJumpPerTickPct ?? 2);
  const sanityDiff = Number(mgmtConfig?.pnlSanityMaxDiffPct ?? 5);

  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return { confirmed: false, blocked: false, reason: "not_open" };

  // Reject if close intent already active for this lifecycle
  if (pos.close_intent_active) {
    return { confirmed: false, blocked: true, reason: "close_intent_active" };
  }

  const currentPeak = Number(pos.peak_pnl_pct ?? 0);
  if (candidatePnlPct <= currentPeak) {
    const pendingStateEffect = clearPendingPeak(pos);
    if (pendingStateEffect === "cleared") save(state);
    return { confirmed: false, blocked: false, reason: "below_current_peak", pending_state_effect: pendingStateEffect };
  }

  // Structural eligibility — prices, deposits, not suspicious
  const structural = isStructurallyEligible(observation);
  if (!structural.eligible) {
    const pendingStateEffect = clearPendingPeak(pos);
    if (pendingStateEffect === "cleared") save(state);
    return { confirmed: false, blocked: true, reason: structural.reason, audit: structural, pending_state_effect: pendingStateEffect };
  }

  // Cross-source eligibility — must have comparable reported PnL
  const crossSource = classifyCrossSource(observation, sanityDiff);
  if (!crossSource.eligible) {
    const pendingStateEffect = clearPendingPeak(pos);
    if (pendingStateEffect === "cleared") save(state);
    return { confirmed: false, blocked: true, reason: crossSource.block_code, audit: crossSource, pending_state_effect: pendingStateEffect };
  }

  const observationId = typeof observation?.source_observation_id === "string" && observation.source_observation_id.trim()
    ? observation.source_observation_id.trim()
    : null;
  if (!observationId) {
    const pendingStateEffect = clearPendingPeak(pos);
    if (pendingStateEffect === "cleared") save(state);
    return { confirmed: false, blocked: true, reason: "observation_identity_unavailable", audit: crossSource, pending_state_effect: pendingStateEffect };
  }

  // Check freshness of the confirmation window
  const now = Date.now();
  if (pos.pending_peak_started_at != null) {
    const elapsed = now - new Date(pos.pending_peak_started_at).getTime();
    if (elapsed > confirmationFreshnessMs) {
      // Window expired — reset
      pos.pending_peak_pnl_pct = null;
      pos.pending_peak_confirm_count = 0;
      pos.pending_peak_started_at = null;
      pos.pending_peak_observation_id = null;
    }
  }

  // Check if this is a duplicate observation
  if (pos.pending_peak_observation_id === observationId) {
    return { confirmed: false, blocked: false, reason: "duplicate_observation", audit: crossSource, pending_state_effect: "unchanged" };
  }

  const pendingCandidate = pos.pending_peak_pnl_pct != null ? Number(pos.pending_peak_pnl_pct) : null;

  if (pendingCandidate == null) {
    // First observation in a new sequence
    pos.pending_peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_confirm_count = 1;
    pos.pending_peak_started_at = new Date().toISOString();
    pos.pending_peak_observation_id = observationId;
    save(state);
    log("state", `Position ${position_address} peak candidate ${candidatePnlPct.toFixed(2)}% queued (count 1/${confirmTicks})`);
    return { confirmed: false, blocked: false, reason: "first_observation", audit: crossSource, pending_state_effect: "seeded" };
  }

  // Coherence check — candidate must be close to the pending candidate
  if (!isCoherent(pendingCandidate, candidatePnlPct, maxJump)) {
    // Materially different — reset and start new sequence
    log("state", `Position ${position_address} peak candidate ${candidatePnlPct.toFixed(2)}% not coherent with pending ${pendingCandidate.toFixed(2)}% (gap ${(candidatePnlPct - pendingCandidate).toFixed(2)} > ${maxJump}) — resetting confirmation`);
    pos.pending_peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_confirm_count = 1;
    pos.pending_peak_started_at = new Date().toISOString();
    pos.pending_peak_observation_id = observationId;
    save(state);
    return { confirmed: false, blocked: false, reason: "incoherent_reset", audit: crossSource, pending_state_effect: "reset" };
  }

  // Coherent — increment count
  pos.pending_peak_confirm_count = (pos.pending_peak_confirm_count ?? 1) + 1;
  pos.pending_peak_pnl_pct = candidatePnlPct;
  pos.pending_peak_observation_id = observationId;

  if (pos.pending_peak_confirm_count >= confirmTicks) {
    pos.peak_pnl_pct = Math.max(currentPeak, candidatePnlPct);
    if (Number.isFinite(candidatePnlUsd)) pos.peak_pnl_usd = candidatePnlUsd;
    pos.peak_authority_version = PEAK_AUTHORITY_VERSION;
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_confirm_count = 0;
    pos.pending_peak_started_at = null;
    pos.pending_peak_observation_id = null;
    save(state);
    log("state", `Position ${position_address} peak PnL confirmed at ${candidatePnlPct.toFixed(2)}% (${confirmTicks} coherent ticks, authority ${PEAK_AUTHORITY_VERSION})`);
    return { confirmed: true, blocked: false, reason: "confirmed", audit: crossSource, pending_state_effect: "confirmed" };
  }

  save(state);
  log("state", `Position ${position_address} peak candidate ${candidatePnlPct.toFixed(2)}% coherent (count ${pos.pending_peak_confirm_count}/${confirmTicks})`);
  return { confirmed: false, blocked: false, reason: "pending", audit: crossSource, pending_state_effect: "incremented" };
}

/**
 * v2.1.15: Evaluate trailing-profit exit with full positive-exit authority.
 * Returns { action, reason, blocked, audit } or null.
 *
 * This function replaces the trailing-TP portion of updatePnlAndCheckExits
 * for v2.1.15 positive exits.  It does NOT handle stop loss.
 */
export function evaluateTrailingExitV215(position_address, observation, pnlConfig, mgmtConfig) {
  const currentPnlPct = Number(observation?.pnl_pct);

  const confirmTicks = validateConfirmTicks(pnlConfig?.confirmTicks);
  const sanityDiff = Number(mgmtConfig?.pnlSanityMaxDiffPct ?? 5);
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return null;

  // Close-intent serialization
  if (pos.close_intent_active) return null;

  // Bind evidence to settings, not the moving peak/floor or unrelated reloads.
  // A missing identity invalidates legacy persisted confirmation once.
  const policyId = JSON.stringify([
    "trailing-v1", !!mgmtConfig?.trailingTakeProfit, Number(mgmtConfig?.trailingTriggerPct),
    getDynamicTrailingDrop(0, mgmtConfig), !!mgmtConfig?.solMode,
    pnlConfig?.source ?? "rpc", confirmTicks, sanityDiff,
    ...(mgmtConfig?.ageBasedTrailing?.mode === 'live'
      ? ['age', mgmtConfig.ageBasedTrailing.afterMinutes, mgmtConfig.ageBasedTrailing.triggerPct] : []),
  ]);
  if (pos.trailing_confirmation_policy_id !== policyId) {
    clearPendingTrailing(pos);
    pos.confirmed_trailing_exit_reason = null;
    pos.confirmed_trailing_exit_until = null;
    pos.trailing_confirmation_policy_id = policyId;
    save(state);
  }
  if (!mgmtConfig?.trailingTakeProfit) return null;
  const now = Date.now();
  const observed = Date.parse(observation?.source_observed_at ?? observation?.observed_at);
  const fresh = observed <= now && now - observed <= OBSERVATION_FRESHNESS_MS;
  if (mgmtConfig.ageBasedTrailing?.mode === 'live' && (!fresh || observation?.pnl_fallback ||
      observation?.scan_error || observation?.valuation_complete === false || !Number.isFinite(observation?.pnl_pct))) {
    if (clearPendingTrailing(pos) === 'cleared') save(state);
    return { action: null, blocked: true, reason: 'trailing_observation_unavailable', stage: 'trailing_drop' };
  }
  if (!Number.isFinite(currentPnlPct)) return null;

  // Peak must have v2.1.15 authority
  if (pos.peak_authority_version !== PEAK_AUTHORITY_VERSION) return null;

  const peakPnlPct = Number(pos.peak_pnl_pct ?? 0);
  if (!Number.isFinite(peakPnlPct) || !(peakPnlPct > 0)) return null;

  const trigger = effectiveTrailingTrigger(pos, mgmtConfig, observed);
  // Re-evaluate the stored, verified peak on every tick, even without a new high.
  if (!pos.trailing_active && peakPnlPct >= trigger) {
    pos.trailing_active = true;
    save(state);
    log("state", `Position ${position_address} trailing TP activated (confirmed peak: ${peakPnlPct}%, trigger: ${trigger}%, authority: ${PEAK_AUTHORITY_VERSION})`);
  }

  if (!pos.trailing_active) return null;

  const trailingStopFloorPct = getTrailingStopFloorPct(
    peakPnlPct,
    mgmtConfig,
  );
  if (trailingStopFloorPct !== pos.trailing_stop_floor_pct) {
    pos.trailing_stop_floor_pct = trailingStopFloorPct;
    save(state);
  }

  // Structural eligibility
  const structural = isStructurallyEligible(observation);
  if (!structural.eligible) {
    // Clear pending trailing on ineligible observation
    if (pos.pending_trailing_started_at != null) {
      clearPendingTrailing(pos);
      save(state);
    }
    return { action: null, blocked: true, reason: structural.reason, audit: structural, stage: "trailing_drop" };
  }

  // Cross-source eligibility
  const crossSource = classifyTrailingCrossSource(observation, sanityDiff);
  if (!crossSource.eligible) {
    if (pos.pending_trailing_started_at != null) {
      clearPendingTrailing(pos);
      save(state);
    }
    return { action: null, blocked: true, reason: crossSource.block_code, audit: crossSource, stage: "trailing_drop" };
  }

  const dropThreshold = peakPnlPct - trailingStopFloorPct;
  const dropFromPeak = peakPnlPct - currentPnlPct;

  if (dropFromPeak < dropThreshold) {
    // Not dropping — clear pending trailing
    if (pos.pending_trailing_started_at != null) {
      clearPendingTrailing(pos);
      save(state);
    }
    return null;
  }

  // Drop detected — check confirmation
  const observationId = typeof observation?.source_observation_id === "string" && observation.source_observation_id.trim()
    ? observation.source_observation_id.trim()
    : null;
  if (!observationId) {
    const pendingStateEffect = clearPendingTrailing(pos);
    if (pendingStateEffect === "cleared") save(state);
    return { action: null, blocked: true, reason: "observation_identity_unavailable", audit: crossSource, stage: "trailing_drop", pending_state_effect: pendingStateEffect };
  }
  // Check freshness window
  if (pos.pending_trailing_started_at != null) {
    const elapsed = now - new Date(pos.pending_trailing_started_at).getTime();
    if (elapsed > OBSERVATION_FRESHNESS_MS) {
      clearPendingTrailing(pos);
    }
  }

  // Duplicate observation check
  if (pos.pending_trailing_observation_id === observationId) {
    return null;
  }

  if (pos.pending_trailing_started_at == null) {
    // First drop observation
    pos.pending_trailing_current_pnl_pct = currentPnlPct;
    pos.pending_trailing_peak_pnl_pct = peakPnlPct;
    pos.pending_trailing_drop_pct = dropFromPeak;
    pos.pending_trailing_started_at = new Date().toISOString();
    pos.pending_trailing_observation_id = observationId;
    pos.pending_trailing_confirm_count = 1;
    save(state);
    log("state", `Position ${position_address} trailing drop detected: peak ${peakPnlPct.toFixed(2)}% -> current ${currentPnlPct.toFixed(2)}% (drop ${dropFromPeak.toFixed(2)}% >= ${dropThreshold}%) — pending confirmation (1/${confirmTicks})`);
    return {
      action: "TRAILING_TP",
      reason: `Trailing TP: peak ${peakPnlPct.toFixed(2)}% → current ${currentPnlPct.toFixed(2)}% (dropped ${dropFromPeak.toFixed(2)}% >= ${dropThreshold}%)`,
      needs_confirmation: true,
      pending_count: 1,
      required_count: confirmTicks,
      blocked: false,
      audit: crossSource,
      stage: "trailing_drop",
    };
  }

  // Subsequent drop observation
  pos.pending_trailing_confirm_count = (pos.pending_trailing_confirm_count ?? 1) + 1;
  pos.pending_trailing_current_pnl_pct = currentPnlPct;
  pos.pending_trailing_observation_id = observationId;

  if (pos.pending_trailing_confirm_count >= confirmTicks) {
    const reason = `Trailing TP: peak ${peakPnlPct.toFixed(2)}% → current ${currentPnlPct.toFixed(2)}% (dropped ${dropFromPeak.toFixed(2)}% >= ${dropThreshold}%)`;
    // Clear pending trailing
    clearPendingTrailing(pos);
    pos.close_intent_active = true;
    save(state);
    log("state", `Position ${position_address} trailing TP confirmed (${confirmTicks} observations) — close intent active`);
    return {
      action: "TRAILING_TP",
      reason,
      needs_confirmation: false,
      pending_count: confirmTicks,
      required_count: confirmTicks,
      blocked: false,
      peak_pnl_pct: peakPnlPct,
      current_pnl_pct: currentPnlPct,
      drop_from_peak_pct: dropFromPeak,
      drop_threshold_pct: dropThreshold,
      audit: crossSource,
      stage: "trailing_drop",
    };
  }

  save(state);
  return {
    action: "TRAILING_TP",
    reason: `Trailing TP: peak ${peakPnlPct.toFixed(2)}% → current ${currentPnlPct.toFixed(2)}% (dropped ${dropFromPeak.toFixed(2)}% >= ${dropThreshold}%)`,
    needs_confirmation: true,
    pending_count: pos.pending_trailing_confirm_count,
    required_count: confirmTicks,
    blocked: false,
    audit: crossSource,
    stage: "trailing_drop",
  };
}

/**
 * v2.1.15: Evaluate direct take-profit exit with full positive-exit authority.
 * Returns { action, reason, blocked } or null.
 */
export function evaluateDirectTPV215(position_address, observation, pnlConfig, mgmtConfig) {
  const currentPnlPct = Number(observation?.pnl_pct);
  if (!Number.isFinite(currentPnlPct)) return null;

  const confirmTicks = validateConfirmTicks(pnlConfig?.confirmTicks);
  const sanityDiff = Number(mgmtConfig?.pnlSanityMaxDiffPct ?? 5);
  const maxJump = Number(pnlConfig?.maxPnlJumpPerTickPct ?? 2);
  const tpPct = Number(mgmtConfig?.takeProfitPct ?? 100);

  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return null;

  // Close-intent serialization
  if (pos.close_intent_active) return null;

  if (currentPnlPct < tpPct) {
    // Clear pending direct-TP if active
    if (pos.pending_direct_tp_started_at != null) {
      pos.pending_direct_tp_pnl_pct = null;
      pos.pending_direct_tp_confirm_count = 0;
      pos.pending_direct_tp_started_at = null;
      pos.pending_direct_tp_observation_id = null;
      save(state);
    }
    return null;
  }

  // Structural eligibility
  const structural = isStructurallyEligible(observation);
  if (!structural.eligible) {
    if (pos.pending_direct_tp_started_at != null) {
      pos.pending_direct_tp_pnl_pct = null;
      pos.pending_direct_tp_confirm_count = 0;
      pos.pending_direct_tp_started_at = null;
      pos.pending_direct_tp_observation_id = null;
      save(state);
    }
    return null;
  }

  // Cross-source eligibility
  const crossSource = classifyCrossSource(observation, sanityDiff);
  if (!crossSource.eligible) {
    if (pos.pending_direct_tp_started_at != null) {
      pos.pending_direct_tp_pnl_pct = null;
      pos.pending_direct_tp_confirm_count = 0;
      pos.pending_direct_tp_started_at = null;
      pos.pending_direct_tp_observation_id = null;
      save(state);
    }
    return { action: null, blocked: true, reason: crossSource.block_code, audit: crossSource, stage: "direct_take_profit" };
  }

  const observationId = typeof observation?.source_observation_id === "string" && observation.source_observation_id.trim()
    ? observation.source_observation_id.trim()
    : null;
  if (!observationId) {
    if (pos.pending_direct_tp_started_at != null) {
      pos.pending_direct_tp_pnl_pct = null;
      pos.pending_direct_tp_confirm_count = 0;
      pos.pending_direct_tp_started_at = null;
      pos.pending_direct_tp_observation_id = null;
      save(state);
    }
    return { action: null, blocked: true, reason: "observation_identity_unavailable", audit: crossSource, stage: "direct_take_profit" };
  }
  const now = Date.now();

  // Check freshness window
  if (pos.pending_direct_tp_started_at != null) {
    const elapsed = now - new Date(pos.pending_direct_tp_started_at).getTime();
    if (elapsed > OBSERVATION_FRESHNESS_MS) {
      pos.pending_direct_tp_pnl_pct = null;
      pos.pending_direct_tp_confirm_count = 0;
      pos.pending_direct_tp_started_at = null;
      pos.pending_direct_tp_observation_id = null;
    }
  }

  // Duplicate observation check
  if (pos.pending_direct_tp_observation_id === observationId) {
    return null;
  }

  const pendingPct = pos.pending_direct_tp_pnl_pct != null ? Number(pos.pending_direct_tp_pnl_pct) : null;

  if (pendingPct == null) {
    // First observation
    pos.pending_direct_tp_pnl_pct = currentPnlPct;
    pos.pending_direct_tp_confirm_count = 1;
    pos.pending_direct_tp_started_at = new Date().toISOString();
    pos.pending_direct_tp_observation_id = observationId;
    save(state);
    log("state", `Position ${position_address} direct TP candidate ${currentPnlPct.toFixed(2)}% >= ${tpPct}% — pending confirmation (1/${confirmTicks})`);
    return {
      action: "TAKE_PROFIT",
      reason: `Take profit: ${currentPnlPct.toFixed(2)}% >= ${tpPct}%`,
      needs_confirmation: true,
      pending_count: 1,
      required_count: confirmTicks,
      blocked: false,
      audit: crossSource,
      stage: "direct_take_profit",
    };
  }

  // Coherence check
  if (!isCoherent(pendingPct, currentPnlPct, maxJump)) {
    log("state", `Position ${position_address} direct TP candidate ${currentPnlPct.toFixed(2)}% not coherent with pending ${pendingPct.toFixed(2)}% — resetting`);
    pos.pending_direct_tp_pnl_pct = currentPnlPct;
    pos.pending_direct_tp_confirm_count = 1;
    pos.pending_direct_tp_started_at = new Date().toISOString();
    pos.pending_direct_tp_observation_id = observationId;
    save(state);
    return {
      action: "TAKE_PROFIT",
      reason: `Take profit: ${currentPnlPct.toFixed(2)}% >= ${tpPct}%`,
      needs_confirmation: true,
      pending_count: 1,
      required_count: confirmTicks,
      blocked: false,
      audit: crossSource,
      stage: "direct_take_profit",
    };
  }

  // Coherent — increment
  pos.pending_direct_tp_confirm_count = (pos.pending_direct_tp_confirm_count ?? 1) + 1;
  pos.pending_direct_tp_pnl_pct = currentPnlPct;
  pos.pending_direct_tp_observation_id = observationId;

  if (pos.pending_direct_tp_confirm_count >= confirmTicks) {
    const reason = `Take profit: ${currentPnlPct.toFixed(2)}% >= ${tpPct}%`;
    pos.pending_direct_tp_pnl_pct = null;
    pos.pending_direct_tp_confirm_count = 0;
    pos.pending_direct_tp_started_at = null;
    pos.pending_direct_tp_observation_id = null;
    pos.close_intent_active = true;
    save(state);
    log("state", `Position ${position_address} direct TP confirmed (${confirmTicks} observations) — close intent active`);
    return {
      action: "TAKE_PROFIT",
      reason,
      needs_confirmation: false,
      pending_count: confirmTicks,
      required_count: confirmTicks,
      blocked: false,
      audit: crossSource,
      stage: "direct_take_profit",
    };
  }

  save(state);
  return {
    action: "TAKE_PROFIT",
    reason: `Take profit: ${currentPnlPct.toFixed(2)}% >= ${tpPct}%`,
    needs_confirmation: true,
    pending_count: pos.pending_direct_tp_confirm_count,
    required_count: confirmTicks,
    blocked: false,
    audit: crossSource,
    stage: "direct_take_profit",
  };
}

/**
 * v2.1.15: Clear close-intent after a close completes or is cancelled.
 */
export function clearCloseIntent(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  pos.close_intent_active = false;
  save(state);
}

/**
 * v2.1.15: Migrate legacy peaks (pre-v2.1.15) to legacy_unverified status.
 * Called once on startup.  Positions with peak_pnl_pct > 0 but no
 * peak_authority_version are marked as legacy.
 *
 * Returns { migrated: number, details: string[] }.
 */
export function migrateLegacyPeaks() {
  const state = load();
  let migrated = 0;
  const details = [];

  for (const [addr, pos] of Object.entries(state.positions)) {
    if (pos.closed) continue;
    if ((pos.peak_pnl_pct ?? 0) > 0 && pos.peak_authority_version == null) {
      pos.peak_authority_version = null; // explicitly null = legacy_unverified
      pos.peak_legacy = true;
      // Clear any pending peak confirmation from legacy state
      pos.pending_peak_pnl_pct = null;
      pos.pending_peak_confirm_count = 0;
      pos.pending_peak_started_at = null;
      pos.pending_peak_observation_id = null;
      // Clear pending trailing state — cannot use legacy peak
      pos.pending_trailing_current_pnl_pct = null;
      pos.pending_trailing_peak_pnl_pct = null;
      pos.pending_trailing_drop_pct = null;
      pos.pending_trailing_started_at = null;
      pos.pending_trailing_confirm_count = 0;
      pos.pending_trailing_observation_id = null;
      // Keep trailing_active as-is for diagnostics but peak has no authority
      migrated++;
      const msg = `Position ${addr.slice(0, 8)} peak ${pos.peak_pnl_pct}% marked legacy_unverified`;
      details.push(msg);
      log("state", msg);
    }
    // Ensure lifecycle_generation exists
    if (pos.lifecycle_generation == null) {
      pos.lifecycle_generation = 1;
    }
    // Ensure close_intent_active exists
    if (pos.close_intent_active == null) {
      pos.close_intent_active = false;
    }
  }

  if (migrated > 0) {
    save(state);
    log("state", `v2.1.15 migration: ${migrated} legacy peak(s) marked unverified`);
  }

  return { migrated, details };
}

export function registerExitSignal(position_address, signal, confirmTicks = 2) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return { fire: false, action: null, count: 0 };

  if (!signal) {
    if (pos.pending_exit_action != null) {
      pos.pending_exit_action = null;
      pos.pending_exit_count = 0;
      save(state);
    }
    return { fire: false, action: null, count: 0 };
  }

  if (pos.pending_exit_action === signal) {
    pos.pending_exit_count = (pos.pending_exit_count ?? 1) + 1;
  } else {
    pos.pending_exit_action = signal;
    pos.pending_exit_count = 1;
    pos.pending_exit_started_at = new Date().toISOString();
  }

  const count = pos.pending_exit_count;
  const fire = count >= confirmTicks;
  if (fire) {
    pos.pending_exit_action = null;
    pos.pending_exit_count = 0;
    pos.pending_exit_started_at = null;
  }
  save(state);
  if (fire) log("state", `Position ${position_address} exit signal "${signal}" confirmed (${confirmTicks} ticks)`);
  return { fire, action: signal, count };
}

export function clearStopLossConfirmation(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return false;
  const changed =
    (pos.pending_stop_loss_count ?? 0) !== 0 ||
    pos.pending_stop_loss_observation_id != null ||
    pos.pending_stop_loss_observed_at != null;
  if (!changed) return false;
  resetStopLossConfirmation(pos);
  save(state);
  return true;
}

export function registerStopLossObservation(position_address, {
  sourceObservationId,
  sourceObservedAt,
  pnlPct,
  stopLossPct,
  reliable,
} = {}) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return { fire: false, action: null, count: 0 };

  const sourceId = typeof sourceObservationId === "string" ? sourceObservationId.trim() : "";
  const observedAtMs = typeof sourceObservedAt === "string" && sourceObservedAt.trim()
    ? new Date(sourceObservedAt).getTime()
    : NaN;
  const currentCount = pos.pending_stop_loss_count ?? 0;
  if (!sourceId || !Number.isFinite(observedAtMs) || reliable !== true) {
    return { fire: false, action: null, count: currentCount };
  }

  const previousId = pos.pending_stop_loss_observation_id;
  const previousAtMs = pos.pending_stop_loss_observed_at == null
    ? null
    : new Date(pos.pending_stop_loss_observed_at).getTime();
  if (previousId === sourceId || (Number.isFinite(previousAtMs) && observedAtMs <= previousAtMs)) {
    return { fire: false, action: null, count: currentCount };
  }

  const pnl = pnlPct;
  const threshold = stopLossPct;
  if (!Number.isFinite(pnl) || !Number.isFinite(threshold)) {
    return { fire: false, action: null, count: currentCount };
  }

  if (pnl > threshold) {
    if (currentCount > 0 || previousId != null || pos.pending_stop_loss_observed_at != null) {
      resetStopLossConfirmation(pos);
      save(state);
    }
    return { fire: false, action: null, count: 0 };
  }

  if (currentCount < 1) {
    pos.pending_stop_loss_count = 1;
    pos.pending_stop_loss_observation_id = sourceId;
    pos.pending_stop_loss_observed_at = sourceObservedAt;
    save(state);
    return { fire: false, action: null, count: 1 };
  }

  pos.pending_stop_loss_count = 0;
  pos.pending_stop_loss_observation_id = sourceId;
  pos.pending_stop_loss_observed_at = sourceObservedAt;
  save(state);
  log("state", `Position ${position_address} stop loss confirmed from two distinct observations`);
  return { fire: true, action: "STOP_LOSS", count: 2 };
}

export function resolvePendingPeak(position_address, currentPnlPct, toleranceRatio = 0.85) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed || pos.pending_peak_pnl_pct == null) return { confirmed: false, pending: false };

  const pendingPeak = pos.pending_peak_pnl_pct;
  pos.pending_peak_pnl_pct = null;
  pos.pending_peak_started_at = null;

  if (currentPnlPct != null && currentPnlPct >= pendingPeak * toleranceRatio) {
    pos.peak_pnl_pct = Math.max(pos.peak_pnl_pct ?? 0, pendingPeak, currentPnlPct);
    save(state);
    log("state", `Position ${position_address} peak PnL confirmed at ${pos.peak_pnl_pct.toFixed(2)}% after recheck`);
    return { confirmed: true, peak: pos.peak_pnl_pct };
  }

  save(state);
  log("state", `Position ${position_address} rejected pending peak ${pendingPeak.toFixed(2)}% after 15s recheck (current: ${currentPnlPct ?? "?"}%)`);
  return { confirmed: false, rejected: true, pendingPeak };
}

export function queueTrailingDropConfirmation(position_address, peakPnlPct, currentPnlPct, trailingDropPct) {
  if (peakPnlPct == null || currentPnlPct == null || trailingDropPct == null) return false;
  const dropFromPeak = peakPnlPct - currentPnlPct;
  if (dropFromPeak < trailingDropPct) return false;

  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;

  const changed =
    pos.pending_trailing_current_pnl_pct == null ||
    currentPnlPct < pos.pending_trailing_current_pnl_pct ||
    dropFromPeak > (pos.pending_trailing_drop_pct ?? -Infinity);

  if (!changed) return false;

  pos.pending_trailing_peak_pnl_pct = peakPnlPct;
  pos.pending_trailing_current_pnl_pct = currentPnlPct;
  pos.pending_trailing_drop_pct = dropFromPeak;
  pos.pending_trailing_started_at = new Date().toISOString();
  save(state);
  log("state", `Position ${position_address} trailing drop candidate queued: peak ${peakPnlPct.toFixed(2)}% -> current ${currentPnlPct.toFixed(2)}%`);
  return true;
}

export function resolvePendingTrailingDrop(position_address, currentPnlPct, trailingDropPct, tolerancePct = 1.0) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed || pos.pending_trailing_current_pnl_pct == null || pos.pending_trailing_peak_pnl_pct == null) {
    return { confirmed: false, pending: false };
  }

  const pendingCurrent = pos.pending_trailing_current_pnl_pct;
  const pendingPeak = pos.pending_trailing_peak_pnl_pct;
  const pendingDrop = pos.pending_trailing_drop_pct ?? (pendingPeak - pendingCurrent);

  pos.pending_trailing_current_pnl_pct = null;
  pos.pending_trailing_peak_pnl_pct = null;
  pos.pending_trailing_drop_pct = null;
  pos.pending_trailing_started_at = null;

  const stillNearCrash = currentPnlPct != null && currentPnlPct <= pendingCurrent + tolerancePct;
  const stillDroppedEnough = currentPnlPct != null && (pendingPeak - currentPnlPct) >= trailingDropPct;

  if (stillNearCrash && stillDroppedEnough) {
    const reason = `Trailing TP: peak ${pendingPeak.toFixed(2)}% → current ${currentPnlPct.toFixed(2)}% (dropped ${(pendingPeak - currentPnlPct).toFixed(2)}% >= ${trailingDropPct}%)`;
    pos.confirmed_trailing_exit_reason = reason;
    pos.confirmed_trailing_exit_until = new Date(Date.now() + 30_000).toISOString();
    save(state);
    log("state", `Position ${position_address} trailing drop confirmed after recheck: pending drop ${pendingDrop.toFixed(2)}%, current ${currentPnlPct.toFixed(2)}%`);
    return { confirmed: true, reason };
  }

  save(state);
  log("state", `Position ${position_address} rejected trailing drop after 15s recheck (pending current: ${pendingCurrent.toFixed(2)}%, current: ${currentPnlPct ?? "?"}%)`);
  return { confirmed: false, rejected: true };
}

/**
 * Get all tracked positions (optionally filter open-only).
 */
export function getTrackedPositions(openOnly = false, ownerWallet = null) {
  const state = load();
  const all = Object.values(state.positions);
  const open = openOnly ? all.filter((p) => !p.closed) : all;
  if (typeof ownerWallet !== "string" || !ownerWallet.trim()) return open;
  return open.filter((p) => p.owner_wallet === ownerWallet.trim());
}

/**
 * Get a single tracked position.
 */
export function getTrackedPosition(position_address) {
  const state = load();
  return state.positions[position_address] || null;
}

export function getDynamicTrailingDrop(peakPnlPct, mgmtConfig) {
  const base = Number(mgmtConfig?.trailingDropPct);
  const fallback = Number.isFinite(base) ? base : 1;
  const peak = Number(peakPnlPct);
  if (!Number.isFinite(peak)) return fallback;
  const tiers = normalizeTrailingTiers(mgmtConfig?.trailingDropTiers) ?? legacyTrailingTiers(mgmtConfig);
  let drop = fallback;
  for (const tier of tiers) {
    if (peak < tier.peakPct) break;
    drop = tier.dropPct;
  }
  return drop;
}

export function getTrailingStopFloorPct(peakPnlPct, mgmtConfig) {
  if (peakPnlPct == null) return null;
  const peak = Number(peakPnlPct);
  if (!Number.isFinite(peak)) return null;
  return peak - getDynamicTrailingDrop(peak, mgmtConfig);
}

/**
 * Summarize state for the agent system prompt.
 */
export function getStateSummary() {
  const state = load();
  const open = Object.values(state.positions).filter((p) => !p.closed);
  const closed = Object.values(state.positions).filter((p) => p.closed);
  const totalFeesClaimed = Object.values(state.positions)
    .reduce((sum, p) => sum + (p.total_fees_claimed_usd || 0), 0);

  return {
    open_positions: open.length,
    closed_positions: closed.length,
    total_fees_claimed_usd: Math.round(totalFeesClaimed * 100) / 100,
    positions: open.map((p) => ({
      position: p.position,
      pool: p.pool,
      strategy: p.strategy,
      deployed_at: p.deployed_at,
      out_of_range_since: p.out_of_range_since,
      minutes_out_of_range: minutesOutOfRange(p.position),
      total_fees_claimed_usd: p.total_fees_claimed_usd,
      initial_fee_tvl_24h: p.initial_fee_tvl_24h,
      rebalance_count: p.rebalance_count,
      instruction: p.instruction || null,
    })),
    last_updated: state.lastUpdated,
    recent_events: (state.recentEvents || []).slice(-10),
  };
}

/**
 * Persist a new reliable observed PnL low without running exit evaluation.
 */
export function updateLowestPnlObservation(position_address, positionData) {
  const pnlPctRaw = positionData?.pnl_pct;
  if (positionData?.pnl_pct_suspicious === true || pnlPctRaw == null) return false;
  const observedPnlPct = Number(pnlPctRaw);
  if (!Number.isFinite(observedPnlPct)) return false;

  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;
  const previousLowest = Number(pos.lowest_pnl_pct ?? 0);
  const nextLowest = Math.min(Number.isFinite(previousLowest) ? previousLowest : 0, observedPnlPct);
  if (nextLowest === pos.lowest_pnl_pct) return false;

  pos.lowest_pnl_pct = nextLowest;
  const pnlUsdRaw = positionData?.pnl_true_usd ?? (positionData?.pnl_currency === 'SOL' ? null : positionData?.pnl_usd);
  if (pnlUsdRaw != null && Number.isFinite(Number(pnlUsdRaw))) pos.lowest_pnl_usd = Number(pnlUsdRaw);
  save(state);
  return true;
}

/**
 * Check all exit conditions for a position (trailing TP, stop loss, OOR, low yield).
 * Updates peak_pnl_pct, trailing_active, and OOR state.
 * @param {string} position_address
 * @param {object} positionData - fields from getMyPositions: pnl_pct, in_range, fee_per_tvl_24h
 * @param {object} mgmtConfig
 * Returns { action, reason } or null if no exit needed.
 */
export function updatePnlAndCheckExits(position_address, positionData, mgmtConfig) {
  const { pnl_pct: currentPnlPct, pnl_pct_suspicious, in_range, fee_per_tvl_24h } = positionData;
  updateLowestPnlObservation(position_address, positionData);
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return null;

  // v2.7.0: fold this observation into the path summary. This runs on every
  // tick, unlike updateLowestPnlObservation which returns early unless a new
  // low was set. A suspicious reading is counted but never measured.
  let pathChanged = false;
  if (pnl_pct_suspicious === true) {
    pos.path_ticks_rejected_suspicious = (Number(pos.path_ticks_rejected_suspicious) || 0) + 1;
    pathChanged = true;
  } else if (currentPnlPct != null) {
    const deployedAt = new Date(pos.deployed_at).getTime();
    pathChanged = observePathSample(pos, currentPnlPct, Date.now(), deployedAt) || pathChanged;
  }
  if (pathChanged) save(state);

  if (pos.confirmed_trailing_exit_until) {
    if (new Date(pos.confirmed_trailing_exit_until).getTime() > Date.now() && pos.confirmed_trailing_exit_reason) {
      const reason = pos.confirmed_trailing_exit_reason;
      const peakPnlPct = Number(pos.peak_pnl_pct ?? 0);
      const trailingStopFloorPct = getTrailingStopFloorPct(
        peakPnlPct,
        mgmtConfig,
      );
      const dropThreshold = peakPnlPct - trailingStopFloorPct;
      pos.confirmed_trailing_exit_reason = null;
      pos.confirmed_trailing_exit_until = null;
      save(state);

      // Re-validate: if current PnL has recovered significantly, skip the stale trailing exit
      if (currentPnlPct != null && Number.isFinite(Number(currentPnlPct)) && peakPnlPct > 0) {
        const currentDrop = peakPnlPct - Number(currentPnlPct);
        if (currentDrop < dropThreshold * 0.5) {
          log("state", `Position ${position_address} trailing exit skipped — PnL recovered (peak ${peakPnlPct.toFixed(2)}%, current ${Number(currentPnlPct).toFixed(2)}%, drop ${currentDrop.toFixed(2)}% < half threshold ${dropThreshold}%)`);
          return null;
        }
      }

      return {
        action: "TRAILING_TP",
        reason,
        confirmed_recheck: true,
        drop_threshold_pct: dropThreshold,
      };
    }
    pos.confirmed_trailing_exit_reason = null;
    pos.confirmed_trailing_exit_until = null;
    save(state);
  }

  let changed = false;

  const observed = Date.parse(positionData.source_observed_at ?? positionData.observed_at);
  const now = Date.now();
  const trigger = effectiveTrailingTrigger(pos, mgmtConfig,
    observed <= now && now - observed <= OBSERVATION_FRESHNESS_MS ? observed : NaN);
  if (mgmtConfig.trailingTakeProfit && !pos.trailing_active && !pos.close_intent_active && pos.peak_authority_version === PEAK_AUTHORITY_VERSION &&
      Number.isFinite(pos.peak_pnl_pct) && pos.peak_pnl_pct >= trigger) {
    pos.trailing_active = true;
    changed = true;
    log("state", `Position ${position_address} trailing TP activated (confirmed peak: ${pos.peak_pnl_pct}%, trigger: ${trigger}%)`);
  }

  if (pos.trailing_active) {
    const nextTrailingStopFloor = getTrailingStopFloorPct(
      Number(pos.peak_pnl_pct ?? 0),
      mgmtConfig,
    );
    if (nextTrailingStopFloor !== pos.trailing_stop_floor_pct) {
      pos.trailing_stop_floor_pct = nextTrailingStopFloor;
      changed = true;
    }
  }

  // Update OOR state
  if (in_range === false && !pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    changed = true;
    log("state", `Position ${position_address} marked out of range`);
  } else if (in_range === true && pos.out_of_range_since) {
    pos.out_of_range_since = null;
    changed = true;
    log("state", `Position ${position_address} back in range`);
  }

  if (changed) save(state);

  // ── Stop loss ────────────────────────────────────────────────────
  // Even if pnl_pct_suspicious, still check base stopLossPct as fail-safe.
  // A suspicious flag means the reported PnL may be inaccurate, but if it
  // shows a large loss, closing is safer than hoping the data is wrong.
  //
  // v2.2.8 exception: when priceMissing=true and pnl_pct <= -90%, the loss
  // is fabricated by a Jupiter price-feed failure (token value zeroed to 0
  // because priceX=0, not because the token actually went to zero).
  // Suppressing SL here prevents a false close on known-bad data.
  const slPnlPct = Number.isFinite(Number(currentPnlPct)) ? Number(currentPnlPct) : null;
  const effectiveSl = Number(mgmtConfig.stopLossPct ?? -12);
  const priceMissingThisTick = positionData?.price_missing_raw === true
    || positionData?.valuation_complete === false;
  const suppressPriceFailure = mgmtConfig.stopLossSuppressPriceFailure === true
    && pnl_pct_suspicious === true
    && priceMissingThisTick === true
    && slPnlPct != null
    && slPnlPct <= -90;
  if (suppressPriceFailure) {
    log("sl_suppress", `SL suppressed for ${position_address}: priceMissing=true, pnl_pct=${slPnlPct.toFixed(2)}% (fabricated by price failure, not real loss)`);
    // Skip SL for this tick — continue to trailing/low-yield/OOR/stagnation
  } else if (slPnlPct != null && effectiveSl != null && slPnlPct <= effectiveSl) {
    return {
      action: "STOP_LOSS",
      reason: `Stop loss: PnL ${slPnlPct.toFixed(2)}% <= ${effectiveSl}%`,
    };
  }

  // ── Trailing TP ────────────────────────────────────────────────
  if (!pnl_pct_suspicious && pos.trailing_active && !isTrailingTpGraceActive() && currentPnlPct != null && Number.isFinite(Number(currentPnlPct))) {
    const peakPnlPct = Number(pos.peak_pnl_pct ?? 0);
    const safePeakPnlPct = Number.isFinite(peakPnlPct) ? peakPnlPct : 0;
    const safeCurrentPnlPct = Number(currentPnlPct);
    const dropFromPeak = safePeakPnlPct - safeCurrentPnlPct;
    const trailingStopFloorPct = getTrailingStopFloorPct(
      safePeakPnlPct,
      mgmtConfig,
    );
    const dropThreshold = safePeakPnlPct - trailingStopFloorPct;
    if (dropFromPeak >= dropThreshold) {
      return {
        action: "TRAILING_TP",
        reason: `Trailing TP: peak ${safePeakPnlPct.toFixed(2)}% → current ${safeCurrentPnlPct.toFixed(2)}% (dropped ${dropFromPeak.toFixed(2)}% >= ${dropThreshold}%)`,
        needs_confirmation: true,
        peak_pnl_pct: safePeakPnlPct,
        current_pnl_pct: safeCurrentPnlPct,
        drop_from_peak_pct: dropFromPeak,
        drop_threshold_pct: dropThreshold,
      };
    }
  }

  // ── Out of range too long (v2.1.0: scoped to OOR-above only) ────
  // R9: OOR-below positions must NOT be closed by the generic OOR timeout;
  //     they are governed by stop loss, trailing TP, continuing-deterioration
  //     guard, low yield, and manual close.
  if (pos.out_of_range_since) {
    const activeBin = Number(positionData?.active_bin);
    const lowerBin = Number(positionData?.lower_bin);
    const isOorAbove = Number.isInteger(activeBin) && Number.isInteger(lowerBin) &&
      activeBin > lowerBin &&
      Number(positionData?.upper_bin) < activeBin;
    if (isOorAbove) {
      const minutesOOR = Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000);
      if (minutesOOR >= mgmtConfig.outOfRangeWaitMinutes) {
        return {
          action: "OUT_OF_RANGE",
          reason: `Out of range (above) for ${minutesOOR}m (limit: ${mgmtConfig.outOfRangeWaitMinutes}m)`,
        };
      }
    }
  }

  // ── Low yield (only after position has had time to accumulate fees) ───
  const { age_minutes } = positionData;
  const minAgeForYieldCheck = mgmtConfig.minAgeBeforeYieldCheck ?? 45;
  if (
    fee_per_tvl_24h != null &&
    mgmtConfig.minFeePerTvl24h != null &&
    fee_per_tvl_24h < mgmtConfig.minFeePerTvl24h &&
    (age_minutes == null || age_minutes >= minAgeForYieldCheck)
  ) {
    return {
      action: "LOW_YIELD",
      reason: `Low yield: fee/TVL ${fee_per_tvl_24h.toFixed(2)}% < min ${mgmtConfig.minFeePerTvl24h}% (age: ${age_minutes ?? "?"}m)`,
    };
  }

  // ── Stagnation exit (v2.2.7) — flat-capital cleanup, evaluated last ────
  // Closes positions whose stored peak never armed trailing and which
  // survived every earlier rule. Contract: prds/meridian-v2.2.7-stagnation-exit-prd.md
  if (mgmtConfig.stagnationExitEnabled === true && pos.trailing_active !== true) {
    const stagnationPeak = Number(mgmtConfig.stagnationPeakPct);
    const stagnationMinAge = Number(mgmtConfig.stagnationMinAgeMinutes);
    const stagnationMaxAge = mgmtConfig.stagnationMaxAgeMinutes == null
      ? null
      : Number(mgmtConfig.stagnationMaxAgeMinutes);
    const configValid = Number.isFinite(stagnationPeak) && stagnationPeak > 0
      && Number.isInteger(stagnationMinAge) && stagnationMinAge >= 1
      && (stagnationMaxAge == null || (Number.isInteger(stagnationMaxAge) && stagnationMaxAge > stagnationMinAge));
    if (configValid && age_minutes != null && Number.isFinite(Number(age_minutes)) && Number(age_minutes) >= stagnationMinAge) {
      const safeAgeMinutes = Math.round(Number(age_minutes));
      if (stagnationMaxAge != null && Number(age_minutes) >= stagnationMaxAge) {
        const peakForLog = Number(pos.peak_pnl_pct);
        log("state", `Position ${position_address} stagnation exit (last-resort) armed: age ${safeAgeMinutes}m >= hard ceiling ${stagnationMaxAge}m`);
        return {
          action: "STAGNATION",
          reason: `Stagnation exit: age ${safeAgeMinutes}m >= hard ceiling ${stagnationMaxAge}m (peak ${Number.isFinite(peakForLog) ? peakForLog.toFixed(2) : "unknown"}%)`,
          stagnation_details: {
            stagnation_peak_pct: Number.isFinite(peakForLog) ? peakForLog : null,
            stagnation_threshold_pct: stagnationPeak,
            stagnation_age_minutes: safeAgeMinutes,
            stagnation_last_resort: true,
          },
        };
      }
      const storedPeakPct = Number(pos.peak_pnl_pct);
      const effectivePeak = Number.isFinite(storedPeakPct) ? storedPeakPct : 0;
      if (effectivePeak < stagnationPeak) {
        return {
          action: "STAGNATION",
          reason: `Stagnation exit: peak ${effectivePeak.toFixed(2)}% < ${stagnationPeak}% for ${safeAgeMinutes}m (>= ${stagnationMinAge}m)`,
          stagnation_details: {
            stagnation_peak_pct: effectivePeak,
            stagnation_threshold_pct: stagnationPeak,
            stagnation_age_minutes: safeAgeMinutes,
            stagnation_last_resort: false,
          },
        };
      }
    }
  }

  return null;
}

// ─── Briefing Tracking ─────────────────────────────────────────

/**
 * Get the date (YYYY-MM-DD UTC) when the last briefing was sent.
 */
export function getLastBriefingDate() {
  const state = load();
  return state._lastBriefingDate || null;
}

/**
 * Record that the briefing was sent today.
 */
export function setLastBriefingDate() {
  const state = load();
  state._lastBriefingDate = new Date().toISOString().slice(0, 10); // YYYY-MM-DD UTC
  save(state);
}

export function getPortfolioReportSnapshot(walletAddress) {
  const wallet = typeof walletAddress === "string" ? walletAddress.trim() : "";
  if (!wallet) return null;
  const state = load();
  return state._portfolioReportSnapshots?.[wallet] || null;
}

export function setPortfolioReportSnapshot(snapshot) {
  const wallet = typeof snapshot?.wallet === "string" ? snapshot.wallet.trim() : "";
  if (!wallet) throw new Error("Portfolio report snapshot requires a wallet");
  const state = load();
  (state._portfolioReportSnapshots ??= {})[wallet] = JSON.parse(JSON.stringify(snapshot));
  save(state);
}

/**
 * Reconcile discovery with exact-account authority, never with omission alone.
 * Verifiers receive (positionId, trackedPosition, { walletAddress }) and return
 * { verified: true, closed: boolean, ...evidence }. The adapter must verify
 * finalized context, owner/lifecycle and accounting conflicts with bounded RPCs.
 * verifyPresent is only called for rediscovered sync-auto-closed records; its
 * verified result must exclude durable settlement. No ledger markers are cleared.
 */
const SYNC_GRACE_MS = 5 * 60_000; // don't auto-close positions deployed < 5 min ago

export async function syncOpenPositions(active_addresses, { isComplete = true, walletAddress = null, prepareCloseAccounting, verifyMissing, verifyPresent, validateCommit } = {}) {
  const result = { closed: 0, reopened: 0, skipped: false, incomplete: false, unverified: 0, conflicts: 0 };
  if (isComplete !== true) {
    log("state", `syncOpenPositions skipped — RPC fetch was incomplete (possible partial failure)`);
    return { ...result, skipped: true, incomplete: true };
  }
  const normalizedWallet = typeof walletAddress === "string" ? walletAddress.trim() : "";
  if (!normalizedWallet) {
    log("state_warn", "syncOpenPositions skipped — definitive scan is missing wallet identity");
    return { ...result, skipped: true, incomplete: true };
  }
  const activeSet = new Set(active_addresses ?? []);
  const initialState = load();
  const candidates = initialState.positions;
  const checks = [];
  const defer = (posId, reason, conflict = false) => {
    result.incomplete = true;
    result.unverified++;
    if (conflict) result.conflicts++;
    log("state_warn", `Position ${posId} sync deferred: ${reason}`);
  };

  let ownershipChanged = false;
  for (const posId of activeSet) {
    const position = candidates[posId];
    if (!position) continue;
    if (position.owner_wallet && position.owner_wallet !== normalizedWallet) {
      defer(posId, "owner conflict", true);
      continue;
    }
    if (position.closed) {
      const lastNote = Array.isArray(position.notes) ? String(position.notes.at(-1) ?? "") : "";
      const autoClosed = position.close_reason === "state_sync_verified_absence"
        || (position.close_reason == null && lastNote.includes("Auto-closed during state sync"));
      if (!autoClosed) defer(posId, "rediscovered settled or explicitly closed position", true);
      else checks.push({ posId, pos: position, present: true });
      continue;
    }
    if (!position.owner_wallet) {
      log("state", `Adopted legacy position ${posId} for wallet ${normalizedWallet}`);
      position.owner_wallet = normalizedWallet;
      ownershipChanged = true;
    }
  }
  if (ownershipChanged) save(initialState);

  for (const posId in candidates) {
    const pos = candidates[posId];
    if (pos.closed || activeSet.has(posId)) continue;
    if (!pos.owner_wallet) {
      defer(posId, "missing position has unknown owner");
      continue;
    }
    if (pos.owner_wallet !== normalizedWallet) {
      log("state", `Position ${posId} belongs to another wallet; skipping close reconciliation`);
      continue;
    }

    // Grace period: newly deployed positions may not be indexed yet
    const deployedAt = pos.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
    if (!deployedAt || Date.now() - deployedAt < SYNC_GRACE_MS) {
      defer(posId, "within deployment grace or missing deployment time");
      continue;
    }
    checks.push({ posId, pos, present: false });
  }

  // Only uncertain records need RPCs. Bound concurrency without serial waits
  // for every tracked position; each write re-reads state after async work.
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, checks.length) }, async () => {
    while (next < checks.length) {
      const { posId, pos, present } = checks[next++];
      const identityFields = ["position", "owner_wallet", "pool", "deployed_at", "lifecycle_generation", "exposure_attempt_id", "closed_at", "close_reason"];
      if (present) identityFields.push("close_intent_active", "pending_close_trigger");
      const unchanged = (current) => current && current.closed === pos.closed
        && identityFields.every((key) => (current[key] ?? null) === (pos[key] ?? null))
        && current.bin_range?.min === pos.bin_range?.min && current.bin_range?.max === pos.bin_range?.max;
      let evidence;
      try {
        evidence = await (present ? verifyPresent : verifyMissing)?.(
          posId, JSON.parse(JSON.stringify(pos)), { walletAddress: normalizedWallet },
        );
      } catch (error) {
        evidence = { verified: false, reason: error.message };
      }
      if (evidence?.verified !== true || evidence.closed !== !present || evidence.conflict) {
        defer(posId, evidence?.reason || "exact-account verification unavailable or conflicting", !!evidence?.conflict);
        continue;
      }
      if (!unchanged(load().positions[posId])) {
        defer(posId, "lifecycle changed during verification", true);
        continue;
      }
      if (!present) {
        let accounting;
        try {
          accounting = await prepareCloseAccounting?.(posId, JSON.parse(JSON.stringify(pos)));
        } catch (error) {
          accounting = { success: false, reason: error.message };
        }
        if (accounting?.success !== true) {
          defer(posId, accounting?.reason || "close accounting marker failed");
          continue;
        }
      }

      const state = load();
      const current = state.positions[posId];
      if (!unchanged(current)) {
        defer(posId, "lifecycle changed during accounting", true);
        continue;
      }
      // No await between this evidence check and publication. A callback returning
      // a Promise is not a synchronous authorization and must fail closed.
      if (validateCommit) {
        let valid = false;
        try { valid = validateCommit(posId, current, evidence, present) === true; } catch { /* defer */ }
        if (!valid) {
          defer(posId, "discovery or accounting changed before commit", true);
          continue;
        }
      }
      resetStopLossConfirmation(current);
      delete current.close_fee_retry;
      if (present) {
        current.closed = false;
        current.closed_at = null;
        current.close_reason = null;
        if (!current.owner_wallet) current.owner_wallet = normalizedWallet;
        clearPendingPeak(current);
        clearPendingTrailing(current);
        current.confirmed_trailing_exit_reason = null;
        current.confirmed_trailing_exit_until = null;
        current.pending_exit_action = null;
        current.pending_exit_count = 0;
        current.pending_exit_started_at = null;
        current.pending_direct_tp_pnl_pct = null;
        current.pending_direct_tp_confirm_count = 0;
        current.pending_direct_tp_started_at = null;
        current.pending_direct_tp_observation_id = null;
        (current.notes ??= []).push("Monitoring restored during state sync (verified open account)");
        result.reopened++;
      } else {
        current.closed = true;
        current.closed_at = new Date().toISOString();
        current.close_reason = "state_sync_verified_absence";
        (current.notes ??= []).push("Auto-closed during state sync (verified finalized account absence)");
        result.closed++;
      }
      save(state);
      log("state", `Position ${posId} ${present ? "monitoring restored" : "auto-closed"} after exact-account verification`);
    }
  }));

  return result;
}

// ─── Post-claim cooldown (v2.0.3) + trailing TP grace (v2.0.5) ───
let _claimCooldownUntil = 0;
let _trailingTpGraceUntil = 0;

export function setClaimCooldown(ms = 30000) {
  _claimCooldownUntil = Date.now() + ms;
  _trailingTpGraceUntil = _claimCooldownUntil + 15000; // 15s grace after cooldown
}

export function isClaimCooldownActive() {
  return Date.now() < _claimCooldownUntil;
}

export function claimCooldownRemaining() {
  return Math.max(0, Math.ceil((_claimCooldownUntil - Date.now()) / 1000));
}

export function isTrailingTpGraceActive() {
  return Date.now() < _trailingTpGraceUntil;
}
