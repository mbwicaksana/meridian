// Ratios are percentage points. These rules were calibrated on 30-minute
// Meteora pool observations, not GMGN's token-wide rank volume.
export function poolGuardsEnabled(s) {
  return s?.matureTokenRiskGuardEnabled === true || s?.highBaseFeeGuardEnabled === true;
}

export function feePriority(fee, s) {
  fee = metric(fee);
  return s?.feeActiveTvlPriorityEnabled === true && fee >= 1 && fee < 2 ? 1 : 0;
}

function metric(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function poolEntryMetrics(detail, tokenAgeHours, baseFeePct) {
  return {
    volume_window: metric(detail?.volume),
    active_tvl: metric(detail?.active_tvl),
    token_age_hours: metric(tokenAgeHours),
    fee_pct: metric(baseFeePct ?? detail?.pool_config?.base_fee_pct ?? detail?.base_fee_pct ?? detail?.fee_pct),
    fee_active_tvl_ratio: metric(detail?.fee_active_tvl_ratio),
    timeframe: '30m',
  };
}

export function volumeActiveTvlPct(candidate) {
  const volume = metric(candidate.volume_window), active = metric(candidate.active_tvl);
  if (volume == null || !(active > 0)) return null;
  const pct = volume / active * 100;
  return Number.isFinite(pct) ? pct : null;
}

export function poolEntryBlock(candidate, s) {
  if (!poolGuardsEnabled(s)) return null;
  const missing = field => ({block_code: 'pool_entry_evidence_unavailable', reason: `Entry check: ${field} unavailable`});
  if (candidate.timeframe !== '30m') return missing('30m pool data');
  const ratio = volumeActiveTvlPct(candidate);
  if (ratio == null) return missing('pool volume / active TVL');
  if (ratio >= 50 && s.matureTokenRiskGuardEnabled) {
    const age = metric(candidate.token_age_hours);
    if (age == null) return {block_code: 'pool_entry_age_unavailable', reason: 'Filter R: token age unavailable'};
    if (age >= 168) return {block_code: 'mature_token_risk',
      reason: `Filter R: age ${age.toFixed(2)}h >= 168h, pool volume/active TVL ${ratio}% >= 50%`};
  }
  if (ratio < 50 && s.highBaseFeeGuardEnabled) {
    const fee = metric(candidate.fee_pct ?? candidate.base_fee);
    if (fee == null) return missing('base fee for Filter B');
    if (fee >= 5) return {block_code: 'high_base_fee',
      reason: `Filter B: base fee ${fee}% >= 5%, pool volume/active TVL ${ratio}% < 50%`};
  }
  return null;
}

export function feeWithinBounds(value, s) {
  const fee = metric(value);
  return fee != null && (!(s?.minFeeActiveTvlRatio > 0) || fee >= s.minFeeActiveTvlRatio)
    && (!(s?.maxFeeActiveTvlRatio > 0) || fee <= s.maxFeeActiveTvlRatio);
}
