import { config } from "../config.js";
import { tokenEntryBlock } from '../token-entry-risk.js';
import { ceilOrganicScore } from "../organic-score.js";
import { feePriority, poolEntryBlock, poolGuardsEnabled, poolEntryMetrics } from "../pool-entry-policy.js";
import { isBlacklisted } from "../token-blacklist.js";
import { isDevBlocked, getBlockedDevs } from "../dev-blocklist.js";
import { log } from "../logger.js";
import { load as loadPoolMemory } from "../pool-memory.js";
import { confirmIndicatorPreset } from "./chart-indicators.js";
import { assertGmgnAvailable, discoverGmgnPools, gmgnFetch } from "./gmgn.js";
import { checkVolumeEntry } from '../volume-shadow.js';
import { checkGuards, screenYoungEntry, createScreenExposureReader } from '../guard-evidence.js';

const DATAPI_JUP = "https://datapi.jup.ag/v1";

const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
const MIN_VOLATILITY_TIMEFRAME = "30m";
const FALLBACK_VOLATILITY_TIMEFRAME = "30m";
const TIMEFRAME_MINUTES = {
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
  "12h": 720,
  "24h": 1440,
};
const PVP_SHORTLIST_LIMIT = 2;
const PVP_RIVAL_LIMIT = 2;
const PVP_MIN_ACTIVE_TVL = 5_000;
const PVP_MIN_HOLDERS = 500;
const PVP_MIN_GLOBAL_FEES_SOL = 30;
export const DEGEN_REFERENCE_MINUTES = 30;

function formatCooldownRemaining(ms) {
  const remainingMs = Number(ms);
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "~0m";
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  if (totalMinutes < 60) return `~${totalMinutes}m`;
  const hours = totalMinutes / 60;
  return `~${Number(hours.toFixed(hours >= 10 ? 0 : 1))}h`;
}

function normalizeSymbol(symbol) {
  return String(symbol || "").trim().toUpperCase();
}

function scoreCandidate(pool) {
  if (Number.isFinite(Number(pool.gmgn_score))) {
    return Number(pool.gmgn_score) + Number(pool.fee_active_tvl_ratio || 0) * 500;
  }
  const feeTvl = Number(pool.fee_active_tvl_ratio || 0);
  const organic = Number(pool.organic_score || 0);
  const volume = Number(pool.volume_window || 0);
  const holders = Number(pool.holders || 0);
  return feeTvl * 1000 + organic * 10 + volume / 100 + holders / 100;
}

function compareCandidates(a, b) {
  return feePriority(b.fee_active_tvl_ratio, config.screening) - feePriority(a.fee_active_tvl_ratio, config.screening)
    || scoreCandidate(b) - scoreCandidate(a);
}

export function degenScore(pool, targets = {}) {
  const tfMinutes = TIMEFRAME_MINUTES[String(pool?.timeframe || config.screening?.timeframe || "5m").trim()] || 5;
  const tfScale = DEGEN_REFERENCE_MINUTES / tfMinutes;
  const activeTvl = Math.max(0, numeric(pool?.active_tvl) ?? numeric(pool?.tvl) ?? 0);
  const volumeWindow = Math.max(0, numeric(pool?.volume_window) ?? numeric(pool?.volume) ?? 0);
  const feeRatio = Math.max(0, numeric(pool?.fee_active_tvl_ratio) ?? 0);
  const lpCount = Math.max(0, (numeric(pool?.unique_lps) ?? 0) + (numeric(pool?.positions_created) ?? numeric(pool?.active_positions) ?? 0));
  const tradingRatio = activeTvl > 0 ? (volumeWindow / activeTvl) * tfScale : 0;
  const normalizedFeeRatio = feeRatio * tfScale;
  const lpActivity = lpCount * tfScale;
  const targetVolRatio = Math.max(0.0001, Number(targets.targetVolRatio ?? 20));
  const targetLpCount = Math.max(0.0001, Number(targets.targetLpCount ?? 40));
  const targetFeeRatio = Math.max(0.0001, Number(targets.targetFeeRatio ?? 0.2));
  const targetLiquidity = Math.max(0.0001, Number(targets.targetLiquidity ?? 20000));
  const tradingScore = Math.min(1, tradingRatio / targetVolRatio);
  const lpScore = Math.min(1, lpActivity / targetLpCount);
  const feeScore = Math.min(1, normalizedFeeRatio / targetFeeRatio);
  const liquidityScore = Math.min(1, activeTvl / targetLiquidity);
  const geometricMean = Math.pow(Math.max(0, tradingScore) * Math.max(0, lpScore) * Math.max(0, feeScore) * Math.max(0, liquidityScore), 1 / 4);
  return Math.max(0, Math.min(100, Math.round(geometricMean * 100)));
}


function numeric(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isUsableVolatility(value) {
  const n = numeric(value);
  return n != null && n > 0;
}

function includesCaseInsensitive(values, value) {
  if (!Array.isArray(values) || values.length === 0 || !value) return false;
  const needle = String(value).toLowerCase();
  return values.some((entry) => String(entry).toLowerCase() === needle);
}

function normalizeCooldownReason(reason, details = null) {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text) return text;

  switch (details?.classification) {
    case "LOW_YIELD":
      return "Low yield cooldown active.";
    case "OOR":
      return "Out of range cooldown active.";
    default:
      return "Cooldown active.";
  }
}

function normalizeCooldownExpiry(cooldownUntil) {
  const iso = typeof cooldownUntil === "string" ? cooldownUntil.trim() : "";
  return iso || "unknown expiry";
}

export function getActivePoolCooldownRecord(poolAddress, db = loadPoolMemory()) {
  if (!poolAddress) return null;
  const entry = db?.[poolAddress];
  if (!entry?.cooldown_until) return null;

  const expiresAt = new Date(entry.cooldown_until).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;

  return {
    cooldown_until: entry.cooldown_until,
    cooldown_reason: entry.cooldown_reason || null,
    cooldown_reason_details: entry.cooldown_reason_details || null,
    expiresAt,
  };
}

export function getActiveBaseMintCooldownRecord(baseMint, db = loadPoolMemory()) {
  if (!baseMint) return null;

  const now = Date.now();
  let latestRecord = null;

  for (const entry of Object.values(db)) {
    if (entry?.base_mint !== baseMint || !entry?.base_mint_cooldown_until) continue;
    const expiresAt = new Date(entry.base_mint_cooldown_until).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;

    if (!latestRecord || expiresAt > latestRecord.expiresAt) {
      latestRecord = {
        cooldown_until: entry.base_mint_cooldown_until,
        cooldown_reason: entry.base_mint_cooldown_reason || null,
        cooldown_reason_details: entry.base_mint_cooldown_reason_details || null,
        expiresAt,
      };
    }
  }

  return latestRecord;
}

export function formatScreeningCooldownReason({ poolCooldown = null, tokenCooldown = null } = {}) {
  if (!poolCooldown && !tokenCooldown) return null;

  const poolReason = poolCooldown
    ? normalizeCooldownReason(poolCooldown.cooldown_reason, poolCooldown.cooldown_reason_details)
    : null;
  const tokenReason = tokenCooldown
    ? normalizeCooldownReason(tokenCooldown.cooldown_reason, tokenCooldown.cooldown_reason_details)
    : null;
  const poolExpiry = poolCooldown ? normalizeCooldownExpiry(poolCooldown.cooldown_until) : null;
  const tokenExpiry = tokenCooldown ? normalizeCooldownExpiry(tokenCooldown.cooldown_until) : null;

  if (poolCooldown && tokenCooldown) {
    if (poolReason === tokenReason) {
      if (poolExpiry === tokenExpiry) {
        return `pool + token blocked until ${poolExpiry}: ${poolReason}`;
      }
      return `pool blocked until ${poolExpiry}: ${poolReason}; token blocked until ${tokenExpiry}: ${tokenReason}`;
    }
    return `pool blocked until ${poolExpiry}: ${poolReason}; token blocked until ${tokenExpiry}: ${tokenReason}`;
  }

  if (poolCooldown) {
    return `pool blocked until ${poolExpiry}: ${poolReason}`;
  }

  return `token blocked until ${tokenExpiry}: ${tokenReason}`;
}

