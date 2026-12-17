/**
 * OKX DEX API helpers — public endpoints (no API key required)
 * Uses Ok-Access-Client-type: agent-cli header for unauthenticated access.
 * Docs: https://web3.okx.com/build/dev-docs/
 */
import crypto from "crypto";
import { config } from "../config.js";

const BASE = "https://web3.okx.com";
const CHAIN_SOLANA = "501";
const endpointRetryAt = new Map();
const DISABLED_RECHECK_MS = 6 * 60 * 60_000;
const PUBLIC_HEADERS = { "Ok-Access-Client-type": "agent-cli" };
const OKX_API_KEY = process.env.OKX_API_KEY || process.env.OK_ACCESS_KEY || "";
const OKX_SECRET_KEY = process.env.OKX_SECRET_KEY || process.env.OK_ACCESS_SECRET || "";
const OKX_PASSPHRASE = process.env.OKX_PASSPHRASE || process.env.OK_ACCESS_PASSPHRASE || "";
const OKX_PROJECT_ID = process.env.OKX_PROJECT_ID || process.env.OK_ACCESS_PROJECT || "";

function hasAuth() {
  return !!(OKX_API_KEY && OKX_SECRET_KEY && OKX_PASSPHRASE && !/enter your passphrase here/i.test(OKX_PASSPHRASE));
}

function buildAuthHeaders(method, path, body = "") {
  const timestamp = new Date().toISOString();
  const prehash = `${timestamp}${method.toUpperCase()}${path}${body}`;
  const sign = crypto
    .createHmac("sha256", OKX_SECRET_KEY)
    .update(prehash)
    .digest("base64");

  const headers = {
    "OK-ACCESS-KEY": OKX_API_KEY,
    "OK-ACCESS-SIGN": sign,
    "OK-ACCESS-PASSPHRASE": OKX_PASSPHRASE,
    "OK-ACCESS-TIMESTAMP": timestamp,
  };

  if (OKX_PROJECT_ID) headers["OK-ACCESS-PROJECT"] = OKX_PROJECT_ID;
  return headers;
}

async function okxRequest(method, path, body = null, { signal } = {}) {
  signal?.throwIfAborted();
  const endpoint = path.split('?')[0];
  if (endpointRetryAt.get(endpoint) > Date.now()) return null;
  const bodyText = body == null ? "" : JSON.stringify(body);
  const headers = hasAuth()
    ? { ...buildAuthHeaders(method, path, bodyText), ...(body != null ? { "Content-Type": "application/json" } : {}) }
    : { ...PUBLIC_HEADERS, ...(body != null ? { "Content-Type": "application/json" } : {}) };

  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    ...(body != null ? { body: bodyText } : {}),
  });
  if (!res.ok) {
    if ([402,410].includes(res.status)) endpointRetryAt.set(endpoint, Date.now() + DISABLED_RECHECK_MS);
    // Error headers do not settle the body. Keep workflow occupancy until it does.
    if (res.body) {
      try { await res.body.cancel(); } catch {
        // A rejected cancellation is not confirmed termination; attempt a drain.
        await res.arrayBuffer();
      }
    }
    throw new Error(`OKX API ${res.status}: ${path}`);
  }
  const json = await res.json();
  signal?.throwIfAborted();
  if (json.code !== "0" && json.code !== 0) throw new Error(`OKX error ${json.code}: ${json.msg || json.message || "unknown"}`);
  return json.data;
}

async function okxGet(path, options) {
  return okxRequest("GET", path, null, options);
}

async function okxPost(path, body, options) {
  return okxRequest("POST", path, body, options);
}

const pct = (v) => v != null && v !== "" ? parseFloat(v) : null;
const int = (v) => v != null && v !== "" ? parseInt(v, 10) : null;
const serverEnrichmentCache = new Map();
const cancellableServerCaches = new WeakMap();
const SERVER_ENRICHMENT_CACHE_MS = 30_000;

function agentMeridianBaseUrl() {
  return String(config.api?.url || "").replace(/\/+$/, "");
}

