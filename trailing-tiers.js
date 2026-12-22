// Thresholds are inclusive; the highest matching threshold wins.
export function normalizeTrailingTiers(value) {
  if (!Array.isArray(value)) return null;
  const thresholds = new Set();
  const tiers = [];
  for (const tier of value) {
    if (!tier || typeof tier !== "object" || Array.isArray(tier) ||
        typeof tier.peakPct !== "number" || !Number.isFinite(tier.peakPct) || tier.peakPct < 0 ||
        typeof tier.dropPct !== "number" || !Number.isFinite(tier.dropPct) || tier.dropPct <= 0 ||
        thresholds.has(tier.peakPct)) return null;
    thresholds.add(tier.peakPct);
    tiers.push({ peakPct: tier.peakPct, dropPct: tier.dropPct });
  }
  return tiers.sort((a, b) => a.peakPct - b.peakPct);
}

export function legacyTrailingTiers(config = {}) {
  const positive = (v, fallback) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
  return [{ peakPct: 5, dropPct: positive(config.trailingDropAt5Pct, 2) },
    { peakPct: 10, dropPct: positive(config.trailingDropAt10Pct, 2.5) }];
}

// The initial threshold remains trailingTriggerPct. The age tier changes only
// activation; an armed position keeps its confirmed peak and normal drop tiers.
export function ageBasedTrailingSettings(raw = {}, initialTriggerPct, stagnationPeakPct = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(k => !['mode', 'afterMinutes', 'triggerPct'].includes(k))) {
    throw Error('Invalid ageBasedTrailing');
  }
  const { mode = 'off', afterMinutes = 60, triggerPct = 3 } = raw;
  if (!['off', 'live'].includes(mode) || !Number.isSafeInteger(afterMinutes) || afterMinutes < 1 ||
      !Number.isSafeInteger(afterMinutes * 60_000) || !Number.isFinite(triggerPct) || triggerPct <= 0 ||
      (mode === 'live' && (!Number.isFinite(initialTriggerPct) || triggerPct > initialTriggerPct ||
        (stagnationPeakPct != null && triggerPct < stagnationPeakPct)))) {
    throw Error('Invalid ageBasedTrailing mode, age or trigger');
  }
  return { mode, afterMinutes, triggerPct };
}

export function effectiveTrailingTrigger(tracked, management, observedAt = Date.now()) {
  const base = management.trailingTriggerPct;
  const rule = management.ageBasedTrailing;
  if (rule?.mode !== 'live') return base;
  // A cached scan taken before the boundary cannot arm the lower threshold.
  // Ignore rounded API age_minutes and mint age: use this position lifecycle.
  const deployed = typeof tracked?.deployed_at === 'string' ? Date.parse(tracked.deployed_at) : NaN;
  return deployed > 0 && Number.isFinite(observedAt) && observedAt - deployed >= rule.afterMinutes * 60_000
    ? rule.triggerPct : base;
}
