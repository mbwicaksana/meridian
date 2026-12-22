import { ENTRY_DEFAULTS, volumeActiveTvlPct } from "./pool-entry-policy.js";
import { initialVolumeShadow, volumePolicy, VOLUME_SHADOW_KEYS } from "./volume-shadow.js";
import { guardSettings, GUARD_KEYS, GUARD_OBSERVED_KEYS } from './entry-guards.js';
import { fixedSlotSettings } from './wallet-snapshots.js';

const SCREENING_THRESHOLD_KEYS = Object.freeze([
  ...GUARD_KEYS,
  "matureTokenRiskGuardEnabled", "highBaseFeeGuardEnabled", "feeActiveTvlPriorityEnabled",
  "volumeRatioShadowEnabled", "volumeRatioPolicy", "firstExposureSizing", "fixedSlotAllocation", ...Object.keys(ENTRY_DEFAULTS),
  "source", "excludeHighSupplyConcentration", "minFeeActiveTvlRatio", "maxFeeActiveTvlRatio",
  "minTvl", "maxTvl", "minVolume", "minPoolVolume", "stopLossCooldownMinutes", "minOrganic", "minQuoteOrganic", "minHolders",
  "minMcap", "maxMcap", "minBinStep", "maxBinStep", "minVolatility", "maxVolatility",
  "timeframe", "category", "minTokenFeesSol", "avoidPvpSymbols", "blockPvpSymbols",
  "maxBundlePct", "maxBotHoldersPct", "maxTop10Pct", "allowedLaunchpads", "blockedLaunchpads",
  "minTokenAgeHours", "maxTokenAgeHours", "athFilterPct", "loneCandidateMinDegen",
  "okxFilterEnabled", "requireOkxRiskCheck", "blockOkxRugpull",
]);

const GMGN_THRESHOLD_KEYS = Object.freeze([
  "interval", "filters", "platforms", "minMcap", "maxMcap", "minTvl", "minVolume",
  "minHolders", "minTokenAgeHours", "maxTokenAgeHours", "minSmartDegenCount", "requireKol",
  "minKolCount", "minTotalFeeSol", "maxRugRatio", "maxTop10HolderRate", "maxBundlerRate",
  "maxRatTraderRate", "maxFreshWalletRate", "maxDevTeamHoldRate", "maxBotDegenRate",
  "maxSniperCount", "sniperCountMode", "maxSniperHoldRate", "athFilterPct", "indicatorFilter", "indicatorInterval",
  "lowFeeLowVolumeShadowEnabled", "lowFeeLowVolumeFeeThreshold", "lowFeeLowVolumeVolumeThresholdUsd",
  "indicatorRules",
]);

const OBSERVED_KEYS = Object.freeze([
  ...GUARD_OBSERVED_KEYS,
  'unique_traders_5m','unique_trader_participation_5m_pct','trader_participation_observed_at',
  ...VOLUME_SHADOW_KEYS,
  'live_volume_checked_at', 'live_token_volume_mcap_pct_5m', 'live_token_volume_mcap_pct_30m', 'live_pool_token_volume_share_pct_30m',
  "pool_volume_active_tvl_pct", "pool_volume_timeframe",
  "tvl", "active_tvl", "pool_volume_window_usd", "pool_fee_window_usd", "fee_active_tvl_ratio",
  "volatility", "volatility_timeframe", "bin_step", "base_fee_pct", "organic_score",
  "quote_organic_score", "market_cap", "holders", "token_age_hours", "jupiter_global_fees_sol",
  "gmgn_total_fee_sol", "gmgn_trade_fee_sol", "jupiter_top10_holder_pct", "jupiter_bot_holder_pct",
  "gmgn_top10_holder_pct", "gmgn_bot_degen_pct", "gmgn_bot_degen_count", "gmgn_bundler_trader_pct",
  "gmgn_rat_trader_pct", "gmgn_fresh_wallet_pct", "gmgn_dev_team_hold_pct", "gmgn_sniper_count",
  "gmgn_sniper_count_mode", "gmgn_sniper_count_threshold", "gmgn_sniper_count_would_reject",
  "gmgn_low_fee_low_volume_shadow_enabled", "gmgn_low_fee_low_volume_fee_threshold",
  "gmgn_low_fee_low_volume_volume_threshold_usd", "gmgn_low_fee_low_volume_would_reject",
  "okx_bundle_holding_pct", "okx_sniper_holding_pct", "okx_risk_level", "okx_is_rugpull",
  "okx_is_wash_trading", "launchpad", "price_as_pct_of_ath", "gmgn_kol_count",
  "okx_risk_coverage", "entry_risk_checked_at",
  "smart_wallets_present", "gmgn_score", "indicator_status", "token_created_at", "token_age_source",
]);
const TOP_LEVEL_KEYS = new Set(["schema_version", "captured_at", "source", "pool", "base_mint", "candidate_name", "observed", "thresholds", "filter_result"]);
const INDICATOR_RULE_KEYS = new Set(["requireBullishSupertrend", "rejectAlreadyAtBottom", "requireAboveSupertrend", "minRsi", "maxRsi", "requireBbPosition"]);

