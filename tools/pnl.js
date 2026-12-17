/**
 * RPC-Native PnL Engine (public-infra path).
 *
 * Live position value (current liquidity + claimable fees) is computed
 * ON-CHAIN via the Meteora DLMM SDK on the configured RPC (defaults to
 * RPC_URL — your Helius endpoint). Deposit history (cost basis,
 * withdrawals, claimed fees) comes ONLY from the Meteora /pnl API
 * (cached, signature-invalidated). Token USD prices come from Jupiter
 * (never cached).
 *
 * pnl_pct_suspicious flag (adopted from yunus-0x):
 *   - priceMissing: solUsd or token X price unavailable (Jupiter outage)
 *   - depositsMissing: cost basis is 0 from Meteora /pnl
 *   When suspicious, exit guards (stop-loss, trailing TP) are suppressed
 *   so we don't act on garbage data.
 *
 * Output shape matches getMyPositions() in dlmm.js so it can be a
 * drop-in replacement when config.pnl.source === "rpc".
 */
import { PublicKey } from "@solana/web3.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import {
  getTrackedPosition,
  markOutOfRange,
  markInRange,
  minutesOutOfRange,
  repairTrackedDeployMetadata,
} from "../state.js";
import { getPnlRpcConnection, resetRpcConnectionsForTests, rpcRead, withScalableAccountReads } from "./rpc.js";

const JUP_SEARCH = "https://datapi.jup.ag/v1/assets/search";
const METEORA_PNL = "https://dlmm.datapi.meteora.ag/positions";

// Lazy SDK load — mirrors tools/dlmm.js (CJS dir-imports break in ESM at import time on Node 24).
let _DLMM = null;
async function loadDlmmSdk() {
  if (!_DLMM) {
    const mod = await import("@meteora-ag/dlmm");
    _DLMM = mod.default;
  }
  return _DLMM;
}

export function getPnlConnection() {
  return getPnlRpcConnection();
}

// Allow tests / hot-reload paths to reset the connection.
export function resetPnlConnection() {
  resetRpcConnectionsForTests();
}

function safeNum(value) {
  const n = parseFloat(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}
function maybeNum(value) {
  if (value == null || value === "") return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}
function round(value, decimals = 4) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}
function unique(arr) {
  return [...new Set(arr.filter(Boolean))];
}

// ─── Meteora /pnl per pool (deposit history) ────────────────────
// Exported for callers that need raw deposit data (e.g. dlmm.js fallback).

// v2.9.2: Track last-seen active bin per pool for dynamic cache TTL.
// Keyed by pool address → { activeBin, at }.
const _poolBinTracker = new Map();

// v2.9.2: Bin-jump spike filter — track previous derived PnL + token price
// per position to detect bin-driven spikes (PnL jumps without price change).
// Keyed by position address → { prevPnlPct, prevPriceX, spikeConfirmCount, spikeActive }.
const _spikeTracker = new Map();

/**
 * Detect a bin-driven spike: derived PnL jumps > threshold in 1 tick while
 * token price changed < minPriceChangePct. Returns { isSpike, confirmCount, spikeActive }.
 */
function detectBinSpike(positionAddr, derivedPct, tokenPriceUsd, cfg) {
  if (!cfg?.binSpikeFilterEnabled) return { isSpike: false, confirmCount: 0, spikeActive: false };
  const jumpThreshold = Number(cfg?.binSpikeJumpThresholdPct ?? 5);
  const minPriceChange = Number(cfg?.binSpikeMinPriceChangePct ?? 1);
  const confirmTicks = Math.max(1, Number(cfg?.binSpikeConfirmTicks ?? 3));

  const prev = _spikeTracker.get(positionAddr);
  if (!prev) {
    _spikeTracker.set(positionAddr, { prevPnlPct: derivedPct, prevPriceX: tokenPriceUsd, spikeConfirmCount: 0, spikeActive: false });
    return { isSpike: false, confirmCount: 0, spikeActive: false };
  }

  const pnlJump = Math.abs(derivedPct - prev.prevPnlPct);
  const priceChangePct = prev.prevPriceX > 0
    ? Math.abs((tokenPriceUsd - prev.prevPriceX) / prev.prevPriceX) * 100
    : 0;

  const isSpike = pnlJump > jumpThreshold && priceChangePct < minPriceChange;

  let spikeConfirmCount = prev.spikeConfirmCount;
  let spikeActive = prev.spikeActive;

  if (isSpike) {
    spikeConfirmCount++;
    if (spikeConfirmCount >= confirmTicks) {
      spikeActive = true;
    }
  } else {
    // If PnL drops back or price moves, reset
    spikeConfirmCount = 0;
    spikeActive = false;
  }

  _spikeTracker.set(positionAddr, { prevPnlPct: derivedPct, prevPriceX: tokenPriceUsd, spikeConfirmCount, spikeActive });

  return { isSpike, confirmCount: spikeConfirmCount, spikeActive };
}

