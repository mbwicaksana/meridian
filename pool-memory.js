/**
 * Pool memory — persistent deploy history per pool.
 *
 * Keyed by pool address. Automatically updated when positions close
 * (via recordPerformance in lessons.js). Agent can query before deploying.
 */

import fs from "fs";
import { log } from "./logger.js";
import { config } from "./config.js";
import { COOLDOWN_CLASSES, classifyCooldownOutcome } from "./cooldown-policy.js";

const POOL_MEMORY_FILE = process.env.MERIDIAN_POOL_MEMORY_PATH || "./pool-memory.json";
const POOL_MEMORY_FILE_TMP = `${POOL_MEMORY_FILE}.tmp`;
const MAX_NOTE_LENGTH = 280;

// ─── In-memory snapshot cache ──────────────────────────────────
// Avoids disk I/O on every PnL poll (every 5s). Snapshots are cached
// in memory and flushed to disk periodically (every 60s).
const SNAPSHOT_CACHE_LIMIT = 60;       // max snapshots per pool in memory
const SNAPSHOT_FLUSH_INTERVAL_MS = 60_000;
const _snapshotCache = new Map();      // poolAddress → snapshot[]
const _dirtyPools = new Set();         // pools with unflushed snapshot data
let _lastSnapshotFlushAt = Date.now();

