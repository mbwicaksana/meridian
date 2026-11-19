import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { config } from "./config.js";
import { log } from "./logger.js";
import { listSmartWallets } from "./smart-wallets.js";
import { studyTopLPers } from "./tools/study.js";
import { getWalletPositions } from "./tools/dlmm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SMART_WALLETS_PATH = path.join(__dirname, "smart-wallets.json");
const HISTORY_PATH = path.join(__dirname, "smart-wallet-refresh-history.json");
const LOCK_PATH = path.join(__dirname, ".smart-wallet-refresh.lock");
const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
const HISTORY_LIMIT = 200;
let _refreshBusy = false;

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function avg(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function studyPoolsWithSecondPass(pools, {
  study = studyTopLPers,
  wait = delay,
  delayMs = 2500,
  limit = 10,
} = {}) {
  const successes = [];
  const firstPassFailures = [];
  const secondPassFailures = [];
  const attempts = [];
  const call = async (pool, pass) => {
    try {
      const studied = await study({ pool_address: pool.pool, limit });
      successes.push({ pool, lpers: studied.lpers || [] });
      attempts.push({ pool: pool.pool, pass, success: true, error: null });
      return true;
    } catch (error) {
      attempts.push({ pool: pool.pool, pass, success: false, error });
      return false;
    }
  };
  const paced = async (pool, pass, hasNext) => {
    const success = await call(pool, pass);
    if (hasNext && delayMs > 0) await wait(delayMs);
    return success;
  };

  for (let index = 0; index < pools.length; index++) {
    const pool = pools[index];
    const success = await call(pool, 1);
    if (!success) firstPassFailures.push(pool);
    if ((index < pools.length - 1 || firstPassFailures.length > 0) && delayMs > 0) await wait(delayMs);
  }
  for (let index = 0; index < firstPassFailures.length; index++) {
    const pool = firstPassFailures[index];
    if (!await paced(pool, 2, index < firstPassFailures.length - 1)) secondPassFailures.push(pool);
  }
  return {
    successes,
    firstPassFailures,
    secondPassFailures,
    attempts,
    recovered: firstPassFailures.length - secondPassFailures.length,
  };
}

function safeReadJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, filePath);
}

function normalizeStrategy(value) {
  const v = String(value || "").trim().toLowerCase();
  if (!v) return null;
  if (v.includes("bidask") || v.includes("bid_ask") || v.includes("bid-ask")) return "bid_ask";
  if (v.includes("spot")) return "spot";
  return null;
}

function isRateLimitError(error) {
  const msg = String(error?.message || error || "").toLowerCase();
  return msg.includes("rate limit") || msg.includes("429");
}

function shortAddress(address) {
  const value = String(address || "");
  if (value.length <= 10) return value;
  return `${value.slice(0, 8)}...`;
}

// Treat a lock file as stale if its recorded PID is no longer alive on the
// host. Without this check, a process that crashes / is SIGKILLed mid-refresh
// leaves a permanent zombie lock that blocks every subsequent refresh.
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 doesn't actually send a signal — it just probes whether the
    // process exists and we have permission to signal it. Throws ESRCH when
    // the PID is gone, EPERM when alive but owned by another user (still
    // "alive" for our purposes — don't reclaim).
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "EPERM") return true;
    return false;
  }
}

