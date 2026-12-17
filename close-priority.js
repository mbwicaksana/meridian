import { classifyCrossSource, classifyTrailingCrossSource, isStructurallyEligible } from './positive-exit-authority.js';

export const CLOSE_PRIORITY_DEFAULTS = Object.freeze({
  enabled: true,
  minMicroLamports: 10_000,
  stopLossMinMicroLamports: 50_000,
  maxMicroLamports: 200_000,
  expiredMultiplier: 2,
  percentile: 75,
});

export function closePriorityConfig(raw = {}, fallback = CLOSE_PRIORITY_DEFAULTS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
  const policy = { ...CLOSE_PRIORITY_DEFAULTS, ...raw };
  const { enabled, minMicroLamports: min, stopLossMinMicroLamports: stop, maxMicroLamports: max,
    expiredMultiplier, percentile } = policy;
  if (Object.keys(raw).some(key => !Object.hasOwn(CLOSE_PRIORITY_DEFAULTS, key)) ||
      typeof enabled !== 'boolean' || ![min, stop, max, percentile].every(Number.isSafeInteger) ||
      min < 1 || min > stop || stop > max || max > CLOSE_PRIORITY_DEFAULTS.maxMicroLamports ||
      !Number.isFinite(expiredMultiplier) || expiredMultiplier < 1 || expiredMultiplier > 10 ||
      percentile < 1 || percentile > 100) return fallback;
  return Object.freeze(policy);
}

// Poll and scheduled management label some of the same exits differently.
export function closeExitKind(snapshot, stopLoss = false) {
  if (stopLoss || snapshot?.trigger_action === 'STOP_LOSS') return 'STOP_LOSS';
  return snapshot?.trigger_exit_action ?? ({3:'PUMPED_ABOVE_RANGE', 4:'OUT_OF_RANGE', 5:'LOW_YIELD', 6:'STAGNATION'})[snapshot?.trigger_rule] ?? 'MANUAL';
}

// Double the last *actual signed price*, not the new (possibly lower) RPC quote.
export function closePriceFloor(policy, kind, retry) {
  const base = kind === 'STOP_LOSS' ? policy.stopLossMinMicroLamports : policy.minMicroLamports;
  if (!policy.enabled || !retry || retry.kind !== kind || !Number.isSafeInteger(retry.microLamports) || retry.microLamports < 1) return base;
  return Math.min(policy.maxMicroLamports, Math.max(base, Math.ceil(retry.microLamports * policy.expiredMultiplier)));
}

// Passive invalidation only. Never creates an exit or consumes confirmation ticks.
// null means missing evidence: pause rebroadcast and wait for a reliable read.
export function closeCondition(kind, p, tracked, m) {
  if (kind === 'MANUAL') return true;
  if (!p || p.scan_complete !== true || p.scan_error) return null;
  switch (kind) {
    case 'PUMPED_ABOVE_RANGE':
    case 'OUT_OF_RANGE':
      if (![p.active_bin, p.upper_bin].every(Number.isInteger)) return null;
      if (kind === 'PUMPED_ABOVE_RANGE') return p.active_bin > p.upper_bin + m.outOfRangeBinsToClose;
      return p.active_bin > p.upper_bin && p.minutes_out_of_range >= m.outOfRangeWaitMinutes;
    case 'LOW_YIELD':
      if (!Number.isFinite(p.fee_per_tvl_24h)) return null;
      return p.fee_per_tvl_24h < m.minFeePerTvl24h && (p.age_minutes == null || p.age_minutes >= m.minAgeBeforeYieldCheck);
    case 'STAGNATION':
      if (!m.stagnationExitEnabled || tracked.trailing_active) return false;
      if (!Number.isFinite(p.age_minutes)) return null;
      return p.age_minutes >= m.stagnationMinAgeMinutes && ((tracked.peak_pnl_pct ?? 0) < m.stagnationPeakPct ||
        (m.stagnationMaxAgeMinutes != null && p.age_minutes >= m.stagnationMaxAgeMinutes));
  }
  if (!Number.isFinite(p.pnl_pct) || p.deposits_missing_raw || p.deposits_missing || p.pnl_fallback ||
      p.price_missing_raw || p.price_missing || p.valuation_complete === false) return null;
  if (kind === 'STOP_LOSS') return p.pnl_pct <= m.stopLossPct;
  if (p.pnl_pct_suspicious || p.bin_driven_spike) return null;
  if (kind === 'RECOVERY_GUARD') return m.recoveryGuardMode === 'enforce' && p.pnl_pct >= m.recoveryGuardExitPnlPct;
  if (kind === 'TRAILING_TP') {
    if (!m.trailingTakeProfit || !tracked.trailing_active) return false;
    if (!Number.isFinite(p.trailing_stop_pnl_pct)) return null;
    if (p.pnl_pct > p.trailing_stop_pnl_pct) return false;
    return isStructurallyEligible(p).eligible && classifyTrailingCrossSource(p, m.pnlSanityMaxDiffPct).eligible ? true : null;
  }
  if (kind === 'TAKE_PROFIT') {
    if (p.pnl_pct < m.takeProfitPct) return false;
    return isStructurallyEligible(p).eligible && classifyCrossSource(p, m.pnlSanityMaxDiffPct).eligible ? true : null;
  }
  return null;
}
