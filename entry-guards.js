import { ceilOrganicScore } from './organic-score.js';
import { volumeActiveTvlPct } from './pool-entry-policy.js';

export const PRICE_GUARD_DEFAULTS = Object.freeze({
  enabled: true, timeframe: '30m', maxPriceChangePct: -10,
  candleResolution: '1m', candleFetchLimit: 60, requiredClosedCandles: 30,
  requestTimeoutMs: 6000, maxRetries: 1, retryDelayMs: 2000, maxTotalDurationMs: 14000,
  primaryProvider: 'geckoterminal', unavailablePolicy: 'defer',
  meteoraFallbackMode: 'off', gmgnComparisonMode: 'off',
});

// The calibrated window is fixed. Operators can tune transport costs, but
// cannot relax the amount of evidence required to authorize an entry.
const candleBounds = {
  candleFetchLimit: [30, 500], requiredClosedCandles: [30, 30], requestTimeoutMs: [1, 14000],
  maxRetries: [0, 1], retryDelayMs: [0, 14000], maxTotalDurationMs: [1, 14000],
};

// Missing top-level keys preserve existing installations. Partial or misspelled
// policy edits must not silently change the meaning of a live veto.
const defaults = {
  entryRiskGuard: {
    mode: 'off',
    lowFeeHighTvlBundlerGuard: { maxBaseFeePct: 1, minActiveTvlUsd: 20000, minBundlerPct: 25 },
    poolActivityAccelerationGuard: { enabled: true, minIncreasePct: 10, previousCloseMaxAgeMinutes: 180 },
    poolPriceDeteriorationGuard: PRICE_GUARD_DEFAULTS,
  },
  weakFeeOrganicGuard: { mode: 'off', feeActiveTvlRatioBelowPct: 0.5, organicScoreBelow: 70 },
  repeatLowYieldGuard: { mode: 'off', minTokenAgeHours: 72, previousPoolExit: 'LOW_YIELD', previousCloseMaxAgeHours: 24, feeActiveTvlRatioBelowPct: 0.5 },
  youngLowMarketCapGuard: { mode:'off', firstExposureOnly:true, marketCapUsdBelow:225000, tokenAgeHoursBelow:8 },
  youngRepeatExposureCap: { mode:'off', tokenAgeHoursBelow:24, maxConfirmedExposures:10 },
  repeatExposureRiskSizing: { mode:'off', tokenAgeHoursBelow:24, baseFeePct:2, gmgnBotDegenPctMin:45, sizeMultiplier:0.75 },
  positionDepthRatio: { mode:'off', depthLevelsPct:[5,10,15] },
  dailyRealizedLossLimit: { mode:'off', reduceAtPct:3, pauseAtPct:5, sizeMultiplier:0.5, alerts:false },
  portfolioRiskBudget: { mode:'off', stressLossPct:23, maxRiskPct:15 },
  earlyYieldDetection: { mode: 'off', checkAtMinutes: 15, maxAccumulatedFeePct: 0.02, requirePreviousLowYield: true, minTokenAgeHours: 72 },
  sellPressureDepthRatio: { mode: 'off', depthLevelsPct: [5,10,15], volumeWindowsMinutes: [5,15] },
  uniqueTraderParticipation5m: { mode: 'off' },
  poolVolumeConcentration: { mode: 'off' },
};

export const GUARD_KEYS = Object.freeze(Object.keys(defaults));
const vetoes = ['weakFeeOrganicGuard','repeatLowYieldGuard','entryRiskGuard'];
export const guardsActive = s => vetoes.some(k => ['live','shadow'].includes(s?.[k]?.mode)) || s?.earlyYieldDetection?.mode === 'shadow';

