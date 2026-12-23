import fs from "fs";
import { recoveryGuardConfig } from "./recovery-guard.js";
import { closePriorityConfig } from './close-priority.js';
import { ENTRY_DEFAULTS } from './pool-entry-policy.js';
import { guardSettings } from './entry-guards.js';
import { calendarIntervalMinutes, fixedSlotSettings } from './wallet-snapshots.js';
import { volumePolicy } from './volume-shadow.js';
import { ageBasedTrailingSettings, normalizeTrailingTiers, legacyTrailingTiers } from "./trailing-tiers.js";
import path from "path";
import { fileURLToPath } from "url";
import {
  TIMEFRAME_SCREENING_SCALES,
  normalizeTimeframe,
  getScreeningDefaultsForTimeframe,
  scaleScreeningToTimeframe,
} from "./screening-scales.js";

export {
  TIMEFRAME_SCREENING_SCALES,
  normalizeTimeframe,
  getScreeningDefaultsForTimeframe,
  scaleScreeningToTimeframe,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_CONFIG_PATH = process.env.MERIDIAN_USER_CONFIG_PATH || path.join(__dirname, "user-config.json");
const GMGN_CONFIG_PATH = process.env.MERIDIAN_GMGN_CONFIG_PATH || path.join(__dirname, "gmgn-config.json");
const DEFAULT_HIVEMIND_URL = "https://api.agentmeridian.xyz";
const DEFAULT_AGENT_MERIDIAN_API_URL = "https://api.agentmeridian.xyz/api";
const DEFAULT_STOP_LOSS_PCT = -12;

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    console.error(`[config] WARNING: Failed to parse ${filePath} (corrupted?): ${err.message}. Using empty config.`);
    return filePath === USER_CONFIG_PATH ? { entryPolicyInvalid:true } : {};
  }
}

const u = readJsonIfExists(USER_CONFIG_PATH);
const gmgnUserConfig = readJsonIfExists(GMGN_CONFIG_PATH);
export function validateScreeningBlackoutConfig(raw) {
  const result = {
    enabled: raw.screeningBlackoutEnabled ?? false,
    timezone: raw.screeningBlackoutTimezone ?? "Asia/Jakarta",
    start: raw.screeningBlackoutStart ?? "01:00",
    end: raw.screeningBlackoutEnd ?? "04:00",
  };
  if (typeof result.enabled !== "boolean" || typeof result.timezone !== "string" ||
      ![result.start, result.end].every(v => typeof v === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) ||
      result.start === result.end) throw new Error("Invalid screening blackout configuration");
  try { new Intl.DateTimeFormat("en", { timeZone: result.timezone }); }
  catch { throw new Error("Invalid screening blackout timezone"); }
  if (raw.screeningBlackoutWindows !== undefined) {
    if (!Array.isArray(raw.screeningBlackoutWindows) || !raw.screeningBlackoutWindows.length || raw.screeningBlackoutWindows.length > 24) throw new Error("Invalid blackout windows");
    result.windows = Object.freeze(raw.screeningBlackoutWindows.map(w => {
      if (!w || ![w.start, w.end].every(v => typeof v === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) || w.start === w.end) throw new Error("Invalid blackout window");
      return Object.freeze({ start: w.start, end: w.end });
    }));
  }
  return Object.freeze(result);
}
export const MIN_SAFE_BINS_BELOW = 35;

function numericConfig(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}


/** Validate the complete stop-loss alias pair as one atomic candidate. */
export function validateStopLossConfig(candidate) {
  const errors = [];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { valid: false, config: null, errors: ["stop-loss config must be an object"] };
  }

  for (const key of ["stopLossPct", "emergencyPriceDropPct"]) {
    if (typeof candidate[key] !== "number" || !Number.isFinite(candidate[key])) {
      errors.push(`${key} must be a finite number`);
    }
  }
  if (errors.length === 0 && candidate.stopLossPct !== candidate.emergencyPriceDropPct) {
    errors.push("stopLossPct and emergencyPriceDropPct must be equal");
  }

  if (errors.length > 0) return { valid: false, config: null, errors };
  return {
    valid: true,
    config: {
      stopLossPct: candidate.stopLossPct,
      emergencyPriceDropPct: candidate.emergencyPriceDropPct,
    },
    errors: [],
  };
}

function startupStopLossCandidate(raw) {
  const hasStopLoss = Object.prototype.hasOwnProperty.call(raw, "stopLossPct");
  const hasEmergency = Object.prototype.hasOwnProperty.call(raw, "emergencyPriceDropPct");
  if (hasStopLoss === hasEmergency) return raw;
  const value = hasStopLoss ? raw.stopLossPct : raw.emergencyPriceDropPct;
  return { stopLossPct: value, emergencyPriceDropPct: value };
}

/**
 * v2.2.7: Validate the stagnation-exit configuration triple.
 * Fail closed: any invalid field disables the rule (enabled=false) so a bad
 * edit can never arm an unintended close policy. The trailing cross-check
 * keeps stagnationPeakPct <= trailingTriggerPct so the rule can never fire
 * for a position whose trailing already armed.
 */
export function validateStagnationConfig(candidate) {
  const errors = [];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { valid: false, config: null, errors: ["stagnation config must be an object"] };
  }
  const peak = Number(candidate.stagnationPeakPct);
  const minAge = Number(candidate.stagnationMinAgeMinutes);
  const maxAgeRaw = candidate.stagnationMaxAgeMinutes;
  const maxAge = maxAgeRaw == null ? null : Number(maxAgeRaw);
  const enabled = candidate.stagnationExitEnabled === true;

  if (!Number.isFinite(peak) || peak <= 0) errors.push("stagnationPeakPct must be a finite number > 0");
  if (!Number.isInteger(minAge) || minAge < 1) errors.push("stagnationMinAgeMinutes must be an integer >= 1");
  if (maxAgeRaw != null && (!Number.isInteger(maxAge) || maxAge <= minAge)) {
    errors.push("stagnationMaxAgeMinutes must be null or an integer > stagnationMinAgeMinutes");
  }
  const trailingTrigger = Number(candidate.trailingTriggerPct);
  if (Number.isFinite(trailingTrigger) && Number.isFinite(peak) && peak > trailingTrigger) {
    errors.push("stagnationPeakPct must be <= trailingTriggerPct");
  }

  if (errors.length > 0) return { valid: false, config: null, errors };
  return {
    valid: true,
    config: {
      stagnationExitEnabled: enabled,
      stagnationPeakPct: peak,
      stagnationMinAgeMinutes: minAge,
      stagnationMaxAgeMinutes: maxAge,
    },
    errors: [],
  };
}

