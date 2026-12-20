import { ceilOrganicScore } from './organic-score.js';
import { volumeActiveTvlPct } from './pool-entry-policy.js';

// Missing top-level keys preserve existing installations. Partial or misspelled
// policy edits must not silently change the meaning of a live veto.
const defaults = {
  entryRiskGuard: {
    mode: 'off',
    lowFeeHighTvlBundlerGuard: { maxBaseFeePct: 1, minActiveTvlUsd: 20000, minBundlerPct: 25 },
    poolActivityAccelerationGuard: { enabled: true, minIncreasePct: 10, previousCloseMaxAgeMinutes: 180 },
    poolPriceDeteriorationGuard: { enabled: true, timeframe: '30m', maxPriceChangePct: -10 },
  },
  weakFeeOrganicGuard: { mode: 'off', feeActiveTvlRatioBelowPct: 0.5, organicScoreBelow: 70 },
  repeatLowYieldGuard: { mode: 'off', minTokenAgeHours: 72, previousPoolExit: 'LOW_YIELD', previousCloseMaxAgeHours: 24, feeActiveTvlRatioBelowPct: 0.5 },
  earlyYieldDetection: { mode: 'off', checkAtMinutes: 15, maxAccumulatedFeePct: 0.02, requirePreviousLowYield: true, minTokenAgeHours: 72 },
  sellPressureDepthRatio: { mode: 'off', depthLevelsPct: [5,10,15], volumeWindowsMinutes: [5,15] },
  uniqueTraderParticipation5m: { mode: 'off' },
  poolVolumeConcentration: { mode: 'off' },
};

export const GUARD_KEYS = Object.freeze(Object.keys(defaults));
const vetoes = ['entryRiskGuard','weakFeeOrganicGuard','repeatLowYieldGuard'];
export const guardsActive = s => vetoes.some(k => ['live','shadow'].includes(s?.[k]?.mode)) || s?.earlyYieldDetection?.mode === 'shadow';

function settings(value, spec, path, modes) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !Object.hasOwn(spec,k))) throw Error(`Invalid ${path}`);
  const result = {};
  for (const [k, def] of Object.entries(spec)) {
    const v = value[k] === undefined ? def : value[k];
    const fail = () => { throw Error(`Invalid ${path}.${k}`); };
    if (k === 'mode') {
      if (!modes.includes(v)) fail();
    } else if (Array.isArray(def)) {
      const max = k === 'depthLevelsPct' ? 50 : 60;
      if (!Array.isArray(v) || !v.length || v.length > 6 || new Set(v).size !== v.length ||
          !v.every(n => Number.isSafeInteger(n) && n > 0 && n <= max)) fail();
      result[k] = [...v]; continue;
    } else if (typeof def === 'object') {
      result[k] = settings(v, def, `${path}.${k}`, modes); continue;
    } else if (typeof def === 'number') {
      if (!Number.isFinite(v)) fail();
      if (k === 'maxPriceChangePct' ? !(v > -100 && v < 0) : v <= 0) fail();
      if (['maxBaseFeePct','minBundlerPct','organicScoreBelow','maxAccumulatedFeePct'].includes(k) && v > 100) fail();
      if (k === 'checkAtMinutes' && (!Number.isSafeInteger(v) || v > 1440)) fail();
    } else if (typeof def === 'boolean' ? typeof v !== 'boolean' : v !== def) fail();
    result[k] = v;
  }
  return result;
}

export function guardSettings(raw) {
  const parsed = {};
  for (const k of GUARD_KEYS) {
    parsed[k] = settings(raw[k] === undefined ? {} : raw[k], defaults[k], k, vetoes.includes(k) ? ['off','shadow','live'] : ['off','shadow']);
  }
  const risk = parsed.entryRiskGuard;
  if (risk.mode !== 'off' && !risk.poolActivityAccelerationGuard.enabled && !risk.poolPriceDeteriorationGuard.enabled) throw Error('Entry risk guard has no enabled branch');
  return parsed;
}

const metric = v => Number.isFinite(v) && v >= 0 ? v : null;
const and = (...values) => values.includes(false) ? false : values.includes(null) ? null : true;
const or = (...values) => values.includes(true) ? true : values.includes(null) ? null : false;
const test = (value, predicate) => value == null ? null : predicate(value);
const minute = 60_000;