function sanitizeStoredNote(text, maxLen = MAX_NOTE_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

export function load() {
  if (!fs.existsSync(POOL_MEMORY_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(POOL_MEMORY_FILE, "utf8"));
  } catch {
    return {};
  }
}

export function save(data) {
  fs.writeFileSync(POOL_MEMORY_FILE_TMP, JSON.stringify(data, null, 2));
  fs.renameSync(POOL_MEMORY_FILE_TMP, POOL_MEMORY_FILE);
}

function isOorCloseReason(close) {
  return classifyCooldownOutcome(close) === COOLDOWN_CLASSES.OOR;
}

function isAdjustedWinRateExcludedReason(close) {
  if (classifyCooldownOutcome(close) === COOLDOWN_CLASSES.CONTINUING_DETERIORATION_BELOW) return true;
  const text = String((close?.close_reason ?? close) || "").trim().toLowerCase();
  return text.includes("out of range") ||
    text.includes("pumped far above range") ||
    text === "oor" ||
    text.includes("oor");
}

function isFeeGeneratingDeploy(deploy) {
  const minFeeEarnedPct = Number(config.management.repeatDeployCooldownMinFeeEarnedPct ?? 0);
  const feeEarnedPct = Number(deploy.fee_earned_pct ?? 0);
  const feesUsd = Number(deploy.fees_earned_usd ?? 0);
  const feesSol = Number(deploy.fees_earned_sol ?? 0);
  const hasFees = (Number.isFinite(feesUsd) && feesUsd > 0) || (Number.isFinite(feesSol) && feesSol > 0);
  if (!hasFees) return false;
  return Number.isFinite(feeEarnedPct) && feeEarnedPct >= minFeeEarnedPct;
}

function isLowYieldCheckTrigger(trigger) {
  return String(trigger || "").trim().toUpperCase() === "LOW_YIELD_CHECK";
}

function setPoolCooldown(entry, hours, reason) {
  const cooldownUntil = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
  entry.cooldown_until = cooldownUntil;
  entry.cooldown_reason = reason;
  return cooldownUntil;
}

export function setBaseMintCooldown(db, baseMint, hours, reason) {
  if (!baseMint) return null;
  const cooldownUntil = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
  for (const entry of Object.values(db)) {
    if (entry?.base_mint === baseMint) {
      entry.base_mint_cooldown_until = cooldownUntil;
      entry.base_mint_cooldown_reason = reason;
    }
  }
  return cooldownUntil;
}

// ─── Write ─────────────────────────────────────────────────────

/**
 * Record a closed deploy into pool-memory.json.
 * Called automatically from recordPerformance() in lessons.js.
 *
 * @param {string} poolAddress
 * @param {Object} deployData
 * @param {string} deployData.pool_name
 * @param {string} deployData.base_mint
 * @param {string} deployData.deployed_at
 * @param {string} deployData.closed_at
 * @param {number} deployData.pnl_pct
 * @param {number} deployData.pnl_usd
 * @param {number} deployData.range_efficiency
 * @param {number} deployData.minutes_held
 * @param {string} deployData.close_reason
 * @param {string} deployData.strategy
 * @param {number} deployData.volatility
 */
export function recordPoolDeploy(poolAddress, deployData) {
  if (!poolAddress) return;

  const db = load();

  if (!db[poolAddress]) {
    db[poolAddress] = {
      name: deployData.pool_name || poolAddress.slice(0, 8),
      base_mint: deployData.base_mint || null,
      deploys: [],
      total_deploys: 0,
      avg_pnl_pct: 0,
      win_rate: 0,
      adjusted_win_rate: 0,
      adjusted_win_rate_sample_count: 0,
      last_deployed_at: null,
      last_outcome: null,
      notes: [],
    };
  }

  const entry = db[poolAddress];

  const triggerSnapshot = deployData.trigger_snapshot == null
    ? null
    : JSON.parse(JSON.stringify(deployData.trigger_snapshot));
  const deploy = {
    position: deployData.position ?? null,
    close_attempt_id: deployData.close_attempt_id ?? null,
    deployed_at: deployData.deployed_at || null,
    closed_at: deployData.closed_at || new Date().toISOString(),
    pnl_pct: deployData.pnl_pct ?? null,
    pnl_usd: deployData.pnl_usd ?? null,
    fees_earned_usd: deployData.fees_earned_usd ?? null,
    fees_earned_sol: deployData.fees_earned_sol ?? null,
    fee_earned_pct: deployData.fee_earned_pct ?? null,
    range_efficiency: deployData.range_efficiency ?? null,
    minutes_held: deployData.minutes_held ?? null,
    close_reason: deployData.close_reason || null,
    close_trigger: deployData.close_trigger || null,
    close_class: deployData.close_class ?? null,
    decision_code: deployData.decision_code ?? null,
    guard_branch: deployData.guard_branch ?? triggerSnapshot?.trigger_branch ?? null,
    guard_episode_id: deployData.guard_episode_id ?? triggerSnapshot?.trigger_episode_id ?? null,
    guard_trigger_id: deployData.guard_trigger_id ?? triggerSnapshot?.trigger_id ?? null,
    guard_config_revision: deployData.guard_config_revision ?? triggerSnapshot?.trigger_config_revision ?? null,
    trigger_snapshot: triggerSnapshot,
    filter_snapshot: deployData.filter_snapshot == null ? null : JSON.parse(JSON.stringify(deployData.filter_snapshot)),
    signal_snapshot: deployData.signal_snapshot == null ? null : JSON.parse(JSON.stringify(deployData.signal_snapshot)),
    outcome_code: deployData.outcome_code ?? null,
    strategy: deployData.strategy || null,
    volatility_at_deploy: deployData.volatility ?? null,
    bin_step: deployData.bin_step ?? null,
    bin_range: deployData.bin_range ?? null,
    fee_tvl_ratio: deployData.fee_tvl_ratio ?? null,
    organic_score: deployData.organic_score ?? null,
    amount_sol: deployData.amount_sol ?? null,
    initial_value_usd: deployData.initial_value_usd ?? null,
    final_value_usd: deployData.final_value_usd ?? null,
    minutes_in_range: deployData.minutes_in_range ?? null,
  };

  const existingIndex = entry.deploys.findIndex((item) => (
    deploy.position != null
    && deploy.close_attempt_id != null
    && item?.position === deploy.position
    && item?.close_attempt_id === deploy.close_attempt_id
  ));
  const isReplay = existingIndex >= 0;
  if (isReplay) entry.deploys[existingIndex] = deploy;
  else entry.deploys.push(deploy);
  entry.total_deploys = entry.deploys.length;
  const latestDeploy = [...entry.deploys].sort((a, b) => String(b?.closed_at || "").localeCompare(String(a?.closed_at || "")))[0] || deploy;
  entry.last_deployed_at = latestDeploy.closed_at;
  entry.last_outcome = (latestDeploy.pnl_pct ?? 0) >= 0 ? "profit" : "loss";

  // Recompute aggregates
  const withPnl = entry.deploys.filter((d) => d.pnl_pct != null);
  if (withPnl.length > 0) {
    entry.avg_pnl_pct = Math.round(
      (withPnl.reduce((s, d) => s + d.pnl_pct, 0) / withPnl.length) * 100
    ) / 100;
    entry.win_rate = Math.round(
      (withPnl.filter((d) => d.pnl_pct >= 0).length / withPnl.length) * 100
    ) / 100;
  }
  const adjusted = withPnl.filter((d) => !isAdjustedWinRateExcludedReason(d));
  entry.adjusted_win_rate_sample_count = adjusted.length;
  entry.adjusted_win_rate = adjusted.length > 0
    ? Math.round((adjusted.filter((d) => d.pnl_pct >= 0).length / adjusted.length) * 10000) / 100
    : 0;

  if (deployData.base_mint && !entry.base_mint) {
    entry.base_mint = deployData.base_mint;
  }

  if (isReplay) {
    save(db);
    log("pool-memory", `Updated deploy projection for ${entry.name} (${poolAddress.slice(0, 8)}): PnL ${deploy.pnl_pct}%`);
    return;
  }

  if (entry.base_mint) {
    const lowYieldTriggerCount = 3;
    const lowYieldCooldownHours = 6;
    const tokenDeploys = Object.values(db)
      .filter((poolEntry) => poolEntry?.base_mint === entry.base_mint)
      .flatMap((poolEntry) => Array.isArray(poolEntry?.deploys) ? poolEntry.deploys : [])
      .sort((a, b) => String(b?.closed_at || "").localeCompare(String(a?.closed_at || "")));
    const recentTokenDeploys = tokenDeploys.slice(0, lowYieldTriggerCount);
    const repeatedLowYieldCloses =
      recentTokenDeploys.length >= lowYieldTriggerCount &&
      recentTokenDeploys.every((d) => isLowYieldCheckTrigger(d?.close_trigger));

    if (repeatedLowYieldCloses) {
      const reason = `repeated low-yield closes (${lowYieldTriggerCount}x)`;
      const mintCooldownUntil = setBaseMintCooldown(db, entry.base_mint, lowYieldCooldownHours, reason);
      if (mintCooldownUntil) {
        log("pool-memory", `LOW_YIELD_TOKEN_COOLDOWN ${lowYieldTriggerCount}x -> ${lowYieldCooldownHours}h: ${entry.base_mint.slice(0, 8)} until ${mintCooldownUntil}`);
        log("pool-memory", `Base mint cooldown set for ${entry.base_mint.slice(0, 8)} until ${mintCooldownUntil} (${reason})`);
      }
    }
  }

  const oorTriggerCount = config.management.oorCooldownTriggerCount ?? 3;
  const oorCooldownHours = config.management.oorCooldownHours ?? 12;
  const recentDeploys = entry.deploys.slice(-oorTriggerCount);
  const repeatedOorCloses =
    recentDeploys.length >= oorTriggerCount &&
    recentDeploys.every((d) => isOorCloseReason(d));

  if (repeatedOorCloses) {
    const reason = `repeated OOR closes (${oorTriggerCount}x)`;
    const poolCooldownUntil = setPoolCooldown(entry, oorCooldownHours, reason);
    const mintCooldownUntil = setBaseMintCooldown(db, entry.base_mint, oorCooldownHours, reason);
    log("pool-memory", `Cooldown set for ${entry.name} until ${poolCooldownUntil} (${reason})`);
    if (entry.base_mint && mintCooldownUntil) {
      log("pool-memory", `Base mint cooldown set for ${entry.base_mint.slice(0, 8)} until ${mintCooldownUntil} (${reason})`);
    }
  }

  if (config.management.repeatDeployCooldownEnabled) {
    const triggerCount = Math.max(1, Number(config.management.repeatDeployCooldownTriggerCount ?? 3));
    const cooldownHours = Math.max(0, Number(config.management.repeatDeployCooldownHours ?? 12));
    const rawScope = String(config.management.repeatDeployCooldownScope || "token").toLowerCase();
    const scope = ["pool", "token", "both"].includes(rawScope) ? rawScope : "token";
    const recentRepeatDeploys = entry.deploys.slice(-triggerCount);
    const repeatedFeeGeneratingDeploys =
      cooldownHours > 0 &&
      recentRepeatDeploys.length >= triggerCount &&
      recentRepeatDeploys.every((d) => d.pnl_pct != null && isFeeGeneratingDeploy(d));

    if (repeatedFeeGeneratingDeploys) {
      const reason = `repeat fee-generating deploys (${triggerCount}x)`;
      if (scope === "pool" || scope === "both" || !entry.base_mint) {
        const poolCooldownUntil = setPoolCooldown(entry, cooldownHours, reason);
        log("pool-memory", `Cooldown set for ${entry.name} until ${poolCooldownUntil} (${reason})`);
      }
      if ((scope === "token" || scope === "both") && entry.base_mint) {
        const mintCooldownUntil = setBaseMintCooldown(db, entry.base_mint, cooldownHours, reason);
        if (mintCooldownUntil) {
          log("pool-memory", `Base mint cooldown set for ${entry.base_mint.slice(0, 8)} until ${mintCooldownUntil} (${reason})`);
        }
      }
    }
  }

  save(db);
  log("pool-memory", `Recorded deploy for ${entry.name} (${poolAddress.slice(0, 8)}): PnL ${deploy.pnl_pct}%`);
}

export function isPoolOnCooldown(poolAddress) {
  if (!poolAddress) return false;
  const db = load();
  const entry = db[poolAddress];
  if (!entry?.cooldown_until) return false;
  return new Date(entry.cooldown_until) > new Date();
}

export function isBaseMintOnCooldown(baseMint) {
  return getBaseMintCooldownInfo(baseMint).active;
}

export function getBaseMintCooldownInfo(baseMint) {
  if (!baseMint) {
    return {
      active: false,
      cooldown_until: null,
      cooldown_reason: null,
      remaining_ms: 0,
      name: null,
      base_mint: null,
    };
  }
  const db = load();
  const now = new Date();
  const entry = Object.values(db).find((entry) =>
    entry?.base_mint === baseMint &&
    entry?.base_mint_cooldown_until &&
    new Date(entry.base_mint_cooldown_until) > now
  );
  if (!entry) {
    return {
      active: false,
      cooldown_until: null,
      cooldown_reason: null,
      remaining_ms: 0,
      name: null,
      base_mint: baseMint,
    };
  }
  const cooldownUntilMs = new Date(entry.base_mint_cooldown_until).getTime();
  return {
    active: true,
    cooldown_until: entry.base_mint_cooldown_until,
    cooldown_reason: entry.base_mint_cooldown_reason || null,
    remaining_ms: Math.max(0, cooldownUntilMs - now.getTime()),
    name: entry.name || null,
    base_mint: entry.base_mint,
  };
}

export function getActiveBaseMintCooldowns() {
  const db = load();
  const now = new Date();
  return Object.values(db)
    .filter((entry) =>
      entry?.base_mint &&
      entry?.base_mint_cooldown_until &&
      new Date(entry.base_mint_cooldown_until) > now
    )
    .map((entry) => ({
      name: entry.name || null,
      base_mint: entry.base_mint,
      cooldown_until: entry.base_mint_cooldown_until,
      cooldown_reason: entry.base_mint_cooldown_reason || null,
    }))
    .sort((a, b) => String(a.cooldown_until).localeCompare(String(b.cooldown_until)));
}

// ─── Read ──────────────────────────────────────────────────────

/**
 * Tool handler: get_pool_memory
 * Returns deploy history and summary for a pool.
 */
export function getPoolMemory({ pool_address }) {
  if (!pool_address) return { error: "pool_address required" };

  const db = load();
  const entry = db[pool_address];

  if (!entry) {
    return {
      pool_address,
      known: false,
      message: "No history for this pool — first time deploying here.",
    };
  }

  return {
    pool_address,
    known: true,
    name: entry.name,
    base_mint: entry.base_mint,
    total_deploys: entry.total_deploys,
    avg_pnl_pct: entry.avg_pnl_pct,
    win_rate: entry.win_rate,
    adjusted_win_rate: entry.adjusted_win_rate ?? 0,
    adjusted_win_rate_sample_count: entry.adjusted_win_rate_sample_count ?? 0,
    last_deployed_at: entry.last_deployed_at,
    last_outcome: entry.last_outcome,
    cooldown_until: entry.cooldown_until || null,
    cooldown_reason: entry.cooldown_reason || null,
    base_mint_cooldown_until: entry.base_mint_cooldown_until || null,
    base_mint_cooldown_reason: entry.base_mint_cooldown_reason || null,
    notes: entry.notes,
    history: entry.deploys.slice(-10), // last 10 deploys
  };
}

/**
 * Record a live position snapshot — writes to in-memory cache, flushes to
 * disk periodically (every 60s). Called from both management cycle and PnL
 * poller (every 5s). Keeps last SNAPSHOT_CACHE_LIMIT snapshots per pool.
 */
export function recordPositionSnapshot(poolAddress, snapshot) {
  if (!poolAddress) return;

  if (!_snapshotCache.has(poolAddress)) _snapshotCache.set(poolAddress, []);
  const cache = _snapshotCache.get(poolAddress);

  cache.push({
    ts: new Date().toISOString(),
    position: snapshot.position,
    pnl_pct: snapshot.pnl_pct ?? null,
    pnl_usd: snapshot.pnl_usd ?? null,
    in_range: snapshot.in_range ?? null,
    unclaimed_fees_usd: snapshot.unclaimed_fees_usd ?? null,
    minutes_out_of_range: snapshot.minutes_out_of_range ?? null,
    age_minutes: snapshot.age_minutes ?? null,
    guard_branch: snapshot.guard_branch ?? null,
    trigger_snapshot: snapshot.trigger_snapshot == null
      ? null
      : JSON.parse(JSON.stringify(snapshot.trigger_snapshot)),
  });

  if (cache.length > SNAPSHOT_CACHE_LIMIT) {
    cache.splice(0, cache.length - SNAPSHOT_CACHE_LIMIT);
  }

  _dirtyPools.add(poolAddress);

  // Periodic flush to disk
  if (Date.now() - _lastSnapshotFlushAt >= SNAPSHOT_FLUSH_INTERVAL_MS) {
    flushSnapshotsToDisk();
    _lastSnapshotFlushAt = Date.now();
  }
}

/**
 * Flush dirty snapshot caches to disk (atomic write). Merges new snapshots
 * with existing on-disk data, keeping last 48 per pool for persistence.
 */
export function flushSnapshotsToDisk() {
  if (_dirtyPools.size === 0) return;
  const db = load();
  for (const poolAddress of _dirtyPools) {
    const cached = _snapshotCache.get(poolAddress);
    if (!cached || cached.length === 0) continue;
    if (!db[poolAddress]) {
      db[poolAddress] = { name: poolAddress.slice(0, 8), base_mint: null, deploys: [], total_deploys: 0, avg_pnl_pct: 0, win_rate: 0, adjusted_win_rate: 0, adjusted_win_rate_sample_count: 0, last_deployed_at: null, last_outcome: null, notes: [], snapshots: [] };
    }
    if (!db[poolAddress].snapshots) db[poolAddress].snapshots = [];
    // Merge: keep last 48 on disk (persistent history) — cached snapshots
    // are the source of truth for recent data
    const merged = [...db[poolAddress].snapshots, ...cached];
    db[poolAddress].snapshots = merged.slice(-48);
  }
  save(db);
  _dirtyPools.clear();
}

/**
 * Recall focused context for a specific pool — used before screening or management.
 * Returns a short formatted string ready for injection into the agent goal.
 */
export function recallForPool(poolAddress) {
  if (!poolAddress) return null;
  const db = load();
  const entry = db[poolAddress];
  if (!entry) return null;

  const lines = [];

  // Deploy history summary
  if (entry.total_deploys > 0) {
    lines.push(`POOL MEMORY [${entry.name}]: ${entry.total_deploys} past deploy(s), avg PnL ${entry.avg_pnl_pct}%, win rate ${entry.win_rate}%, last outcome: ${entry.last_outcome}`);
  }

  if (entry.cooldown_until && new Date(entry.cooldown_until) > new Date()) {
    lines.push(`POOL COOLDOWN: active until ${entry.cooldown_until}${entry.cooldown_reason ? ` (${entry.cooldown_reason})` : ""}`);
  }

  if (entry.base_mint_cooldown_until && new Date(entry.base_mint_cooldown_until) > new Date()) {
    lines.push(`TOKEN COOLDOWN: active until ${entry.base_mint_cooldown_until}${entry.base_mint_cooldown_reason ? ` (${entry.base_mint_cooldown_reason})` : ""}`);
  }

  // Recent snapshot trend (last 6 = ~30min)
  const snaps = (entry.snapshots || []).slice(-6);
  if (snaps.length >= 2) {
    const first = snaps[0];
    const last = snaps[snaps.length - 1];
    const pnlTrend = last.pnl_pct != null && first.pnl_pct != null
      ? (last.pnl_pct - first.pnl_pct).toFixed(2)
      : null;
    const oorCount = snaps.filter(s => s.in_range === false).length;
    lines.push(`RECENT TREND: PnL drift ${pnlTrend !== null ? (pnlTrend >= 0 ? "+" : "") + pnlTrend + "%" : "unknown"} over last ${snaps.length} cycles, OOR in ${oorCount}/${snaps.length} cycles`);
  }

  // Notes
  if (entry.notes?.length > 0) {
    const lastNote = entry.notes[entry.notes.length - 1];
    const safeNote = sanitizeStoredNote(lastNote.note);
    if (safeNote) lines.push(`NOTE: ${safeNote}`);
  }

  return lines.length > 0 ? lines.join("\n") : null;
}

/**
 * Get recent position snapshots for a pool (most recent last).
 * Reads from in-memory cache first (fresh data), falls back to disk
 * (e.g. after restart). Used by position snapshot history.
 */
export function getRecentSnapshots(poolAddress, limit = 12) {
  if (!poolAddress) return [];
  const cached = _snapshotCache.get(poolAddress);
  if (cached && cached.length > 0) return cached.slice(-limit);
  // Fallback to disk if cache is empty (e.g. after restart)
  const db = load();
  return (db[poolAddress]?.snapshots || []).slice(-limit);
}

/**
 * Tool handler: add_pool_note
 * Agent can annotate a pool with a freeform note.
 */
export function addPoolNote({ pool_address, note }) {
  if (!pool_address) return { error: "pool_address required" };
  const safeNote = sanitizeStoredNote(note);
  if (!safeNote) return { error: "note required" };

  const db = load();

  if (!db[pool_address]) {
    db[pool_address] = {
      name: pool_address.slice(0, 8),
      base_mint: null,
      deploys: [],
      total_deploys: 0,
      avg_pnl_pct: 0,
      win_rate: 0,
      last_deployed_at: null,
      last_outcome: null,
      notes: [],
    };
  }

  db[pool_address].notes.push({
    note: safeNote,
    added_at: new Date().toISOString(),
  });

  // Cap notes at 50 entries to prevent unbounded growth
  if (db[pool_address].notes.length > 50) {
    db[pool_address].notes = db[pool_address].notes.slice(-50);
  }

  save(db);
  log("pool-memory", `Note added to ${pool_address.slice(0, 8)}: ${safeNote}`);
  return { saved: true, pool_address, note: safeNote };
}