const defaultStopLossConfig = validateStopLossConfig({
  stopLossPct: DEFAULT_STOP_LOSS_PCT,
  emergencyPriceDropPct: DEFAULT_STOP_LOSS_PCT,
}).config;
const startupStopLossValidation = validateStopLossConfig(startupStopLossCandidate(u));
const startupStopLossConfig = startupStopLossValidation.valid
  ? startupStopLossValidation.config
  : defaultStopLossConfig;

const defaultStagnationConfig = validateStagnationConfig({
  stagnationExitEnabled: false,
  stagnationPeakPct: 1.5,
  stagnationMinAgeMinutes: 120,
  stagnationMaxAgeMinutes: null,
}).config;
const startupStagnationValidation = validateStagnationConfig({
  stagnationExitEnabled: u.stagnationExitEnabled === true,
  stagnationPeakPct: u.stagnationPeakPct ?? 1.5,
  stagnationMinAgeMinutes: u.stagnationMinAgeMinutes ?? 120,
  stagnationMaxAgeMinutes: u.stagnationMaxAgeMinutes ?? null,
  trailingTriggerPct: u.trailingTriggerPct ?? 3,
});
const startupStagnationConfig = startupStagnationValidation.valid
  ? startupStagnationValidation.config
  : defaultStagnationConfig;

const legacyBinsBelow = numericConfig(u.binsBelow);
const configuredMinBinsBelow = numericConfig(u.minBinsBelow) ?? MIN_SAFE_BINS_BELOW;
const configuredMaxBinsBelow = numericConfig(u.maxBinsBelow)
  ?? (legacyBinsBelow != null ? Math.max(legacyBinsBelow, configuredMinBinsBelow) : 69);
const configuredDefaultBinsBelow = numericConfig(u.defaultBinsBelow) ?? legacyBinsBelow ?? configuredMaxBinsBelow;
const strategyMinBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(configuredMinBinsBelow));
const strategyMaxBinsBelow = Math.max(strategyMinBinsBelow, Math.round(configuredMaxBinsBelow));
const strategyDefaultBinsBelow = Math.max(
  strategyMinBinsBelow,
  Math.min(strategyMaxBinsBelow, Math.round(configuredDefaultBinsBelow)),
);
const configuredMaxDownsideCoveragePct = u.maxDownsideCoveragePct == null
  ? null
  : numericConfig(u.maxDownsideCoveragePct);

// Apply non-secret preferences only; credentials and RPC URLs are environment-only.
if (u.dryRun !== undefined) process.env.DRY_RUN ||= u.dryRun === true || u.dryRun === "true" ? "true" : "";
if (u.agentMeridianApiUrl) process.env.AGENT_MERIDIAN_API_URL ||= u.agentMeridianApiUrl;

const indicatorUserConfig = u.chartIndicators ?? {};

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function gmgnValue(key, legacyKey, fallback) {
  return gmgnUserConfig[key] ?? u[legacyKey] ?? fallback;
}

// ─── v2.1.1: Continuing-deterioration guard config validation ──


function log_config_error(message) {
  console.error(`[config] WARNING: ${message}`);
}

function gmgnArray(key, legacyKey, fallback) {
  if (Array.isArray(gmgnUserConfig[key])) return gmgnUserConfig[key];
  if (Array.isArray(u[legacyKey])) return u[legacyKey];
  return fallback;
}

// An invalid edit must not silently lower the live trailing threshold or
// interfere with stop-loss reloads. Keep the last valid activation schedule.
let trailingConfigWarning = false;
function readTrailingActivation(raw, current) {
  if (raw.entryPolicyInvalid && current) return {trailingTriggerPct:current.trailingTriggerPct,ageBasedTrailing:current.ageBasedTrailing};
  const initial = raw.trailingTriggerPct ?? current?.trailingTriggerPct ?? 3;
  try {
    const ageBasedTrailing = ageBasedTrailingSettings(raw.ageBasedTrailing, initial,
      raw.stagnationExitEnabled === true ? raw.stagnationPeakPct ?? 1.5 : null);
    trailingConfigWarning = false;
    return { trailingTriggerPct: initial, ageBasedTrailing };
  } catch (error) {
    if (!trailingConfigWarning) log_config_error(`${error.message}; ${current ? 'keeping previous activation policy' : 'age tier disabled'}`);
    trailingConfigWarning = true;
    return { trailingTriggerPct: current?.trailingTriggerPct ?? initial,
      ageBasedTrailing: current?.ageBasedTrailing ?? ageBasedTrailingSettings() };
  }
}

// Reject invalid policy edits for new entries without stopping position management.
export function entryPolicyConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.entryPolicyInvalid) throw Error('Invalid entry settings');
  if (raw.okxFilterEnabled !== undefined && typeof raw.okxFilterEnabled !== 'boolean') throw Error('Invalid okxFilterEnabled');
  const values = { okxFilterEnabled: raw.okxFilterEnabled !== false, fixedSlotAllocation:fixedSlotSettings(raw.fixedSlotAllocation) };
  if (values.fixedSlotAllocation.enabled && raw.activePositionTierSizingEnabled === true) throw Error('Conflicting deploy sizing modes');
  if (values.fixedSlotAllocation.enabled) {
    for (const k of ['maxDeployAmount','maxPositions','deployAmountSol','gasReserve']) {
      if (raw[k] !== undefined && (!Number.isFinite(raw[k]) || (k==='gasReserve' ? raw[k]<0 : raw[k]<=0))) throw Error(`Invalid ${k}`);
    }
  }
  for (const key of ['matureTokenRiskGuardEnabled','highBaseFeeGuardEnabled','feeActiveTvlPriorityEnabled']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') throw Error(`Invalid ${key}`);
    values[key] = raw[key] === true;
  }
  for (const [key, fallback] of Object.entries(ENTRY_DEFAULTS)) {
    const n = raw[key] === undefined ? fallback : raw[key];
    if (!Number.isFinite(n) || n < 0 || (key === 'matureTokenRiskMinAgeHours' && n === 0)) throw Error(`Invalid ${key}`);
    values[key] = n;
  }
  if (values.feeActiveTvlPriorityMinPct >= values.feeActiveTvlPriorityMaxPct) throw Error('Invalid fee priority band');
  const first = raw.firstExposureSizing === undefined
    ? { enabled:true, tokenAgeHoursBelow:24, sizeMultiplier:0.5 } : raw.firstExposureSizing;
  if (typeof first?.enabled !== 'boolean' || !Number.isFinite(first.tokenAgeHoursBelow) || first.tokenAgeHoursBelow <= 0 ||
      !Number.isFinite(first.sizeMultiplier) || first.sizeMultiplier <= 0 || first.sizeMultiplier > 1 ||
      Math.round(first.sizeMultiplier * 100) / 100 !== first.sizeMultiplier ||
      Object.keys(first).some(k => !['enabled','tokenAgeHoursBelow','sizeMultiplier'].includes(k))) throw Error('Invalid firstExposureSizing');
  const policy = volumePolicy(raw.volumeRatioPolicy, raw.volumeRatioShadowEnabled === true);
  const modes = Object.values(policy).map(rule => rule.mode);
  return { ...values, ...guardSettings(raw), firstExposureSizing: { ...first }, volumeRatioPolicy:policy,
    volumeRatioShadowEnabled:modes.includes('shadow'), volumeRatioLiveEnabled:modes.includes('live'), entryPolicyInvalid:false };
}

