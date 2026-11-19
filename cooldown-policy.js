const COOLDOWN_CLASSES = Object.freeze({
  LOW_YIELD: "LOW_YIELD",
  OOR: "OOR",
  CONTINUING_DETERIORATION_BELOW: "CONTINUING_DETERIORATION_BELOW",
  OTHER: "OTHER",
});

function toReasonText(closeOrReason) {
  if (typeof closeOrReason === "string") return closeOrReason;
  if (closeOrReason == null) return "";

  if (typeof closeOrReason === "object") {
    if (typeof closeOrReason.cooldown_reason === "string") return closeOrReason.cooldown_reason;
    if (typeof closeOrReason.close_reason === "string") return closeOrReason.close_reason;
    if (typeof closeOrReason.reason === "string") return closeOrReason.reason;
  }

  return String(closeOrReason || "");
}

function normalizeReasonText(closeOrReason) {
  return toReasonText(closeOrReason).trim().toLowerCase();
}

function structuredCooldownClass(close) {
  if (!close || typeof close !== "object") return null;
  if (close.close_class === "STAGNATION") return COOLDOWN_CLASSES.OTHER; // v2.2.7: flat capital, no pool/token cooldown
  if (Object.values(COOLDOWN_CLASSES).includes(close.close_class)) return close.close_class;

  const decision = close.guard_branch ?? close.decision_code;
  if (
    decision === "CONTINUING_DETERIORATION_BELOW_FAST"
    || decision === "CONTINUING_DETERIORATION_BELOW_SUSTAINED"
  ) return COOLDOWN_CLASSES.CONTINUING_DETERIORATION_BELOW;
  if (decision === "LOW_YIELD" || decision === "LOW_YIELD_CHECK") return COOLDOWN_CLASSES.LOW_YIELD;
  if (decision === "OOR" || decision === "OUT_OF_RANGE") return COOLDOWN_CLASSES.OOR;
  if (decision === "STAGNATION" || decision === "STAGNATION_CHECK") return COOLDOWN_CLASSES.OTHER;
  return null;
}

function formatNumber(value, digits = 2) {
  if (!Number.isFinite(value)) return "?";
  return Number(value.toFixed(digits)).toString();
}

function formatMinutes(value) {
  return Number.isFinite(value) ? `${Math.max(0, Math.floor(value))}m` : "?m";
}

function formatHours(value) {
  return Number.isFinite(value) ? `${formatNumber(value, 2)}h` : "?h";
}

export { COOLDOWN_CLASSES };

export function buildLowYieldCloseReason({ feePerTvl24h, minFeePerTvl24h, ageMinutes } = {}) {
  return `Low yield: fee/TVL ${Number(feePerTvl24h).toFixed(2)}% < min ${formatNumber(Number(minFeePerTvl24h))}% (age: ${formatMinutes(Number(ageMinutes))})`;
}

export function buildStagnationCloseReason({ peakPct, stagnationPeakPct, ageMinutes, stagnationMinAgeMinutes, lastResort = false } = {}) {
  if (lastResort) {
    return `Stagnation exit: age ${formatMinutes(Number(ageMinutes))} >= hard ceiling ${formatMinutes(Number(stagnationMinAgeMinutes))} (peak ${formatNumber(Number(peakPct))}%)`;
  }
  return `Stagnation exit: peak ${formatNumber(Number(peakPct))}% < ${formatNumber(Number(stagnationPeakPct))}% for ${formatMinutes(Number(ageMinutes))} (>= ${formatMinutes(Number(stagnationMinAgeMinutes))})`;
}

export function buildOorCloseReason({ minutesOutOfRange, outOfRangeWaitMinutes } = {}) {
  return `Out of range for ${formatMinutes(Number(minutesOutOfRange))} (limit: ${formatMinutes(Number(outOfRangeWaitMinutes))})`;
}

export function classifyCooldownOutcome(closeOrReason) {
  const structured = structuredCooldownClass(closeOrReason);
  if (structured) return structured;
  const text = normalizeReasonText(closeOrReason);
  if (!text) return COOLDOWN_CLASSES.OTHER;

  if (text.includes("low yield")) {
    return COOLDOWN_CLASSES.LOW_YIELD;
  }

  if (text.includes("continuing_deterioration_below") || text.includes("continuing deterioration below")) {
    return COOLDOWN_CLASSES.CONTINUING_DETERIORATION_BELOW;
  }

  if (text === "oor" || text.includes("out of range") || /\boor\b/.test(text)) {
    return COOLDOWN_CLASSES.OOR;
  }

  return COOLDOWN_CLASSES.OTHER;
}

export function countConsecutiveCooldownOutcomes(closeHistory, targetClass) {
  if (!Array.isArray(closeHistory) || !targetClass) return 0;

  let streak = 0;
  for (let i = closeHistory.length - 1; i >= 0; i -= 1) {
    if (classifyCooldownOutcome(closeHistory[i]) !== targetClass) break;
    streak += 1;
  }
  return streak;
}

export function hasConsecutiveCooldownOutcomes(closeHistory, targetClass, requiredCount = 3) {
  return countConsecutiveCooldownOutcomes(closeHistory, targetClass) >= Math.max(1, Number(requiredCount) || 1);
}

export function buildLowYieldCooldownReason({
  triggerCount = 3,
  cooldownHours = 6,
  feePerTvl24h,
  minFeePerTvl24h,
  ageMinutes,
} = {}) {
  return `Low yield cooldown after ${triggerCount} consecutive closes: fee/TVL ${formatNumber(Number(feePerTvl24h))}% < min ${formatNumber(Number(minFeePerTvl24h))}% (age: ${formatMinutes(Number(ageMinutes))}, cooldown: ${formatHours(Number(cooldownHours))})`;
}

export function buildOorCooldownReason({
  triggerCount = 3,
  cooldownHours = 6,
  minutesOutOfRange,
  outOfRangeWaitMinutes,
} = {}) {
  return `Out of range cooldown after ${triggerCount} consecutive closes: out of range for ${formatMinutes(Number(minutesOutOfRange))} (limit: ${formatMinutes(Number(outOfRangeWaitMinutes))}, cooldown: ${formatHours(Number(cooldownHours))})`;
}

export function buildPersistedCooldownReason({
  classification,
  triggerCount = 3,
  cooldownHours = 6,
  feePerTvl24h,
  minFeePerTvl24h,
  ageMinutes,
  minutesOutOfRange,
  outOfRangeWaitMinutes,
  fallbackReason,
} = {}) {
  if (classification === COOLDOWN_CLASSES.LOW_YIELD) {
    return buildLowYieldCooldownReason({
      triggerCount,
      cooldownHours,
      feePerTvl24h,
      minFeePerTvl24h,
      ageMinutes,
    });
  }

  if (classification === COOLDOWN_CLASSES.OOR) {
    return buildOorCooldownReason({
      triggerCount,
      cooldownHours,
      minutesOutOfRange,
      outOfRangeWaitMinutes,
    });
  }

  return toReasonText(fallbackReason) || "Cooldown active";
}
