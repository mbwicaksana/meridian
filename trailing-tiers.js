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