function readEntryPolicy(raw) {
  try { return entryPolicyConfig(raw); }
  catch (error) {
    log_config_error(`${error.message}; entry disabled`);
    return { ...entryPolicyConfig({}), entryPolicyInvalid:true };
  }
}

export const config = {
  volumeShadowRetry: u.volumeShadowRetry,
  youngTokenRiskSizing: u.youngTokenRiskSizing,
  gradualBidAskFlip: u.gradualBidAskFlip,
  screeningBlackout: validateScreeningBlackoutConfig(u),
  // ─── Risk Limits ─────────────────────────
  risk: {
    activePositionTierSizingEnabled: u.activePositionTierSizingEnabled ?? false,
    maxPositions:    u.maxPositions    ?? 4,
    maxDeployAmount: u.maxDeployAmount ?? 50,
    fallbackMaxDeployAmount: u.fallbackMaxDeployAmount ?? u.maxDeployAmount ?? 50,
    // Deploy-admission minimum base-mint age in hours. Sourced from the SAME
    // gmgn-config.json `minTokenAgeHours` as the screener so the two layers
    // cannot disagree; the pre-change hard-coded fail-safe floor was 6h.
    minDeployTokenAgeHours: gmgnValue("minTokenAgeHours", "gmgnMinTokenAgeHours", 2),
  },

  // ─── Pool Screening Thresholds ───────────
  screening: {
    source:            u.screeningSource    ?? "meteora", // meteora | gmgn
    excludeHighSupplyConcentration: u.excludeHighSupplyConcentration ?? true,
    minPoolVolume: u.minPoolVolume ?? 0,
    stopLossCooldownMinutes: u.stopLossCooldownMinutes ?? 0,
    ...readEntryPolicy(u),
    minFeeActiveTvlRatio: u.minFeeActiveTvlRatio ?? 0.10,
    maxFeeActiveTvlRatio: u.maxFeeActiveTvlRatio ?? null,  // ceiling to reject over-pumped pools (null = disabled)
    minTvl:            u.minTvl            ?? 10_000,
    maxTvl:            u.maxTvl !== undefined ? u.maxTvl : 150_000,
    minVolume:         u.minVolume         ?? 500,
    minOrganic:        u.minOrganic        ?? 60,
    minQuoteOrganic:   u.minQuoteOrganic   ?? 60,
    minHolders:        u.minHolders        ?? 500,
    minMcap:           u.minMcap           ?? 150_000,
    maxMcap:           u.maxMcap           ?? 10_000_000,
    minBinStep:        u.minBinStep        ?? 80,
    maxBinStep:        u.maxBinStep        ?? 125,
    maxVolatility:     u.maxVolatility     ?? 20,  // max pool volatility (reject high-vol tokens)
    minVolatility:     u.minVolatility     ?? null, // min pool volatility (reject low-vol "dead" pools; null = disabled)
    timeframe:         u.timeframe         ?? "5m",
    category:          u.category          ?? "trending",
    minTokenFeesSol:   u.minTokenFeesSol   ?? 30,  // global fees paid (priority+jito tips). below = bundled/scam
    avoidPvpSymbols:   u.avoidPvpSymbols   ?? true, // avoid exact-symbol rivals with real active pools
    blockPvpSymbols:   u.blockPvpSymbols   ?? false, // hard-filter PVP rivals before the LLM sees them
    maxBundlePct:      u.maxBundlePct      ?? 30,  // max bundle holding % (OKX advanced-info)
    maxBotHoldersPct:  u.maxBotHoldersPct  ?? 30,  // max bot holder addresses % (Jupiter audit)
    maxTop10Pct:       u.maxTop10Pct       ?? 60,  // max top 10 holders concentration
    allowedLaunchpads: u.allowedLaunchpads ?? [],  // allow-list launchpads, [] = no allow-list
    blockedLaunchpads:  u.blockedLaunchpads  ?? [],  // e.g. ["letsbonk.fun", "pump.fun"]
    minTokenAgeHours:   u.minTokenAgeHours   ?? null, // null = no minimum
    maxTokenAgeHours:   u.maxTokenAgeHours   ?? null, // null = no maximum
    athFilterPct:       u.athFilterPct       ?? null, // e.g. -20 = only deploy if price is >= 20% below ATH
    requireOkxRiskCheck: u.requireOkxRiskCheck ?? false,
    blockOkxRugpull: u.blockOkxRugpull ?? false,
    loneCandidateMinDegen: u.loneCandidateMinDegen ?? 65,
  },

  gmgn: {
    apiKey: nonEmptyString(process.env.GMGN_API_KEY),
    baseUrl: nonEmptyString(gmgnUserConfig.baseUrl, u.gmgnBaseUrl, "https://openapi.gmgn.ai"),
    // Fee source for the minTokenFeesSol gate. "gmgn" uses GMGN total_fee
    // (more accurate, requires apiKey). "jupiter" uses Jupiter t.fees as a
    // fallback. When feeSource="gmgn" but no apiKey is configured, callers
    // should auto-fall-back to Jupiter; never break the screening pipeline.
    feeSource: nonEmptyString(gmgnUserConfig.feeSource, u.gmgnFeeSource, "gmgn"),
    interval: gmgnValue("interval", "gmgnInterval", "5m"),
    orderBy: gmgnValue("orderBy", "gmgnOrderBy", "default"),
    direction: gmgnValue("direction", "gmgnDirection", "desc"),
    limit: gmgnValue("limit", "gmgnLimit", 100),
    enrichLimit: gmgnValue("enrichLimit", "gmgnEnrichLimit", 20),
    requestDelayMs: gmgnValue("requestDelayMs", "gmgnRequestDelayMs", 2500),
    maxRetries: gmgnValue("maxRetries", "gmgnMaxRetries", 2),
    holdersLimit: gmgnValue("holdersLimit", "gmgnHoldersLimit", 100),
    klineResolution: gmgnValue("klineResolution", "gmgnKlineResolution", "5m"),
    klineLookbackMinutes: gmgnValue("klineLookbackMinutes", "gmgnKlineLookbackMinutes", 60),
    filters: gmgnArray("filters", "gmgnFilters", ["renounced", "frozen", "not_wash_trading"]),
    platforms: gmgnArray("platforms", "gmgnPlatforms", ["Pump.fun", "meteora_virtual_curve", "pool_meteora"]),
    minMcap: gmgnValue("minMcap", "gmgnMinMcap", u.minMcap ?? 150_000),
    maxMcap: gmgnValue("maxMcap", "gmgnMaxMcap", u.maxMcap ?? 10_000_000),
    minTvl: gmgnValue("minTvl", "gmgnMinTvl", u.minTvl ?? 10_000),
    minVolume: gmgnValue("minVolume", "gmgnMinVolume", 1000),
    minHolders: gmgnValue("minHolders", "gmgnMinHolders", u.minHolders ?? 500),
    minTokenAgeHours: gmgnValue("minTokenAgeHours", "gmgnMinTokenAgeHours", 2),
    maxTokenAgeHours: gmgnValue("maxTokenAgeHours", "gmgnMaxTokenAgeHours", 24 * 7),
    minSmartDegenCount: gmgnValue("minSmartDegenCount", "gmgnMinSmartDegenCount", 1),
    requireKol: gmgnValue("requireKol", "gmgnRequireKol", true),
    minKolCount: gmgnValue("minKolCount", "gmgnMinKolCount", 1),
    maxRugRatio: gmgnValue("maxRugRatio", "gmgnMaxRugRatio", 0.3),
    maxTop10HolderRate: gmgnValue("maxTop10HolderRate", "gmgnMaxTop10HolderRate", 0.5),
    maxBundlerRate: gmgnValue("maxBundlerRate", "gmgnMaxBundlerRate", 0.5),
    maxRatTraderRate: gmgnValue("maxRatTraderRate", "gmgnMaxRatTraderRate", 0.2),
    maxFreshWalletRate: gmgnValue("maxFreshWalletRate", "gmgnMaxFreshWalletRate", 0.2),
    maxDevTeamHoldRate: gmgnValue("maxDevTeamHoldRate", "gmgnMaxDevTeamHoldRate", 0.02),
    preferredKolMinHoldPct: gmgnValue("preferredKolMinHoldPct", "gmgnPreferredKolMinHoldPct", 1),
    dumpKolMinHoldPct: gmgnValue("dumpKolMinHoldPct", "gmgnDumpKolMinHoldPct", 0.5),
    maxBotDegenRate: gmgnValue("maxBotDegenRate", "gmgnMaxBotDegenRate", 0.4),
    maxSniperCount: gmgnValue("maxSniperCount", "gmgnMaxSniperCount", 20),
    sniperCountMode: gmgnValue("sniperCountMode", "gmgnSniperCountMode", "off"),
    maxSniperHoldRate: gmgnValue("maxSniperHoldRate", "gmgnMaxSniperHoldRate", 0.3),
    minTotalFeeSol: gmgnValue("minTotalFeeSol", "gmgnMinTotalFeeSol", 30),
    athFilterPct: gmgnValue("athFilterPct", "gmgnAthFilterPct", null),
    preferredKolNames: gmgnArray("preferredKolNames", "gmgnPreferredKolNames", []),
    dumpKolNames: gmgnArray("dumpKolNames", "gmgnDumpKolNames", []),
    indicatorFilter: gmgnValue("indicatorFilter", "gmgnIndicatorFilter", true),
    indicatorInterval: gmgnValue("indicatorInterval", "gmgnIndicatorInterval", "15_MINUTE"),
    indicatorRules: (() => {
      const r = gmgnUserConfig.indicatorRules || {};
      return {
        requireBullishSupertrend: r.requireBullishSupertrend ?? true,
        rejectAlreadyAtBottom:    r.rejectAlreadyAtBottom    ?? true,
        requireAboveSupertrend:   r.requireAboveSupertrend   ?? false,
        minRsi:                   r.minRsi                   ?? null,
        maxRsi:                   r.maxRsi                   ?? null,
        requireBbPosition:        r.requireBbPosition        ?? null,
      };
    })(),
  },

  // ─── Position Management ────────────────
  management: {
    ...recoveryGuardConfig(u),
    adaptiveClosePriorityFee: closePriorityConfig(u.adaptiveClosePriorityFee),
    minClaimAmount:        u.minClaimAmount        ?? 100,
    autoSwapAfterClaim:    u.autoSwapAfterClaim    ?? false,
    autoSwapRetryAttempts: u.autoSwapRetryAttempts ?? 3,
    autoSwapRetryDelayMs:  u.autoSwapRetryDelayMs  ?? 3000,
    outOfRangeBinsToClose: u.outOfRangeBinsToClose ?? 10,
    outOfRangeWaitMinutes: u.outOfRangeWaitMinutes ?? 30,
    oorCooldownTriggerCount: u.oorCooldownTriggerCount ?? 3,
    oorCooldownHours:       u.oorCooldownHours       ?? 12,
    repeatDeployCooldownEnabled: u.repeatDeployCooldownEnabled ?? true,
    repeatDeployCooldownTriggerCount: u.repeatDeployCooldownTriggerCount ?? 3,
    repeatDeployCooldownHours: u.repeatDeployCooldownHours ?? 12,
    repeatDeployCooldownScope: u.repeatDeployCooldownScope ?? "token", // pool | token | both
    repeatDeployCooldownMinFeeEarnedPct: u.repeatDeployCooldownMinFeeEarnedPct ?? u.repeatDeployCooldownMinFeeYieldPct ?? 0,
    minVolumeToRebalance:  u.minVolumeToRebalance  ?? 1000,
    stopLossPct:           startupStopLossConfig.stopLossPct,
    takeProfitPct:         u.takeProfitPct         ?? u.takeProfitFeePct ?? 5,
    minFeePerTvl24h:       u.minFeePerTvl24h       ?? 7,
    minAgeBeforeYieldCheck: u.minAgeBeforeYieldCheck ?? 45, // minutes before low yield can trigger close
    minSolToOpen:          u.minSolToOpen          ?? 0.55,
    deployAmountSol:       u.deployAmountSol       ?? 0.5,
    gasReserve:            u.gasReserve            ?? 0.2,
    positionSizePct:       u.positionSizePct       ?? 0.35,
    // Trailing take-profit
    trailingTakeProfit:    u.trailingTakeProfit    ?? true,
    ...readTrailingActivation(u),
    trailingDropPct:       u.trailingDropPct       ?? 1.5,  // close when drops X% from peak
    trailingDropTiers:     normalizeTrailingTiers(u.trailingDropTiers) ?? legacyTrailingTiers(u),
    // v2.2.7 Stagnation exit — close flat positions that never armed trailing
    stagnationExitEnabled: startupStagnationConfig.stagnationExitEnabled,
    stagnationPeakPct:     startupStagnationConfig.stagnationPeakPct,  // rule applies while peak stayed below this
    stagnationMinAgeMinutes: startupStagnationConfig.stagnationMinAgeMinutes,
    stagnationMaxAgeMinutes: startupStagnationConfig.stagnationMaxAgeMinutes, // optional last-resort hard ceiling
    pnlSanityMaxDiffPct:   u.pnlSanityMaxDiffPct   ?? 5,    // max allowed diff between reported and derived pnl % before ignoring a tick
    // v2.2.8: suppress SL when price feed failed (priceMissing=true) producing fabricated pnl_pct <= -90%
    stopLossSuppressPriceFailure: u.stopLossSuppressPriceFailure ?? true,
    // SOL mode — positions, PnL, and balances reported in SOL instead of USD
    solMode:              u.solMode               ?? false,
  },

  // ─── v2.1.0 Continuing-deterioration guard ─────────────────────

  // ─── Smart-Wallet Refresh Pipeline ───────
  smartWalletRefresh: {
    enabled: u.smartWalletRefreshEnabled ?? true,
    cronHours: u.smartWalletRefreshCronHours ?? 6,
    maxPools: u.smartWalletRefreshMaxPools ?? 12,
    delayMs: u.smartWalletRefreshDelayMs ?? 2500,
    minKeep: u.smartWalletRefreshMinKeep ?? 20,
    maxKeep: u.smartWalletRefreshMaxKeep ?? 30,
  },


  // ─── Strategy Mapping ───────────────────
  strategy: {
    strategy:     u.strategy     ?? "bid_ask",
    minBinsBelow: strategyMinBinsBelow,
    maxBinsBelow: strategyMaxBinsBelow,
    autoBinsExtraBelowByStep: u.autoBinsExtraBelowByStep === undefined ? {} : u.autoBinsExtraBelowByStep,
    defaultBinsBelow: strategyDefaultBinsBelow,
    maxDownsideCoveragePct: configuredMaxDownsideCoveragePct,
  },

  // ─── Scheduling ─────────────────────────
  schedule: {
    walletCalendarIntervalMin: calendarIntervalMinutes(u.walletCalendarIntervalMin),
    managementIntervalMin:  u.managementIntervalMin  ?? 10,
    screeningIntervalMin:   u.screeningIntervalMin   ?? 30,
    screeningOffsetMin:     u.screeningOffsetMin     ?? 0,
    healthCheckIntervalMin: u.healthCheckIntervalMin ?? 60,
  },

  // ─── LLM Settings ──────────────────────
  llm: {
    temperature: u.temperature ?? 0.373,
    maxTokens:   u.maxTokens   ?? 4096,
    maxSteps:    u.maxSteps    ?? 20,
    managementModel: u.managementModel ?? process.env.LLM_MODEL ?? "MiMo-V2.5",
    screeningModel:  u.screeningModel  ?? process.env.LLM_MODEL ?? "MiMo-V2.5",
    generalModel:    u.generalModel    ?? process.env.LLM_MODEL ?? "MiMo-V2.5",
  },

  // ─── Darwinian Signal Weighting ───────
  darwin: {
    enabled:        u.darwinEnabled     ?? true,
    windowDays:     u.darwinWindowDays  ?? 60,
    recalcEvery:    u.darwinRecalcEvery ?? 5,    // recalc every N closes
    boostFactor:    u.darwinBoost       ?? 1.05,
    decayFactor:    u.darwinDecay       ?? 0.95,
    weightFloor:    u.darwinFloor       ?? 0.3,
    weightCeiling:  u.darwinCeiling     ?? 2.5,
    minSamples:     u.darwinMinSamples  ?? 10,
  },

  // ─── Common Token Mints ────────────────
  tokens: {
    SOL:  "So11111111111111111111111111111111111111112",
    USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  },

  // ─── HiveMind ─────────────────────────
  hiveMind: {
    url: nonEmptyString(u.hiveMindUrl, DEFAULT_HIVEMIND_URL),
    apiKey: nonEmptyString(process.env.HIVEMIND_API_KEY),
    agentId: u.agentId ?? null,
    pullMode: u.hiveMindPullMode ?? "auto",
  },

  api: {
    url: nonEmptyString(u.agentMeridianApiUrl, process.env.AGENT_MERIDIAN_API_URL, DEFAULT_AGENT_MERIDIAN_API_URL),
    publicApiKey: nonEmptyString(process.env.PUBLIC_API_KEY),
    lpAgentRelayEnabled: u.lpAgentRelayEnabled ?? false,
  },

  // ─── PnL fetcher / poller (public infra: RPC + Meteora deposits + Jupiter) ──
  // Live position value is computed ON-CHAIN via Meteora DLMM SDK on this RPC.
  // Defaults to RPC_URL (your Helius endpoint) so we don't hit a public node.
  // - source: "rpc" (preferred, on-chain) or "meteora" (legacy API-only path)
  // - pollIntervalSec: how often the lightweight PnL poller ticks (3s default)
  // - depositCacheTtlSec: base TTL for cached Meteora /pnl deposit history (60s)
  // - dynamicCacheTtlEnabled: when true, scale TTL down when bins move fast
  // - dynamicCacheTtlMinSec: floor TTL when volatility is high (15s)
  // - dynamicCacheTtlMoveThresholdPct: bin-move % that triggers shorter TTL
  // - depositsMissingFallbackEnabled: price-proxy PnL when deposits are empty
  // - depositsMissingFallbackMaxAgeMin: max position age for fallback (10m)
  // - depositsMissingFallbackFloorPct: floor for fallback PnL (0 = don't go below)
  // - positiveExitGraceTicks: grace ticks after cross-source divergence block
  // - positiveExitGraceMinDerivedPct: min derived PnL sustained across grace
  // - binSpikeFilterEnabled: suppress bin-driven PnL spikes from positive-exit
  // - binSpikeJumpThresholdPct: derived PnL jump in 1 tick that triggers filter
  // - binSpikeMinPriceChangePct: token price must change >= this to be real
  // - binSpikeConfirmTicks: consecutive ticks above threshold to confirm spike
  pnl: {
    rpcUrl: nonEmptyString(process.env.PNL_RPC_URL, process.env.RPC_URL),
    source: nonEmptyString(u.pnlSource, "rpc"),
    pollIntervalSec: Number(u.pnlPollIntervalSec ?? 3),
    confirmTicks: Number(u.pnlConfirmTicks ?? 2),
    depositCacheTtlSec: Number(u.pnlDepositCacheTtlSec ?? 60),
    dynamicCacheTtlEnabled: u.pnlDynamicCacheTtlEnabled ?? true,
    dynamicCacheTtlMinSec: Number(u.pnlDynamicCacheTtlMinSec ?? 15),
    dynamicCacheTtlMoveThresholdPct: Number(u.pnlDynamicCacheTtlMoveThresholdPct ?? 3),
    depositsMissingFallbackEnabled: u.pnlDepositsMissingFallbackEnabled ?? true,
    depositsMissingFallbackMaxAgeMin: Number(u.pnlDepositsMissingFallbackMaxAgeMin ?? 10),
    depositsMissingFallbackFloorPct: Number(u.pnlDepositsMissingFallbackFloorPct ?? 0),
    positiveExitGraceTicks: Number(u.pnlPositiveExitGraceTicks ?? 3),
    positiveExitGraceMinDerivedPct: Number(u.pnlPositiveExitGraceMinDerivedPct ?? 3),
    binSpikeFilterEnabled: u.pnlBinSpikeFilterEnabled ?? false,
    binSpikeJumpThresholdPct: Number(u.pnlBinSpikeJumpThresholdPct ?? 5),
    binSpikeMinPriceChangePct: Number(u.pnlBinSpikeMinPriceChangePct ?? 1),
    binSpikeConfirmTicks: Number(u.pnlBinSpikeConfirmTicks ?? 3),
    tpRequiresConfirmedPeak: u.pnlTpRequiresConfirmedPeak ?? true,
    tpSpikeGuardEnabled: u.pnlTpSpikeGuardEnabled ?? true,
    maxPnlJumpPerTickPct: Number(u.pnlMaxPnlJumpPerTickPct ?? 2),
    tpBlockOnSuspicious: u.pnlTpBlockOnSuspicious ?? true,
  },

  jupiter: {
    apiKey: process.env.JUPITER_API_KEY ?? "",
    referralAccount: process.env.JUPITER_REFERRAL_ACCOUNT ?? null,
    referralFeeBps: Number(
      process.env.JUPITER_REFERRAL_FEE_BPS ?? 50,
    ),
  },

  indicators: {
    enabled: indicatorUserConfig.enabled ?? false,
    entryPreset: indicatorUserConfig.entryPreset ?? "supertrend_break",
    exitPreset: indicatorUserConfig.exitPreset ?? "supertrend_break",
    rsiLength: indicatorUserConfig.rsiLength ?? 2,
    adaptiveBollingerEnabled: indicatorUserConfig.adaptiveBollingerEnabled ?? false,
    minIndicatorCandles: indicatorUserConfig.minIndicatorCandles ?? 16,
    bollingerPeriod: indicatorUserConfig.bollingerPeriod ?? 20,
    intervals: Array.isArray(indicatorUserConfig.intervals)
      ? indicatorUserConfig.intervals
      : ["5_MINUTE"],
    candles: indicatorUserConfig.candles ?? 298,
    rsiOversold: indicatorUserConfig.rsiOversold ?? 30,
    rsiOverbought: indicatorUserConfig.rsiOverbought ?? 80,
    requireAllIntervals: indicatorUserConfig.requireAllIntervals ?? false,
  },
};