export function _resetSpikeTrackerForTests() {
  _spikeTracker.clear();
}

/**
 * Compute the effective cache TTL based on dynamic-cache config and bin movement.
 * When bins are moving fast (>= threshold), the TTL shrinks to minSec to get
 * fresher reported PnL. Otherwise the base TTL applies.
 */
function computeEffectiveTtlMs(flat, baseTtlSec, dynEnabled, dynMinSec, dynMoveThresholdPct) {
  if (!dynEnabled) return Math.max(0, baseTtlSec) * 1000;
  const baseMs = Math.max(0, baseTtlSec) * 1000;
  const minMs = Math.max(0, dynMinSec) * 1000;
  const threshold = Math.max(0, dynMoveThresholdPct);

  // Check each position's bin movement since last poll
  let volatile = false;
  for (const f of flat) {
    if (f.active == null || f.binStep == null) continue;
    const key = f.pool;
    const prev = _poolBinTracker.get(key);
    const curBin = f.active;
    const step = f.binStep / 10000; // bin_step bps → fraction (e.g. 100 → 0.01 = 1%)
    if (prev && prev.activeBin != null) {
      const binDelta = Math.abs(curBin - prev.activeBin);
      const movePct = binDelta * step * 100; // e.g. 5 bins × 1% = 5%
      if (movePct >= threshold) {
        volatile = true;
        break;
      }
    }
    _poolBinTracker.set(key, { activeBin: curBin, at: Date.now() });
  }
  return volatile ? minMs : baseMs;
}

async function fetchDlmmPnlResult(poolAddress, walletAddress) {
  const url = `${METEORA_PNL}/${poolAddress}/pnl?user=${walletAddress}&status=open&pageSize=100&page=1`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      log("pnl_api", `HTTP ${res.status} for pool ${poolAddress.slice(0, 8)}`);
      return { ok: false, byPosition: null, error_code: `http_${res.status}` };
    }
    const data = await res.json();
    const positions = data.positions || data.data || [];
    if (!Array.isArray(positions)) return { ok: false, byPosition: null, error_code: "malformed_response" };
    const byAddress = {};
    for (const p of positions) {
      const addr = p.positionAddress || p.address || p.position;
      if (addr) byAddress[addr] = p;
    }
    return { ok: true, byPosition: byAddress, error_code: null };
  } catch (e) {
    const errorCode = e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : "fetch_failed";
    log("pnl_api", `Fetch ${errorCode} for pool ${poolAddress.slice(0, 8)}`);
    return { ok: false, byPosition: null, error_code: errorCode };
  }
}

export async function fetchDlmmPnlForPool(poolAddress, walletAddress) {
  const result = await fetchDlmmPnlResult(poolAddress, walletAddress);
  return result.ok ? result.byPosition : {};
}