function getVolatilityTimeframe(sourceTimeframe) {
  const source = String(sourceTimeframe || "").trim();
  const sourceMinutes = TIMEFRAME_MINUTES[source];
  const minMinutes = TIMEFRAME_MINUTES[MIN_VOLATILITY_TIMEFRAME];
  return sourceMinutes != null && sourceMinutes >= minMinutes ? source : MIN_VOLATILITY_TIMEFRAME;
}

function getRawPoolScreeningRejectReason(pool, s) {
  const base = pool?.token_x || {};
  const quote = pool?.token_y || {};
  const binStep = numeric(pool?.dlmm_params?.bin_step);
  const tvl = numeric(pool?.tvl ?? pool?.active_tvl);
  const feeActiveTvlRatio = numeric(pool?.fee_active_tvl_ratio);
  const volatility = numeric(pool?.volatility);
  const volume = numeric(pool?.volume);
  const holders = numeric(pool?.base_token_holders);
  const mcap = numeric(base?.market_cap);
  const baseOrganic = ceilOrganicScore(base?.organic_score);
  const quoteOrganic = numeric(quote?.organic_score);
  const launchpad = base?.launchpad || pool?.base_token_launchpad || null;
  // Detect ms vs seconds: timestamps > 1e12 are in milliseconds
  const rawCreatedAt = numeric(base?.created_at);
  const createdAt = rawCreatedAt != null
    ? (rawCreatedAt > 1e12 ? rawCreatedAt : rawCreatedAt * 1000)
    : null;

  if (s.excludeHighSupplyConcentration && pool?.base_token_has_high_supply_concentration === true) {
    return "base token has high supply concentration";
  }
  if (pool?.base_token_has_critical_warnings === true) return "base token has critical warnings";
  if (pool?.quote_token_has_critical_warnings === true) return "quote token has critical warnings";
  if (pool?.base_token_has_high_single_ownership === true) return "base token has high single ownership";
  if (pool?.pool_type && pool.pool_type !== "dlmm") return `pool_type ${pool.pool_type} is not dlmm`;

  if (mcap == null || mcap < s.minMcap) return `mcap ${mcap ?? "unknown"} below minMcap ${s.minMcap}`;
  if (mcap > s.maxMcap) return `mcap ${mcap} above maxMcap ${s.maxMcap}`;
  if (holders == null || holders < s.minHolders) return `holders ${holders ?? "unknown"} below minHolders ${s.minHolders}`;
  if (volume == null || volume < s.minVolume) return `volume ${volume ?? "unknown"} below minVolume ${s.minVolume}`;
  if (tvl == null || tvl < s.minTvl) return `TVL ${tvl ?? "unknown"} below minTvl ${s.minTvl}`;
  if (s.maxTvl != null && tvl > s.maxTvl) return `TVL ${tvl} above maxTvl ${s.maxTvl}`;
  if (binStep == null || binStep < s.minBinStep) return `bin_step ${binStep ?? "unknown"} below minBinStep ${s.minBinStep}`;
  if (binStep > s.maxBinStep) return `bin_step ${binStep} above maxBinStep ${s.maxBinStep}`;
  if (!isUsableVolatility(volatility)) return `volatility ${volatility ?? "unknown"} unusable`;
  if (s.minVolatility != null && Number(s.minVolatility) > 0 && volatility < Number(s.minVolatility)) {
    return `volatility ${volatility.toFixed(2)} below minVolatility ${s.minVolatility} (dead pool)`;
  }
  if (feeActiveTvlRatio == null || feeActiveTvlRatio < s.minFeeActiveTvlRatio) {
    return `fee/active-TVL ${feeActiveTvlRatio ?? "unknown"} below minFeeActiveTvlRatio ${s.minFeeActiveTvlRatio}`;
  }
  if (s.maxFeeActiveTvlRatio != null && Number(s.maxFeeActiveTvlRatio) > 0 && feeActiveTvlRatio > Number(s.maxFeeActiveTvlRatio)) {
    return `fee/active-TVL ${feeActiveTvlRatio} above maxFeeActiveTvlRatio ${s.maxFeeActiveTvlRatio} (over-pumped)`;
  }
  if (baseOrganic == null || baseOrganic < s.minOrganic) {
    return `base organic ${baseOrganic ?? "unknown"} below minOrganic ${s.minOrganic}`;
  }
  if (quoteOrganic == null || quoteOrganic < s.minQuoteOrganic) {
    return `quote organic ${quoteOrganic ?? "unknown"} below minQuoteOrganic ${s.minQuoteOrganic}`;
  }
  const launchpadRejectReason = getLaunchpadRejectReason(launchpad, s, { enforceAllowList: false });
  if (launchpadRejectReason) return launchpadRejectReason;
  if (s.minTokenAgeHours != null) {
    const maxCreatedAt = Date.now() - s.minTokenAgeHours * 3_600_000;
    if (createdAt == null || createdAt > maxCreatedAt) return `token age below minTokenAgeHours ${s.minTokenAgeHours}`;
  }
  if (s.maxTokenAgeHours != null) {
    const minCreatedAt = Date.now() - s.maxTokenAgeHours * 3_600_000;
    if (createdAt == null || createdAt < minCreatedAt) return `token age above maxTokenAgeHours ${s.maxTokenAgeHours}`;
  }
  return null;
}

async function fetchPoolDiscoveryPage({ page_size, filters, timeframe, category }) {
  const url = `${POOL_DISCOVERY_BASE}/pools?` +
    `page_size=${page_size}` +
    `&filter_by=${encodeURIComponent(filters)}` +
    `&timeframe=${timeframe}` +
    `&category=${category}`;

  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`Pool Discovery API error: ${res.status} ${res.statusText}`);
  }

  return res.json();
}

async function fetchPoolDiscoveryDetail({ poolAddress, timeframe }) {
  const url = `${POOL_DISCOVERY_BASE}/pools?` +
    `page_size=1` +
    `&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}` +
    `&timeframe=${timeframe}`;

  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`Pool detail API error: ${res.status} ${res.statusText}`);
  }

  const data = await res.json();
  return (data.data || [])[0] ?? null;
}

async function applyVolatilityTimeframe(rawPools, sourceTimeframe) {
  if (!Array.isArray(rawPools) || rawPools.length === 0) return rawPools;

  const fallbackTimeframe = FALLBACK_VOLATILITY_TIMEFRAME;
  const needsFallback = sourceTimeframe !== fallbackTimeframe;

  for (const pool of rawPools) {
    if (pool) pool.volatility_timeframe = sourceTimeframe;
  }

  if (needsFallback) {
    const poolsNeedingFallback = rawPools.filter((pool) => {
      const vol = numeric(pool?.volatility);
      return vol == null || vol <= 0;
    });

    if (poolsNeedingFallback.length > 0) {
      log("screening", `Volatility fallback: ${poolsNeedingFallback.length} pool(s) have no ${sourceTimeframe} data, trying ${fallbackTimeframe}`);
      const uniqueAddresses = [...new Set(poolsNeedingFallback.map((p) => p?.pool_address).filter(Boolean))];
      const fallbackResults = await Promise.allSettled(
        uniqueAddresses.map((poolAddress) =>
          fetchPoolDiscoveryDetail({ poolAddress, timeframe: fallbackTimeframe })
            .then((pool) => ({ poolAddress, volatility: numeric(pool?.volatility) }))
        )
      );

      const fallbackByPool = new Map();
      for (const result of fallbackResults) {
        if (result.status !== "fulfilled") continue;
        if (result.value.volatility == null) continue;
        fallbackByPool.set(result.value.poolAddress, result.value.volatility);
      }

      for (const pool of poolsNeedingFallback) {
        if (!pool?.pool_address || !fallbackByPool.has(pool.pool_address)) continue;
        pool.volatility = fallbackByPool.get(pool.pool_address);
        pool.volatility_timeframe = fallbackTimeframe;
        log("screening", `Volatility fallback applied: ${pool.name || pool.pool_address} → ${fallbackTimeframe}=${pool.volatility}`);
      }
    }
  }

  return rawPools;
}