if (!startupStopLossValidation.valid) {
  log_config_error(JSON.stringify({
    event_type: "STOP_LOSS_CONFIG_REJECTED",
    phase: "startup",
    errors: startupStopLossValidation.errors,
    effective_stop_loss_pct: config.management.stopLossPct,
  }));
}

/**
 * Compute the optimal deploy amount for a given wallet balance.
 * Scales position size with wallet growth (compounding).
 *
 * Formula: clamp(deployable × positionSizePct, floor=deployAmountSol, ceil=maxDeployAmount)
 *
 * Examples (defaults: gasReserve=0.2, positionSizePct=0.35, floor=0.5):
 *   0.8 SOL wallet → 0.6 SOL deploy  (floor)
 *   2.0 SOL wallet → 0.63 SOL deploy
 *   3.0 SOL wallet → 0.98 SOL deploy
 *   4.0 SOL wallet → 1.33 SOL deploy
 */
export function computeDeployAmount(walletSol) {
  const reserve  = config.management.gasReserve      ?? 0.2;
  const pct      = config.management.positionSizePct ?? 0.35;
  const floor    = config.management.deployAmountSol;
  const ceil     = config.risk.fallbackMaxDeployAmount;
  const deployable = Math.max(0, walletSol - reserve);
  const dynamic    = deployable * pct;
  const result     = Math.min(ceil, Math.max(floor, dynamic));
  return Math.floor(result * 100) / 100;
}

