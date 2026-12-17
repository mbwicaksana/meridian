import { FAR_BELOW_STATE_DEFAULTS } from "../state.js";
import { computeObservationFingerprint, computeRangeSignature } from "./observation-identity.js";

export { computeObservationFingerprint, computeRangeSignature } from "./observation-identity.js";

/**
 * v2.1.0 — Continuing-deterioration guard evaluator.
 *
 * Pure functions only.  No I/O, no imports of state/config/logger.
 * The caller (index.js) is responsible for persistence and side effects.
 *
 * R1: classifyOorSide
 * R2: computeBelowMovePct
 * R4: computeTokenInventoryPct
 * R5: classifyObservation
 * R6: evaluateRecovery
 * R7: evaluateFastBranch
 * R8: evaluateSustainedBranch
 * R3: getInitialWatchState / getResetWatchState (shape only)
 */

// ─── Constants ─────────────────────────────────────────────────

export const OOR_SIDE = Object.freeze({
  IN_RANGE: "IN_RANGE",
  OOR_ABOVE: "OOR_ABOVE",
  OOR_BELOW: "OOR_BELOW",
  UNKNOWN: "UNKNOWN",
});

export const FAR_BELOW_STATE = Object.freeze({
  INACTIVE: "INACTIVE",
  WATCHING: "WATCHING_FAR_BELOW",
});

export const FAR_BELOW_DEFAULTS = FAR_BELOW_STATE_DEFAULTS;

export const DECISION_CODE = Object.freeze({
  FAST: "CONTINUING_DETERIORATION_BELOW_FAST",
  SUSTAINED: "CONTINUING_DETERIORATION_BELOW_SUSTAINED",
});

/** R4: Adverse movement below this floor is numerical noise, not real deterioration. */
export const MATERIALITY_FLOOR_MOVE_PCT = 0.25;

/** R4: PnL change below this floor is numerical noise. */
export const MATERIALITY_FLOOR_PNL_PCT = 1.0;

/** R13: Maximum age of a reliable observation before it is considered stale. */
export const RELIABLE_DATA_MAX_AGE_MS = 15_000;