function agentMeridianHeaders() {
  const headers = { accept: "application/json" };
  if (config.api?.publicApiKey) {
    headers["x-api-key"] = config.api.publicApiKey;
  }
  return headers;
}

async function fetchServerOkxEnrichment(tokenAddress, chainIndex = CHAIN_SOLANA, { signal } = {}) {
  signal?.throwIfAborted();
  const baseUrl = agentMeridianBaseUrl();
  if (!baseUrl || endpointRetryAt.get(baseUrl) > Date.now()) return null;

  // Four reads within one workflow share a signal; another caller cannot cancel it.
  if (signal && !cancellableServerCaches.has(signal)) cancellableServerCaches.set(signal, new Map());
  const cache = signal ? cancellableServerCaches.get(signal) : serverEnrichmentCache;
  const cacheKey = JSON.stringify([baseUrl, config.api?.publicApiKey || "", chainIndex, tokenAddress]);
  const completed = serverEnrichmentCache.get(cacheKey);
  if (completed?.complete && Date.now() - completed.at >= 0 && Date.now() - completed.at < SERVER_ENRICHMENT_CACHE_MS) {
    return completed.promise;
  }
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < SERVER_ENRICHMENT_CACHE_MS) {
    return cached.promise;
  }

  const url = `${baseUrl}/okx/enrich/${encodeURIComponent(tokenAddress)}?chainIndex=${encodeURIComponent(chainIndex)}`;
  const requestedAt = Date.now();
  const promise = fetch(url, { headers: agentMeridianHeaders(),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) })
    .then(async (res) => {
      if ([402,410].includes(res.status)) endpointRetryAt.set(baseUrl, Date.now() + DISABLED_RECHECK_MS);
      const text = await res.text();
      signal?.throwIfAborted();
      const payload = text ? JSON.parse(text) : null;
      if (!res.ok) {
        throw new Error(payload?.error || `Agent Meridian OKX enrichment ${res.status}`);
      }
      serverEnrichmentCache.set(cacheKey, { at: requestedAt, complete: true, promise: Promise.resolve(payload) });
      return payload;
    })
    .catch((error) => {
      cache.delete(cacheKey);
      throw error;
    });

  cache.set(cacheKey, { at: requestedAt, promise });
  return promise;
}

async function getServerOkxEnrichmentOrNull(tokenAddress, chainIndex = CHAIN_SOLANA, options = {}) {
  options.signal?.throwIfAborted();
  if (hasAuth()) return null;
  try {
    return await fetchServerOkxEnrichment(tokenAddress, chainIndex, options);
  } catch {
    options.signal?.throwIfAborted();
    return null;
  }
}

function collectRiskEntries(section) {
  if (!section || typeof section !== "object") return [];
  return [
    ...(Array.isArray(section.highRiskList) ? section.highRiskList : []),
    ...(Array.isArray(section.middleRiskList) ? section.middleRiskList : []),
    ...(Array.isArray(section.lowRiskList) ? section.lowRiskList : []),
  ];
}

// The Solana response often omits these two checks. Absence is not a 'No'.
export async function getRiskFlags(tokenAddress, chainId = CHAIN_SOLANA, options = {}) {
  if (!options.fresh) {
    const server = await getServerOkxEnrichmentOrNull(tokenAddress, chainId, options);
    if (server?.risk && (server.tokenContractAddress == null || server.tokenContractAddress === tokenAddress)) {
      const { is_rugpull, is_wash, risk_level } = server.risk;
      const complete = typeof is_rugpull === 'boolean' && typeof is_wash === 'boolean';
      return { is_rugpull: typeof is_rugpull === 'boolean' ? is_rugpull : null,
        is_wash: typeof is_wash === 'boolean' ? is_wash : null, risk_level: Number.isInteger(risk_level) ? risk_level : null,
        risk_checked: complete && Number.isInteger(risk_level), risk_coverage: complete ? 'complete' : 'partial', source: 'okx-relay' };
    }
  }
  const ts = Date.now();
  const path = `/priapi/v1/dx/market/v2/risk/new/check?chainId=${chainId}&tokenContractAddress=${encodeURIComponent(tokenAddress)}&t=${ts}`;
  const data = await okxGet(path, options);
  return parseRiskFlags(data, tokenAddress, chainId);
}