function settings(value, spec, path, modes) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !Object.hasOwn(spec,k))) throw Error(`Invalid ${path}`);
  const result = {};
  for (const [k, def] of Object.entries(spec)) {
    const v = value[k] === undefined ? def : value[k];
    const fail = () => { throw Error(`Invalid ${path}.${k}`); };
    if (k === 'mode') {
      if (!modes.includes(v)) fail();
    } else if (k === 'meteoraFallbackMode' || k === 'gmgnComparisonMode') {
      if (!['off','shadow'].includes(v)) fail();
    } else if (Object.hasOwn(candleBounds,k)) {
      const [min,max] = candleBounds[k];
      if (!Number.isSafeInteger(v) || v < min || v > max) fail();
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
    const live = vetoes.includes(k) || k === 'youngLowMarketCapGuard' || k === 'youngRepeatExposureCap';
    parsed[k] = settings(raw[k] === undefined ? {} : raw[k], defaults[k], k, live ? ['off','shadow','live'] : ['off','shadow']);
  }
  const {youngLowMarketCapGuard:young,repeatExposureRiskSizing:repeat,dailyRealizedLossLimit:daily,portfolioRiskBudget:budget} = parsed;
  if (!young.firstExposureOnly) throw Error('youngLowMarketCapGuard requires firstExposureOnly');
  if (!Number.isSafeInteger(parsed.youngRepeatExposureCap.maxConfirmedExposures)) throw Error('Invalid youngRepeatExposureCap.maxConfirmedExposures');
  if (repeat.baseFeePct>100 || repeat.gmgnBotDegenPctMin>100 || repeat.sizeMultiplier>1 || Math.round(repeat.sizeMultiplier*100)/100!==repeat.sizeMultiplier) throw Error('Invalid repeatExposureRiskSizing');
  if (daily.pauseAtPct>100 || daily.reduceAtPct>=daily.pauseAtPct || daily.sizeMultiplier>1) throw Error('Invalid dailyRealizedLossLimit');
  if (budget.stressLossPct>100 || budget.maxRiskPct>100) throw Error('Invalid portfolioRiskBudget');
  const risk = parsed.entryRiskGuard;
  const dip = risk.poolPriceDeteriorationGuard;
  if (dip.maxRetries && dip.retryDelayMs >= dip.maxTotalDurationMs) throw Error('Invalid entry guard retry budget');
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
  const needsPrice = risk.mode !== 'off' && dip.enabled && baseHit === true && accelerated !== true &&
    (!rejected || rejected === 'entryRiskGuard');
  const observed = {
    guard_checked_at:new Date(now).toISOString(), guard_base_fee_pct:fee, guard_active_tvl_usd:tvl,
    guard_bundler_pct:bundler, guard_fee_active_tvl_pct:yieldPct, guard_organic_score:organic, guard_token_age_hours:age,
    guard_pool_volume_active_tvl_pct:ratio, guard_previous_position:validPrior?.position ?? null,
    guard_previous_closed_at:validPrior ? new Date(validPrior.closedAt).toISOString() : null,
    guard_previous_outcome:validPrior?.outcome ?? null, guard_previous_ratio_pct:oldRatio,
    guard_activity_increase_pct:acceleration, guard_price_change_30m_pct:price,
    guard_candle_status:bars?.status ?? 'not_requested', guard_candle_end:bars?.end ?? null,
    guard_price_required:needsPrice,
    guard_candle_provider:bars ? dip.primaryProvider : null, guard_candle_fetch_limit:bars ? dip.candleFetchLimit : null,
    guard_candle_required:bars ? dip.requiredClosedCandles : null, guard_candle_valid:bars?.validCandles ?? null,
    guard_candle_missing:bars?.missingCandles ?? null, guard_candle_lag_sec:bars?.latestCandleLagSec ?? null,
    guard_candle_duration_ms:bars?.durationMs ?? null, guard_candle_retries:bars?.retryCount ?? null,
    guard_candle_first_status:bars?.attempts?.[0]?.status ?? null, guard_candle_cached:bars?.cached ?? null,
    guard_candle_failure:bars?.failureReason ?? null, guard_candle_fallback_used:bars ? false : null,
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

// The first-exposure check uses the mint creation timestamp, not the GMGN
// ranking age (which can instead be time since migration). Only a confirmed
// exposure in this wallet counts, including when the mint changes pools.
export function youngEntryDecision(rule, {count, age, marketCap, observedAt}) {
  if (!['live','shadow'].includes(rule?.mode)) return null;
  const first = Number.isSafeInteger(count) && count >= 0 ? count === 0 : null;
  const young = test(metric(age),n=>n<rule.tokenAgeHoursBelow);
  const cap = Number.isFinite(marketCap) && marketCap>0 ? marketCap : null;
  const hit = and(first,young,test(cap,n=>n<rule.marketCapUsdBelow));
  const observed = {guard_young_first:first,guard_young_mint_age_hours:metric(age),guard_young_mcap_usd:cap,
    guard_young_mcap_at:observedAt ?? null,guard_young_low_mcap_hit:hit};
  let block = null;
  if (rule.mode==='live' && hit===true) block = {block_code:'youngLowMarketCapGuard',
    reason:`First exposure: mint age ${age.toFixed(2)}h < ${rule.tokenAgeHoursBelow}h and market cap $${Math.round(cap)} < $${rule.marketCapUsdBelow}`};
  if (rule.mode==='live' && hit==null) block = {block_code:'young_entry_unavailable',deferred:true,
    reason:'First-exposure age or market cap unavailable; defer'};
  return {observed,block};
}

// While the mint is young its lifetime count is exactly the count since mint
// creation. Include the first funded position; never count attempts or retries.
export function youngExposureDecision(rule, { count, age }) {
  if (!['live','shadow'].includes(rule?.mode)) return null;
  const confirmed = Number.isSafeInteger(count) && count >= 0 ? count : null;
  const hours = metric(age);
  const hit = and(test(hours, h => h < rule.tokenAgeHoursBelow),
    test(confirmed, n => n >= rule.maxConfirmedExposures));
  const observed = { guard_cap_confirmed_before:confirmed, guard_cap_mint_age_hours:hours,
    guard_cap_max_exposures:rule.maxConfirmedExposures, guard_cap_age_limit_hours:rule.tokenAgeHoursBelow,
    guard_young_repeat_cap_hit:hit };
  let block = null;
  if (rule.mode === 'live' && hit === true) block = { block_code:'youngRepeatExposureCap',
    reason:`Mint has ${confirmed}/${rule.maxConfirmedExposures} confirmed exposures; wait until mint age ${rule.tokenAgeHoursBelow}h` };
  if (rule.mode === 'live' && hit == null) block = { block_code:'young_exposure_unavailable', deferred:true,
    reason:'Cannot verify young mint exposure limit; defer' };
  return { observed, block };
}

export const GUARD_OBSERVED_KEYS = Object.freeze([
  ...Object.keys(evaluateGuards({},guardSettings({}),null,null,0).observed),
  ...Object.keys(youngEntryDecision({...defaults.youngLowMarketCapGuard,mode:'shadow'},{}).observed),
  ...Object.keys(youngExposureDecision({...defaults.youngRepeatExposureCap,mode:'shadow'},{}).observed),
  'calendar_balance_lamports','calendar_captured_at','calendar_slot_sol','calendar_slot_count',
  'calendar_finalized_slot',
  'calendar_cap_sol','calendar_gas_reserve_sol','calendar_available_limit_sol','calendar_final_sol',
]);