function finiteNumber(value) {
  try {
    if (value == null || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  } catch {
    return null;
  }
}

function safeInteger(value) {
  const number = finiteNumber(value);
  return Number.isSafeInteger(number) ? number : null;
}

function timestampMs(value) {
  if (value == null || value === "") return null;
  try {
    const ms = typeof value === "number" ? value : new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

// ─── R1: Directional OOR classification ────────────────────────

/**
 * @param {object} pos — position from getMyPositions
 * @returns {string} one of OOR_SIDE
 */
export function classifyOorSide(pos) {
  const active = safeInteger(pos?.active_bin);
  const lower = safeInteger(pos?.lower_bin);
  const upper = safeInteger(pos?.upper_bin);
  if (active == null || lower == null || upper == null) return OOR_SIDE.UNKNOWN;
  if (lower > upper) return OOR_SIDE.UNKNOWN;

  if (active < lower) return OOR_SIDE.OOR_BELOW;
  if (active > upper) return OOR_SIDE.OOR_ABOVE;
  return OOR_SIDE.IN_RANGE;
}

// ─── R1b: Range signature for episode integrity ────────────────

// ─── R2: Normalized price-distance calculation ─────────────────

/**
 * Calculate the percentage distance below the lower boundary.
 *
 * Uses the exact multiplicative DLMM bin relationship:
 *   below_move_pct = 100 * (1 - (1 + bin_step/10000) ^ (active_bin - lower_bin))
 *
 * For negative (active_bin - lower_bin) the result is positive.
 *
 * @param {number} activeBin
 * @param {number} lowerBin
 * @param {number} binStep
 * @returns {number|null} null on invalid input
 */
export function computeBelowMovePct(activeBin, lowerBin, binStep) {
  if (activeBin == null || lowerBin == null || binStep == null) return null;
  const ab = safeInteger(activeBin);
  const lb = safeInteger(lowerBin);
  const bs = finiteNumber(binStep);
  if (ab == null || lb == null || bs == null || bs <= 0) return null;
  if (ab >= lb) return 0; // at or above lower boundary — no below-move

  const delta = ab - lb; // negative
  const ratio = 1 + bs / 10000;

  // Guard against exponent overflow for absurd bin distances
  const absDelta = Math.abs(delta);
  if (absDelta > 100000) return null;

  const factor = Math.pow(ratio, delta); // (1+r)^(negative) < 1
  if (!Number.isFinite(factor) || factor <= 0) return null;

  const pct = 100 * (1 - factor);
  if (!Number.isFinite(pct) || pct < 0) return null;

  return pct;
}

// ─── R2b: Token inventory percentage ───────────────────────────

/**
 * @param {object} pos — position from getMyPositions
 * @returns {number|null} null if values are missing or total is zero
 */
export function computeTokenInventoryPct(pos) {
  const tokenUsd = finiteNumber(pos?.token_value_usd ?? pos?.pnl_inputs_raw?.x_usd);
  const solUsd = finiteNumber(pos?.sol_value_usd ?? pos?.pnl_inputs_raw?.y_usd);

  if (tokenUsd == null || solUsd == null) return null;
  if (tokenUsd < 0 || solUsd < 0) return null;

  const total = tokenUsd + solUsd;
  if (total <= 0) return null;

  return (tokenUsd / total) * 100;
}

// ─── R2c: Reliability check ────────────────────────────────────

/**
 * A position is reliable when all data needed for guard decisions is finite
 * and not flagged as suspicious.
 */
export function isReliableObservation(pos, context = {}) {
  try {
    if (!pos || typeof pos !== "object") return false;
    if (pos.pnl_pct_suspicious) return false;
    if (pos.deposits_missing_raw ?? pos.deposits_missing) return false;
    if (pos.price_missing_raw ?? pos.price_missing) return false;
    if (finiteNumber(pos.pnl_pct) == null) return false;
    if (classifyOorSide(pos) === OOR_SIDE.UNKNOWN || computeRangeSignature(pos) == null) return false;

    const tokenUsd = finiteNumber(pos.token_value_usd ?? pos.pnl_inputs_raw?.x_usd);
    const solUsd = finiteNumber(pos.sol_value_usd ?? pos.pnl_inputs_raw?.y_usd);
    const tokenAmount = finiteNumber(pos.token_amount ?? pos.pnl_inputs_raw?.x_human);
    const solAmount = finiteNumber(pos.sol_amount ?? pos.pnl_inputs_raw?.y_human);
    const tokenPrice = finiteNumber(pos.token_price_usd ?? pos.price_x_usd_raw ?? pos.pnl_inputs_raw?.price_x_usd);
    const solPrice = finiteNumber(pos.sol_price_usd ?? pos.sol_usd_raw ?? pos.pnl_inputs_raw?.sol_usd);
    if (tokenUsd == null || solUsd == null) return false;
    if (tokenUsd < 0 || solUsd < 0) return false;
    if (context.requireSourceIdentity && (tokenAmount == null || solAmount == null)) return false;
    if (tokenAmount != null && tokenAmount < 0 || solAmount != null && solAmount < 0) return false;
    if ((tokenAmount ?? tokenUsd) > 0 && !(tokenPrice > 0)) return false;
    if ((solAmount ?? solUsd) > 0 && !(solPrice > 0)) return false;

    if (context.requireSourceIdentity) {
      if (context.tickId == null || String(context.tickId).trim() === "") return false;
      const observedMs = timestampMs(context.observationTs);
      const nowMs = timestampMs(context.now);
      const maxAgeMs = finiteNumber(context.maxAgeMs);
      if (observedMs == null || nowMs == null || maxAgeMs == null) return false;
      if (observedMs > nowMs || nowMs - observedMs > maxAgeMs) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ─── R4: Observation fingerprint for dedup ─────────────────────

/**
 * Build a fingerprint that uniquely identifies an observation's data content.
 * Duplicate fingerprints do not count as distinct adverse updates.
 */
function nonEmptyText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function base58Text(value) {
  const text = nonEmptyText(value);
  return text && /^[1-9A-HJ-NP-Za-km-z]+$/.test(text) ? text : null;
}

function isoTimestamp(value) {
  const ms = timestampMs(value);
  return ms == null ? null : new Date(ms).toISOString();
}

function booleanValue(value) {
  return typeof value === "boolean" ? value : null;
}

function stableHash(value) {
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Convert a production position and its scan envelope into the sole canonical
 * guard observation shape. Tracked state may validate a fresh bin step, but is
 * never a source for one.
 */
export function adaptProductionObservation(productionPosition, scanMetadata = {}, tracked = null) {
  const position = productionPosition && typeof productionPosition === "object" ? productionPosition : {};
  const scan = scanMetadata && typeof scanMetadata === "object" ? scanMetadata : {};
  const invalid = [];
  const number = (field, value, predicate = () => true) => {
    const parsed = finiteNumber(value);
    if (parsed == null || !predicate(parsed)) invalid.push(field);
    return parsed;
  };
  const integer = (field, value) => {
    const parsed = safeInteger(value);
    if (parsed == null) invalid.push(field);
    return parsed;
  };
  const boolean = (field, value) => {
    const parsed = booleanValue(value);
    if (parsed == null) invalid.push(field);
    return parsed;
  };

  const positionAddress = base58Text(position.position ?? position.position_address);
  const poolAddress = base58Text(position.pool ?? position.pool_address);
  if (!positionAddress) invalid.push("position_address");
  if (!poolAddress) invalid.push("pool_address");

  const activeBin = integer("active_bin", position.active_bin);
  const lowerBin = integer("lower_bin", position.lower_bin);
  const upperBin = integer("upper_bin", position.upper_bin);
  const binStep = number("bin_step", position.bin_step, (value) => value > 0);
  if (lowerBin != null && upperBin != null && lowerBin > upperBin) invalid.push("range_signature");
  const trackedBinStep = tracked?.bin_step == null ? null : finiteNumber(tracked.bin_step);
  if (tracked?.bin_step != null && (trackedBinStep == null || binStep == null || trackedBinStep !== binStep)) {
    invalid.push("tracked.bin_step");
  }

  const pnlPct = number("pnl_pct", position.pnl_pct);
  const pnlUsdInput = position.pnl_true_usd ?? (position.pnl_currency === 'SOL' ? null : position.pnl_usd);
  const pnlUsd = pnlUsdInput == null ? null : number("pnl_usd", pnlUsdInput);
  const positionValueUsd = number("position_value_usd", position.total_value_true_usd, (value) => value >= 0);
  const unclaimedFeesUsd = number("unclaimed_fees_usd", position.unclaimed_fees_true_usd, (value) => value >= 0);
  const tokenAmount = number("token_amount", position.pnl_inputs_raw?.x_human, (value) => value >= 0);
  const solAmount = number("sol_amount", position.pnl_inputs_raw?.y_human, (value) => value >= 0);
  const tokenPriceUsd = number("token_price_usd", position.pnl_inputs_raw?.price_x_usd, (value) => tokenAmount === 0 ? value >= 0 : value > 0);
  const solPriceUsd = number("sol_price_usd", position.pnl_inputs_raw?.sol_usd, (value) => solAmount === 0 ? value >= 0 : value > 0);
  const tokenValueUsd = tokenAmount == null || tokenPriceUsd == null ? null : tokenAmount * tokenPriceUsd;
  const solValueUsd = solAmount == null || solPriceUsd == null ? null : solAmount * solPriceUsd;
  if (tokenValueUsd == null || tokenValueUsd < 0) invalid.push("token_value_usd");
  if (solValueUsd == null || solValueUsd < 0) invalid.push("sol_value_usd");
  if ((tokenValueUsd ?? 0) + (solValueUsd ?? 0) <= 0) invalid.push("inventory_value_usd");

  const pnlPctSuspicious = boolean("pnl_pct_suspicious", position.pnl_pct_suspicious);
  const priceMissing = boolean("price_missing", position.price_missing_raw ?? position.price_missing);
  const depositsMissing = boolean("deposits_missing", position.deposits_missing_raw ?? position.deposits_missing);
  const sourceObservedAt = isoTimestamp(position.source_observed_at ?? scan.source_observed_at ?? position.observed_at ?? scan.observed_at);
  const fetchedAt = isoTimestamp(position.fetched_at ?? scan.fetched_at);
  const scanId = nonEmptyText(position.scan_id ?? scan.scan_id);
  const scanComplete = boolean("scan_complete", position.scan_complete ?? scan.scan_complete ?? scan.complete);
  const scanErrorInput = position.scan_error ?? scan.scan_error ?? scan.error ?? null;
  const scanError = scanErrorInput == null ? null : nonEmptyText(String(scanErrorInput));
  if (!sourceObservedAt) invalid.push("source_observed_at");
  if (!fetchedAt) invalid.push("fetched_at");
  if (!scanId) invalid.push("scan_id");
  if (scanErrorInput != null && !scanError) invalid.push("scan_error");
  if (scanComplete !== true || scanError !== null) invalid.push("scan_authority");

  const rangeSignature = lowerBin == null || upperBin == null || binStep == null
    ? null
    : `${lowerBin}:${upperBin}:${binStep}`;
  const identityInput = JSON.stringify([
    scanId, sourceObservedAt, positionAddress, activeBin, lowerBin, upperBin, binStep,
    tokenPriceUsd, solPriceUsd, tokenAmount, solAmount,
    position.pnl_inputs_raw?.x_raw ?? null,
    position.pnl_inputs_raw?.y_raw ?? null,
    position.pnl_inputs_raw?.decimals_x ?? null,
    position.pnl_inputs_raw?.decimals_y ?? null,
    position.pnl_inputs_raw?.balances_usd ?? null,
    position.pnl_inputs_raw?.claimable_usd ?? null,
    position.pnl_inputs_raw?.deposits_usd ?? null,
    position.pnl_inputs_raw?.withdraw_usd ?? null,
    position.pnl_inputs_raw?.claimed_usd ?? null,
    pnlPct, pnlUsd,
    pnlPctSuspicious, priceMissing, depositsMissing,
  ]);
  const sourceObservationId = nonEmptyText(position.source_observation_id) ||
    (scanId && sourceObservedAt && positionAddress ? `obs_${stableHash(identityInput)}` : null);
  if (!sourceObservationId) invalid.push("source_observation_id");

  if (invalid.length > 0) {
    return {
      ok: false,
      block_code: "invalid_production_observation",
      missing_or_invalid_fields: [...new Set(invalid)],
    };
  }

  return {
    ok: true,
    observation: {
      schema_version: 1,
      position_address: positionAddress,
      pool_address: poolAddress,
      range_signature: rangeSignature,
      source_observation_id: sourceObservationId,
      source_observed_at: sourceObservedAt,
      fetched_at: fetchedAt,
      active_bin: activeBin,
      lower_bin: lowerBin,
      upper_bin: upperBin,
      bin_step: binStep,
      pnl_pct: pnlPct,
      pnl_usd: pnlUsd,
      position_value_usd: positionValueUsd,
      unclaimed_fees_usd: unclaimedFeesUsd,
      token_price_usd: tokenPriceUsd,
      sol_price_usd: solPriceUsd,
      token_amount: tokenAmount,
      sol_amount: solAmount,
      token_value_usd: tokenValueUsd,
      sol_value_usd: solValueUsd,
      pnl_pct_suspicious: pnlPctSuspicious,
      price_missing: priceMissing,
      deposits_missing: depositsMissing,
      scan_id: scanId,
      scan_complete: scanComplete,
      scan_error: scanError,
    },
  };
}

export function computeObservationId(tickId, observationTs, fingerprint) {
  if (tickId == null || String(tickId).trim() === "" || timestampMs(observationTs) == null || !fingerprint) return null;
  return `${String(tickId)}|${new Date(timestampMs(observationTs)).toISOString()}|${fingerprint}`;
}

function tickOrder(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const numericPrefix = text.match(/^-?\d+/)?.[0];
  if (numericPrefix == null) return text;
  const number = Number(numericPrefix);
  return Number.isSafeInteger(number) ? number : text;
}

function isStrictlyLaterObservation(watch, tickId, observationTs, observationId) {
  if (!observationId || observationId === watch?.far_below_last_observation_id) return false;
  const currentTs = timestampMs(observationTs);
  const lastTs = timestampMs(watch?.far_below_last_observed_at ?? watch?.far_below_last_observation_at ?? watch?.far_below_baseline_at);
  if (currentTs == null || (lastTs != null && currentTs <= lastTs)) return false;
  const currentTick = tickOrder(tickId);
  const lastTick = tickOrder(watch?.far_below_last_observation_tick_id ?? watch?.far_below_baseline_tick_id);
  if (currentTick == null) return false;
  if (lastTick != null && typeof currentTick === "number" && typeof lastTick === "number" && currentTick <= lastTick) return false;
  return String(tickId) !== String(watch?.far_below_last_observation_tick_id ?? watch?.far_below_baseline_tick_id ?? "");
}

// ─── R3: Watch state shape ─────────────────────────────────────

/**
 * Returns the initial far-below watch state object for a new episode.
 * The caller merges this into the persisted position state.
 */
export function getInitialWatchState({ episodeId = null, configRevision = null, tickId = null, movePct = null, pnlPct = null, ts = null } = {}) {
  return {
    ...FAR_BELOW_DEFAULTS,
    far_below_state: FAR_BELOW_STATE.WATCHING,
    far_below_episode_id: episodeId,
    far_below_range_signature: null, // set by caller
    far_below_config_revision: configRevision,
    far_below_started_at: ts,
    far_below_entry_tick_id: tickId,
    far_below_entry_move_pct: movePct,
    far_below_entry_pnl_pct: pnlPct,
    far_below_baseline_at: ts,
    far_below_baseline_tick_id: tickId,
    far_below_baseline_move_pct: movePct,
    far_below_baseline_pnl_pct: pnlPct,
    far_below_baseline_worst_tick_id: tickId,
    far_below_baseline_worst_move_pct: movePct,
    far_below_baseline_worst_pnl_pct: pnlPct,
    far_below_worst_tick_id: tickId,
    far_below_worst_move_pct: movePct,
    far_below_worst_pnl_pct: pnlPct,
    far_below_last_meaningful_recovery_at: null,
    far_below_recovery_confirm_count: 0,
    far_below_adverse_update_count: 0,
    far_below_baseline_adverse_update_count: 0,
  };
}

/**
 * Returns a cleared watch state (all fields reset to inactive).
 */
export function getClearedWatchState() {
  return { ...FAR_BELOW_DEFAULTS };
}

// ─── R5: Recovery evaluation ───────────────────────────────────

/**
 * Evaluate whether a meaningful price recovery has occurred.
 *
 * A meaningful recovery occurs when below_move_pct improves toward the lower
 * boundary by at least `recoveryPctPoints` percentage points from the worst
 * reliable price observation since the current deterioration baseline.
 * The improvement must persist for `confirmTicks` distinct reliable observations.
 *
 * @param {object} watch — the current far_below_* watch state
 * @param {number} currentMovePct
 * @param {number} recoveryPctPoints — farBelowMeaningfulRecoveryPctPoints
 * @param {number} confirmTicks — farBelowConfirmTicks
 * @returns {{recovered: boolean, confirmCount: number}}
 */
export function evaluateRecovery(watch, currentMovePct, recoveryPctPoints, confirmTicks, observationId = null) {
  if (!watch) {
    return { recovered: false, confirmCount: 0 };
  }

  const baselineWorstMove = finiteNumber(watch.far_below_baseline_worst_move_pct);
  const currentMove = finiteNumber(currentMovePct);

  if (!Number.isFinite(baselineWorstMove) || !Number.isFinite(currentMove)) {
    return { recovered: false, confirmCount: 0 };
  }

  // Improvement = price moved toward the boundary = move_pct decreased
  const improvement = baselineWorstMove - currentMove;

  const threshold = Math.max(MATERIALITY_FLOOR_MOVE_PCT, finiteNumber(recoveryPctPoints) ?? Infinity);
  const required = Math.max(1, safeInteger(confirmTicks) ?? 1);
  if (improvement >= threshold) {
    if (observationId && observationId === watch.far_below_recovery_last_observation_id) {
      return { recovered: false, confirmCount: watch.far_below_recovery_confirm_count ?? 0 };
    }
    const newCount = (watch.far_below_recovery_confirm_count ?? 0) + 1;
    if (newCount >= required) {
      return { recovered: true, confirmCount: 0 };
    }
    return { recovered: false, confirmCount: newCount };
  }

  // Improvement not sustained — reset confirmation
  return { recovered: false, confirmCount: 0 };
}

// ─── R4: Adverse update tracking ───────────────────────────────

/**
 * Determine whether the current observation is a distinct adverse update
 * relative to the baseline worst.
 *
 * An adverse update requires:
 * 1. A strictly worse below_move_pct beyond the materiality floor.
 * 2. A distinct observation fingerprint (not a duplicate).
 * 3. Observation is not stale (within reliable-data max age).
 *
 * @returns {boolean}
 */
export function isAdverseUpdate(watch, currentMovePct, fingerprint, observationTs, options = {}) {
  if (!watch || watch.far_below_state !== FAR_BELOW_STATE.WATCHING) return false;

  const lastMove = finiteNumber(watch.far_below_last_adverse_move_pct ?? watch.far_below_baseline_worst_move_pct);
  const currentMove = finiteNumber(currentMovePct);
  if (!Number.isFinite(lastMove) || !Number.isFinite(currentMove)) return false;

  // Deduplicate — same fingerprint does not count
  if (watch.far_below_last_observation_fingerprint === fingerprint) return false;

  const lastPnl = finiteNumber(watch.far_below_last_adverse_pnl_pct ?? watch.far_below_baseline_worst_pnl_pct);
  const currentPnl = finiteNumber(options.currentPnlPct);
  const lastActiveBin = safeInteger(watch.far_below_last_adverse_active_bin);
  const currentActiveBin = safeInteger(options.currentActiveBin);
  const lowerActiveBin = lastActiveBin != null && currentActiveBin != null && currentActiveBin < lastActiveBin;
  const materialMove = currentMove - lastMove >= MATERIALITY_FLOOR_MOVE_PCT;
  const materialPnl = currentPnl != null && lastPnl != null && lastPnl - currentPnl >= MATERIALITY_FLOOR_PNL_PCT;
  if (!lowerActiveBin && !materialMove && !materialPnl) return false;

  if (options.observationId && !isStrictlyLaterObservation(watch, options.tickId, observationTs, options.observationId)) return false;

  // Staleness check
  if (observationTs) {
    const observedMs = timestampMs(observationTs);
    const nowMs = timestampMs(options.now ?? Date.now());
    const maxAgeMs = finiteNumber(options.maxAgeMs) ?? RELIABLE_DATA_MAX_AGE_MS;
    if (observedMs == null || nowMs == null || observedMs > nowMs || nowMs - observedMs > maxAgeMs) return false;
  }

  return true;
}

// ─── R7: Fast branch evaluation ────────────────────────────────

/**
 * Evaluate the fast-collapse branch.
 *
 * Conditions (all must be true simultaneously):
 * 1. Current continuous deterioration period started within fastWindowMinutes.
 * 2. Price moved an additional fastAdditionalMovePctPoints below baseline.
 * 3. PnL deteriorated by at least fastPnlDropPctPoints from baseline.
 * 4. At least confirmTicks distinct adverse updates after the baseline.
 * 5. No meaningful recovery confirmed after the baseline.
 * 6. Position remains OOR below with sufficient token inventory.
 * 7. Current observation is reliable.
 *
 * @returns {boolean}
 */
export function evaluateFastBranch({
  watch,
  currentMovePct,
  currentPnlPct,
  tokenInventoryPct,
  isReliable,
  isOorBelow,
  config,
  now = Date.now(),
}) {
  if (!watch || watch.far_below_state !== FAR_BELOW_STATE.WATCHING || !config) return false;
  if (!isReliable || !isOorBelow) return false;
  currentMovePct = finiteNumber(currentMovePct);
  currentPnlPct = finiteNumber(currentPnlPct);
  tokenInventoryPct = finiteNumber(tokenInventoryPct);
  now = timestampMs(now);
  if (currentMovePct == null || currentPnlPct == null || tokenInventoryPct == null || now == null) return false;

  const minInventory = finiteNumber(config.farBelowMinTokenInventoryPct);
  if (minInventory == null || tokenInventoryPct < minInventory) return false;

  // Check fast window
  const fastWindowMinutes = finiteNumber(config.farBelowFastWindowMinutes);
  const fastWindowMs = fastWindowMinutes == null ? null : fastWindowMinutes * 60 * 1000;
  const baselineAt = timestampMs(watch.far_below_baseline_at);
  if (baselineAt == null || !Number.isFinite(fastWindowMs) || fastWindowMs < 0) return false;

  const elapsedMs = now - baselineAt;
  if (elapsedMs > fastWindowMs) {
    // Window expired — if a candidate was created within the window, it may still
    // complete valid confirmation. If no candidate was created, the branch is dead.
    if (!watch.far_below_fast_candidate_created_at) return false;
    const candidateCreatedMs = timestampMs(watch.far_below_fast_candidate_created_at);
    if (Number.isFinite(candidateCreatedMs) && candidateCreatedMs > baselineAt + fastWindowMs) {
      // Candidate was first created AFTER the window — invalid
      return false;
    }
    // Candidate was created within window — still allow confirmation
  }

  // Additional price movement
  const baselineMove = finiteNumber(watch.far_below_baseline_move_pct);
  if (baselineMove == null) return false;
  const additionalMove = currentMovePct - baselineMove;
  const moveThreshold = Math.max(MATERIALITY_FLOOR_MOVE_PCT, finiteNumber(config.farBelowFastAdditionalMovePctPoints) ?? Infinity);
  if (additionalMove < moveThreshold) return false;

  // PnL deterioration
  const baselinePnl = finiteNumber(watch.far_below_baseline_pnl_pct);
  if (baselinePnl == null) return false;
  const pnlDrop = baselinePnl - currentPnlPct;
  const pnlThreshold = Math.max(MATERIALITY_FLOOR_PNL_PCT, finiteNumber(config.farBelowFastPnlDropPctPoints) ?? Infinity);
  if (pnlDrop < pnlThreshold) return false;

  // Adverse update count
  const confirmTicks = safeInteger(config.farBelowConfirmTicks);
  if (confirmTicks == null || (watch.far_below_baseline_adverse_update_count ?? 0) < confirmTicks) return false;

  return true;
}

// ─── R8: Sustained branch evaluation ───────────────────────────

/**
 * Evaluate the sustained-deterioration branch.
 *
 * Conditions (all must be true):
 * 1. Current continuous deterioration period lasts at least sustainedWindowMinutes.
 * 2. Price moved an additional sustainedAdditionalMovePctPoints below baseline.
 * 3. PnL deteriorated by at least sustainedPnlDropPctPoints from baseline.
 * 4. At least confirmTicks distinct adverse updates after baseline.
 * 5. No meaningful recovery confirmed after the baseline.
 * 6. Position remains OOR below with sufficient token inventory.
 * 7. Current observation is reliable.
 *
 * @returns {boolean}
 */
export function evaluateSustainedBranch({
  watch,
  currentMovePct,
  currentPnlPct,
  tokenInventoryPct,
  isReliable,
  isOorBelow,
  config,
  now = Date.now(),
}) {
  if (!watch || watch.far_below_state !== FAR_BELOW_STATE.WATCHING || !config) return false;
  if (!isReliable || !isOorBelow) return false;
  currentMovePct = finiteNumber(currentMovePct);
  currentPnlPct = finiteNumber(currentPnlPct);
  tokenInventoryPct = finiteNumber(tokenInventoryPct);
  now = timestampMs(now);
  if (currentMovePct == null || currentPnlPct == null || tokenInventoryPct == null || now == null) return false;

  const minInventory = finiteNumber(config.farBelowMinTokenInventoryPct);
  if (minInventory == null || tokenInventoryPct < minInventory) return false;

  // Duration check
  const sustainedWindowMinutes = finiteNumber(config.farBelowSustainedWindowMinutes);
  const sustainedWindowMs = sustainedWindowMinutes == null ? null : sustainedWindowMinutes * 60 * 1000;
  const baselineAt = timestampMs(watch.far_below_baseline_at);
  if (baselineAt == null || !Number.isFinite(sustainedWindowMs)) return false;

  const elapsedMs = now - baselineAt;
  if (elapsedMs < sustainedWindowMs) return false;

  // Additional price movement
  const baselineMove = finiteNumber(watch.far_below_baseline_move_pct);
  if (baselineMove == null) return false;
  const additionalMove = currentMovePct - baselineMove;
  const moveThreshold = Math.max(MATERIALITY_FLOOR_MOVE_PCT, finiteNumber(config.farBelowSustainedAdditionalMovePctPoints) ?? Infinity);
  if (additionalMove < moveThreshold) return false;

  // PnL deterioration
  const baselinePnl = finiteNumber(watch.far_below_baseline_pnl_pct);
  if (baselinePnl == null) return false;
  const pnlDrop = baselinePnl - currentPnlPct;
  const pnlThreshold = Math.max(MATERIALITY_FLOOR_PNL_PCT, finiteNumber(config.farBelowSustainedPnlDropPctPoints) ?? Infinity);
  if (pnlDrop < pnlThreshold) return false;

  // Adverse update count
  const confirmTicks = safeInteger(config.farBelowConfirmTicks);
  if (confirmTicks == null || (watch.far_below_baseline_adverse_update_count ?? 0) < confirmTicks) return false;

  return true;
}

// ─── R6: Full evaluator ────────────────────────────────────────

/**
 * Evaluate a position against the continuing-deterioration guard.
 *
 * This is the single pure function called by both the fast PnL poller and
 * the scheduled management cycle (R10).
 *
 * @param {object} params
 * @param {object} params.position — from getMyPositions
 * @param {object} params.watch — the far_below_* fields from tracked state
 * @param {object} params.guardConfig — validated guard config
 * @param {string} params.tickId — current poll tick ID
 * @param {string} [params.observationTs] — ISO timestamp of observation
 * @returns {{ classification: string, decision: string|null, branch: string|null, reason: string|null, telemetry: object }}
 */
export function evaluateGuard({
  position,
  watch,
  guardConfig,
  tickId,
  observationTs,
  now = Date.now(),
  pollIntervalMs,
  pollIntervalSec,
} = {}) {
  const mode = guardConfig?.continuingDeteriorationMode ?? "off";
  const nowMs = timestampMs(now);
  const configuredPollMs = finiteNumber(pollIntervalMs) ?? ((finiteNumber(pollIntervalSec) ?? 0) * 1000);
  const maxAgeMs = Math.max(RELIABLE_DATA_MAX_AGE_MS, 3 * Math.max(0, configuredPollMs));
  const stateUpdates = {};
  const confirmation = { required: false, kind: null, observation_id: null };

  // Default telemetry object — always returned for R15 observability
  const telemetry = {
    oor_side: OOR_SIDE.UNKNOWN,
    below_move_pct: null,
    token_inventory_pct: null,
    far_below_state: watch?.far_below_state ?? FAR_BELOW_STATE.INACTIVE,
    far_below_shadow_only: mode === "shadow",
    far_below_fast_condition: false,
    far_below_sustained_condition: false,
  };

  const finish = (classification, decision = null, branch = null, reason = null) => ({
    classification,
    decision,
    branch,
    reason: reason == null ? null : `continuing-deterioration guard: ${reason}`,
    telemetry,
    state_updates: stateUpdates,
    confirmation,
  });

  // R1: Classify OOR side
  const oorSide = classifyOorSide(position);
  telemetry.oor_side = oorSide;

  if (oorSide === OOR_SIDE.UNKNOWN) {
    return finish(OOR_SIDE.UNKNOWN, null, null, "paused; malformed or invalid signed bin range");
  }

  const isWatching = watch?.far_below_state === FAR_BELOW_STATE.WATCHING;

  // If not watching and not OOR below, no action
  if (!isWatching && oorSide !== OOR_SIDE.OOR_BELOW) {
    return finish(oorSide);
  }

  // Compute move percentage
  const movePct = computeBelowMovePct(position.active_bin, position.lower_bin, position.bin_step);
  telemetry.below_move_pct = movePct;
  if (movePct == null) {
    return finish(OOR_SIDE.OOR_BELOW, null, null, "paused; below-move calculation is invalid");
  }

  // Compute token inventory
  const tokenInvPct = computeTokenInventoryPct(position);
  telemetry.token_inventory_pct = tokenInvPct;

  // Reliability check
  const fingerprint = computeObservationFingerprint(position);
  const observationId = computeObservationId(tickId, observationTs, fingerprint);
  confirmation.observation_id = observationId;
  const reliable = isReliableObservation(position, {
    requireSourceIdentity: true,
    tickId,
    observationTs,
    now: nowMs,
    maxAgeMs,
  });

  // If mode is off, no decisions
  if (mode === "off") {
    return finish(OOR_SIDE.OOR_BELOW);
  }

  const watchMoveThreshold = finiteNumber(guardConfig?.farBelowWatchMovePct);
  const minInventory = finiteNumber(guardConfig?.farBelowMinTokenInventoryPct);
  if (watchMoveThreshold == null || minInventory == null) {
    return finish(OOR_SIDE.OOR_BELOW, null, null, "paused; guard configuration is invalid");
  }

  // R2: Check watch entry conditions
  if (!isWatching) {
    if (
      movePct >= watchMoveThreshold &&
      tokenInvPct != null &&
      tokenInvPct >= minInventory &&
      reliable
    ) {
      // R2 condition 5: persists for confirmTicks — caller handles confirmation
      // Return a WATCH_ENTRY signal so the caller can start counting
      confirmation.required = true;
      confirmation.kind = "WATCH_ENTRY";
      return finish(OOR_SIDE.OOR_BELOW, "WATCH_ENTRY", null, `watch-entry candidate; move=${movePct.toFixed(2)}%, inventory=${tokenInvPct.toFixed(2)}%`);
    }
    return finish(OOR_SIDE.OOR_BELOW, null, null, reliable ? "monitoring; watch threshold not met" : "paused; unreliable, stale, or unidentified source observation");
  }

  // ─── Currently WATCHING ──────────────────────────────────────

  // If not reliable, pause — don't increment or erase
  if (!reliable) {
    return finish(oorSide, "PAUSE", null, "paused; unreliable, stale, or unidentified source observation");
  }

  if (!isStrictlyLaterObservation(watch, tickId, observationTs, observationId)) {
    return finish(oorSide, "PAUSE", null, "paused; source observation is duplicate or not strictly later by tick and timestamp");
  }
  if (fingerprint === watch.far_below_last_observation_fingerprint) {
    return finish(oorSide, "PAUSE", null, "paused; source observation content is unchanged");
  }

  if (oorSide !== OOR_SIDE.OOR_BELOW) {
    Object.assign(stateUpdates, getClearedWatchState());
    return finish(oorSide, "CLEAR_WATCH", null,
      oorSide === OOR_SIDE.IN_RANGE ? "clear confirmed; position returned to range" : "clear confirmed; position moved above range");
  }

  Object.assign(stateUpdates, {
    far_below_last_observation_fingerprint: fingerprint,
    far_below_last_observation_id: observationId,
    far_below_last_observation_tick_id: tickId,
    far_below_last_observed_at: new Date(timestampMs(observationTs)).toISOString(),
    far_below_last_observation_at: new Date(timestampMs(observationTs)).toISOString(),
  });

  if (movePct < watchMoveThreshold) {
    const previousId = watch.far_below_boundary_last_observation_id;
    const count = observationId === previousId ? (watch.far_below_boundary_confirm_count ?? 0) : (watch.far_below_boundary_confirm_count ?? 0) + 1;
    Object.assign(stateUpdates, {
      far_below_boundary_clear_confirm_count: count,
      far_below_boundary_confirm_count: count,
      far_below_boundary_last_observation_id: observationId,
    });
    confirmation.required = true;
    confirmation.kind = "BOUNDARY_CLEAR";
    const requiredConfirmations = Math.max(1, safeInteger(guardConfig.farBelowConfirmTicks) ?? 1);
    if (count >= requiredConfirmations) {
      Object.assign(stateUpdates, getClearedWatchState());
      return finish(OOR_SIDE.OOR_BELOW, "CLEAR_WATCH", null, `boundary clear confirmed; move=${movePct.toFixed(2)}% < watch=${watchMoveThreshold.toFixed(2)}%`);
    }
    return finish(OOR_SIDE.OOR_BELOW, "RECOVERY_PENDING", null, `boundary clear confirmation ${count}/${requiredConfirmations}`);
  }
  stateUpdates.far_below_boundary_clear_confirm_count = 0;
  stateUpdates.far_below_boundary_confirm_count = 0;
  stateUpdates.far_below_boundary_last_observation_id = null;

  // R6: Evaluate recovery (before boundary check — recovery is a stronger signal)
  const recoveryResult = evaluateRecovery(
    watch,
    movePct,
    finiteNumber(guardConfig.farBelowMeaningfulRecoveryPctPoints),
    safeInteger(guardConfig.farBelowConfirmTicks),
    observationId,
  );

  stateUpdates.far_below_recovery_confirm_count = recoveryResult.confirmCount;
  stateUpdates.far_below_recovery_last_observation_id = recoveryResult.confirmCount > 0 ? observationId : null;

  if (recoveryResult.recovered) {
    Object.assign(stateUpdates, {
      far_below_baseline_at: new Date(timestampMs(observationTs)).toISOString(),
      far_below_baseline_tick_id: tickId,
      far_below_baseline_move_pct: movePct,
      far_below_baseline_pnl_pct: finiteNumber(position.pnl_pct),
      far_below_baseline_worst_tick_id: tickId,
      far_below_baseline_worst_move_pct: movePct,
      far_below_baseline_worst_pnl_pct: finiteNumber(position.pnl_pct),
      far_below_last_meaningful_recovery_at: new Date(timestampMs(observationTs)).toISOString(),
      far_below_recovery_confirm_count: 0,
      far_below_recovery_last_observation_id: null,
      far_below_baseline_adverse_update_count: 0,
      far_below_last_adverse_observation_id: observationId,
      far_below_last_adverse_active_bin: safeInteger(position.active_bin),
      far_below_last_adverse_move_pct: movePct,
      far_below_last_adverse_pnl_pct: finiteNumber(position.pnl_pct),
      far_below_pending_branch: null,
      far_below_pending_branch_confirm_count: 0,
      far_below_pending_branch_started_at: null,
      far_below_trigger_emitted_branch: null,
      far_below_trigger_emitted_baseline_tick_id: null,
      far_below_fast_candidate_created_at: null,
      far_below_fast_candidate_expired: false,
    });
    confirmation.required = true;
    confirmation.kind = "RECOVERY_RESET";
    telemetry.far_below_recovery_confirm_count = 0;
    return finish(OOR_SIDE.OOR_BELOW, "RECOVERY_RESET", null, "meaningful price recovery confirmed; deterioration baseline reset");
  }

  // R4: Check for adverse update
  const adverse = isAdverseUpdate(watch, movePct, fingerprint, observationTs, {
    currentPnlPct: position.pnl_pct,
    currentActiveBin: position.active_bin,
    observationId,
    tickId,
    now: nowMs,
    maxAgeMs,
  });
  const effectiveWatch = adverse ? {
    ...watch,
    far_below_baseline_adverse_update_count: (watch.far_below_baseline_adverse_update_count ?? 0) + 1,
  } : watch;

  // R7/R8: Evaluate branches
  const fastCondition = evaluateFastBranch({
    watch: effectiveWatch,
    currentMovePct: movePct,
    currentPnlPct: finiteNumber(position.pnl_pct),
    tokenInventoryPct: tokenInvPct,
    isReliable: reliable,
    isOorBelow: true,
    config: guardConfig,
    now: nowMs,
  });
  telemetry.far_below_fast_condition = fastCondition;

  const sustainedCondition = evaluateSustainedBranch({
    watch: effectiveWatch,
    currentMovePct: movePct,
    currentPnlPct: finiteNumber(position.pnl_pct),
    tokenInventoryPct: tokenInvPct,
    isReliable: reliable,
    isOorBelow: true,
    config: guardConfig,
    now: nowMs,
  });
  telemetry.far_below_sustained_condition = sustainedCondition;

  const baselineAtMs = timestampMs(watch.far_below_baseline_at);
  const fastWindowMinutes = finiteNumber(guardConfig.farBelowFastWindowMinutes);
  const fastWindowMs = fastWindowMinutes == null ? null : fastWindowMinutes * 60_000;
  const baselineMove = finiteNumber(watch.far_below_baseline_move_pct);
  const baselinePnl = finiteNumber(watch.far_below_baseline_pnl_pct);
  const currentPnl = finiteNumber(position.pnl_pct);
  const fastMoveThreshold = finiteNumber(guardConfig.farBelowFastAdditionalMovePctPoints);
  const fastPnlThreshold = finiteNumber(guardConfig.farBelowFastPnlDropPctPoints);
  const fastThresholdsMet = finiteNumber(position.pnl_pct) != null && baselineAtMs != null &&
    fastWindowMs != null && baselineMove != null && baselinePnl != null && currentPnl != null &&
    fastMoveThreshold != null && fastPnlThreshold != null &&
    nowMs <= baselineAtMs + fastWindowMs &&
    movePct - baselineMove >= Math.max(MATERIALITY_FLOOR_MOVE_PCT, fastMoveThreshold) &&
    baselinePnl - currentPnl >= Math.max(MATERIALITY_FLOOR_PNL_PCT, fastPnlThreshold);
  if (fastThresholdsMet && !watch.far_below_fast_candidate_created_at) {
    stateUpdates.far_below_fast_candidate_created_at = new Date(timestampMs(observationTs)).toISOString();
  }

  // Branch confirmation is independent from adverse-evidence counting.
  let decision = null;
  let branch = null;
  let reason = null;

  if (fastCondition) {
    branch = DECISION_CODE.FAST;
    reason = "Continuing deterioration (fast collapse): significant additional price drop and PnL deterioration within the fast window";
  } else if (sustainedCondition) {
    branch = DECISION_CODE.SUSTAINED;
    reason = "Continuing deterioration (sustained): prolonged adverse movement with continuing PnL decline";
  }

  if (branch) {
    const sameBranch = watch.far_below_pending_branch === branch;
    const priorCount = sameBranch ? (watch.far_below_pending_branch_confirm_count ?? 0) : 0;
    const required = Math.max(1, safeInteger(guardConfig.farBelowConfirmTicks) ?? 1);
    const branchCount = Math.min(required, priorCount + 1);
    Object.assign(stateUpdates, {
      far_below_pending_branch: branch,
      far_below_pending_branch_confirm_count: branchCount,
      far_below_pending_branch_started_at: sameBranch && watch.far_below_pending_branch_started_at
        ? watch.far_below_pending_branch_started_at
        : new Date(timestampMs(observationTs)).toISOString(),
    });
    confirmation.required = true;
    confirmation.kind = branch;
    const triggerAlreadyEmitted = watch.far_below_trigger_emitted_branch === branch &&
      watch.far_below_trigger_emitted_baseline_tick_id === watch.far_below_baseline_tick_id;
    decision = branchCount >= required && !triggerAlreadyEmitted ? "CLOSE_CANDIDATE"
      : branchCount >= required ? "MONITOR" : "BRANCH_PENDING";
    reason = `${reason}; branch confirmation ${branchCount}/${required}`;
  } else if (adverse) {
    decision = "ADVERSE_UPDATE";
    branch = null;
    reason = "Distinct adverse observation recorded";
  } else if (recoveryResult.confirmCount > 0) {
    decision = "RECOVERY_PENDING";
    branch = null;
    reason = "Recovery confirmation in progress";
  } else {
    decision = "MONITOR";
    branch = null;
    reason = "Observation recorded — no branch condition met";
  }

  if (!branch && (watch.far_below_pending_branch != null || (watch.far_below_pending_branch_confirm_count ?? 0) !== 0)) {
    Object.assign(stateUpdates, {
      far_below_pending_branch: null,
      far_below_pending_branch_confirm_count: 0,
      far_below_pending_branch_started_at: null,
    });
  }

  telemetry.far_below_recovery_confirm_count = recoveryResult.confirmCount;

  if (adverse) {
    const pnlPct = finiteNumber(position.pnl_pct);
    Object.assign(stateUpdates, {
      far_below_adverse_update_count: (watch.far_below_adverse_update_count ?? 0) + 1,
      far_below_baseline_adverse_update_count: (watch.far_below_baseline_adverse_update_count ?? 0) + 1,
      far_below_last_adverse_observation_id: observationId,
      far_below_last_adverse_active_bin: safeInteger(position.active_bin),
      far_below_last_adverse_move_pct: movePct,
      far_below_last_adverse_pnl_pct: pnlPct,
      far_below_baseline_worst_tick_id: tickId,
      far_below_baseline_worst_move_pct: Math.max(finiteNumber(watch.far_below_baseline_worst_move_pct) ?? movePct, movePct),
      far_below_baseline_worst_pnl_pct: Math.min(finiteNumber(watch.far_below_baseline_worst_pnl_pct) ?? pnlPct, pnlPct),
      far_below_worst_tick_id: tickId,
      far_below_worst_move_pct: Math.max(finiteNumber(watch.far_below_worst_move_pct) ?? movePct, movePct),
      far_below_worst_pnl_pct: Math.min(finiteNumber(watch.far_below_worst_pnl_pct) ?? pnlPct, pnlPct),
    });
  }

  Object.assign(telemetry, { movePct, tokenInvPct, isAdverse: adverse, fingerprint, observation_id: observationId, max_age_ms: maxAgeMs });
  return finish(OOR_SIDE.OOR_BELOW, decision, branch, reason);
}

// ─── Config validation (R17) ───────────────────────────────────

/**
 * Validate the guard config fields.
 * Returns { valid: boolean, config: object|null, errors: string[] }.
 */
export function validateGuardConfig(raw) {
  const errors = [];

  const rawMode = String(raw?.continuingDeteriorationMode ?? "off").trim().toLowerCase();
  const mode = ["off", "shadow", "live"].includes(rawMode) ? rawMode : "off";

  const defaults = {
    farBelowWatchMovePct: 11.5,
    farBelowMeaningfulRecoveryPctPoints: 4,
    farBelowConfirmTicks: 2,
    farBelowFastWindowMinutes: 5,
    farBelowFastAdditionalMovePctPoints: 8,
    farBelowFastPnlDropPctPoints: 10,
    farBelowSustainedWindowMinutes: 30,
    farBelowSustainedAdditionalMovePctPoints: 15,
    farBelowSustainedPnlDropPctPoints: 15,
    farBelowMinTokenInventoryPct: 95,
  };

  const fields = [
    { key: "farBelowWatchMovePct", min: 0 },
    { key: "farBelowMeaningfulRecoveryPctPoints", min: MATERIALITY_FLOOR_MOVE_PCT },
    { key: "farBelowConfirmTicks", min: 1, integer: true },
    { key: "farBelowFastWindowMinutes", min: 1 },
    { key: "farBelowFastAdditionalMovePctPoints", min: MATERIALITY_FLOOR_MOVE_PCT },
    { key: "farBelowFastPnlDropPctPoints", min: MATERIALITY_FLOOR_PNL_PCT },
    { key: "farBelowSustainedWindowMinutes", min: 1 },
    { key: "farBelowSustainedAdditionalMovePctPoints", min: MATERIALITY_FLOOR_MOVE_PCT },
    { key: "farBelowSustainedPnlDropPctPoints", min: MATERIALITY_FLOOR_PNL_PCT },
    { key: "farBelowMinTokenInventoryPct", min: 0, max: 100 },
  ];

  const config = { continuingDeteriorationMode: mode };

  for (const f of fields) {
    const rawVal = raw?.[f.key];
    const v = rawVal != null ? finiteNumber(rawVal) : defaults[f.key];
    if (v == null) {
      errors.push(`${f.key} must be a finite number (got ${rawVal})`);
      continue;
    }
    if (v < f.min) {
      errors.push(`${f.key} must be >= ${f.min} (got ${v})`);
    }
    if (f.max != null && v > f.max) {
      errors.push(`${f.key} must be <= ${f.max} (got ${v})`);
    }
    if (f.integer && !Number.isInteger(v)) {
      errors.push(`${f.key} must be an integer (got ${v})`);
    }
    config[f.key] = v;
  }

  // Sustained window must be >= fast window
  if (config.farBelowSustainedWindowMinutes < config.farBelowFastWindowMinutes) {
    errors.push("farBelowSustainedWindowMinutes must be >= farBelowFastWindowMinutes");
  }

  if (errors.length > 0) {
    return { valid: false, config: null, errors };
  }

  return { valid: true, config, errors: [] };
}

/**
 * Compute a config revision ID from the validated config.
 * Identical config content must produce the same revision ID.
 */
export function computeConfigRevision(validatedConfig) {
  if (!validatedConfig) return "empty";
  // Simple stable string — no crypto needed, just deterministic serialization
  const keys = [
    "continuingDeteriorationMode",
    "farBelowWatchMovePct",
    "farBelowMeaningfulRecoveryPctPoints",
    "farBelowConfirmTicks",
    "farBelowFastWindowMinutes",
    "farBelowFastAdditionalMovePctPoints",
    "farBelowFastPnlDropPctPoints",
    "farBelowSustainedWindowMinutes",
    "farBelowSustainedAdditionalMovePctPoints",
    "farBelowSustainedPnlDropPctPoints",
    "farBelowMinTokenInventoryPct",
  ];
  return keys.map((k) => `${k}=${validatedConfig[k]}`).join("|");
}

// ─── Episode ID generation ─────────────────────────────────────

let _episodeCounter = 0;

export function generateEpisodeId() {
  _episodeCounter += 1;
  return `fb_${Date.now()}_${_episodeCounter}`;
}