export function parseRiskFlags(data, tokenAddress, chainId = CHAIN_SOLANA) {
  if (!data || (data.tokenContractAddress != null && data.tokenContractAddress !== tokenAddress) ||
      (data.chainId != null && String(data.chainId) !== String(chainId))) return null;
  const entries = [
    ...collectRiskEntries(data?.allAnalysis),
    ...collectRiskEntries(data?.swapAnalysis),
    ...collectRiskEntries(data?.contractAnalysis),
    ...collectRiskEntries(data?.extraAnalysis),
  ];

  const hasRisk = key => {
    const labels = entries.filter(e => e?.riskKey === key).map(e => String(e.newRiskLabel).trim().toLowerCase());
    return labels.includes('yes') ? true : labels.length && labels.every(label => label === 'no') ? false : null;
  };
  const rawLevel = data.riskLevel ?? data.riskControlLevel;
  const level = ['string','number'].includes(typeof rawLevel) && /^\d+$/.test(String(rawLevel)) && Number.isSafeInteger(Number(rawLevel)) ? Number(rawLevel) : null;
  const rug = hasRisk('isLiquidityRemoval'), wash = hasRisk('isWash');

  return {
    is_rugpull: rug, is_wash: wash, risk_level: level,
    risk_checked: level != null && entries.some(e => typeof e?.riskKey === 'string' && e.riskKey.trim() &&
      typeof e.newRiskLabel === 'string' && /^(yes|no)$/i.test(e.newRiskLabel)),
    risk_coverage: rug == null || wash == null ? 'partial' : 'complete',
    source: "okx-risk-check",
  };
}

/**
 * Advanced token info — risk level, bundle/sniper/suspicious %, dev rug history, token tags.
 */
export async function getAdvancedInfo(tokenAddress, chainIndex = CHAIN_SOLANA, options = {}) {
  const serverPayload = await getServerOkxEnrichmentOrNull(tokenAddress, chainIndex, options);
  if (serverPayload?.advanced) return serverPayload.advanced;

  const path = `/api/v6/dex/market/token/advanced-info?chainIndex=${chainIndex}&tokenContractAddress=${tokenAddress}`;
  const data = await okxGet(path, options);
  const d = Array.isArray(data) ? data[0] : data;
  if (!d) return null;

  const tags = d.tokenTags || [];
  return {
    risk_level:       int(d.riskControlLevel),
    bundle_pct:       pct(d.bundleHoldingPercent),
    sniper_pct:       pct(d.sniperHoldingPercent),
    suspicious_pct:   pct(d.suspiciousHoldingPercent),
    dev_holding_pct:  pct(d.devHoldingPercent),
    top10_pct:        pct(d.top10HoldPercent),
    lp_burned_pct:    pct(d.lpBurnedPercent),
    total_fee_sol:    pct(d.totalFee),
    dev_rug_count:    int(d.devRugPullTokenCount),
    dev_token_count:  int(d.devCreateTokenCount),
    creator:          d.creatorAddress || null,
    tags,
    is_honeypot:          tags.includes("honeypot"),
    smart_money_buy:      tags.includes("smartMoneyBuy"),
    dev_sold_all:         tags.includes("devHoldingStatusSellAll"),
    dev_buying_more:      tags.includes("devHoldingStatusBuy"),
    low_liquidity:        tags.includes("lowLiquidity"),
    dex_boost:            tags.includes("dexBoost"),
    dex_screener_paid:    tags.includes("dexScreenerPaid") || tags.includes("dsPaid"),
  };
}

/**
 * Top holder clusters — trend direction, holding period, KOL presence, PnL.
 * Condenses to top N clusters for LLM consumption.
 */