async function searchAssetsBySymbol(symbol, signal) {
  const res = await fetch(`${DATAPI_JUP}/assets/search?query=${encodeURIComponent(symbol)}`, { signal });
  if (!res.ok) throw new Error(`assets/search ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data : [data];
}

async function findRivalPool(mint, signal) {
  const url = `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(mint)}&sort_by=${encodeURIComponent("tvl:desc")}&filter_by=${encodeURIComponent(`tvl>${PVP_MIN_ACTIVE_TVL}`)}`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`rival pool search ${res.status}`);
  const data = await res.json();
  const pools = Array.isArray(data?.data) ? data.data : [];
  return pools.find((pool) => pool?.token_x?.address === mint || pool?.token_y?.address === mint) || null;
}

async function enrichPvpRisk(pools, signal) {
  const shortlist = [...pools]
    .sort(compareCandidates)
    .slice(0, PVP_SHORTLIST_LIMIT);

  if (shortlist.length === 0) return;

  const symbolCache = new Map();

  const results = await Promise.allSettled(shortlist.map(async (pool) => {
    if (signal?.aborted) throw signal.reason;
    const symbol = normalizeSymbol(pool.base?.symbol);
    const ownMint = pool.base?.mint;
    if (!symbol || !ownMint) return;

    let assets = symbolCache.get(symbol);
    if (!assets) {
      assets = await searchAssetsBySymbol(symbol, signal).catch(error => {
        if (signal?.aborted) throw error;
        return [];
      });
      symbolCache.set(symbol, assets);
    }

    const rivalAssets = assets
      .filter((asset) => normalizeSymbol(asset?.symbol) === symbol && asset?.id && asset.id !== ownMint)
      .sort((a, b) => Number(b?.liquidity || 0) - Number(a?.liquidity || 0))
      .slice(0, PVP_RIVAL_LIMIT);

    for (const rival of rivalAssets) {
      if (signal?.aborted) throw signal.reason;
      const rivalHolders = Number(rival?.holderCount || 0);
      const rivalFees = Number(rival?.fees || 0);
      if (rivalHolders < PVP_MIN_HOLDERS || rivalFees < PVP_MIN_GLOBAL_FEES_SOL) continue;

      const rivalPool = await findRivalPool(rival.id, signal).catch(error => {
        if (signal?.aborted) throw error;
        return null;
      });
      if (!rivalPool) continue;

      pool.is_pvp = true;
      pool.pvp_risk = "high";
      pool.pvp_symbol = pool.base?.symbol || symbol;
      pool.pvp_rival_name = rival?.name || pool.pvp_symbol;
      pool.pvp_rival_mint = rival.id;
      pool.pvp_rival_pool = rivalPool.address;
      pool.pvp_rival_tvl = round(Number(rivalPool.tvl || 0));
      pool.pvp_rival_holders = rivalHolders;
      pool.pvp_rival_fees = Number(rivalFees.toFixed(2));
      log("screening", `PVP guard: ${pool.name} has active rival ${pool.pvp_rival_name} (${rival.id.slice(0, 8)})`);
      break;
    }
  }));
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}



/**
 * Fetch pools from the Meteora Pool Discovery API.
 * Returns condensed data optimized for LLM consumption (saves tokens).
 */
export async function discoverPools({
  page_size = 50,
} = {}) {
  const s = config.screening;
  const timeframe = poolGuardsEnabled(s) ? "30m" : s.timeframe;
  const filters = [
    "base_token_has_critical_warnings=false",
    "quote_token_has_critical_warnings=false",
    s.excludeHighSupplyConcentration ? "base_token_has_high_supply_concentration=false" : null,
    "base_token_has_high_single_ownership=false",
    "pool_type=dlmm",
    `base_token_market_cap>=${s.minMcap}`,
    `base_token_market_cap<=${s.maxMcap}`,
    `base_token_holders>=${s.minHolders}`,
    `volume>=${s.minVolume}`,
    `tvl>=${s.minTvl}`,
    s.maxTvl != null ? `tvl<=${s.maxTvl}` : null,
    `dlmm_bin_step>=${s.minBinStep}`,
    `dlmm_bin_step<=${s.maxBinStep}`,
    `fee_active_tvl_ratio>=${s.minFeeActiveTvlRatio}`,
    `base_token_organic_score>${Math.ceil(s.minOrganic) - 1}`,
    `quote_token_organic_score>=${s.minQuoteOrganic}`,
    s.minTokenAgeHours != null ? `base_token_created_at<=${Date.now() - s.minTokenAgeHours * 3_600_000}` : null,
    s.maxTokenAgeHours != null ? `base_token_created_at>=${Date.now() - s.maxTokenAgeHours * 3_600_000}` : null,
    Array.isArray(s.allowedLaunchpads) && s.allowedLaunchpads.length > 0
      ? `base_token_launchpad=[${s.allowedLaunchpads.join(",")}]`
      : null,
  ].filter(Boolean).join("&&");

  const data = await fetchPoolDiscoveryPage({
    page_size,
    filters,
    timeframe,
    category: s.category,
  });

  let rawPools = Array.isArray(data.data) ? data.data : [];

  rawPools = await applyVolatilityTimeframe(rawPools, timeframe);

  const filteredExamples = [];
  const thresholdedRawPools = rawPools.filter((pool) => {
    const reason = getRawPoolScreeningRejectReason(pool, s);
    if (!reason) return true;
    filteredExamples.push({ name: pool.name || pool.pool_address || "unknown pool", reason });
    return false;
  });

  const condensed = thresholdedRawPools.map((pool) => condensePool(pool, timeframe));

  // Hard-filter blacklisted tokens and blocked deployers (what pool discovery already gave us)
  let pools = condensed.filter((p) => {
    if (isBlacklisted(p.base?.mint)) {
      log("blacklist", `Filtered blacklisted token ${p.base?.symbol} (${p.base?.mint?.slice(0, 8)}) in pool ${p.name}`);
      return false;
    }
    if (p.dev && isDevBlocked(p.dev)) {
      log("dev_blocklist", `Filtered blocked deployer ${p.dev?.slice(0, 8)} token ${p.base?.symbol} in pool ${p.name}`);
      return false;
    }
    return true;
  });

  const filtered = condensed.length - pools.length;
  if (filtered > 0) log("blacklist", `Filtered ${filtered} pool(s) with blacklisted tokens/devs`);

  // If pool discovery didn't supply dev field, batch-fetch from Jupiter for any pools
  // where dev is null — but only if the dev blocklist is non-empty (avoid useless calls)
  const blockedDevs = getBlockedDevs();
  if (Object.keys(blockedDevs).length > 0) {
    const missingDev = pools.filter((p) => !p.dev && p.base?.mint);
    if (missingDev.length > 0) {
      const devResults = await Promise.allSettled(
        missingDev.map((p) =>
          fetch(`${DATAPI_JUP}/assets/search?query=${p.base.mint}`)
            .then((r) => r.ok ? r.json() : null)
            .then((d) => {
              const t = Array.isArray(d) ? d[0] : d;
              return { pool: p.pool, dev: t?.dev || null };
            })
            .catch(() => ({ pool: p.pool, dev: null }))
        )
      );
      const devMap = {};
      for (const r of devResults) {
        if (r.status === "fulfilled") devMap[r.value.pool] = r.value.dev;
      }
      pools = pools.filter((p) => {
        const dev = devMap[p.pool];
        if (dev) p.dev = dev; // enrich in-place
        if (dev && isDevBlocked(dev)) {
          log("dev_blocklist", `Filtered blocked deployer (jup) ${dev.slice(0, 8)} token ${p.base?.symbol}`);
          return false;
        }
        return true;
      });
    }
  }

  return {
    total: data.total,
    pools,
    filtered_examples: filteredExamples,
  };
}

// ─── Shared raw discovery cache (v2.0.2) ─────────────────────────
const DISCOVERY_CACHE_TTL_MS = 60_000;
const DISCOVERY_STALE_MAX_MS = 180_000;
const DISCOVERY_WORKFLOW_TIMEOUT_MS = 10 * 60_000;
let _discoveryCache = null;
const discoveryQueue = [];
const MAX_DISCOVERY_GENERATIONS = 8;
const MAX_DISCOVERY_SUBSCRIBERS = 32;
let discoveryGeneration = 0;
let lastIncompleteGeneration = null;
let discoveryConsumers = 0;
let discoveryRevision = 0;
const enrichmentOperations = new Set();
const MAX_ENRICHMENT_OPERATIONS = 128;
const ENRICHMENT_TIMEOUT_MS = 30_000;
const candidateGenerations = new WeakMap();

function cloneDiscovery(discovery) {
  const clone = structuredClone(discovery);
  candidateGenerations.set(clone, candidateGenerations.get(discovery));
  return clone;
}

// Opaque, in-process authority. Public timestamps cannot forge a valid generation.
export function assertCandidateGenerationCurrent(result, availability, { localOnly = false } = {}) {
  const generation = candidateGenerations.get(result);
  if (!generation || generation.revision !== discoveryRevision ||
      generation.key !== buildDiscoveryCacheKey(generation) ||
      (generation.source === "gmgn" && !localOnly &&
        (!Number.isSafeInteger(availability?.cooldown_epoch) || generation.epoch !== availability.cooldown_epoch))) {
    throw discoveryDeferred("deferred_superseded");
  }
}

function buildDiscoveryCacheKey({ source, limit }) {
  // In-memory identity only: includes credentials/config generation, never logged.
  const canonical = (value) => value && typeof value === "object"
    ? Array.isArray(value) ? value.map(canonical)
      : Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
    : value;
  return JSON.stringify(canonical({ source, limit, screening: config.screening,
    gmgn: config.gmgn, indicators: config.indicators, opportunity: config.opportunity,
    chartProvider: { url: String(config.api?.url || "https://api.agentmeridian.xyz/api").replace(/\/+$/, ""),
      publicApiKey: config.api?.publicApiKey || "" } }));
}

// Caller departure frees a subscriber, not an abort-ignoring dependency's occupancy.
async function readEnrichment(key, operation, { signal, deadlineAt }) {
  if (signal.aborted) throw signal.reason || discoveryDeferred("deferred_cancelled");
  if (Date.now() >= deadlineAt) throw discoveryDeferred("deferred_deadline");
  let flight = [...enrichmentOperations].find(item => item.key === key && !item.controller.signal.aborted);
  if (!flight) {
    if (enrichmentOperations.size >= MAX_ENRICHMENT_OPERATIONS) throw discoveryDeferred("deferred_queue_full");
    flight = { key, controller: new AbortController(), subscribers: new Set() };
    enrichmentOperations.add(flight);
    flight.timer = setTimeout(() => {
      const error = discoveryDeferred("deferred_deadline");
      flight.controller.abort(error);
      for (const subscriber of [...flight.subscribers]) subscriber.finish(error);
    }, ENRICHMENT_TIMEOUT_MS);
    Promise.resolve().then(() => {
      if (flight.controller.signal.aborted) throw discoveryDeferred("deferred_cancelled");
      return operation(flight.controller.signal);
    }).then(
      value => { for (const subscriber of [...flight.subscribers]) subscriber.finish(null, value); },
      error => { for (const subscriber of [...flight.subscribers]) subscriber.finish(error); },
    ).finally(() => {
      clearTimeout(flight.timer);
      enrichmentOperations.delete(flight);
    });
  }
  return new Promise((resolve, reject) => {
    const abort = () => subscriber.finish(signal.reason || discoveryDeferred("deferred_cancelled"));
    const subscriber = { finish(error, value) {
      if (!flight.subscribers.delete(subscriber)) return;
      signal.removeEventListener("abort", abort);
      error ? reject(error) : resolve(structuredClone(value));
      if (!flight.subscribers.size) {
        clearTimeout(flight.timer);
        flight.controller.abort();
      }
    } };
    flight.subscribers.add(subscriber);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function invalidateDiscoveryCache() {
  _discoveryCache = null;
  discoveryRevision++;
}

async function assertDiscoveryAvailable() {
  try { return await assertGmgnAvailable(); } catch (error) {
    invalidateDiscoveryCache();
    throw error;
  }
}

async function fetchRawDiscovery({ source, limit, consumer, signal, deadlineAt, minRequestedAt, onCoverage }) {
  const fetchLimit = Math.max(limit, config.gmgn.enrichLimit || 20, 10);
  const discovery = source === "gmgn"
    ? await discoverGmgnPools({ limit: fetchLimit, consumer, signal, deadlineAt, minRequestedAt, onCoverage })
    : await discoverPools({ page_size: 50 });
  return { discovery, fetchLimit };
}

function discoveryDeferred(code, scan = null) {
  return Object.assign(new Error(`Discovery ${code}`), {
    code, coverage: { ...scan?.coverage, status: "incomplete", generation: scan?.id ?? null,
      stage: scan?.coverage?.stage ?? (scan?.startedAt ? "discovery" : "queued"), requested_limit: scan?.limit ?? null },
  });
}

function pumpDiscoveryQueue() {
  const scan = discoveryQueue[0];
  if (!scan || scan.startedAt) return;
  scan.startedAt = Date.now();
  scan.supersedes = lastIncompleteGeneration;
  const run = async () => {
    if (scan.revision !== discoveryRevision || scan.key !== buildDiscoveryCacheKey(scan)) throw discoveryDeferred("deferred_superseded", scan);
    if (scan.source === "gmgn") {
      const status = await assertDiscoveryAvailable();
      if (status.cooldown_epoch !== scan.epoch) throw discoveryDeferred("deferred_superseded", scan);
    }
    const { discovery } = await fetchRawDiscovery({ ...scan, signal: scan.controller.signal,
      onCoverage: coverage => { scan.coverage = coverage; },
      // Subscriber deadlines are independent. Last departure aborts the scan.
      deadlineAt: scan.startedAt + DISCOVERY_WORKFLOW_TIMEOUT_MS });
    if (scan.controller.signal.aborted) throw discoveryDeferred("deferred_cancelled", scan);
    if (scan.revision !== discoveryRevision || scan.key !== buildDiscoveryCacheKey(scan)) throw discoveryDeferred("deferred_superseded", scan);
    if (discovery.gmgnCoverage?.incomplete || (discovery.coverage?.status && discovery.coverage.status !== "complete")) {
      throw Object.assign(discoveryDeferred("deferred_unavailable", scan), { coverage: discovery.coverage });
    }
    if (scan.source === "gmgn" && (discovery.cooldown_epoch !== scan.epoch ||
        (await assertDiscoveryAvailable()).cooldown_epoch !== scan.epoch)) throw discoveryDeferred("deferred_superseded", scan);
    if (scan.controller.signal.aborted) throw discoveryDeferred("deferred_cancelled", scan);
    if (scan.revision !== discoveryRevision || scan.key !== buildDiscoveryCacheKey(scan)) throw discoveryDeferred("deferred_superseded", scan);
    const rawCompletedAt = Date.now();
    const result = { ...discovery,
      requested_at: discovery.requested_at || new Date(scan.startedAt).toISOString(),
      received_at: discovery.received_at || new Date().toISOString(),
      raw_completed_at: new Date(rawCompletedAt).toISOString(),
      coverage: { ...discovery.coverage, stage_counts: discovery.stage_counts,
        status: "complete", generation: scan.id, supersedes: scan.supersedes } };
    candidateGenerations.set(result, { key: scan.key, revision: scan.revision, source: scan.source,
      limit: scan.limit, epoch: scan.epoch, rawCompletedAt, completedAt: null });
    _discoveryCache = { key: scan.key, fetchedAt: rawCompletedAt, requestedAt: scan.startedAt,
      minRequestedAt: scan.minRequestedAt, result };
    for (const subscriber of [...scan.subscribers]) subscriber.finish(null, result);
  };
  run().catch(error => {
    if (error.gmgnRateLimited || error.code === "deferred_rate_limit") invalidateDiscoveryCache();
    lastIncompleteGeneration = scan.id;
    error.coverage = { ...discoveryDeferred("deferred_unavailable", scan).coverage, ...error.gmgnCoverage, ...error.coverage, status: "incomplete" };
    for (const subscriber of [...scan.subscribers]) subscriber.finish(error);
  }).finally(() => {
    discoveryQueue.shift();
    pumpDiscoveryQueue();
  });
}

async function getSharedDiscovery({ source, limit, consumer, forceFresh, signal, deadlineAt, minRequestedAt }) {
  if (signal?.aborted) throw discoveryDeferred("deferred_cancelled");
  if (Date.now() >= deadlineAt) throw discoveryDeferred("deferred_deadline");
  // Cache and force-fresh both observe the common provider gate. No stale risk success.
  const availability = source === "gmgn" ? await assertDiscoveryAvailable() : null;
  const epoch = availability?.cooldown_epoch;
  if (source === "gmgn" && (!Number.isSafeInteger(epoch) || epoch < 0)) throw discoveryDeferred("deferred_unavailable");
  if (signal?.aborted) throw discoveryDeferred("deferred_cancelled");
  if (Date.now() >= deadlineAt) throw discoveryDeferred("deferred_deadline");
  const key = buildDiscoveryCacheKey({ source, limit });
  if (_discoveryCache && candidateGenerations.get(_discoveryCache.result)?.epoch !== epoch) _discoveryCache = null;
  const age = Date.now() - (_discoveryCache?.fetchedAt ?? 0);
  if (!forceFresh && _discoveryCache?.key === key && age >= 0 && age <= DISCOVERY_CACHE_TTL_MS &&
      _discoveryCache.requestedAt >= minRequestedAt && _discoveryCache.minRequestedAt >= minRequestedAt) return cloneDiscovery(_discoveryCache.result);
  let scan = discoveryQueue.find(item => item.key === key && item.epoch === epoch && item.revision === discoveryRevision && !item.controller.signal.aborted &&
    (!item.startedAt || (item.startedAt >= minRequestedAt && item.minRequestedAt >= minRequestedAt)));
  if (discoveryQueue.reduce((sum, item) => sum + item.subscribers.size, 0) >= MAX_DISCOVERY_SUBSCRIBERS ||
      (!scan && discoveryQueue.length >= MAX_DISCOVERY_GENERATIONS)) throw discoveryDeferred("deferred_queue_full");
  if (!scan) {
    scan = { id: ++discoveryGeneration, revision: discoveryRevision, key, source, epoch, limit, consumer, minRequestedAt,
      controller: new AbortController(), subscribers: new Set(), startedAt: 0 };
    discoveryQueue.push(scan);
  } else if (!scan.startedAt) scan.minRequestedAt = Math.max(scan.minRequestedAt, minRequestedAt);
  return new Promise((resolve, reject) => {
    let timer;
    const subscriber = { finish(error, result) {
      if (!scan.subscribers.delete(subscriber)) return;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(cloneDiscovery(result));
      if (scan.subscribers.size === 0) {
        scan.controller.abort();
        if (!scan.startedAt) {
          discoveryQueue.splice(discoveryQueue.indexOf(scan), 1);
          lastIncompleteGeneration = scan.id;
        }
      }
    } };
    const abort = () => {
      const error = ["deferred_deadline", "deferred_cancelled"].includes(signal?.reason?.code)
        ? signal.reason : discoveryDeferred("deferred_cancelled", scan);
      error.coverage = discoveryDeferred(error.code, scan).coverage;
      subscriber.finish(error);
    };
    scan.subscribers.add(subscriber);
    signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => subscriber.finish(discoveryDeferred("deferred_deadline", scan)), Math.max(0, deadlineAt - Date.now()));
    if (signal?.aborted) abort();
    pumpDiscoveryQueue();
  });
}

/**
 * Returns eligible pools for the agent to evaluate and pick from.
 * Hard filters applied in code, agent decides which to deploy into.
 */
export async function getTopCandidates({ limit = 10, consumer = "screening", forceFresh = false,
  signal, deadlineAt = Date.now() + DISCOVERY_WORKFLOW_TIMEOUT_MS,
  minRequestedAt = forceFresh ? Date.now() : 0 } = {}) {
  if (discoveryConsumers >= MAX_DISCOVERY_SUBSCRIBERS) throw discoveryDeferred("deferred_queue_full");
  discoveryConsumers++;
  const controller = new AbortController();
  let timer;
  let abort;
  let coverage;
  const expired = new Promise((resolve, reject) => {
    abort = () => {
      const error = discoveryDeferred("deferred_cancelled");
      if (coverage) error.coverage = { ...coverage, status: "incomplete", stage: "post_enrichment" };
      controller.abort(error);
      reject(error);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    timer = setTimeout(() => {
      const error = discoveryDeferred("deferred_deadline");
      if (coverage) error.coverage = { ...coverage, status: "incomplete", stage: "post_enrichment" };
      controller.abort(error);
      reject(error);
    }, Number.isFinite(deadlineAt) ? Math.max(0, deadlineAt - Date.now()) : 0);
  });
  try {
    return await Promise.race([expired, evaluateTopCandidates({ limit, consumer, forceFresh,
      signal: controller.signal, deadlineAt, minRequestedAt,
      onDiscovery: value => { coverage = value; } })]);
  } finally {
    discoveryConsumers--;
    controller.abort();
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function evaluateTopCandidates({ limit, consumer, forceFresh, signal, deadlineAt, minRequestedAt, onDiscovery }) {
  const { config } = await import("../config.js");
  const source = String(config.screening.source || "meteora").toLowerCase();
  if (!["meteora", "gmgn"].includes(source)) {
    throw new Error(`Invalid screeningSource: ${config.screening.source}. Use meteora or gmgn.`);
  }

  if (!Number.isFinite(deadlineAt) || !Number.isFinite(minRequestedAt) || minRequestedAt > Date.now()) {
    throw discoveryDeferred("deferred_deadline");
  }
  const key = buildDiscoveryCacheKey({ source, limit });
  const revision = discoveryRevision;
  const discovery = await getSharedDiscovery({ source, limit, consumer, forceFresh, signal, deadlineAt, minRequestedAt });
  onDiscovery(discovery.coverage);
  const checkCurrent = () => {
    if (signal.aborted) throw signal.reason || discoveryDeferred("deferred_cancelled");
    if (Date.now() >= deadlineAt) throw discoveryDeferred("deferred_deadline");
    if (revision !== discoveryRevision || key !== buildDiscoveryCacheKey({ source, limit })) throw discoveryDeferred("deferred_superseded");
  };
  const read = async (identity, operation) => {
    checkCurrent();
    const value = await readEnrichment(JSON.stringify([key, revision, discovery.coverage.generation, identity]), operation, { signal, deadlineAt });
    checkCurrent();
    return value;
  };

  let { pools } = discovery;
  const filteredOut = Array.isArray(discovery.filtered_examples) ? [...discovery.filtered_examples] : [];
  const poolMemoryDb = loadPoolMemory();

  // Token blacklist + dev blocklist (Meteora path runs these inside discoverPools; GMGN path does not)
  if (source === "gmgn") {
    const before = pools.length;
    pools = pools.filter((p) => {
      if (isBlacklisted(p.base?.mint)) {
        log("blacklist", `Filtered blacklisted token ${p.base?.symbol} (${p.base?.mint?.slice(0, 8)})`);
        pushFilteredReason(filteredOut, p, "blacklisted token", 6);
        return false;
      }
      if (p.dev && isDevBlocked(p.dev)) {
        log("dev_blocklist", `Filtered blocked deployer ${p.dev?.slice(0, 8)} token ${p.base?.symbol}`);
        pushFilteredReason(filteredOut, p, "blocked deployer", 6);
        return false;
      }
      return true;
    });
    if (pools.length < before) log("blacklist", `GMGN: filtered ${before - pools.length} blacklisted/blocked pool(s)`);
  }

  // Exclude pools where the wallet already has an open position
  const { getMyPositions } = await import("./dlmm.js");
  const { positions, wallet } = await read("positions", () => getMyPositions());
  const occupiedPools = new Set(positions.map((p) => p.pool));
  const occupiedMints = new Set(positions.map((p) => p.base_mint).filter(Boolean));
  const minTvl = source === "gmgn"
    ? Math.max(config.gmgn.minTvl ?? 0, config.screening.minTvl ?? 0)
    : Number(config.screening.minTvl ?? 0);
  const maxTvl = config.screening.maxTvl == null ? null : Number(config.screening.maxTvl);
  const minFeeActiveTvlRatio = Number(config.screening.minFeeActiveTvlRatio ?? 0);
  const maxFeeActiveTvlRatio = config.screening.maxFeeActiveTvlRatio == null ? null : Number(config.screening.maxFeeActiveTvlRatio);

  const ordered = pools
    .filter((p) => {
      const entryRejection = entryQualityRejection({ volume: p.volume_window ?? p.volume, organic: p.organic_score ?? p.base?.organic_score }, config.screening)
        || readStopLossCooldown(p.base?.mint, config.screening.stopLossCooldownMinutes);
      if (entryRejection) {
        pushFilteredReason(filteredOut, p, entryRejection, 6);
        return false;
      }
      const tvl = Number(p.tvl ?? p.active_tvl ?? 0);
      if (Number.isFinite(minTvl) && minTvl > 0 && tvl < minTvl) {
        pushFilteredReason(filteredOut, p, `TVL $${Math.round(tvl).toLocaleString("en-US")} < min $${Math.round(minTvl).toLocaleString("en-US")}`, 6);
        return false;
      }
      if (Number.isFinite(maxTvl) && maxTvl > 0 && tvl > maxTvl) {
        pushFilteredReason(filteredOut, p, `TVL $${Math.round(tvl).toLocaleString("en-US")} > max $${Math.round(maxTvl).toLocaleString("en-US")}`, 6);
        return false;
      }
      const feeActiveTvlRatio = Number(p.fee_active_tvl_ratio);
      if (Number.isFinite(minFeeActiveTvlRatio) && minFeeActiveTvlRatio > 0 && (!Number.isFinite(feeActiveTvlRatio) || feeActiveTvlRatio < minFeeActiveTvlRatio)) {
        pushFilteredReason(filteredOut, p, `fee/active-TVL ${Number.isFinite(feeActiveTvlRatio) ? feeActiveTvlRatio : "unknown"}% < min ${minFeeActiveTvlRatio}%`, 6);
        return false;
      }
      if (Number.isFinite(maxFeeActiveTvlRatio) && maxFeeActiveTvlRatio > 0 && Number.isFinite(feeActiveTvlRatio) && feeActiveTvlRatio > maxFeeActiveTvlRatio) {
        log("screening", `[FEE_TVL_CEILING] REJECT: ${p.name} fee/TVL ${feeActiveTvlRatio}% > max ${maxFeeActiveTvlRatio}% (over-pumped)`);
        pushFilteredReason(filteredOut, p, `fee/active-TVL ${feeActiveTvlRatio}% > max ${maxFeeActiveTvlRatio}% (over-pumped)`, 6);
        return false;
      }
      if (!isUsableVolatility(p.volatility)) {
        pushFilteredReason(filteredOut, p, `volatility ${p.volatility ?? "unknown"} unusable (required finite value > 0)`, 6);
        return false;
      }
      const cfgMinVolatility = config.screening.minVolatility == null ? null : Number(config.screening.minVolatility);
      if (cfgMinVolatility != null && cfgMinVolatility > 0 && Number.isFinite(Number(p.volatility)) && Number(p.volatility) < cfgMinVolatility) {
        pushFilteredReason(filteredOut, p, `volatility ${Number(p.volatility).toFixed(2)} < min ${cfgMinVolatility} (dead pool)`, 6);
        return false;
      }
      const maxVolatility = Number(config.screening.maxVolatility);
      if (maxVolatility > 0 && Number(p.volatility) > maxVolatility) {
        pushFilteredReason(filteredOut, p, `volatility ${p.volatility} > max ${maxVolatility}`, 6);
        return false;
      }
      const binStep = Number(p.bin_step);
      const cfgMinBinStep = Number(config.screening.minBinStep ?? 0);
      const cfgMaxBinStep = Number(config.screening.maxBinStep ?? Infinity);
      if (cfgMinBinStep > 0 && (!Number.isFinite(binStep) || binStep < cfgMinBinStep)) {
        pushFilteredReason(filteredOut, p, `bin_step ${binStep} < min ${cfgMinBinStep}`, 6);
        return false;
      }
      if (Number.isFinite(binStep) && Number.isFinite(cfgMaxBinStep) && binStep > cfgMaxBinStep) {
        pushFilteredReason(filteredOut, p, `bin_step ${binStep} > max ${cfgMaxBinStep}`, 6);
        return false;
      }
      if (occupiedPools.has(p.pool)) {
        pushFilteredReason(filteredOut, p, "already have an open position in this pool", 6);
        return false;
      }
      if (occupiedMints.has(p.base?.mint)) {
        pushFilteredReason(filteredOut, p, "already holding this base token in another pool", 6);
        return false;
      }
      const poolCooldown = getActivePoolCooldownRecord(p.pool, poolMemoryDb);
      const tokenCooldown = getActiveBaseMintCooldownRecord(p.base?.mint, poolMemoryDb);
      if (poolCooldown || tokenCooldown) {
        const cooldownReason = formatScreeningCooldownReason({ poolCooldown, tokenCooldown });
        log("screening", `[RE-ENTRY_COOLDOWN] REJECT: ${p.name} (${p.pool.slice(0, 8)}) - ${cooldownReason}`);
        pushFilteredReason(filteredOut, p, cooldownReason, 6);
        return false;
      }
      const block = poolEntryBlock(p, config.screening);
      if (block) {
        log("screening", `[${block.block_code}] ${p.pool}: ${block.reason}`);
        pushFilteredReason(filteredOut, p, block.reason, 6);
        return false;
      }
      return true;
    })
    .sort(compareCandidates);

  const eligible = [];
  const exposureReader = createScreenExposureReader(wallet);
  for (const p of ordered) {
    if (eligible.length >= limit) break;
    const young = screenYoungEntry(p,config.screening.youngLowMarketCapGuard,wallet,log,Date.now(),exposureReader,
      config.screening.youngRepeatExposureCap);
    if (young?.block) {
      pushFilteredReason(filteredOut,p,young.block.reason,6);
      continue;
    }
    const guards = await checkGuards(p, config.screening, {stage:'screening',signal,log,
      gmgnRequest:gmgnFetch,expectedEpoch:discovery.cooldown_epoch});
    checkCurrent();
    if (guards?.block) {
      pushFilteredReason(filteredOut, p, guards.block.reason, 6);
      continue;
    }
    if (config.screening.volumeRatioLiveEnabled) {
      if (source !== 'gmgn' || !p.gmgn || !p.base?.mint) {
        pushFilteredReason(filteredOut, p, 'Volume policy requires GMGN evidence; defer', 6);
        continue;
      }
      const check = await read(['volume_policy', p.pool, p.base.mint], async signal => {
        try {
          return await checkVolumeEntry({ candidate:p, policy:config.screening.volumeRatioPolicy, request:gmgnFetch,
            context:{ consumer:'volume_live', signal, expectedEpoch:discovery.cooldown_epoch }, now:Date.now });
        } catch (error) {
          if (signal.aborted || error?.gmgnRateLimited || error?.code?.startsWith('deferred_') || error?.code === 'gmgn_auth_blocked') throw error;
          return {block:{block_code:'volume_ratio_unavailable',reason:'Volume evidence unavailable; defer'}};
        }
      });
      if (check.block) {
        log('screening', `[${check.block.block_code}] ${p.pool}: ${check.block.reason}`);
        pushFilteredReason(filteredOut, p, check.block.reason, 6);
        continue;
      }
      p.volume_observation = check.observed;
    }
    // A previous enrichment must not grant risk authority in a later cycle.
    eligible.push({ ...p, ...((guards || young) && {guard_observation:{...guards?.observed,...young?.observed}}), risk_checked: false,
      risk_coverage: config.screening.okxFilterEnabled === false ? 'disabled' : 'unavailable', is_rugpull: null, is_wash: null });
  }

  if (config.screening.avoidPvpSymbols && eligible.length > 0) {
    const enriched = await read(["pvp", eligible.map(pool => pool.pool)], async signal => {
      const pools = structuredClone(eligible);
      await enrichPvpRisk(pools, signal);
      return pools;
    });
    eligible.splice(0, eligible.length, ...enriched);
    if (config.screening.blockPvpSymbols) {
      const before = eligible.length;
      const pvpRemoved = eligible.filter((p) => p.is_pvp);
      pvpRemoved.forEach((p) => pushFilteredReason(filteredOut, p, "PVP hard filter", 6));
      eligible.splice(0, eligible.length, ...eligible.filter((p) => !p.is_pvp));
      if (eligible.length < before) {
        log("screening", `PVP hard filter removed ${before - eligible.length} pool(s)`);
      }
    }
  }

  // Optional paid enrichments never substitute for the independent risk check.
  if (eligible.length > 0 && config.screening.okxFilterEnabled !== false) {
    const { getAdvancedInfo, getPriceInfo, getClusterList, getRiskFlags } = await import("./okx.js");
    checkCurrent();
    const okxResults = await Promise.allSettled(
      eligible.map(async (p) => {
        if (!p.base?.mint) return { adv: null, price: null, clusters: [], risk: null };
        const [adv, price, clusters, risk] = await read(["okx", p.base.mint], signal => Promise.allSettled([
          getAdvancedInfo(p.base.mint, undefined, { signal }),
          getPriceInfo(p.base.mint, undefined, { signal }),
          getClusterList(p.base.mint, undefined, undefined, { signal }),
          getRiskFlags(p.base.mint, undefined, { signal }),
        ]));

        const mintShort = p.base.mint.slice(0, 8);
        if ([adv,price,clusters].some(r => r.status === 'rejected')) log('okx', `Optional market enrichment unavailable (${mintShort})`);
        if (risk.status !== "fulfilled")     log("okx", `risk-check unavailable for ${p.name} (${mintShort})`);

        return {
          adv: adv.status === "fulfilled" ? adv.value : null,
          price: price.status === "fulfilled" ? price.value : null,
          clusters: clusters.status === "fulfilled" ? clusters.value : [],
          risk: risk.status === "fulfilled" ? risk.value : null,
        };
      })
    );
    checkCurrent();
    const interrupted = okxResults.find(result => result.status === "rejected" && result.reason?.code?.startsWith("deferred_"));
    if (interrupted) throw interrupted.reason;
    for (let i = 0; i < eligible.length; i++) {
      const r = okxResults[i];
      if (r.status !== "fulfilled") continue;
      const { adv, price, clusters, risk } = r.value;
      if (adv) {
        eligible[i].risk_level      = adv.risk_level;
        eligible[i].bundle_pct      = adv.bundle_pct;
        eligible[i].sniper_pct      = adv.sniper_pct;
        eligible[i].suspicious_pct  = adv.suspicious_pct;
        eligible[i].smart_money_buy = adv.smart_money_buy;
        eligible[i].dev_sold_all    = adv.dev_sold_all;
        eligible[i].dex_boost       = adv.dex_boost;
        eligible[i].dex_screener_paid = adv.dex_screener_paid;
        if (adv.creator && !eligible[i].dev) eligible[i].dev = adv.creator;
      }
      if (risk) {
        eligible[i].is_rugpull = risk.is_rugpull;
        eligible[i].is_wash    = risk.is_wash;
        eligible[i].risk_checked = risk.risk_checked;
        eligible[i].risk_coverage = risk.risk_coverage;
        eligible[i].risk_level = risk.risk_level ?? eligible[i].risk_level;
        if (risk.risk_coverage === 'partial') log('okx', `${eligible[i].base.mint.slice(0,8)} partial coverage: rug=${risk.is_rugpull ?? 'unknown'} wash=${risk.is_wash ?? 'unknown'}`);
      }
      if (price && eligible[i].price_vs_ath_pct == null) {
        eligible[i].price_vs_ath_pct = price.price_vs_ath_pct;
        eligible[i].ath              = price.ath;
      }
      if (clusters?.length) {
        // Surface KOL presence and top cluster trend for LLM
        eligible[i].kol_in_clusters      = clusters.some((c) => c.has_kol);
        eligible[i].top_cluster_trend    = clusters[0]?.trend ?? null;      // buy|sell|neutral
        eligible[i].top_cluster_hold_pct = clusters[0]?.holding_pct ?? null;
      }
    }
  }

  // ATH and the deployer blocklist remain independent of OKX availability.
  if (eligible.length > 0) {
    eligible.splice(0, eligible.length, ...eligible.filter((p) => {
      const block = tokenEntryBlock(config.screening, config.gmgn, p.price_vs_ath_pct, p);
      if (!block) return true;
      log('screening', `Risk filter: dropped ${p.name} — ${block.reason}`);
      pushFilteredReason(filteredOut, p, block.reason, 7);
      return false;
    }));

    // Recheck the creator after optional enrichment.
    const before = eligible.length;
    const filtered = eligible.filter((p) => {
      if (p.dev && isDevBlocked(p.dev)) {
        log("dev_blocklist", `Filtered blocked deployer ${p.dev.slice(0, 8)} token ${p.base?.symbol}`);
        pushFilteredReason(filteredOut, p, "blocked deployer", 7);
        return false;
      }
      return true;
    });
    eligible.splice(0, eligible.length, ...filtered);
    if (eligible.length < before) log("dev_blocklist", `Filtered ${before - eligible.length} pool(s) via creator check`);
  }

  if (config.indicators.enabled && eligible.length > 0) {
    const confirmations = await Promise.all(
      eligible.map(async (pool) => {
        try {
          const confirmation = await read(["indicator", pool.base?.mint], () => confirmIndicatorPreset({
            mint: pool.base?.mint,
            side: "entry",
          }));
          return { pool: pool.pool, confirmation };
        } catch (error) {
          if (error?.code?.startsWith("deferred_")) throw error;
          return {
            pool: pool.pool,
            confirmation: {
              enabled: true,
              confirmed: true,
              skipped: true,
              reason: `Indicator confirmation unavailable: ${error.message}`,
              intervals: [],
            },
          };
        }
      }),
    );
    const confirmationByPool = new Map(confirmations.map((entry) => [entry.pool, entry.confirmation]));
    const before = eligible.length;
    const confirmedEligible = eligible.filter((pool) => {
      const confirmation = confirmationByPool.get(pool.pool);
      pool.indicator_confirmation = confirmation || null;
      if (!confirmation || confirmation.confirmed) return true;
      const failedIntervals = (confirmation.intervals || []).filter((entry) => entry.ok && !entry.confirmed);
      const failDetails = failedIntervals.map((entry) => {
        const sig = entry.signal || {};
        const stDir = sig.supertrendDirection || "unknown";
        const stVal = sig.supertrendValue;
        const close = sig.close;
        if (stVal != null && close != null) {
          return `${entry.interval}: close ${close} < required supertrend ${stVal} (direction ${stDir}, required bullish)`;
        }
        return `${entry.interval}: direction ${stDir} (required bullish)`;
      });
      const detail = failDetails.length > 0 ? failDetails.join("; ") : confirmation.reason;
      pushFilteredReason(filteredOut, pool, `indicator reject: ${confirmation.preset} not confirmed — ${detail}`, 8);
      log("screening", `Indicator rejected ${pool.name} (${pool.pool.slice(0, 8)}): ${detail}`);
      return false;
    });
    eligible.splice(0, eligible.length, ...confirmedEligible);
    if (eligible.length < before) {
      log("screening", `Indicator confirmation removed ${before - eligible.length} candidate(s)`);
    }
  }

  checkCurrent();
  const availability = source === "gmgn" ? await assertDiscoveryAvailable() : null;
  checkCurrent();
  const generation = candidateGenerations.get(discovery);
  if (source === "gmgn" && generation.epoch !== availability.cooldown_epoch) throw discoveryDeferred("deferred_superseded");
  // Set once for the complete raw/config/envelope generation, not each delivery.
  generation.completedAt ??= Date.now();
  Object.freeze(generation);
  const result = {
    candidates: eligible,
    total_eligible: eligible.length,
    total_screened: discovery.total ?? pools.length,
    source,
    filtered_examples: filteredOut.slice(0, 3),
    stage_counts: discovery.stage_counts ? { ranked: discovery.total, ...discovery.stage_counts } : null,
    all_filtered: filteredOut,
    requested_at: discovery.requested_at,
    received_at: discovery.received_at,
    coverage: discovery.coverage,
  };
  Object.defineProperties(result, {
    cooldown_epoch: { value: generation.epoch, enumerable: source === "gmgn" },
    raw_completed_at: { value: new Date(generation.rawCompletedAt).toISOString(), enumerable: true },
    completed_at: { value: new Date(generation.completedAt).toISOString(), enumerable: true },
  });
  candidateGenerations.set(result, generation);
  return result;
}

/**
 * Get full raw details for a specific pool.
 * Fetches top 50 pools from discovery API and finds the matching address.
 * Returns the full unfiltered API object (all fields, not condensed).
 */
export async function getPoolDetail({ pool_address, timeframe = "5m" }) {
  const pool = await fetchPoolDiscoveryDetail({ poolAddress: pool_address, timeframe });

  if (!pool) {
    throw new Error(`Pool ${pool_address} not found`);
  }

  return pool;
}

/**
 * Condense a pool object for LLM consumption.
 * Raw API returns ~100+ fields per pool. The LLM only needs ~20.
 */
export function condensePool(p, timeframe) {
  const tokenAgeHours = p.token_x?.created_at
    ? Math.floor((Date.now() - (p.token_x.created_at > 1e12 ? p.token_x.created_at : p.token_x.created_at * 1000)) / 3_600_000)
    : null;
  return {
    pool: p.pool_address,
    name: p.name,
    base: {
      symbol: p.token_x?.symbol,
      mint: p.token_x?.address,
      organic: ceilOrganicScore(p.token_x?.organic_score),
      warnings: p.token_x?.warnings?.length || 0,
    },
    quote: {
      symbol: p.token_y?.symbol,
      mint: p.token_y?.address,
      organic: p.token_y?.organic_score != null ? Math.round(p.token_y.organic_score) : null,
    },
    quote_organic_score: p.token_y?.organic_score != null ? Math.round(p.token_y.organic_score) : null,
    pool_type: p.pool_type,
    bin_step: p.dlmm_params?.bin_step || null,
    fee_pct: p.fee_pct,

    // Core metrics (the numbers that matter)
    tvl: round(p.tvl),
    active_tvl: round(p.active_tvl),
    fee_window: round(p.fee),
    volume_window: round(p.volume),
    fee_active_tvl_ratio: p.fee_active_tvl_ratio != null ? fix(p.fee_active_tvl_ratio, 4) : null,
    timeframe,
    unique_lps: mappedNumber(p.unique_lps),
    positions_created: mappedNumber(p.positions_created),
    volatility: fix(p.volatility, 4),
    volatility_timeframe: p.volatility_timeframe || getVolatilityTimeframe(config.screening.timeframe),


    // Token health
    holders: p.base_token_holders,
    mcap: round(p.token_x?.market_cap),
    mint_market_cap_usd: numeric(p.token_x?.market_cap),
    mint_market_cap_at: new Date().toISOString(),
    organic_score: ceilOrganicScore(p.token_x?.organic_score),
    token_age_hours: tokenAgeHours,
    mint_created_at_ms: Number.isSafeInteger(p.token_x?.created_at) ? (p.token_x.created_at>1e12 ? p.token_x.created_at : p.token_x.created_at*1000) : null,
    ...(poolGuardsEnabled(config.screening) && timeframe === "30m" ? poolEntryMetrics(p, tokenAgeHours) : {}),
    dev: p.token_x?.dev || null,

    // Position health
    active_positions: mappedNumber(p.active_positions),
    active_pct: fix(p.active_positions_pct, 1),
    open_positions: p.open_positions,
    // Price action
    price: p.pool_price,
    price_change_pct: fix(p.pool_price_change_pct, 1),
    price_trend: p.price_trend,
    min_price: p.min_price,
    max_price: p.max_price,

    // Activity trends
    volume_change_pct: fix(p.volume_change_pct, 1),
    fee_change_pct: fix(p.fee_change_pct, 1),
    swap_count: p.swap_count,
    unique_traders: p.unique_traders,
  };
}

function round(n) {
  return n != null ? Math.round(n) : null;
}

function mappedNumber(value) {
  if (value == null) return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function fix(n, decimals) {
  const value = numeric(n);
  return value != null ? Number(value.toFixed(decimals)) : null;
}

function pushFilteredReason(list, pool, reason, stage = undefined) {
  if (!list || !pool) return;
  const entry = {
    name: pool.name || `${pool.base?.symbol || "?"}-${pool.quote?.symbol || "?"}`,
    reason,
  };
  if (stage != null) entry.stage = stage;
  list.push(entry);
}

export function getLaunchpadRejectReason(launchpad, screeningConfig, { enforceAllowList = true } = {}) {
  const allowed = screeningConfig?.allowedLaunchpads;
  const blocked = screeningConfig?.blockedLaunchpads;
  if (enforceAllowList && launchpad && Array.isArray(allowed) && allowed.length > 0 && !includesCaseInsensitive(allowed, launchpad)) {
    return `launchpad ${launchpad} not in allow-list`;
  }
  if (includesCaseInsensitive(blocked, launchpad)) return `blocked launchpad (${launchpad})`;
  return null;
}
import { entryQualityRejection, readStopLossCooldown } from "../entry-tightening.js";