/** Reload position-management settings that may be edited while the agent runs. */
export function reloadManagementConfig() {
  const previousStopLossPct = config.management.stopLossPct;
  try {
    const fresh = readJsonIfExists(USER_CONFIG_PATH);
    const r = config.risk;
    Object.assign(config.screening, readEntryPolicy(fresh));
    config.volumeShadowRetry = fresh.volumeShadowRetry;
    r.activePositionTierSizingEnabled = fresh.activePositionTierSizingEnabled ?? false;
    r.maxPositions = fresh.maxPositions ?? 4;
    if (fresh.maxDeployAmount !== undefined) r.maxDeployAmount = fresh.maxDeployAmount;
    const m = config.management;
    Object.assign(m, recoveryGuardConfig(fresh));
    m.adaptiveClosePriorityFee = closePriorityConfig(fresh.adaptiveClosePriorityFee, m.adaptiveClosePriorityFee);
    const stopLossValidation = validateStopLossConfig(fresh);
    const activation = readTrailingActivation(fresh, m);
    const stagnationValidation = validateStagnationConfig({
      stagnationExitEnabled: fresh.stagnationExitEnabled ?? false,
      stagnationPeakPct: fresh.stagnationPeakPct ?? 1.5,
      stagnationMinAgeMinutes: fresh.stagnationMinAgeMinutes ?? 120,
      stagnationMaxAgeMinutes: fresh.stagnationMaxAgeMinutes ?? null,
      trailingTriggerPct: activation.trailingTriggerPct,
    });
    const values = {
      minClaimAmount: fresh.minClaimAmount,
      autoSwapAfterClaim: fresh.autoSwapAfterClaim,
      autoSwapRetryAttempts: fresh.autoSwapRetryAttempts,
      autoSwapRetryDelayMs: fresh.autoSwapRetryDelayMs,
      outOfRangeBinsToClose: fresh.outOfRangeBinsToClose,
      outOfRangeWaitMinutes: fresh.outOfRangeWaitMinutes,
      oorCooldownTriggerCount: fresh.oorCooldownTriggerCount,
      oorCooldownHours: fresh.oorCooldownHours,
      repeatDeployCooldownEnabled: fresh.repeatDeployCooldownEnabled,
      repeatDeployCooldownTriggerCount: fresh.repeatDeployCooldownTriggerCount,
      repeatDeployCooldownHours: fresh.repeatDeployCooldownHours,
      repeatDeployCooldownScope: fresh.repeatDeployCooldownScope,
      repeatDeployCooldownMinFeeEarnedPct: fresh.repeatDeployCooldownMinFeeEarnedPct ?? fresh.repeatDeployCooldownMinFeeYieldPct,
      minVolumeToRebalance: fresh.minVolumeToRebalance,
      takeProfitPct: fresh.takeProfitPct ?? fresh.takeProfitFeePct,
      minFeePerTvl24h: fresh.minFeePerTvl24h,
      minAgeBeforeYieldCheck: fresh.minAgeBeforeYieldCheck,
      minSolToOpen: fresh.minSolToOpen,
      deployAmountSol: fresh.deployAmountSol,
      gasReserve: fresh.gasReserve,
      positionSizePct: fresh.positionSizePct,
      trailingTakeProfit: fresh.trailingTakeProfit,
      ...activation,
      trailingDropPct: fresh.trailingDropPct,
      trailingDropTiers: fresh.trailingDropTiers === undefined ? undefined
        : normalizeTrailingTiers(fresh.trailingDropTiers) ?? m.trailingDropTiers,
      pnlSanityMaxDiffPct: fresh.pnlSanityMaxDiffPct,
      stopLossSuppressPriceFailure: fresh.stopLossSuppressPriceFailure,
      solMode: fresh.solMode,
    };
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) m[key] = value;
    }
    if (stagnationValidation.valid) {
      m.stagnationExitEnabled = stagnationValidation.config.stagnationExitEnabled;
      m.stagnationPeakPct = stagnationValidation.config.stagnationPeakPct;
      m.stagnationMinAgeMinutes = stagnationValidation.config.stagnationMinAgeMinutes;
      m.stagnationMaxAgeMinutes = stagnationValidation.config.stagnationMaxAgeMinutes;
    } else if (m.stagnationExitEnabled === true) {
      m.stagnationExitEnabled = false;
      log_config_error(`stagnation exit disabled by invalid reload: ${stagnationValidation.errors.join("; ")}`);
    }
    if (!stopLossValidation.valid) {
      return {
        accepted: false,
        changed: false,
        stopLossPct: previousStopLossPct,
        errors: stopLossValidation.errors,
        config: m,
      };
    }
    m.stopLossPct = stopLossValidation.config.stopLossPct;
    return {
      accepted: true,
      changed: m.stopLossPct !== previousStopLossPct,
      stopLossPct: m.stopLossPct,
      errors: [],
      config: m,
    };
  } catch (error) {
    return {
      accepted: false,
      changed: false,
      stopLossPct: previousStopLossPct,
      errors: [error?.message || String(error)],
      config: config.management,
    };
  }
}