// The comparison is against the ratio observed at the prior ENTRY, not exit.
// A missing lookback or price series never fabricates a zero or a veto.
export function evaluateGuards(input, s, prior, bars, now) {
  const {entryRiskGuard: risk, weakFeeOrganicGuard: weak, repeatLowYieldGuard: repeat} = s;
  const base = risk.lowFeeHighTvlBundlerGuard, rise = risk.poolActivityAccelerationGuard, dip = risk.poolPriceDeteriorationGuard;
  const fee = metric(input.fee_pct), tvl = metric(input.active_tvl);
  const bundler = input.gmgn_token_info_bundler_pct<=100 ? metric(input.gmgn_token_info_bundler_pct) : null;
  const organic = ceilOrganicScore(input.organic_score), age = metric(input.token_age_hours);
  const yieldPct = input.timeframe === '30m' ? metric(input.fee_active_tvl_ratio) : null;
  const ratio = input.timeframe === '30m' ? volumeActiveTvlPct(input) : null;
  const validPrior = prior && prior.pool === input.pool && prior.mint === input.mint && prior.closedAt < now && prior.closedAt > 0 ? prior : null;
  const gap = validPrior ? (now - validPrior.closedAt) / minute : null;
  const oldRatio = metric(validPrior?.ratio);
  const acceleration = ratio != null && oldRatio > 0 ? (ratio / oldRatio - 1) * 100 : null;
  const price = bars?.status === 'complete' && bars.pool === input.pool && bars.mint === input.mint &&
    bars.end === Math.floor(now / minute) * minute && Number.isFinite(bars.priceChangePct) ? bars.priceChangePct : null;
  const baseHit = and(test(fee,n=>n<=base.maxBaseFeePct),test(tvl,n=>n>=base.minActiveTvlUsd),test(bundler,n=>n>=base.minBundlerPct));
  const accelerated = rise.enabled && and(test(gap,n=>n<=rise.previousCloseMaxAgeMinutes),
    test(acceleration,n=>n >= rise.minIncreasePct - 1e-10));
  const dropped = dip.enabled && test(price,n=>n<=dip.maxPriceChangePct + 1e-10);
  const hits = {
    entryRiskGuard: and(baseHit, or(accelerated,dropped)),
    weakFeeOrganicGuard: and(test(yieldPct,n=>n<weak.feeActiveTvlRatioBelowPct),test(organic,n=>n<weak.organicScoreBelow)),
    repeatLowYieldGuard: and(test(yieldPct,n=>n<repeat.feeActiveTvlRatioBelowPct),test(age,n=>n>=repeat.minTokenAgeHours),
      test(gap,n=>n<=repeat.previousCloseMaxAgeHours*60),test(validPrior?.outcome,n=>n===repeat.previousPoolExit)),
  };
  const rejected = vetoes.find(key => s[key].mode === 'live' && hits[key] === true);
  const observed = {
    guard_checked_at:new Date(now).toISOString(), guard_base_fee_pct:fee, guard_active_tvl_usd:tvl,
    guard_bundler_pct:bundler, guard_fee_active_tvl_pct:yieldPct, guard_organic_score:organic, guard_token_age_hours:age,
    guard_pool_volume_active_tvl_pct:ratio, guard_previous_position:validPrior?.position ?? null,
    guard_previous_closed_at:validPrior ? new Date(validPrior.closedAt).toISOString() : null,
    guard_previous_outcome:validPrior?.outcome ?? null, guard_previous_ratio_pct:oldRatio,
    guard_activity_increase_pct:acceleration, guard_price_change_30m_pct:price,
    guard_candle_status:bars?.status ?? 'not_requested', guard_candle_end:bars?.end ?? null,
    guard_base_hit:baseHit, guard_acceleration_hit:accelerated, guard_deterioration_hit:dropped,
    guard_risk_hit:hits.entryRiskGuard, guard_weak_organic_hit:hits.weakFeeOrganicGuard, guard_repeat_yield_hit:hits.repeatLowYieldGuard,
  };
  const reasons = {
    entryRiskGuard:`Low base fee + high active TVL + bundler: ${[accelerated && 'activity acceleration',dropped && '30m price deterioration'].filter(Boolean).join(' and ')}`,
    weakFeeOrganicGuard:`Weak fee/active TVL ${yieldPct}% and organic score ${organic}`,
    repeatLowYieldGuard:`Weak fee/active TVL ${yieldPct}% after LOW_YIELD in the same pool (${Math.round(gap)}m ago)`,
  };
  return {observed, block:rejected ? {block_code:rejected,reason:reasons[rejected]} : null};
}

export const GUARD_OBSERVED_KEYS = Object.freeze(Object.keys(evaluateGuards({},guardSettings({}),null,null,0).observed));