// ─── Jupiter prices (never cached) ──────────────────────────────
async function getJupiterPrices(mints) {
  const list = unique(mints.map((m) => String(m).trim()));
  if (!list.length) return {};
  try {
    const res = await fetch(`${JUP_SEARCH}?query=${list.join(",")}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`Jupiter ${res.status}`);
    const assets = await res.json();
    const out = {};
    for (const a of assets) out[a.id] = maybeNum(a.usdPrice);
    return out;
  } catch (e) {
    log("pnl_price", `Jupiter price fetch failed: ${e.message}`);
    return {};
  }
}

// ─── Deposit-history cache (sig-invalidated + TTL) ──────────────
// Deposits/withdrawals/claimed fees only change on a position tx; feePerTvl24h
// is a slow 24h pool stat. Cache per pool, refetch when any tracked position's
// latest signature changes or the TTL lapses.
const _meteoraCache = new Map(); // pool -> { at, generation, fetchKind, byPosition, sigByPosition }
const _meteoraRefresh = new Map(); // pool -> { inFlight, inFlightKind, lastAttemptAt, lastSuccessAt }
let _meteoraGeneration = 0;
export const POSITIVE_EXIT_REFRESH_COOLDOWN_MS = 30_000;
const _poolNameCache = new Map(); // pool address -> name (TTL 10m)
let _pollCount = 0;

export function _resetPnlCacheForTests() {
  _meteoraCache.clear();
  _meteoraRefresh.clear();
  _meteoraGeneration = 0;
  _poolNameCache.clear();
  _pollCount = 0;
}

export function _getMeteoraCacheForTests(poolAddress) {
  return _meteoraCache.get(poolAddress) ?? null;
}

const POOL_NAME_TTL_MS = 10 * 60 * 1000;
async function lookupPoolName(poolAddress) {
  const key = String(poolAddress);
  const cached = _poolNameCache.get(key);
  if (cached && Date.now() - cached.at < POOL_NAME_TTL_MS) return cached.name;
  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${key}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const tokenX = data?.token_x?.symbol || null;
    const tokenY = data?.token_y?.symbol || "SOL";
    const name = data?.name || (tokenX ? `${tokenX}-${tokenY}` : null);
    _poolNameCache.set(key, { at: Date.now(), name });
    return name;
  } catch {
    _poolNameCache.set(key, { at: Date.now(), name: null });
    return null;
  }
}

async function getLatestSig(conn, addr) {
  try {
    const sigs = await rpcRead(connection => connection.getSignaturesForAddress(new PublicKey(addr), { limit: 1 }), {
      primary: conn, operationName: "pnl_latest_signature",
    });
    return sigs?.[0]?.signature ?? null;
  } catch (err) {
    // Distinguish fetch-failure from no-signature: return undefined so cache
    // validation doesn't treat null===null as a match during RPC outages
    log("pnl_warn", `getSignaturesForAddress failed for ${addr?.slice(0, 8)}: ${err?.message || err}`);
    return undefined;
  }
}

export async function getMeteoraData(conn, walletAddress, flat) {
  const baseTtlSec = Math.max(0, Number(config.pnl?.depositCacheTtlSec ?? 60));
  const dynEnabled = config.pnl?.dynamicCacheTtlEnabled ?? true;
  const dynMinSec = Math.max(0, Number(config.pnl?.dynamicCacheTtlMinSec ?? 15));
  const dynMoveThresholdPct = Math.max(0, Number(config.pnl?.dynamicCacheTtlMoveThresholdPct ?? 3));
  const ttlMs = computeEffectiveTtlMs(flat, baseTtlSec, dynEnabled, dynMinSec, dynMoveThresholdPct);
  const positionsByPool = new Map();
  for (const f of flat) {
    if (!positionsByPool.has(f.pool)) positionsByPool.set(f.pool, []);
    positionsByPool.get(f.pool).push(f.position);
  }

  const byPosition = {};
  const provenanceByPosition = {};
  await Promise.all([...positionsByPool.entries()].map(async ([pool, positionAddrs]) => {
    const cached = _meteoraCache.get(pool);
    const sigByPosition = {};
    await Promise.all(positionAddrs.map(async (addr) => {
      sigByPosition[addr] = await getLatestSig(conn, addr);
    }));

    // A newly created position can precede the indexer's first deposit. No
    // subsequent signature is needed for that deposit to become visible.
    const cacheLifetime = rows => positionAddrs.every(addr => {
      const total = rows?.[addr]?.allTimeDeposits?.total;
      return safeNum(total?.usd) > 0 && (!config.management.solMode || safeNum(total?.sol) > 0);
    }) ? ttlMs : Math.min(ttlMs, 2_000);
    const ageOk = cached && Date.now() - cached.at < cacheLifetime(cached.byPosition);
    // sigsMatch only when all sigs are non-undefined (fetch succeeded) and equal cached
    const sigsFetchOk = positionAddrs.every((a) => sigByPosition[a] !== undefined);
    const sigsMatch = cached && sigsFetchOk && positionAddrs.every((a) => cached.sigByPosition?.[a] === sigByPosition[a]);

    let data;
    let entry = cached;
    let cacheStatus = "cache_hit";
    let authorityValid = !!(ageOk && sigsMatch);
    if (ageOk && sigsMatch) {
      data = cached.byPosition;
    } else {
      const refreshState = _meteoraRefresh.get(pool) ?? { inFlight: null, inFlightKind: null, lastAttemptAt: 0, lastSuccessAt: 0 };
      let fetched;
      if (refreshState.inFlight) {
        // Join the owner, which alone publishes the new generation. Never
        // stamp another scan's signature set onto an older response.
        await refreshState.inFlight;
        entry = _meteoraCache.get(pool);
        data = entry?.byPosition ?? {};
        authorityValid = !!entry && entry !== cached && sigsFetchOk &&
          positionAddrs.every(a => entry.sigByPosition?.[a] === sigByPosition[a]);
      } else {
        refreshState.inFlightKind = "ordinary";
        refreshState.inFlight = fetchDlmmPnlResult(pool, walletAddress);
        _meteoraRefresh.set(pool, refreshState);
        try {
          fetched = await refreshState.inFlight;
        } finally {
          refreshState.inFlight = null;
          refreshState.inFlightKind = null;
        }
      }
      if (fetched?.ok) {
        entry = { at: Date.now(), generation: ++_meteoraGeneration, fetchKind: "fresh_fetch", byPosition: fetched.byPosition, sigByPosition };
        _meteoraCache.set(pool, entry);
        data = fetched.byPosition;
        cacheStatus = "fresh_fetch";
        authorityValid = true;
      } else if (fetched) {
        data = cached?.byPosition ?? {};
        entry = cached ?? null;
        cacheStatus = cached ? "cache_hit" : null;
        authorityValid = false;
      }
    }
    if (entry?.fetchKind === "forced_refresh" && !entry.forcedExposed) cacheStatus = "forced_refresh";
    const now = Date.now();
    for (const addr of positionAddrs) {
      byPosition[addr] = data[addr] || null;
      provenanceByPosition[addr] = {
        reported_pnl_observed_at: entry ? new Date(entry.at).toISOString() : null,
        reported_pnl_cache_status: cacheStatus,
        reported_pnl_cache_age_ms: entry ? Math.max(0, now - entry.at) : null,
        reported_pnl_cache_ttl_ms: cacheLifetime(data),
        reported_pnl_source: "meteora_pnl_api",
        reported_pnl_generation: entry?.generation ?? null,
        reported_pnl_authority_valid: authorityValid,
      };
    }
    if (cacheStatus === "forced_refresh") entry.forcedExposed = true;
  }));

  return { byPosition, provenanceByPosition };
}

export function requestMeteoraPnlRefresh({ poolAddress, walletAddress, positionAddress, now = Date.now(), force = false } = {}) {
  const pool = typeof poolAddress === "string" ? poolAddress.trim() : "";
  const wallet = typeof walletAddress === "string" ? walletAddress.trim() : "";
  const position = typeof positionAddress === "string" ? positionAddress.trim() : "";
  if (!pool || !wallet || !position) return { status: "failed", error_code: "invalid_identity", promise: null };

  const state = _meteoraRefresh.get(pool) ?? { inFlight: null, inFlightKind: null, lastAttemptAt: 0, lastSuccessAt: 0 };
  if (state.inFlight) return { status: "in_flight", promise: state.inFlight };
  const cached = _meteoraCache.get(pool);
  const latestRefreshAt = Math.max(state.lastAttemptAt, state.lastSuccessAt, cached?.at ?? 0);
  if (!force && now - latestRefreshAt < POSITIVE_EXIT_REFRESH_COOLDOWN_MS) return { status: "cooldown", promise: null };

  const generation = ++_meteoraGeneration;
  state.lastAttemptAt = now;
  state.inFlightKind = "forced";
  state.inFlight = (async () => {
    const startedAt = Date.now();
    const fetched = await fetchDlmmPnlResult(pool, wallet);
    if (!fetched.ok) return { status: "failed", error_code: fetched.error_code, duration_ms: Date.now() - startedAt };
    if (!Object.hasOwn(fetched.byPosition, position)) {
      return { status: "failed", error_code: "position_missing", duration_ms: Date.now() - startedAt };
    }
    const current = _meteoraCache.get(pool);
    if (!current || generation > (current.generation ?? 0)) {
      _meteoraCache.set(pool, {
        at: Date.now(),
        generation,
        fetchKind: "forced_refresh",
        forcedExposed: false,
        byPosition: fetched.byPosition,
        sigByPosition: current?.sigByPosition ?? {},
      });
    }
    const installed = _meteoraCache.get(pool)?.generation === generation;
    if (!installed) return { status: "superseded", error_code: "newer_cache_entry", duration_ms: Date.now() - startedAt };
    state.lastSuccessAt = Date.now();
    return { status: "succeeded", error_code: null, duration_ms: Date.now() - startedAt };
  })().finally(() => {
    state.inFlight = null;
    state.inFlightKind = null;
  });
  _meteoraRefresh.set(pool, state);
  return { status: "requested", promise: state.inFlight };
}

function mapEntries(map) {
  return map instanceof Map ? [...map.entries()] : Object.entries(map || {});
}

function readFreshBinStep(info) {
  for (const value of [
    info?.lbPair?.binStep,
    info?.lbPair?.bin_step,
    info?.lbPair?.parameters?.binStep,
    info?.lbPair?.parameters?.bin_step,
    info?.binStep,
    info?.bin_step,
  ]) {
    const number = maybeNum(value?.toString?.() ?? value);
    if (number != null && number > 0) return number;
  }
  return null;
}

function deterministicId(prefix, content) {
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(JSON.stringify(content))) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }
  return `${prefix}_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function scanIdentity(walletAddress, sourceObservedAt, entries) {
  return deterministicId("scan", [walletAddress, sourceObservedAt, entries]);
}

// ─── Build the shaped position object (matches getMyPositions output) ──
// Exported for unit testing — pure function, no I/O.
export function buildPosition(f, prices, solUsd, meteora, solMode, provenance = null, mutateRangeState = true) {
  const priceXInput = f.baseMint ? prices?.[f.baseMint] : null;
  const priceX = maybeNum(priceXInput) ?? 0;
  const solPrice = maybeNum(solUsd);

  const xHuman = safeNum(f.xRaw) / 10 ** f.decX;
  const yHuman = safeNum(f.yRaw) / 10 ** f.decY;
  const tokenValueUsd = xHuman * priceX;
  const solValueUsd = yHuman * (solPrice ?? 0);
  const balancesUsd = tokenValueUsd + solValueUsd;
  const balancesSol = solPrice ? balancesUsd / solPrice : yHuman;

  const feeXHuman = safeNum(f.feeXRaw) / 10 ** f.decX;
  const feeYHuman = safeNum(f.feeYRaw) / 10 ** f.decY;
  const claimableUsd = feeXHuman * priceX + feeYHuman * (solPrice ?? 0);
  const claimableSol = solPrice ? claimableUsd / solPrice : feeYHuman;

  const depositsUsd = safeNum(meteora?.allTimeDeposits?.total?.usd);
  const depositsSol = safeNum(meteora?.allTimeDeposits?.total?.sol);
  const withdrawUsd = safeNum(meteora?.allTimeWithdrawals?.total?.usd);
  const withdrawSol = safeNum(meteora?.allTimeWithdrawals?.total?.sol);
  const claimedUsd = safeNum(meteora?.allTimeFees?.total?.usd);
  const claimedSol = safeNum(meteora?.allTimeFees?.total?.sol);

  // depositsMissing gate: when Meteora deposit cache is empty (common for
  // freshly-deployed positions, depositCacheTtlSec window), the cost basis is
  // unknown.  Computing PnL from balances alone produces garbage (shows
  // position value as PnL).  Set PnL to 0 instead — pnlPctSuspicious stays
  // true so the SL fail-safe in state.js still runs.
  const depositsMissing = (solMode ? depositsSol : depositsUsd) <= 0;

  // Token appreciation is diagnostic only. It is not the LP's return.
  const tracked = getTrackedPosition(f.position);
  const ageFromState = tracked?.deployed_at
    ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
    : null;
  const ageMinutes = meteora?.createdAt ? Math.floor((Date.now() - meteora.createdAt * 1000) / 60000) : ageFromState;

  let fallbackPnl = null;
  let pnlFallbackTag = null;
  const fallbackEnabled = config.pnl?.depositsMissingFallbackEnabled ?? true;
  const fallbackMaxAge = Math.max(0, Number(config.pnl?.depositsMissingFallbackMaxAgeMin ?? 10));
  const fallbackFloor = Number(config.pnl?.depositsMissingFallbackFloorPct ?? 0);
  if (depositsMissing && fallbackEnabled && ageMinutes != null && ageMinutes <= fallbackMaxAge) {
    const deployPx = maybeNum(tracked?.deploy_price_x_usd);
    if (deployPx != null && deployPx > 0 && priceX > 0) {
      fallbackPnl = ((priceX - deployPx) / deployPx) * 100;
      if (fallbackPnl < fallbackFloor) fallbackPnl = fallbackFloor;
      pnlFallbackTag = "deposits_missing_price_proxy";
    }
  }

  const pnlUsd = depositsUsd > 0 ? balancesUsd + withdrawUsd + claimableUsd + claimedUsd - depositsUsd : 0;
  const pnlSol = depositsSol > 0 ? balancesSol + withdrawSol + claimableSol + claimedSol - depositsSol : 0;
  const pctUsd = depositsMissing ? 0 : depositsUsd > 0 ? (pnlUsd / depositsUsd) * 100 : null;
  const pctSol = depositsMissing ? 0 : depositsSol > 0 ? (pnlSol / depositsSol) * 100 : null;

  const ourPct = solMode ? pctSol : pctUsd;

  // pnl_pct_diff is the gap vs Meteora's precomputed pct — kept ONLY as a
  // logged diagnostic. It's NOT used to gate exits: Meteora's pct comes from
  // the deposit cache (stale up to depositCacheTtlSec) while ourPct is fresh
  // every poll, so on a fast move the gap inflates and would falsely
  // suppress STOP_LOSS / TRAILING_TP exactly when they matter.
  const reportedPct = solMode ? maybeNum(meteora?.pnlSolPctChange) : maybeNum(meteora?.pnlPctChange);
  const pnlPctDiff = reportedPct != null ? Math.abs(ourPct - reportedPct) : null;

  // On-chain amounts are authoritative; a tick is "suspicious" (don't act on
  // it) only when we couldn't price it. Guards against:
  //  - Jupiter outage → solUsd/priceX missing → balances collapse → false STOP_LOSS
  //  - missing Meteora deposits → 0 cost basis → garbage pnl / inflated value
  const holdsTokenX = xHuman > 0 || feeXHuman > 0;
  const priceMissing = !(solPrice > 0) || (holdsTokenX && !!f.baseMint && !(priceX > 0));
  const pnlPctSuspicious = priceMissing || depositsMissing;
  if (pnlPctSuspicious) {
    log("pnl_warn", `${f.position.slice(0, 8)} suspicious tick — priceMissing=${priceMissing} depositsMissing=${depositsMissing} (solUsd=${solUsd}, priceX=${priceX})`);
  }

  // v2.9.2: Bin-jump spike filter — detect when derived PnL jumps > threshold
  // while token price barely changed. Such spikes are bin-driven (not real
  // value changes) and should not trigger positive exits until confirmed.
  const spikeResult = pnlPctSuspicious ? { spikeActive: false, confirmCount: 0, isSpike: false }
    : detectBinSpike(f.position, ourPct ?? 0, priceX, config.pnl);

  const inRange = f.active != null && f.lower != null && f.upper != null
    ? f.active >= f.lower && f.active <= f.upper
    : (meteora ? !meteora.isOutOfRange : true);

  if (mutateRangeState) {
    if (inRange) markInRange(f.position);
    else markOutOfRange(f.position);
  }

  return {
    position:                f.position,
    pool:                    f.pool,
    pair:                    tracked?.pool_name || (meteora ? `${meteora.tokenX ?? "?"}/${meteora.tokenY ?? "SOL"}` : "?/SOL"),
    base_mint:               f.baseMint,
    lower_bin:               f.lower ?? tracked?.bin_range?.min ?? null,
    upper_bin:               f.upper ?? tracked?.bin_range?.max ?? null,
    active_bin:              f.active ?? tracked?.bin_range?.active ?? null,
    bin_step:                f.binStep ?? null,
    in_range:                inRange,
    unclaimed_fees_usd:      round(solMode ? claimableSol : claimableUsd),
    unclaimed_fees_true_usd: round(claimableUsd),
    total_value_usd:         round(solMode ? balancesSol : balancesUsd),
    total_value_true_usd:    round(balancesUsd),
    token_value_usd:         tokenValueUsd,
    sol_value_usd:           solValueUsd,
    collected_fees_usd:      round(solMode ? claimedSol : claimedUsd),
    collected_fees_true_usd: round(claimedUsd),
    pnl_usd:                 depositsMissing ? null : round(solMode ? pnlSol : pnlUsd),
    pnl_true_usd:            depositsUsd > 0 && !priceMissing ? round(pnlUsd) : null,
    pnl_sol:                 depositsSol > 0 && !priceMissing ? round(pnlSol) : null,
    pnl_currency:            solMode ? "SOL" : "USD",
    pnl_pct:                 round(ourPct, 2),
    pnl_pct_derived:         round(ourPct, 2),
    pnl_pct_diff:            pnlPctDiff != null ? round(pnlPctDiff, 2) : null,
    pnl_pct_suspicious:      !!pnlPctSuspicious,
    pnl_fallback:            pnlFallbackTag,
    price_proxy_pct:         fallbackPnl,
    bin_driven_spike:        spikeResult.spikeActive,
    bin_spike_confirm_count: spikeResult.confirmCount,
    bin_spike_detected:      spikeResult.isSpike,
    valuation_complete:      !priceMissing,
    reported_pnl_pct:        reportedPct != null ? round(reportedPct, 2) : null,
    reported_pnl_pct_raw:    reportedPct,
    reported_pnl_observed_at: provenance?.reported_pnl_observed_at ?? null,
    reported_pnl_cache_status: provenance?.reported_pnl_cache_status ?? null,
    reported_pnl_cache_age_ms: provenance?.reported_pnl_cache_age_ms ?? null,
    reported_pnl_cache_ttl_ms: provenance?.reported_pnl_cache_ttl_ms ?? null,
    reported_pnl_source:     provenance?.reported_pnl_source ?? null,
    reported_pnl_generation: provenance?.reported_pnl_generation ?? null,
    reported_pnl_authority_valid: provenance?.reported_pnl_authority_valid ?? null,
    derived_pnl_pct_raw:     ourPct,
    price_x_usd_raw:         priceX,
    sol_usd_raw:             solPrice,
    balances_usd_raw:        balancesUsd,
    claimable_usd_raw:       claimableUsd,
    deposits_usd_raw:        depositsUsd,
    deposits_sol_raw:        depositsSol,
    withdraw_usd_raw:        withdrawUsd,
    claimed_usd_raw:         claimedUsd,
    deposits_missing_raw:    depositsMissing,
    price_missing_raw:       priceMissing,
    pnl_inputs_raw: {
      price_x_usd: priceX,
      sol_usd: solPrice,
      x_raw: f.xRaw ?? null,
      y_raw: f.yRaw ?? null,
      decimals_x: f.decX,
      decimals_y: f.decY,
      x_usd: tokenValueUsd,
      y_usd: solValueUsd,
      balances_usd: balancesUsd,
      claimable_usd: claimableUsd,
      deposits_usd: depositsUsd,
      withdraw_usd: withdrawUsd,
      claimed_usd: claimedUsd,
      x_human: xHuman,
      y_human: yHuman,
      fee_x_human: feeXHuman,
      fee_y_human: feeYHuman,
      deposits_missing: depositsMissing,
      price_missing: priceMissing,
    },
    fee_per_tvl_24h:         meteora ? Math.round(safeNum(meteora.feePerTvl24h) * 100) / 100 : null,
    age_minutes:             ageMinutes,
    minutes_out_of_range:    minutesOutOfRange(f.position),
    instruction:             tracked?.instruction ?? null,
  };
}

// ─── Main entry: compute positions from public infra ────────────
// Returns the same shape as getMyPositions(), or throws so the caller can
// fall back to the existing Meteora-API/portfolio path.
export async function computePositions(walletAddress) {
  const solMode = !!config.management?.solMode;
  const SOL_MINT = config.tokens.SOL;
  const conn = getPnlConnection();
  const DLMM = await loadDlmmSdk();
  let fallbackUsed = false;

  const map = await rpcRead(
    connection => DLMM.getAllLbPairPositionsByUser(withScalableAccountReads(connection), new PublicKey(walletAddress)),
    { primary: conn, operationName: "pnl_wallet_positions", onFallback: () => { fallbackUsed = true; } },
  );
  _pollCount++;
  if (_pollCount % 20 === 1) {
    const n = [...mapEntries(map)].reduce((s, [, i]) => s + (i?.lbPairPositionsData?.length ?? 0), 0);
    log("pnl_tick", `RPC poller alive — ${n} position(s) tracked (tick #${_pollCount})`);
  }

  const flat = [];
  for (const [lbPairKey, info] of mapEntries(map)) {
    const decX = info?.tokenX?.mint?.decimals ?? 9;
    const decY = info?.tokenY?.mint?.decimals ?? 9;
    const baseMint = info?.tokenX?.mint?.address?.toString?.() ?? null;
    const active = info?.lbPair?.activeId ?? null;
    const binStep = readFreshBinStep(info);
    for (const p of info?.lbPairPositionsData || []) {
      const d = p.positionData || {};
      flat.push({
        position: p.publicKey.toString(),
        pool: lbPairKey,
        baseMint,
        decX,
        decY,
        active,
        binStep,
        lower: d.lowerBinId ?? null,
        upper: d.upperBinId ?? null,
        xRaw: d.totalXAmount,
        yRaw: d.totalYAmount,
        feeXRaw: d.feeX?.toString?.() ?? d.feeX ?? 0,
        feeYRaw: d.feeY?.toString?.() ?? d.feeY ?? 0,
      });
    }
  }

  if (flat.length === 0) {
    const sourceObservedAt = new Date().toISOString();
    return {
      wallet: walletAddress, total_positions: 0, positions: [], source: fallbackUsed ? "rpc_fallback" : "rpc",
      scan_id: scanIdentity(walletAddress, sourceObservedAt, []),
      source_observed_at: sourceObservedAt,
      fetched_at: sourceObservedAt,
      scan_complete: !fallbackUsed,
      scan_error: fallbackUsed ? "fallback_provider_non_authoritative" : null,
    };
  }

  const [prices, meteoraResult] = await Promise.all([
    getJupiterPrices([SOL_MINT, ...flat.map((f) => f.baseMint)]),
    getMeteoraData(conn, walletAddress, flat),
  ]);
  const solUsd = prices[SOL_MINT] ?? null;
  const sourceObservedAt = new Date().toISOString();
  const scanId = scanIdentity(walletAddress, sourceObservedAt, flat.map((f) => [f.pool, f.position, f.active, f.lower, f.upper, f.binStep]));

  // Resolve pool names for untracked positions in parallel (tracked ones use state.json)
  const uniquePools = [...new Set(flat.map((f) => f.pool))];
  const poolNameByPool = {};
  await Promise.all(uniquePools.map(async (pool) => {
    const tracked = flat.find((f) => f.pool === pool);
    const trackedPos = tracked ? getTrackedPosition(tracked.position) : null;
    if (trackedPos?.pool_name) {
      poolNameByPool[pool] = trackedPos.pool_name;
    } else {
      poolNameByPool[pool] = await lookupPoolName(pool);
    }
  }));

  const positions = flat.map((f) => {
    const built = buildPosition(
      f, prices, solUsd, meteoraResult.byPosition[f.position], solMode,
      meteoraResult.provenanceByPosition[f.position], !fallbackUsed,
    );
    Object.assign(built, {
      scan_id: scanId,
      source_observed_at: sourceObservedAt,
      scan_complete: !fallbackUsed,
      scan_error: fallbackUsed ? "fallback_provider_non_authoritative" : null,
    });
    built.source_observation_id = deterministicId("obs", [
      scanId, sourceObservedAt, built.position, built.active_bin, built.lower_bin,
      built.upper_bin, built.bin_step, built.pnl_inputs_raw?.price_x_usd,
      built.pnl_inputs_raw?.sol_usd, built.pnl_inputs_raw?.x_human,
      built.pnl_inputs_raw?.y_human, built.pnl_inputs_raw?.x_raw,
      built.pnl_inputs_raw?.y_raw, built.pnl_inputs_raw?.decimals_x,
      built.pnl_inputs_raw?.decimals_y, built.pnl_inputs_raw?.balances_usd,
      built.pnl_inputs_raw?.claimable_usd, built.pnl_inputs_raw?.deposits_usd,
      built.pnl_inputs_raw?.withdraw_usd, built.pnl_inputs_raw?.claimed_usd,
       built.pnl_pct, built.pnl_true_usd,
       built.reported_pnl_pct_raw, built.reported_pnl_observed_at, built.reported_pnl_generation,
      built.pnl_pct_suspicious, built.price_missing_raw, built.deposits_missing_raw,
    ]);
    const tracked = getTrackedPosition(f.position);
    if (!tracked?.pool_name && poolNameByPool[f.pool]) {
      built.pair = poolNameByPool[f.pool];
    }
    // v2.9.2: capture deploy-time prices for depositsMissing fallback PnL.
    // On the first PnL observation after deploy, store the current token
    // and SOL prices as deploy-price reference if not already set.
    if (tracked && !(Number(tracked.deploy_price_x_usd) > 0) && built.price_x_usd_raw > 0) {
      repairTrackedDeployMetadata(f.position, {
        deploy_price_x_usd: built.price_x_usd_raw,
        deploy_sol_usd: built.sol_usd_raw,
      });
    }
    return built;
  });

  const fetchedAt = new Date().toISOString();
  for (const position of positions) position.fetched_at = fetchedAt;
  return {
    wallet: walletAddress,
    total_positions: positions.length,
    positions,
    source: fallbackUsed ? "rpc_fallback" : "rpc",
    scan_id: scanId,
    source_observed_at: sourceObservedAt,
    fetched_at: fetchedAt,
    scan_complete: !fallbackUsed,
    scan_error: fallbackUsed ? "fallback_provider_non_authoritative" : null,
  };
}