export async function getClusterList(tokenAddress, chainIndex = CHAIN_SOLANA, limit = 5, options = {}) {
  const serverPayload = await getServerOkxEnrichmentOrNull(tokenAddress, chainIndex, options);
  if (Array.isArray(serverPayload?.clusters)) return serverPayload.clusters.slice(0, limit);

  const path = `/api/v6/dex/market/token/cluster/list?chainIndex=${chainIndex}&tokenContractAddress=${tokenAddress}`;
  const data = await okxGet(path, options);
  // Public endpoint returns data.clusterList (not data[0].clustList)
  const raw = data?.clusterList ?? (Array.isArray(data) ? data[0]?.clustList ?? [] : []);
  if (!raw.length) return [];

  return raw.slice(0, limit).map((c) => {
    const hasKol = (c.clusterAddressList || []).some((a) => a.isKol);
    return {
      holding_pct:   pct(c.holdingPercent),
      trend:         c.trendType?.trendType || c.trendType || null,
      avg_hold_days: c.averageHoldingPeriod ? Math.round(parseFloat(c.averageHoldingPeriod) / 86400) : null,
      pnl_pct:       pct(c.pnlPercent),
      buy_vol_usd:   pct(c.buyVolume),
      sell_vol_usd:  pct(c.sellVolume),
      avg_buy_price: pct(c.averageBuyPriceUsd),
      has_kol:       hasKol,
      address_count: (c.clusterAddressList || []).length,
    };
  });
}

/**
 * Price info — current price, ATH (maxPrice), ATL, multi-timeframe volume + price change.
 * Also returns holders, marketCap, liquidity from this endpoint.
 */
export async function getPriceInfo(tokenAddress, chainIndex = CHAIN_SOLANA, options = {}) {
  const serverPayload = await getServerOkxEnrichmentOrNull(tokenAddress, chainIndex, options);
  if (serverPayload?.price) {
    const p = serverPayload.price;
    if (p.tokenContractAddress !== tokenAddress || ![p.price,p.ath].every(n => Number.isFinite(n) && n > 0)) return null;
    return { ...p, price_vs_ath_pct: p.price / p.ath * 100 };
  }

  const data = await okxPost("/api/v6/dex/market/price-info", [
    { chainIndex, tokenContractAddress: tokenAddress },
  ], options);
  const d = Array.isArray(data) ? data[0] : data;
  if (!d || d.tokenContractAddress !== tokenAddress || String(d.chainIndex) !== String(chainIndex)) return null;
  const price = Number(d.price), maxPrice = Number(d.maxPrice);
  if (![price, maxPrice].every(n => Number.isFinite(n) && n > 0)) return null;
  return {
    price,
    ath:              maxPrice,
    atl:              parseFloat(d.minPrice || 0),
    price_vs_ath_pct: price / maxPrice * 100,
    price_change_5m:  pct(d.priceChange5M),
    price_change_1h:  pct(d.priceChange1H),
    volume_5m:        pct(d.volume5M),
    volume_1h:        pct(d.volume1H),
    holders:          int(d.holders),
    market_cap:       pct(d.marketCap),
    liquidity:        pct(d.liquidity),
  };
}

/**
 * Fetch all three in parallel — use this during screening enrichment.
 */
export async function getFullTokenAnalysis(tokenAddress, chainIndex = CHAIN_SOLANA) {
  const serverPayload = await getServerOkxEnrichmentOrNull(tokenAddress, chainIndex);
  if (serverPayload) {
    return {
      advanced: serverPayload.advanced || null,
      clusters: Array.isArray(serverPayload.clusters) ? serverPayload.clusters : [],
      price: serverPayload.price || null,
    };
  }

  const [advanced, clusters, price] = await Promise.allSettled([
    getAdvancedInfo(tokenAddress, chainIndex),
    getClusterList(tokenAddress, chainIndex),
    getPriceInfo(tokenAddress, chainIndex),
  ]);
  return {
    advanced: advanced.status === "fulfilled" ? advanced.value : null,
    clusters: clusters.status === "fulfilled" ? clusters.value : [],
    price:    price.status    === "fulfilled" ? price.value    : null,
  };
}