function finite(...values) {
  for (const value of values) {
    if (value == null || value === "") continue;
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function presentBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return null;
}

function boundedString(value, maxLength = 160) {
  if (value == null) return null;
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, maxLength) : null;
}

function rawTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return typeof value === "string" ? boundedString(value, 80) : null;
}

function cloneJson(value) {
  if (value == null) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function pickThresholds(source, keys) {
  const picked = {};
  for (const key of keys) {
    const value = source?.[key];
    if (key === 'fixedSlotAllocation') {
      if (value?.enabled) picked[key] = fixedSlotSettings(value);
      continue;
    }
    if (GUARD_KEYS.includes(key)) {
      if (value != null && value.mode !== 'off') picked[key] = guardSettings({[key]:value})[key];
      continue;
    }
    if (value == null || ["string", "number", "boolean"].includes(typeof value)) {
      picked[key] = value ?? null;
      continue;
    }
    if (Array.isArray(value)) {
      picked[key] = value.slice(0, 50).map((item) => boundedString(item, 80)).filter(Boolean);
      continue;
    }
    if (key === 'volumeRatioPolicy') {
      picked[key] = volumePolicy(value);
      continue;
    }
    if (key === 'firstExposureSizing') {
      const {enabled, tokenAgeHoursBelow, sizeMultiplier} = value;
      picked[key] = {enabled, tokenAgeHoursBelow, sizeMultiplier};
      continue;
    }
    if (key === "indicatorRules") {
      picked[key] = Object.fromEntries(Object.entries(value)
        .filter(([ruleKey, ruleValue]) => INDICATOR_RULE_KEYS.has(ruleKey) && (ruleValue == null || ["boolean", "number"].includes(typeof ruleValue))));
      continue;
    }
    picked[key] = null;
  }
  return picked;
}

function indicatorStatus(candidate) {
  if (candidate?.indicator_status != null) return boundedString(candidate.indicator_status, 40);
  if (candidate?.indicator_confirmation?.skipped === true) return "unavailable_fail_open";
  if (candidate?.indicator_confirmation?.confirmed === true || candidate?.indicators != null) return "passed";
  if (candidate?.indicator_confirmation?.confirmed === false) return "failed";
  return null;
}

export function buildFilterSnapshot({
  candidate,
  tokenInfo = null,
  smartWalletResult = null,
  source = null,
  screeningConfig = {},
  gmgnConfig = {},
  capturedAt,
} = {}) {
  const pool = candidate || {};
  const ti = tokenInfo || {};
  const audit = ti.audit || {};
  const captured = new Date(capturedAt);
  if (!pool.pool || !Number.isFinite(captured.getTime())) return null;
  const participation = {};
  if (screeningConfig.uniqueTraderParticipation5m?.mode === 'shadow') {
    const valid = ti.mint === pool.base?.mint && Date.parse(ti.updated_at) <= captured.getTime() &&
      captured.getTime()-Date.parse(ti.updated_at)<=60_000 && Number.isSafeInteger(ti.traders_5m) && ti.traders_5m>=0;
    participation.unique_traders_5m = valid ? ti.traders_5m : null;
    participation.unique_trader_participation_5m_pct = valid && pool.holders>0 ? ti.traders_5m/pool.holders*100 : null;
    participation.trader_participation_observed_at = valid ? boundedString(ti.updated_at,48) : null;
  }
  let volume = {};
  if ((screeningConfig.volumeRatioShadowEnabled || screeningConfig.volumeRatioLiveEnabled) && pool.gmgn === true) {
    volume = initialVolumeShadow(pool, captured.getTime(), screeningConfig.volumeRatioPolicy);
    if (screeningConfig.volumeRatioLiveEnabled && pool.volume_observation?.token_volume_window_end === volume.token_volume_window_end) {
      for (const key of VOLUME_SHADOW_KEYS) {
        if (Object.hasOwn(pool.volume_observation, key)) volume[key] = pool.volume_observation[key];
      }
    }
  }

  return {
    schema_version: 1,
    captured_at: captured.toISOString(),
    source: boundedString(source || (pool.gmgn ? "gmgn" : "meteora"), 32),
    pool: boundedString(pool.pool),
    base_mint: boundedString(pool.base?.mint ?? pool.base_mint),
    candidate_name: boundedString(pool.name),
    observed: {
      ...participation,
      ...Object.fromEntries(GUARD_OBSERVED_KEYS.filter(k=>Object.hasOwn(pool.guard_observation ?? {},k)).map(k=>[k,pool.guard_observation[k]])),
      ...volume,
      tvl: finite(pool.tvl),
      active_tvl: finite(pool.active_tvl),
      pool_volume_window_usd: finite(pool.volume_window),
      pool_volume_active_tvl_pct: volumeActiveTvlPct(pool),
      pool_volume_timeframe: boundedString(pool.timeframe, 12),
      pool_fee_window_usd: finite(pool.fee_window),
      fee_active_tvl_ratio: finite(pool.fee_active_tvl_ratio, pool.fee_tvl_ratio),
      volatility: finite(pool.volatility),
      volatility_timeframe: boundedString(pool.volatility_timeframe, 24),
      bin_step: finite(pool.bin_step),
      base_fee_pct: finite(pool.base_fee, pool.fee_pct),
      organic_score: finite(pool.organic_score, pool.base?.organic),
      quote_organic_score: finite(pool.quote_organic_score, pool.quote?.organic),
      market_cap: finite(pool.mcap, ti.mcap),
      holders: finite(pool.holders, ti.holders),
      token_age_hours: finite(pool.token_age_hours),
      token_created_at: rawTimestamp(
        pool.token_created_at ?? pool.creation_timestamp ?? pool.created_at
          ?? pool.base?.created_at ?? pool.base?.creation_timestamp,
      ),
      token_age_source: typeof (pool.token_age_source ?? pool.age_source) === "string"
        ? boundedString(pool.token_age_source ?? pool.age_source, 80)
        : null,
      jupiter_global_fees_sol: finite(ti.global_fees_sol),
      gmgn_total_fee_sol: finite(pool.gmgn_total_fee_sol),
      gmgn_trade_fee_sol: finite(pool.gmgn_trade_fee_sol),
      jupiter_top10_holder_pct: finite(audit.top_holders_pct),
      jupiter_bot_holder_pct: finite(audit.bot_holders_pct),
      gmgn_top10_holder_pct: finite(pool.gmgn_token_info_top10_pct, pool.gmgn_top10_holder_pct),
      gmgn_bot_degen_pct: finite(pool.gmgn_bot_degen_pct),
      gmgn_bot_degen_count: finite(pool.gmgn_bot_degen_count),
      gmgn_bundler_trader_pct: finite(pool.gmgn_token_info_bundler_pct, pool.gmgn_bundler_pct),
      gmgn_rat_trader_pct: finite(pool.gmgn_token_info_insider_pct, pool.gmgn_insider_pct),
      gmgn_fresh_wallet_pct: finite(pool.gmgn_fresh_wallet_pct),
      gmgn_dev_team_hold_pct: finite(pool.gmgn_dev_team_hold_pct),
      gmgn_sniper_count: finite(pool.gmgn_sniper_count, pool.gmgn_sniper_wallets),
      gmgn_sniper_count_mode: boundedString(pool.gmgn_sniper_count_mode, 16),
      gmgn_sniper_count_threshold: finite(pool.gmgn_sniper_count_threshold),
      gmgn_sniper_count_would_reject: presentBoolean(pool.gmgn_sniper_count_would_reject),
      gmgn_low_fee_low_volume_shadow_enabled: presentBoolean(pool.gmgn_low_fee_low_volume_shadow_enabled),
      gmgn_low_fee_low_volume_fee_threshold: finite(pool.gmgn_low_fee_low_volume_fee_threshold),
      gmgn_low_fee_low_volume_volume_threshold_usd: finite(pool.gmgn_low_fee_low_volume_volume_threshold_usd),
      gmgn_low_fee_low_volume_would_reject: presentBoolean(pool.gmgn_low_fee_low_volume_would_reject),
      okx_bundle_holding_pct: finite(pool.bundle_pct),
      okx_sniper_holding_pct: finite(pool.sniper_pct),
      okx_risk_level: finite(pool.risk_level),
      okx_risk_coverage: boundedString(pool.risk_coverage, 16),
      okx_is_rugpull: presentBoolean(pool.is_rugpull),
      okx_is_wash_trading: presentBoolean(pool.is_wash),
      launchpad: boundedString(pool.launchpad ?? ti.launchpad, 80),
      price_as_pct_of_ath: finite(pool.price_vs_ath_pct, pool.gmgn_price_action?.priceVsAthPct),
      gmgn_kol_count: finite(pool.gmgn_kol_wallets, pool.gmgn_kol_holding),
      smart_wallets_present: Array.isArray(smartWalletResult?.in_pool)
        ? smartWalletResult.in_pool.length > 0
        : (finite(pool.gmgn_smart_wallets) == null ? null : finite(pool.gmgn_smart_wallets) > 0),
      gmgn_score: finite(pool.gmgn_score),
      indicator_status: indicatorStatus(pool),
    },
    thresholds: {
      screening: pickThresholds(screeningConfig, SCREENING_THRESHOLD_KEYS),
      gmgn: pickThresholds(gmgnConfig, GMGN_THRESHOLD_KEYS),
    },
    filter_result: "passed",
  };
}

export function cloneFilterSnapshot(snapshot) {
  if (snapshot == null) return null;
  const cloned = cloneJson(snapshot);
  if (!cloned || Array.isArray(cloned) || cloned.schema_version !== 1 || !Number.isFinite(Date.parse(cloned.captured_at))
    || typeof cloned.pool !== "string" || !cloned.pool || cloned.filter_result !== "passed"
    || !cloned.observed || Array.isArray(cloned.observed) || !cloned.thresholds || Array.isArray(cloned.thresholds)
    || Object.keys(cloned).some((key) => !TOP_LEVEL_KEYS.has(key))
    || Object.keys(cloned.observed).some((key) => !OBSERVED_KEYS.includes(key))
    || !cloned.thresholds.screening || Array.isArray(cloned.thresholds.screening)
    || !cloned.thresholds.gmgn || Array.isArray(cloned.thresholds.gmgn)
    || Object.keys(cloned.thresholds.screening).some((key) => !SCREENING_THRESHOLD_KEYS.includes(key))
    || Object.keys(cloned.thresholds.gmgn).some((key) => !GMGN_THRESHOLD_KEYS.includes(key))
    || Object.keys(cloned.thresholds.gmgn.indicatorRules || {}).some((key) => !INDICATOR_RULE_KEYS.has(key))) {
    return null;
  }
  const {volumeRatioPolicy: policy, firstExposureSizing: first} = cloned.thresholds.screening;
  try { guardSettings(cloned.thresholds.screening); fixedSlotSettings(cloned.thresholds.screening.fixedSlotAllocation); } catch { return null; }
  if (GUARD_OBSERVED_KEYS.some(k => cloned.observed[k]!=null && !['string','boolean','number'].includes(typeof cloned.observed[k]))) return null;
  if (policy != null) {
    try { volumePolicy(policy); } catch { return null; }
  }
  if (first != null && (typeof first.enabled !== 'boolean' || !Number.isFinite(first.tokenAgeHoursBelow) ||
      !Number.isFinite(first.sizeMultiplier) || Object.keys(first).some(k => !['enabled','tokenAgeHoursBelow','sizeMultiplier'].includes(k)))) return null;
  return cloned;
}

export function signalSnapshotFromFilter(snapshot) {
  const observed = snapshot?.observed;
  if (!observed) return null;
  return {
    organic_score: observed.organic_score ?? null,
    fee_tvl_ratio: observed.fee_active_tvl_ratio ?? null,
    volume: observed.pool_volume_window_usd ?? null,
    mcap: observed.market_cap ?? null,
    holder_count: observed.holders ?? null,
    smart_wallets_present: observed.smart_wallets_present ?? null,
    volatility: observed.volatility ?? null,
  };
}

export function normalizeOutcomeCode({ decision_code, close_class, trigger_snapshot, close_trigger, close_reason } = {}) {
  const classifyStructured = (input) => {
    if (typeof input !== "string" || !input.trim()) return null;
    const value = input.trim().toUpperCase();
    if (value === "STOP_LOSS") return "STOP_LOSS";
    if (value === "TRAILING_TP") return "TRAILING_TP";
    if (["RECOVERY_GUARD", "INVENTORY_GUARD_IN_RANGE", "INVENTORY_GUARD_BELOW_RANGE"].includes(value)) return value;
    if (value === "TAKE_PROFIT") return "TAKE_PROFIT";
    if (["LOW_YIELD", "LOW_YIELD_CHECK"].includes(value)) return "LOW_YIELD";
    if (["OUT_OF_RANGE", "OOR"].includes(value)) return "OUT_OF_RANGE";
    if (value === "PUMPED_ABOVE_RANGE") return "PUMPED_ABOVE_RANGE";
    if (["STAGNATION", "STAGNATION_CHECK"].includes(value)) return "STAGNATION";
    if (value.startsWith("CONTINUING_DETERIORATION")) return "CONTINUING_DETERIORATION";
    if (value === "MANUAL") return "MANUAL";
    return null;
  };
  for (const value of [decision_code, close_class, trigger_snapshot?.trigger_exit_action, close_trigger]) {
    const outcome = classifyStructured(value);
    if (outcome) return outcome;
  }
  const text = [close_reason, trigger_snapshot?.trigger_reason]
    .filter((value) => typeof value === "string")
    .join(" ")
    .toLowerCase();
  if (/\binventory_guard_in_range\b/i.test(text)) return "INVENTORY_GUARD_IN_RANGE";
  if (/\brecovery_guard\b/i.test(text)) return "RECOVERY_GUARD";
  if (/\binventory_guard_below_range\b/i.test(text)) return "INVENTORY_GUARD_BELOW_RANGE";

  if (/\bstop[ _-]?loss\b/i.test(text)) return "STOP_LOSS";
  if (/\btrailing (?:tp|take profit|stop)\b/i.test(text)) return "TRAILING_TP";
  if (/\btake profit\b/i.test(text)) return "TAKE_PROFIT";
  if (/\blow yield\b/i.test(text)) return "LOW_YIELD";
  if (/\b(?:out of range|oor)\b/i.test(text)) return "OUT_OF_RANGE";
  if (/\b(?:pumped above|far above range)\b/i.test(text)) return "PUMPED_ABOVE_RANGE";
  if (/\bstagnation\b/i.test(text)) return "STAGNATION";
  if (/\bcontinuing deterioration\b/i.test(text)) return "CONTINUING_DETERIORATION";
  if (/\b(?:manual|instruction)\b/i.test(text)) return "MANUAL";
  return "UNKNOWN";
}
