/**
 * v2.1.15 Positive Exit Valuation Integrity
 *
 * Shared classification for positive-exit authority. Every observation must
 * pass structural checks before it can mutate peak state, confirm a trailing
 * floor breach, or authorize a direct take-profit close. Peak and direct TP
 * remain positive-only; an already-armed trailing floor uses signed authority.
 *
 * Stop loss is intentionally NOT routed through this gate.
 */

const PEAK_AUTHORITY_VERSION = "2.1.15";
const OBSERVATION_FRESHNESS_MS = 15_000;
const MIN_CONFIRM_TICKS = 2;

function finiteOrNull(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function buildCrossSourceAudit(position, sanityMaxDiffPct) {
  const source = position && typeof position === "object" ? position : {};
  const derivedPct = finiteOrNull(source.derived_pnl_pct_raw ?? source.pnl_pct_derived);
  const reportedPct = finiteOrNull(source.reported_pnl_pct_raw ?? source.reported_pnl_pct);
  const threshold = Number(sanityMaxDiffPct);
  const diff = derivedPct != null && reportedPct != null ? Math.abs(derivedPct - reportedPct) : null;
  return {
    eligible: false,
    block_code: null,
    reason: null,
    derived_pnl_pct: derivedPct,
    reported_pnl_pct: reportedPct,
    diff_pct_points: diff,
    diff,
    sanity_max_diff_pct: Number.isFinite(threshold) ? threshold : null,
    derived_positive: derivedPct != null ? derivedPct > 0 : false,
    reported_positive: reportedPct != null ? reportedPct > 0 : false,
    reported_available: reportedPct != null,
  };
}

/**
 * Structural eligibility: the observation has all finite numeric inputs,
 * prices, deposits, and is not flagged suspicious by the PnL engine.
 *
 * @param {object} position - shaped position from getMyPositions / buildPosition
 * @returns {boolean}
 */
export function isStructurallyEligible(position) {
  if (!position || typeof position !== "object") return { eligible: false, reason: "structural_ineligible", block_code: "structural_ineligible" };
  if (position.pnl_pct_suspicious) return { eligible: false, reason: "structural_ineligible", block_code: "structural_ineligible" };
  // v2.9.2: bin-driven spike ticks are structurally ineligible for positive exit
  // until the spike is confirmed across binSpikeConfirmTicks consecutive ticks.
  if (position.bin_driven_spike) return { eligible: false, reason: "structural_ineligible", block_code: "bin_driven_spike" };
  if (position.price_missing || position.price_missing_raw) return { eligible: false, reason: "structural_ineligible", block_code: "structural_ineligible" };
  if (position.deposits_missing || position.deposits_missing_raw) return { eligible: false, reason: "structural_ineligible", block_code: "structural_ineligible" };
  const pnlPct = Number(position.pnl_pct);
  if (!Number.isFinite(pnlPct)) return { eligible: false, reason: "structural_ineligible", block_code: "structural_ineligible" };
  const derivedPct = Number(position.pnl_pct_derived ?? position.derived_pnl_pct_raw);
  if (!Number.isFinite(derivedPct)) return { eligible: false, reason: "structural_ineligible", block_code: "structural_ineligible" };
  const totalValue = Number(position.total_value_usd ?? position.total_value_true_usd);
  if (!Number.isFinite(totalValue) || totalValue <= 0) return { eligible: false, reason: "structural_ineligible", block_code: "structural_ineligible" };
  const scanComplete = position.scan_complete !== false;
  if (!scanComplete) return { eligible: false, reason: "structural_ineligible", block_code: "structural_ineligible" };
  return { eligible: true, reason: null, block_code: null };
}

/**
 * Cross-source eligibility: derived (RPC) PnL and Meteora reported PnL are
 * both finite, positive, and within the configured sanity threshold.
 *
 * @param {object} position - shaped position with pnl_pct_derived and reported pnl_pct
 * @param {number} sanityMaxDiffPct - config.management.pnlSanityMaxDiffPct
 * @returns {boolean}
 */
export function isCrossSourceEligible(position, sanityMaxDiffPct) {
  return classifyCrossSource(position, sanityMaxDiffPct);
}

/**
 * Cross-source classification with block code.
 * Returns { eligible, block_code } where block_code is one of:
 *   cross_source_divergence | reported_pnl_unavailable | cross_source_not_comparable | null
 */
export function classifyCrossSource(position, sanityMaxDiffPct) {
  const audit = buildCrossSourceAudit(position, sanityMaxDiffPct);
  const derivedPct = audit.derived_pnl_pct;
  const reportedPct = audit.reported_pnl_pct;
  const reportedAuthorityValid = position?.reported_pnl_authority_valid !== false;
  const threshold = Number(sanityMaxDiffPct);

  if (!Number.isFinite(threshold) || threshold <= 0) {
    audit.block_code = "invalid_positive_exit_config";
  } else if (reportedPct == null || !reportedAuthorityValid) {
    audit.block_code = "reported_pnl_unavailable";
  } else if (derivedPct == null || derivedPct <= 0 || reportedPct <= 0) {
    audit.block_code = "cross_source_not_comparable";
  } else if (audit.diff > threshold) {
    audit.block_code = "cross_source_divergence";
  } else {
    audit.eligible = true;
  }
  audit.reason = audit.block_code;
  return audit;
}

/** Signed cross-source authority for an already-armed trailing floor. */
export function classifyTrailingCrossSource(position, sanityMaxDiffPct) {
  const audit = {
    ...buildCrossSourceAudit(position, sanityMaxDiffPct),
    reported_authority_valid: position?.reported_pnl_authority_valid !== false,
    trailing_cross_source_mode: "signed",
  };
  const threshold = Number(sanityMaxDiffPct);
  if (!Number.isFinite(threshold) || threshold <= 0) {
    audit.block_code = "invalid_trailing_exit_config";
  } else if (audit.reported_pnl_pct == null || !audit.reported_authority_valid) {
    audit.block_code = "reported_pnl_unavailable";
  } else if (audit.derived_pnl_pct == null) {
    audit.block_code = "cross_source_not_comparable";
  } else if (audit.diff > threshold) {
    audit.block_code = "cross_source_divergence";
  } else {
    audit.eligible = true;
  }
  audit.reason = audit.block_code;
  return audit;
}

/**
 * Full positive-exit classification: structural + cross-source + freshness.
 *
 * @param {object} position - shaped position
 * @param {object} options - { sanityMaxDiffPct, observationTs (ms), now (ms) }
 * @returns {{ eligible: boolean, block_code: string|null, classification: string }}
 */
export function classifyPositiveExit(position, options = {}) {
  const { sanityMaxDiffPct, observationTs, now = Date.now() } = options;

  const structural = isStructurallyEligible(position);
  if (!structural.eligible) {
    return { eligible: false, block_code: structural.block_code ?? "structural_ineligible", classification: "structural_ineligible" };
  }

  const cross = classifyCrossSource(position, sanityMaxDiffPct);
  if (!cross.eligible) {
    return { ...cross, classification: cross.block_code };
  }

  // Freshness: observation age must be at most 15 seconds
  const obsTs = Number(observationTs);
  if (Number.isFinite(obsTs)) {
    const age = now - obsTs;
    if (age > OBSERVATION_FRESHNESS_MS) {
      return { eligible: false, block_code: "stale_observation", classification: "stale_observation" };
    }
  }

  return { ...cross, classification: "positive_exit_eligible" };
}

/**
 * Coherence check between two PnL values.
 * Returns true if they are within the configured jump threshold.
 */
export function isCoherent(candidateA, candidateB, maxJumpPct) {
  const a = Number(candidateA);
  const b = Number(candidateB);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const threshold = Number(maxJumpPct);
  if (!Number.isFinite(threshold) || threshold <= 0) return false;
  return Math.abs(a - b) <= threshold;
}

/**
 * Validate that confirmTicks config meets the minimum.
 * Returns a valid integer >= MIN_CONFIRM_TICKS or null if invalid.
 */
export function validateConfirmTicks(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < MIN_CONFIRM_TICKS || !Number.isInteger(n)) {
    return MIN_CONFIRM_TICKS;
  }
  return n;
}

export { PEAK_AUTHORITY_VERSION, OBSERVATION_FRESHNESS_MS, MIN_CONFIRM_TICKS };