function readLockPid() {
  try {
    const raw = fs.readFileSync(LOCK_PATH, "utf8");
    const pid = Number.parseInt(raw.trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function acquireRefreshLock() {
  try {
    fs.writeFileSync(LOCK_PATH, String(process.pid), { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") return false;
    // Lock exists — check if owner is still alive. If yes, real contention
    // and we should back off. If no (stale/zombie lock), reclaim atomically.
    const pid = readLockPid();
    if (pid != null && isProcessAlive(pid)) return false;
    log("smart_wallet_refresh", `Reclaiming stale refresh lock from dead PID ${pid ?? "<unparseable>"}`);
    try {
      fs.unlinkSync(LOCK_PATH);
    } catch {
      // Another process may have already reclaimed; fall through to wx retry.
    }
    try {
      fs.writeFileSync(LOCK_PATH, String(process.pid), { flag: "wx" });
      return true;
    } catch {
      return false;
    }
  }
}

function releaseRefreshLock() {
  try {
    if (fs.existsSync(LOCK_PATH)) fs.unlinkSync(LOCK_PATH);
  } catch {
    // ignore
  }
}

async function fetchDiscoveryCategory({ category, pageSize = 60 }) {
  const params = new URLSearchParams({
    page_size: String(pageSize),
    timeframe: "24h",
    category,
    filter_by: "pool_type=dlmm",
  });
  const url = `${POOL_DISCOVERY_BASE}/pools?${params.toString()}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`pool discovery ${category} ${res.status}`);
  const payload = await res.json();
  return Array.isArray(payload?.data) ? payload.data : [];
}

function isSolPool(pool) {
  const solMint = config.tokens?.SOL;
  const xMint = pool?.token_x?.address;
  const yMint = pool?.token_y?.address;
  const xSymbol = String(pool?.token_x?.symbol || "").toUpperCase();
  const ySymbol = String(pool?.token_y?.symbol || "").toUpperCase();
  if (solMint && (xMint === solMint || yMint === solMint)) return true;
  return xSymbol === "SOL" || ySymbol === "SOL";
}

function poolFee(pool) {
  return toNumber(pool?.fee) ?? 0;
}

function buildPoolCandidates(topPools, trendingPools) {
  const topSol = topPools.filter(isSolPool).sort((a, b) => poolFee(b) - poolFee(a)).slice(0, 30);
  const trendingSol = trendingPools.filter(isSolPool).slice(0, 30);
  const dedup = new Map();
  for (const pool of [...topSol, ...trendingSol]) {
    if (!pool?.pool_address) continue;
    if (!dedup.has(pool.pool_address)) {
      dedup.set(pool.pool_address, {
        pool: pool.pool_address,
        name: pool.name || pool.pool_address,
        tokenX: pool.token_x?.symbol || null,
        tokenY: pool.token_y?.symbol || null,
      });
    }
  }
  return Array.from(dedup.values());
}

function aggregateWalletMetrics(studyResultByPool) {
  const byWallet = new Map();

  for (const item of studyResultByPool) {
    const pool = item.pool;
    for (const lper of item.lpers || []) {
      const address = lper.owner;
      if (!address) continue;
      const summary = lper.summary || {};
      const totalPositions = Math.max(0, Math.round(toNumber(summary.total_positions) ?? 0));
      const winRate = toNumber(summary.win_rate);
      const winsApprox = winRate != null ? Math.round(winRate * totalPositions) : 0;
      const avgProfit = toNumber(summary.avg_open_pnl_pct);
      const avgHold = toNumber(summary.avg_hold_hours);
      const preferredStrategy = normalizeStrategy(summary.preferred_strategy);
      const positionStrategies = (lper.positions || []).map((position) => normalizeStrategy(position.strategy)).filter(Boolean);
      const inRangeValues = (lper.positions || [])
        .map((position) => toNumber(position.in_range_pct))
        .filter((value) => value != null);
      const inRangeAvg = inRangeValues.length ? avg(inRangeValues) : null;

      if (!byWallet.has(address)) {
        byWallet.set(address, {
          address,
          name: lper.owner_short || shortAddress(address),
          pools: new Set(),
          profits: [],
          holds: [],
          inRanges: [],
          winsApprox: 0,
          totalPositions: 0,
          strategyCounts: new Map(),
        });
      }

      const agg = byWallet.get(address);
      agg.pools.add(pool.pool);
      if (avgProfit != null) agg.profits.push(avgProfit);
      if (avgHold != null) agg.holds.push(avgHold);
      if (inRangeAvg != null) agg.inRanges.push(inRangeAvg);
      agg.winsApprox += Math.max(0, winsApprox);
      agg.totalPositions += totalPositions;

      const strategies = [preferredStrategy, ...positionStrategies].filter(Boolean);
      for (const strategy of strategies) {
        agg.strategyCounts.set(strategy, (agg.strategyCounts.get(strategy) || 0) + 1);
      }
    }
  }

  const result = [];
  for (const agg of byWallet.values()) {
    const strategy = [...agg.strategyCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    result.push({
      address: agg.address,
      name: agg.name,
      pools: [...agg.pools],
      avg_profit_pct: avg(agg.profits),
      avg_hold_hours: avg(agg.holds),
      in_range_pct: avg(agg.inRanges),
      wins_approx: agg.winsApprox,
      total_positions: agg.totalPositions,
      strategy,
    });
  }
  return result;
}

function qualifiesWallet(wallet) {
  const profit = toNumber(wallet.avg_profit_pct);
  const wins = Math.max(0, Math.round(toNumber(wallet.wins_approx) ?? 0));
  const inRangePct = toNumber(wallet.in_range_pct);
  const holdHours = toNumber(wallet.avg_hold_hours);
  const strategy = wallet.strategy;

  if (profit == null || profit < 20) return false;
  if (wins < 2) return false;
  if (inRangePct == null || inRangePct < 80) return false;
  if (holdHours == null || holdHours < 1 || holdHours > 72) return false;
  if (!["bid_ask", "spot"].includes(strategy)) return false;
  return true;
}

async function checkWalletActive(address, cache) {
  if (cache.has(address)) return cache.get(address);
  let active = false;
  try {
    const result = await getWalletPositions({ wallet_address: address });
    active = !result?.error && Number(result?.total_positions || 0) > 0;
  } catch {
    active = false;
  }
  cache.set(address, active);
  return active;
}

function buildRankedList({ qualified, existing, activeByAddress }) {
  const merged = new Map();

  for (const wallet of existing) {
    merged.set(wallet.address, {
      address: wallet.address,
      name: wallet.name || shortAddress(wallet.address),
      category: wallet.category || "smart",
      type: wallet.type || "lp",
      addedAt: wallet.addedAt || new Date().toISOString(),
      source: "existing",
      pools: [],
      avg_profit_pct: null,
      avg_hold_hours: null,
      in_range_pct: null,
      wins_approx: 0,
      strategy: null,
    });
  }

  for (const wallet of qualified) {
    const existingWallet = merged.get(wallet.address);
    const base = existingWallet || {
      address: wallet.address,
      name: wallet.name || shortAddress(wallet.address),
      category: "smart",
      type: "lp",
      addedAt: new Date().toISOString(),
      source: "discovered",
    };
    merged.set(wallet.address, {
      ...base,
      name: base.name || wallet.name || shortAddress(wallet.address),
      source: "discovered",
      pools: wallet.pools,
      avg_profit_pct: wallet.avg_profit_pct,
      avg_hold_hours: wallet.avg_hold_hours,
      in_range_pct: wallet.in_range_pct,
      wins_approx: wallet.wins_approx,
      strategy: wallet.strategy,
    });
  }

  const ranked = [...merged.values()].map((wallet) => {
    const active = activeByAddress.get(wallet.address) === true;
    const profit = toNumber(wallet.avg_profit_pct) ?? 0;
    const wins = Math.max(0, Math.round(toNumber(wallet.wins_approx) ?? 0));
    const score = profit * wins;
    return {
      ...wallet,
      active,
      score,
      refreshedAt: new Date().toISOString(),
    };
  });

  ranked.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return (b.avg_profit_pct || 0) - (a.avg_profit_pct || 0);
  });

  return ranked;
}

function historyPayload(report) {
  return {
    ts: report.finished_at,
    trigger: report.trigger,
    config: report.config,
    pools: report.pools,
    study: report.study,
    wallets: report.wallets,
    changes: report.changes,
    final_count: report.final_count,
    rate_limited: report.rate_limited,
    duration_ms: report.duration_ms,
    errors: report.errors,
  };
}

function appendHistory(report) {
  const history = safeReadJson(HISTORY_PATH, { runs: [] });
  const runs = Array.isArray(history.runs) ? history.runs : [];
  runs.unshift(historyPayload(report));
  history.runs = runs.slice(0, HISTORY_LIMIT);
  history.updated_at = report.finished_at;
  atomicWriteJson(HISTORY_PATH, history);
}

export function formatSmartWalletRefreshSummary(report) {
  const status = report.success ? "✅" : "⚠️";
  const lines = [
    `${status} Smart Wallet Refresh (${report.trigger})`,
    `Pools: target ${report.pools.target_total}, unique ${report.pools.unique_total}, studied ${report.pools.studied}`,
    `Study: success ${report.study.success}, first-pass failed ${report.study.first_pass_failed ?? 0}, second-pass recovered ${report.study.second_pass_recovered ?? 0}, final failed ${report.study.failed}, rate-limited attempts ${report.rate_limited}`,
    `Wallets: discovered ${report.wallets.discovered}, qualified ${report.wallets.qualified}, active ${report.wallets.active}`,
    `Changes: added ${report.changes.added}, updated ${report.changes.updated}, removed ${report.changes.removed}`,
    `Final smart wallets: ${report.final_count}`,
    `Duration: ${Math.round(report.duration_ms / 1000)}s`,
  ];
  if (report.errors.length) {
    lines.push("Errors:");
    for (const err of report.errors.slice(0, 3)) {
      lines.push(`- ${err}`);
    }
  }
  return lines.join("\n");
}

export async function runSmartWalletRefresh({ trigger = "manual", maxPools = null } = {}) {
  const startedAt = Date.now();
  const errors = [];
  const cfg = {
    enabled: config.smartWalletRefresh?.enabled !== false,
    cronHours: Math.max(1, Number(config.smartWalletRefresh?.cronHours ?? 6)),
    maxPools: Math.max(1, Math.min(40, Math.round(Number(maxPools ?? config.smartWalletRefresh?.maxPools ?? 12)))),
    delayMs: Math.max(0, Math.round(Number(config.smartWalletRefresh?.delayMs ?? 2500))),
    minKeep: Math.max(1, Math.round(Number(config.smartWalletRefresh?.minKeep ?? 20))),
    maxKeep: Math.max(1, Math.round(Number(config.smartWalletRefresh?.maxKeep ?? 30))),
  };

  if (cfg.maxKeep < cfg.minKeep) cfg.maxKeep = cfg.minKeep;

  const report = {
    success: false,
    trigger,
    started_at: new Date(startedAt).toISOString(),
    finished_at: null,
    config: cfg,
    pools: {
      top_count: 0,
      trending_count: 0,
      target_total: 0,
      unique_total: 0,
      studied: 0,
    },
    study: {
      success: 0,
      failed: 0,
      first_pass_failed: 0,
      second_pass_attempted: 0,
      second_pass_recovered: 0,
      second_pass_failed: 0,
    },
    wallets: {
      discovered: 0,
      qualified: 0,
      active: 0,
    },
    changes: {
      added: 0,
      updated: 0,
      removed: 0,
    },
    final_count: 0,
    rate_limited: 0,
    duration_ms: 0,
    errors,
  };

  if (_refreshBusy || !acquireRefreshLock()) {
    report.errors.push("Refresh already running — skipped");
    report.finished_at = new Date().toISOString();
    report.duration_ms = Date.now() - startedAt;
    report.success = false;
    appendHistory(report);
    return report;
  }

  _refreshBusy = true;
  try {
    if (!cfg.enabled) {
      report.errors.push("Refresh disabled by config");
      report.finished_at = new Date().toISOString();
      report.duration_ms = Date.now() - startedAt;
      report.success = false;
      appendHistory(report);
      return report;
    }

    let topPools = [];
    let trendingPools = [];
    try {
      [topPools, trendingPools] = await Promise.all([
        fetchDiscoveryCategory({ category: "top", pageSize: 60 }),
        fetchDiscoveryCategory({ category: "trending", pageSize: 60 }),
      ]);
    } catch (error) {
      report.errors.push(`Pool discovery failed: ${error.message}`);
      report.finished_at = new Date().toISOString();
      report.duration_ms = Date.now() - startedAt;
      report.success = false;
      appendHistory(report);
      return report;
    }

    report.pools.top_count = topPools.filter(isSolPool).length;
    report.pools.trending_count = trendingPools.filter(isSolPool).length;
    report.pools.target_total = Math.min(30, report.pools.top_count) + Math.min(30, report.pools.trending_count);

    const uniquePools = buildPoolCandidates(topPools, trendingPools);
    report.pools.unique_total = uniquePools.length;

    const poolsToStudy = uniquePools.slice(0, cfg.maxPools);
    report.pools.studied = poolsToStudy.length;

    const studyRun = await studyPoolsWithSecondPass(poolsToStudy, { delayMs: cfg.delayMs });
    const studyResultByPool = studyRun.successes;
    report.study.success = studyRun.successes.length;
    report.study.failed = studyRun.secondPassFailures.length;
    report.study.first_pass_failed = studyRun.firstPassFailures.length;
    report.study.second_pass_attempted = studyRun.firstPassFailures.length;
    report.study.second_pass_recovered = studyRun.recovered;
    report.study.second_pass_failed = studyRun.secondPassFailures.length;
    for (const attempt of studyRun.attempts.filter((entry) => !entry.success)) {
      if (isRateLimitError(attempt.error)) report.rate_limited += 1;
    }
    for (const pool of studyRun.secondPassFailures) {
      const attempt = [...studyRun.attempts].reverse().find((entry) => entry.pool === pool.pool && entry.pass === 2);
      errors.push(`${pool.name} (${shortAddress(pool.pool)}): ${attempt?.error?.message || "study failed after second pass"}`);
    }

    const discoveredWallets = aggregateWalletMetrics(studyResultByPool);
    report.wallets.discovered = discoveredWallets.length;

    const qualifiedWallets = discoveredWallets.filter(qualifiesWallet);
    report.wallets.qualified = qualifiedWallets.length;

    const existingWallets = listSmartWallets().wallets || [];
    const activeCache = new Map();
    for (const wallet of qualifiedWallets) {
      await checkWalletActive(wallet.address, activeCache);
    }
    for (const wallet of existingWallets) {
      await checkWalletActive(wallet.address, activeCache);
    }

    const ranked = buildRankedList({
      qualified: qualifiedWallets,
      existing: existingWallets,
      activeByAddress: activeCache,
    });

    const kept = ranked.slice(0, cfg.maxKeep);
    report.wallets.active = kept.filter((wallet) => wallet.active).length;
    report.final_count = kept.length;

    const previousByAddress = new Map((existingWallets || []).map((wallet) => [wallet.address, wallet]));
    const nextByAddress = new Map(kept.map((wallet) => [wallet.address, wallet]));
    report.changes.added = kept.filter((wallet) => !previousByAddress.has(wallet.address)).length;
    report.changes.updated = kept.filter((wallet) => previousByAddress.has(wallet.address)).length;
    report.changes.removed = (existingWallets || []).filter((wallet) => !nextByAddress.has(wallet.address)).length;

    const payload = {
      wallets: kept.map((wallet) => ({
        name: wallet.name,
        address: wallet.address,
        category: wallet.category || "smart",
        type: wallet.type || "lp",
        addedAt: wallet.addedAt || new Date().toISOString(),
        active: wallet.active,
        score: Number((wallet.score || 0).toFixed(2)),
        strategy: wallet.strategy || null,
        winsApprox: wallet.wins_approx || 0,
        avgProfitPct: wallet.avg_profit_pct == null ? null : Number(wallet.avg_profit_pct.toFixed(2)),
        avgHoldHours: wallet.avg_hold_hours == null ? null : Number(wallet.avg_hold_hours.toFixed(2)),
        inRangePct: wallet.in_range_pct == null ? null : Number(wallet.in_range_pct.toFixed(2)),
        poolCount: Array.isArray(wallet.pools) ? wallet.pools.length : 0,
        refreshedAt: wallet.refreshedAt,
        source: wallet.source,
      })),
    };

    atomicWriteJson(SMART_WALLETS_PATH, payload);

    report.finished_at = new Date().toISOString();
    report.duration_ms = Date.now() - startedAt;
    report.success = true;

    appendHistory(report);
    log("smart_wallet_refresh", `Done (${trigger}) final=${report.final_count}, added=${report.changes.added}, updated=${report.changes.updated}, removed=${report.changes.removed}, rateLimited=${report.rate_limited}`);
    return report;
  } finally {
    _refreshBusy = false;
    releaseRefreshLock();
  }
}

export function getSmartWalletRefreshStatus() {
  const history = safeReadJson(HISTORY_PATH, { runs: [], updated_at: null });
  const runs = Array.isArray(history.runs) ? history.runs : [];
  return {
    updated_at: history.updated_at || null,
    total_runs: runs.length,
    latest: runs[0] || null,
    config: {
      enabled: config.smartWalletRefresh?.enabled !== false,
      cronHours: Math.max(1, Number(config.smartWalletRefresh?.cronHours ?? 6)),
      maxPools: Math.max(1, Math.min(40, Math.round(Number(config.smartWalletRefresh?.maxPools ?? 12)))),
      delayMs: Math.max(0, Math.round(Number(config.smartWalletRefresh?.delayMs ?? 2500))),
      minKeep: Math.max(1, Math.round(Number(config.smartWalletRefresh?.minKeep ?? 20))),
      maxKeep: Math.max(1, Math.round(Number(config.smartWalletRefresh?.maxKeep ?? 30))),
    },
    history_file: "smart-wallet-refresh-history.json",
  };
}
