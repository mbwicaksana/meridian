// Ratios are percentage points. These rules were calibrated on 30-minute
// Meteora pool observations, not GMGN's token-wide rank volume.
export function poolGuardsEnabled(s) {
  return s?.matureTokenRiskGuardEnabled === true || s?.highBaseFeeGuardEnabled === true ||
    s?.entryPolicyInvalid === true || s?.volumeRatioLiveEnabled === true ||
    [s?.entryRiskGuard, s?.weakFeeOrganicGuard, s?.repeatLowYieldGuard].some(rule => ['live','shadow'].includes(rule?.mode));
}

export const ENTRY_DEFAULTS = Object.freeze({
  matureTokenRiskMinAgeHours: 168, highBaseFeeMinPct: 5, poolVolumeActiveTvlBoundaryPct: 50,
  feeActiveTvlPriorityMinPct: 1, feeActiveTvlPriorityMaxPct: 2,
});

export function feePriority(fee, s) {
  fee = metric(fee);
  return s?.feeActiveTvlPriorityEnabled === true && fee != null &&
    fee >= (s.feeActiveTvlPriorityMinPct ?? ENTRY_DEFAULTS.feeActiveTvlPriorityMinPct) &&
    fee < (s.feeActiveTvlPriorityMaxPct ?? ENTRY_DEFAULTS.feeActiveTvlPriorityMaxPct) ? 1 : 0;
}

function metric(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function poolEntryMetrics(detail, tokenAgeHours, baseFeePct) {
  const change = detail?.pool_price_change_pct;
  // Preserve the signed, unrounded 30m discovery field with its own identity.
  // The standard candidate price_change_pct can be token-wide or 5m.
  const price = (typeof change === 'number' || (typeof change === 'string' && change.trim())) && Number.isFinite(Number(change))
    ? {pool:detail.pool_address,mint:detail.token_x?.address,quote:detail.token_y?.address,
      value:Number(change),observedAt:detail.volumeObservedAt ?? new Date().toISOString()} : null;
  return {
    volume_window: metric(detail?.volume),
    active_tvl: metric(detail?.active_tvl),
    token_age_hours: metric(tokenAgeHours),
    fee_pct: metric(baseFeePct ?? detail?.pool_config?.base_fee_pct ?? detail?.base_fee_pct ?? detail?.fee_pct),
    fee_active_tvl_ratio: metric(detail?.fee_active_tvl_ratio),
    ...(price && {meteora_price_30m:price}),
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
  if (s?.entryPolicyInvalid) return { block_code: 'invalid_entry_policy', reason: 'Invalid entry policy configuration' };
  if (!s?.matureTokenRiskGuardEnabled && !s?.highBaseFeeGuardEnabled) return null;
  const boundary = s.poolVolumeActiveTvlBoundaryPct ?? ENTRY_DEFAULTS.poolVolumeActiveTvlBoundaryPct;
  const minAge = s.matureTokenRiskMinAgeHours ?? ENTRY_DEFAULTS.matureTokenRiskMinAgeHours;
  const minFee = s.highBaseFeeMinPct ?? ENTRY_DEFAULTS.highBaseFeeMinPct;
  const missing = field => ({block_code: 'pool_entry_evidence_unavailable', reason: `Entry check: ${field} unavailable`});
  if (candidate.timeframe !== '30m') return missing('30m pool data');
  const ratio = volumeActiveTvlPct(candidate);
  if (ratio == null) return missing('pool volume / active TVL');
  if (ratio >= boundary && s.matureTokenRiskGuardEnabled) {
    const age = metric(candidate.token_age_hours);
    if (age == null) return {block_code: 'pool_entry_age_unavailable', reason: 'Filter R: token age unavailable'};
    if (age >= minAge) return {block_code: 'mature_token_risk',
      reason: `Filter R: age ${age.toFixed(2)}h >= ${minAge}h, pool volume/active TVL ${ratio}% >= ${boundary}%`};
  }
  if (ratio < boundary && s.highBaseFeeGuardEnabled) {
    const fee = metric(candidate.fee_pct ?? candidate.base_fee);
    if (fee == null) return missing('base fee for Filter B');
    if (fee >= minFee) return {block_code: 'high_base_fee',
      reason: `Filter B: base fee ${fee}% >= ${minFee}%, pool volume/active TVL ${ratio}% < ${boundary}%`};
  }
  return null;
}

export function feeWithinBounds(value, s) {
  const fee = metric(value);
  return fee != null && (!(s?.minFeeActiveTvlRatio > 0) || fee >= s.minFeeActiveTvlRatio)
    && (!(s?.maxFeeActiveTvlRatio > 0) || fee <= s.maxFeeActiveTvlRatio);
}