/**
 * Reload user-config.json and apply updated screening thresholds to the
 * in-memory config object. Called after threshold evolution so the next
 * agent cycle uses the evolved values without a restart.
 */
export function reloadScreeningThresholds() {
  try {
    const fresh = readJsonIfExists(USER_CONFIG_PATH);
    const s = config.screening;
    if (fresh.screeningSource != null) s.source = fresh.screeningSource;
    if (fresh.minFeeActiveTvlRatio != null) s.minFeeActiveTvlRatio = fresh.minFeeActiveTvlRatio;
    if (Number.isFinite(fresh.minPoolVolume) && fresh.minPoolVolume >= 0) s.minPoolVolume = fresh.minPoolVolume;
    if (Number.isFinite(fresh.stopLossCooldownMinutes) && fresh.stopLossCooldownMinutes >= 0) s.stopLossCooldownMinutes = fresh.stopLossCooldownMinutes;
    Object.assign(s, readEntryPolicy(fresh));
    config.volumeShadowRetry = fresh.volumeShadowRetry;
    if (fresh.maxFeeActiveTvlRatio !== undefined) s.maxFeeActiveTvlRatio = fresh.maxFeeActiveTvlRatio;
    if (fresh.minTokenFeesSol  != null) s.minTokenFeesSol  = fresh.minTokenFeesSol;
    if (fresh.maxTop10Pct      != null) s.maxTop10Pct      = fresh.maxTop10Pct;
    if (fresh.excludeHighSupplyConcentration !== undefined) s.excludeHighSupplyConcentration = fresh.excludeHighSupplyConcentration;
    if (fresh.minOrganic     != null) s.minOrganic     = fresh.minOrganic;
    if (fresh.minQuoteOrganic != null) s.minQuoteOrganic = fresh.minQuoteOrganic;
    if (fresh.minHolders     != null) s.minHolders     = fresh.minHolders;
    if (fresh.minMcap        != null) s.minMcap        = fresh.minMcap;
    if (fresh.maxMcap        != null) s.maxMcap        = fresh.maxMcap;
    if (fresh.minTvl         != null) s.minTvl         = fresh.minTvl;
    if (fresh.maxTvl         !== undefined) s.maxTvl   = fresh.maxTvl;
    if (fresh.minVolume      != null) s.minVolume      = fresh.minVolume;
    if (fresh.minBinStep     != null) s.minBinStep     = fresh.minBinStep;
    if (fresh.maxBinStep     != null) s.maxBinStep     = fresh.maxBinStep;
    if (fresh.maxVolatility  != null) s.maxVolatility  = fresh.maxVolatility;
    if (fresh.minVolatility  !== undefined) s.minVolatility = fresh.minVolatility;
    if (fresh.timeframe         != null) s.timeframe         = fresh.timeframe;
    if (fresh.category          != null) s.category          = fresh.category;
    if (fresh.minTokenAgeHours  !== undefined) s.minTokenAgeHours = fresh.minTokenAgeHours;
    if (fresh.maxTokenAgeHours  !== undefined) s.maxTokenAgeHours = fresh.maxTokenAgeHours;
    if (fresh.athFilterPct      !== undefined) s.athFilterPct     = fresh.athFilterPct;
    if (fresh.requireOkxRiskCheck !== undefined) s.requireOkxRiskCheck = fresh.requireOkxRiskCheck;
    if (fresh.blockOkxRugpull !== undefined) s.blockOkxRugpull = fresh.blockOkxRugpull;
    if (fresh.loneCandidateMinDegen != null) s.loneCandidateMinDegen = Number(fresh.loneCandidateMinDegen);
    if (fresh.maxBundlePct      != null) s.maxBundlePct     = fresh.maxBundlePct;
    if (fresh.avoidPvpSymbols   !== undefined) s.avoidPvpSymbols = fresh.avoidPvpSymbols;
    if (fresh.blockPvpSymbols   !== undefined) s.blockPvpSymbols = fresh.blockPvpSymbols;
    if (fresh.maxBotHoldersPct  != null) s.maxBotHoldersPct = fresh.maxBotHoldersPct;
    if (fresh.allowedLaunchpads !== undefined) s.allowedLaunchpads = fresh.allowedLaunchpads;
    if (fresh.blockedLaunchpads !== undefined) s.blockedLaunchpads = fresh.blockedLaunchpads;
    const minBinsBelow = numericConfig(fresh.minBinsBelow) ?? config.strategy.minBinsBelow;
    config.strategy.autoBinsExtraBelowByStep = fresh.autoBinsExtraBelowByStep === undefined ? {} : fresh.autoBinsExtraBelowByStep;
    const maxBinsBelow = numericConfig(fresh.maxBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.maxBinsBelow;
    const defaultBinsBelow = numericConfig(fresh.defaultBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.defaultBinsBelow ?? maxBinsBelow;
    config.strategy.minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(minBinsBelow));
    config.strategy.maxBinsBelow = Math.max(config.strategy.minBinsBelow, Math.round(maxBinsBelow));
    config.strategy.defaultBinsBelow = Math.max(
      config.strategy.minBinsBelow,
      Math.min(config.strategy.maxBinsBelow, Math.round(defaultBinsBelow)),
    );
    if (fresh.maxDownsideCoveragePct !== undefined) {
      config.strategy.maxDownsideCoveragePct = fresh.maxDownsideCoveragePct == null
        ? null
        : numericConfig(fresh.maxDownsideCoveragePct);
    }
  } catch { /* ignore */ }
  try {
    const freshGmgn = readJsonIfExists(GMGN_CONFIG_PATH);
    const g = config.gmgn;
    for (const [key, value] of Object.entries(freshGmgn)) {
      if (key in g && key !== "apiKey") g[key] = value;
    }
    if (freshGmgn.apiKey) g.apiKey = freshGmgn.apiKey;
  } catch { /* ignore */ }
  try {
    const fresh = readJsonIfExists(USER_CONFIG_PATH);
    const p = config.pnl;
    p.rpcUrl = nonEmptyString(process.env.PNL_RPC_URL, process.env.RPC_URL);
    if (fresh.pnlSource != null) p.source = String(fresh.pnlSource);
    if (fresh.pnlPollIntervalSec != null) p.pollIntervalSec = Number(fresh.pnlPollIntervalSec);
    if (fresh.pnlConfirmTicks != null) p.confirmTicks = Number(fresh.pnlConfirmTicks);
    if (fresh.pnlDepositCacheTtlSec != null) p.depositCacheTtlSec = Number(fresh.pnlDepositCacheTtlSec);
    if (fresh.pnlDynamicCacheTtlEnabled !== undefined) p.dynamicCacheTtlEnabled = !!fresh.pnlDynamicCacheTtlEnabled;
    if (fresh.pnlDynamicCacheTtlMinSec != null) p.dynamicCacheTtlMinSec = Number(fresh.pnlDynamicCacheTtlMinSec);
    if (fresh.pnlDynamicCacheTtlMoveThresholdPct != null) p.dynamicCacheTtlMoveThresholdPct = Number(fresh.pnlDynamicCacheTtlMoveThresholdPct);
    if (fresh.pnlDepositsMissingFallbackEnabled !== undefined) p.depositsMissingFallbackEnabled = !!fresh.pnlDepositsMissingFallbackEnabled;
    if (fresh.pnlDepositsMissingFallbackMaxAgeMin != null) p.depositsMissingFallbackMaxAgeMin = Number(fresh.pnlDepositsMissingFallbackMaxAgeMin);
    if (fresh.pnlDepositsMissingFallbackFloorPct != null) p.depositsMissingFallbackFloorPct = Number(fresh.pnlDepositsMissingFallbackFloorPct);
    if (fresh.pnlPositiveExitGraceTicks != null) p.positiveExitGraceTicks = Number(fresh.pnlPositiveExitGraceTicks);
    if (fresh.pnlPositiveExitGraceMinDerivedPct != null) p.positiveExitGraceMinDerivedPct = Number(fresh.pnlPositiveExitGraceMinDerivedPct);
    if (fresh.pnlBinSpikeFilterEnabled !== undefined) p.binSpikeFilterEnabled = !!fresh.pnlBinSpikeFilterEnabled;
    if (fresh.pnlBinSpikeJumpThresholdPct != null) p.binSpikeJumpThresholdPct = Number(fresh.pnlBinSpikeJumpThresholdPct);
    if (fresh.pnlBinSpikeMinPriceChangePct != null) p.binSpikeMinPriceChangePct = Number(fresh.pnlBinSpikeMinPriceChangePct);
    if (fresh.pnlBinSpikeConfirmTicks != null) p.binSpikeConfirmTicks = Number(fresh.pnlBinSpikeConfirmTicks);
    if (fresh.pnlTpRequiresConfirmedPeak !== undefined) p.tpRequiresConfirmedPeak = !!fresh.pnlTpRequiresConfirmedPeak;
    if (fresh.pnlTpSpikeGuardEnabled !== undefined) p.tpSpikeGuardEnabled = !!fresh.pnlTpSpikeGuardEnabled;
    if (fresh.pnlMaxPnlJumpPerTickPct != null) p.maxPnlJumpPerTickPct = Number(fresh.pnlMaxPnlJumpPerTickPct);
    if (fresh.pnlTpBlockOnSuspicious !== undefined) p.tpBlockOnSuspicious = !!fresh.pnlTpBlockOnSuspicious;
    const m = config.management;
    if (fresh.autoSwapRetryAttempts != null) m.autoSwapRetryAttempts = Number(fresh.autoSwapRetryAttempts);
    if (fresh.autoSwapRetryDelayMs != null) m.autoSwapRetryDelayMs = Number(fresh.autoSwapRetryDelayMs);
    if (fresh.gmgnFeeSource != null) config.gmgn.feeSource = String(fresh.gmgnFeeSource);
  } catch { /* ignore */ }
}

/**
 * v2.1.0: Validate and hot-reload continuing-deterioration guard config.
 * One invalid field rejects the entire new guard config and preserves the last
 * valid in-memory values. On startup with no valid guard config, mode is "off".
 */
