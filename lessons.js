/**
 * Agent learning system.
 *
 * After each position closes, performance is analyzed and lessons are
 * derived. These lessons are injected into the system prompt so the
 * agent avoids repeating mistakes and doubles down on what works.
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { log } from "./logger.js";
import { getSharedLessonsForPrompt, pushHiveLesson, pushHivePerformanceEvent } from "./hivemind.js";
import { getTrackedPosition } from "./state.js";
import { POSITION_POLICY_EVIDENCE_FIELDS } from "./state.js";
import { atomicWriteJson } from "./utils/atomic-write.js";
import { parseRfc3339, usdToExactCents } from "./accounting-primitives.js";
import { cloneFilterSnapshot, normalizeOutcomeCode } from "./filter-snapshot.js";
import { ensureTradeHistoryRecord, rebuildTradeHistoryViews } from "./trade-history.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_CONFIG_PATH = process.env.MERIDIAN_USER_CONFIG_PATH || path.join(__dirname, "user-config.json");

export const LESSONS_FILE = process.env.MERIDIAN_LESSONS_PATH || path.join(__dirname, "lessons.json");
const LESSONS_LOCK = `${LESSONS_FILE}.lock`;
const LESSONS_RECLAIM_LOCK = `${LESSONS_LOCK}.reclaim`;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 25;
export const MIN_EVOLVE_POSITIONS = 20;   // auto-evolve thresholds every 20 closed positions
const MAX_TIGHTEN_STEP = 0.10; // tighten slowly — preserves access to historically profitable ranges
const MAX_LOOSEN_STEP  = 0.20; // loosen faster — counteracts natural tightening bias
const MAX_CHANGE_PER_STEP  = MAX_TIGHTEN_STEP; // DEPRECATED — use MAX_TIGHTEN_STEP/MAX_LOOSEN_STEP. Kept for evolveMinOrganic() until T3/T4 replace all call sites.
const EVOLVE_WINDOW        = 50;   // only consider the most recent N trades
const MIN_BUCKET_SAMPLE    = 5;    // raised from 3 — prevents single-outlier dominance in small samples
const MAX_MANUAL_LESSON_LENGTH = 400;

function sanitizeLessonText(text, maxLen = MAX_MANUAL_LESSON_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

function load() {
  if (!fs.existsSync(LESSONS_FILE)) {
    return { lessons: [], performance: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(LESSONS_FILE, "utf8"));
  } catch (err) {
    log("lessons_error", `Failed to parse lessons.json (corrupted?): ${err.message}. Resetting to empty state.`);
    return { lessons: [], performance: [] };
  }
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function processIsAbsent(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function readLockOwner() {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(LESSONS_LOCK, "owner.json"), "utf8"));
    if (
      !owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
      || typeof owner.created_at !== "string" || !Number.isFinite(Date.parse(owner.created_at))
    ) return null;
    return owner;
  } catch {
    return null;
  }
}

function tryReclaimDeadOwner() {
  let ownsReclaimLock = false;
  try {
    fs.mkdirSync(LESSONS_RECLAIM_LOCK);
    ownsReclaimLock = true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return;
  }

  try {
    const owner = readLockOwner();
    if (owner && !processIsAbsent(owner.pid)) return;
    if (!owner) {
      let lockAgeMs = 0;
      try { lockAgeMs = Date.now() - fs.statSync(LESSONS_LOCK).mtimeMs; } catch { return; }
      if (lockAgeMs <= LOCK_TIMEOUT_MS) return;
    }
    const abandoned = `${LESSONS_LOCK}.abandoned.${process.pid}.${crypto.randomUUID()}`;
    try {
      fs.renameSync(LESSONS_LOCK, abandoned);
      fs.rmSync(abandoned, { recursive: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  } finally {
    if (ownsReclaimLock) {
      try { fs.rmdirSync(LESSONS_RECLAIM_LOCK); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
}

function acquireLessonsLock() {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    if (fs.existsSync(LESSONS_RECLAIM_LOCK)) {
      sleepSync(LOCK_RETRY_MS);
      continue;
    }
    try {
      fs.mkdirSync(LESSONS_LOCK);
      const { dev, ino } = fs.statSync(LESSONS_LOCK);
      const ownership = { token: crypto.randomUUID(), dev, ino };
      try {
        const ownerPath = path.join(LESSONS_LOCK, "owner.json");
        const fd = fs.openSync(ownerPath, "wx", 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString(), token: ownership.token }), "utf8");
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        if (fs.existsSync(LESSONS_RECLAIM_LOCK) || readLockOwner()?.token !== ownership.token) {
          throw Object.assign(new Error("Ledger lock reclamation in progress"), { code: "EEXIST" });
        }
        return ownership;
      } catch (error) {
        releaseLessonsLock(ownership, deadline);
        throw error;
      }
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      tryReclaimDeadOwner();
      sleepSync(LOCK_RETRY_MS);
    }
  }
  throw new Error(`Timed out acquiring lessons ledger lock after ${LOCK_TIMEOUT_MS}ms`);
}

function releaseLessonsLock(ownership, deadline = Date.now() + LOCK_TIMEOUT_MS) {
  if (!ownership?.token) throw new Error("Ledger lock owner token is required");
  // Serialize the ownership check and deletion with reclamation. A token check
  // alone could race a reclaimer's rename and delete the next owner's directory.
  while (Date.now() <= deadline) {
    try {
      fs.mkdirSync(LESSONS_RECLAIM_LOCK);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      sleepSync(LOCK_RETRY_MS);
      continue;
    }
    try {
      let current;
      try { current = fs.statSync(LESSONS_LOCK); } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (current.dev !== ownership.dev || current.ino !== ownership.ino) return;
      const owner = readLockOwner();
      if (owner && owner.token !== ownership.token) return;
      fs.rmSync(LESSONS_LOCK, { recursive: true });
      return;
    } finally {
      fs.rmdirSync(LESSONS_RECLAIM_LOCK);
    }
  }
  throw new Error(`Timed out releasing lessons ledger lock after ${LOCK_TIMEOUT_MS}ms`);
}

function loadMutableLedger({ initializePending = false, requirePending = false } = {}) {
  let data;
  if (!fs.existsSync(LESSONS_FILE)) {
    data = { lessons: [], performance: [] };
  } else {
    data = JSON.parse(fs.readFileSync(LESSONS_FILE, "utf8"));
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid lessons ledger object");
  if (!Array.isArray(data.lessons) || !Array.isArray(data.performance)) throw new Error("Invalid lessons ledger arrays");
  if (initializePending && data.performance_pending === undefined) data.performance_pending = [];
  if (requirePending && !Array.isArray(data.performance_pending)) throw new Error("Invalid performance_pending array");
  if (data.performance_pending !== undefined && !Array.isArray(data.performance_pending)) {
    throw new Error("Invalid performance_pending array");
  }
  return data;
}

function loadAccountingLedger(options = {}) {
  return loadMutableLedger({ ...options, requirePending: true });
}

export function listPerformancePending() {
  const entries = loadAccountingLedger().performance_pending;
  const attempts = new Set();
  const positions = new Set();
  const validated = entries.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid performance_pending entry");
    if (Object.keys(entry).some(key => !["close_attempt_id", "created_at", "position", "close_evidence"].includes(key))) {
      throw new Error("Invalid performance_pending entry keys");
    }
    const closeAttemptId = typeof entry.close_attempt_id === "string" ? entry.close_attempt_id.trim() : "";
    const position = typeof entry.position === "string" ? entry.position.trim() : "";
    if (!closeAttemptId || !position || closeAttemptId !== entry.close_attempt_id || position !== entry.position || parseRfc3339(entry.created_at) === null) {
      throw new Error("Invalid performance_pending entry values");
    }
    if (attempts.has(closeAttemptId) || positions.has(position)) throw new Error("Duplicate performance_pending identity");
    attempts.add(closeAttemptId);
    positions.add(position);
    return { ...entry };
  });
  return validated;
}

function mutateLedger(mutator, loader = loadMutableLedger) {
  const ownership = acquireLessonsLock();
  try {
    const data = loader();
    const result = mutator(data);
    if (result?.write !== false) atomicWriteJson(LESSONS_FILE, data);
    return result?.value;
  } finally {
    releaseLessonsLock(ownership);
  }
}

function saveMutation(mutator) {
  return mutateLedger((data) => ({ value: mutator(data) }));
}

function generateLessonId() {
  return `lesson_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
}

function normalizePendingIdentity(position, closeAttemptId) {
  const normalizedPosition = typeof position === "string" ? position.trim() : "";
  const normalizedAttempt = typeof closeAttemptId === "string" ? closeAttemptId.trim() : "";
  return { position: normalizedPosition, closeAttemptId: normalizedAttempt };
}

function validCompletedPerformance(entry) {
  if (!entry) return false;
  const deployedAt = parseRfc3339(entry.deployed_at);
  const recordedAt = parseRfc3339(entry.recorded_at);
  const pnlUsd = entry.final_value_usd + entry.fees_earned_usd - entry.initial_value_usd;
  const pnlPct = (pnlUsd / entry.initial_value_usd) * 100;
  return [entry.position, entry.close_attempt_id, entry.owner_wallet, entry.pool].every(value =>
    typeof value === "string" && value.trim() && value === value.trim()) &&
    deployedAt !== null && recordedAt !== null && recordedAt >= deployedAt &&
    entry.settlement_status === "authoritative" && entry.settlement_source === "meteora_closed_api" && entry.cached_fallback_used === false &&
    [entry.initial_value_usd, entry.final_value_usd, entry.fees_earned_usd, pnlUsd, pnlPct].every(Number.isFinite) &&
    entry.initial_value_usd > 0 && entry.final_value_usd >= 0 && entry.fees_earned_usd >= 0 &&
    usdToExactCents(entry.pnl_usd) !== null && entry.pnl_usd === Math.round(pnlUsd * 100) / 100 &&
    entry.pnl_pct === Math.round(pnlPct * 100) / 100 &&
    Number.isFinite(entry.settled_pnl_usd) && Number.isFinite(entry.settled_pnl_pct) &&
    Math.abs(entry.settled_pnl_usd - pnlUsd) <= Math.max(0.01, Math.abs(pnlUsd) * 0.000001) &&
    Math.abs(entry.settled_pnl_pct - pnlPct) <= 0.01 &&
    (entry.lifecycle_generation == null || (Number.isSafeInteger(entry.lifecycle_generation) && entry.lifecycle_generation >= 0)) &&
    (entry.exposure_attempt_id == null || (typeof entry.exposure_attempt_id === "string" && entry.exposure_attempt_id.trim() === entry.exposure_attempt_id && entry.exposure_attempt_id.length > 0));
}

export function beginPerformancePending(position, closeAttemptId = crypto.randomUUID(), now = new Date(), closeEvidence = null) {
  const identity = normalizePendingIdentity(position, closeAttemptId);
  const createdAt = now instanceof Date ? now.toISOString() : now;
  if (!identity.position || !identity.closeAttemptId || parseRfc3339(createdAt) === null) {
    return { success: false, accounting_status: "invalid", reason: "invalid pending marker identity or timestamp" };
  }

  try {
    return mutateLedger((data) => {
      const existing = data.performance_pending.find((pending) => pending?.position === identity.position);
      if (existing) {
        return { write: false, value: { success: true, created: false, marker: { ...existing } } };
      }
      if (data.performance_pending.some((pending) => pending?.close_attempt_id === identity.closeAttemptId)) {
        return { write: false, value: { success: false, accounting_status: "identity_conflict", reason: "close_attempt_id is already active" } };
      }
      if (data.performance.some((record) => record?.close_attempt_id === identity.closeAttemptId && record?.position !== identity.position)) {
        return { write: false, value: { success: false, accounting_status: "identity_conflict", reason: "close_attempt_id is already accounted for" } };
      }
      const completed = data.performance.filter((record) => record?.position === identity.position);
      if (completed.length) {
        const entry = completed[0];
        const valid = completed.length === 1 && validCompletedPerformance(entry)
          && !data.performance.some((record) => record !== entry && record?.close_attempt_id === entry.close_attempt_id)
          && !data.performance_pending.some((pending) => pending?.close_attempt_id === entry.close_attempt_id);
        if (!valid) {
          return { write: false, value: { success: false, accounting_status: "identity_conflict", reason: "existing performance is not valid completed accounting" } };
        }
        // The close caller must also match this identity to its tracked lifecycle.
        return { write: false, value: { success: true, already_accounted: true, entry } };
      }
      const marker = {
        close_attempt_id: identity.closeAttemptId,
        position: identity.position,
        created_at: new Date(createdAt).toISOString(),
        ...(closeEvidence ? { close_evidence: JSON.parse(JSON.stringify(closeEvidence)) } : {}),
      };
      data.performance_pending.push(marker);
      return { value: { success: true, created: true, marker: { ...marker } } };
    }, loadAccountingLedger);
  } catch (error) {
    log("lessons_error", `Failed to begin pending performance for ${identity.position || "unknown"}: ${error.message}`);
    return { success: false, accounting_status: "persist_failed", retryable: true, reason: error.message };
  }
}

// Persist only transaction identities, never signed bytes. A restart can then
// distinguish an expired, absent signature from an unresolved submission.
export function journalCloseSignature(position, attemptId, signature, expiry, phase, priority = null) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature) || !Number.isSafeInteger(expiry) || expiry <= 0 ||
      !['claim','withdraw'].includes(phase)) throw new Error('Invalid close signature evidence');
  return mutateLedger(data => {
    const pending = data.performance_pending.find(m => m.position === position && m.close_attempt_id === attemptId);
    if (pending?.close_evidence?.position !== position || data.performance.some(p => p.position === position)) {
      throw new Error('Close journal marker conflict');
    }
    const transactions = pending.close_evidence.transactions ??= [];
    if (transactions.length >= 64 || transactions.some(tx => tx.signature === signature)) throw new Error('Close journal signature conflict');
    transactions.push({ signature, expiry, phase, ...(priority ? { kind: priority.kind, microLamports: priority.microLamports } : {}) });
    return { value: true };
  }, loadAccountingLedger);
}

export function resolvePerformancePendingFailure(position, closeAttemptId) {
  const identity = normalizePendingIdentity(position, closeAttemptId);
  if (!identity.position || !identity.closeAttemptId) {
    return { success: false, resolved: false, accounting_status: "invalid", reason: "position and close_attempt_id are required" };
  }
  try {
    return mutateLedger((data) => {
      const index = data.performance_pending.findIndex((pending) => (
        pending?.position === identity.position && pending?.close_attempt_id === identity.closeAttemptId
      ));
      if (index < 0) {
        return { write: false, value: { success: false, resolved: false, accounting_status: "identity_mismatch" } };
      }
      data.performance_pending.splice(index, 1);
      return { value: { success: true, resolved: true } };
    }, loadAccountingLedger);
  } catch (error) {
    return { success: false, resolved: false, accounting_status: "persist_failed", retryable: true, reason: error.message };
  }
}

export function hasValidPerformanceForPosition(position) {
  const normalized = typeof position === "string" ? position.trim() : "";
  if (!normalized) return false;
  try {
    const data = loadAccountingLedger();
    return data.performance.some((record) => (
      record?.position === normalized
      && parseRfc3339(record.recorded_at) !== null
      && usdToExactCents(record.pnl_usd) !== null
    ));
  } catch {
    return false;
  }
}

// ─── Record Position Performance ──────────────────────────────

/**
 * Call this when a position closes. Captures performance data and
 * derives a lesson if the outcome was notably good or bad.
 *
 * @param {Object} perf
 * @param {string} perf.position       - Position address
 * @param {string} perf.pool           - Pool address
 * @param {string} perf.pool_name      - Pool name (e.g. "Mustard-SOL")
 * @param {string} perf.strategy       - "spot" | "curve" | "bid_ask"
 * @param {number} perf.bin_range      - Bin range used
 * @param {number} perf.bin_step       - Pool bin step
 * @param {number} perf.volatility     - Pool volatility at deploy time
 * @param {number} perf.fee_tvl_ratio  - fee/TVL ratio at deploy time
 * @param {number} perf.fee_per_tvl_24h - actual position fee/TVL yield at close
 * @param {number} perf.organic_score  - Token organic score at deploy time
 * @param {number} perf.amount_sol     - Amount deployed
 * @param {number} perf.fees_earned_usd - Total fees earned
 * @param {number} perf.final_value_usd - Value when closed
 * @param {number} perf.initial_value_usd - Value when opened
 * @param {number} perf.minutes_in_range  - Total minutes position was in range
 * @param {number} perf.minutes_held      - Total minutes position was held
 * @param {string} perf.close_reason   - Why it was closed
 */
export async function recordPerformance(perf, { validateCurrent } = {}) {
  const position = typeof perf?.position === "string" ? perf.position.trim() : "";
  const closeAttemptId = typeof perf?.close_attempt_id === "string" ? perf.close_attempt_id.trim() : "";
  if (!position || !closeAttemptId) {
    return { success: false, accounting_status: "invalid", reason: "position and close_attempt_id are required" };
  }
  if (![perf.initial_value_usd, perf.final_value_usd, perf.fees_earned_usd].every(isFiniteNum)) {
    return { success: false, accounting_status: "invalid", reason: "settlement USD values must be finite numbers" };
  }

  let triggerSnapshot;
  try {
    triggerSnapshot = perf.trigger_snapshot == null
      ? null
      : JSON.parse(JSON.stringify(perf.trigger_snapshot));
  } catch {
    return { success: false, accounting_status: "invalid", reason: "trigger_snapshot is not serializable" };
  }
  const filterSnapshot = cloneFilterSnapshot(perf.filter_snapshot);
  if (perf.filter_snapshot != null && filterSnapshot == null) {
    log("lessons_warn", `Dropped invalid filter snapshot for ${position}`);
  }
  let signalSnapshot = null;
  try {
    signalSnapshot = perf.signal_snapshot == null ? null : JSON.parse(JSON.stringify(perf.signal_snapshot));
  } catch {
    log("lessons_warn", `Dropped invalid signal snapshot for ${position}`);
  }
  const tracked = getTrackedPosition(position);
  const extrema = {
    peak_pnl_pct: isFiniteNum(perf.peak_pnl_pct) ? perf.peak_pnl_pct : (isFiniteNum(tracked?.peak_pnl_pct) ? tracked.peak_pnl_pct : null),
    peak_pnl_usd: isFiniteNum(perf.peak_pnl_usd) ? perf.peak_pnl_usd : (isFiniteNum(tracked?.peak_pnl_usd) ? tracked.peak_pnl_usd : null),
    lowest_pnl_pct: isFiniteNum(perf.lowest_pnl_pct) ? perf.lowest_pnl_pct : (isFiniteNum(tracked?.lowest_pnl_pct) ? tracked.lowest_pnl_pct : null),
    lowest_pnl_usd: isFiniteNum(perf.lowest_pnl_usd) ? perf.lowest_pnl_usd : (isFiniteNum(tracked?.lowest_pnl_usd) ? tracked.lowest_pnl_usd : null),
  };
  const policyEvidence = Object.fromEntries(POSITION_POLICY_EVIDENCE_FIELDS.map((field) => [
    field,
    perf[field] ?? tracked?.[field] ?? null,
  ]));

  // Guard against unit-mixed records where a SOL-sized final value is
  // accidentally written into a USD field (e.g. final_value_usd = 2 for a 2 SOL close).
  const suspiciousUnitMix =
    Number.isFinite(perf.initial_value_usd) &&
    Number.isFinite(perf.final_value_usd) &&
    Number.isFinite(perf.amount_sol) &&
    perf.initial_value_usd >= 20 &&
    perf.amount_sol >= 0.25 &&
    perf.final_value_usd > 0 &&
    perf.final_value_usd <= perf.amount_sol * 2;

  if (suspiciousUnitMix) {
    log("lessons_warn", `Skipped suspicious performance record for ${perf.pool_name || perf.pool}: initial=${perf.initial_value_usd}, final=${perf.final_value_usd}, amount_sol=${perf.amount_sol}`);
    return { success: false, accounting_status: "suspicious", reason: "suspicious settlement unit mix" };
  }

  const pnl_usd = (perf.final_value_usd + perf.fees_earned_usd) - perf.initial_value_usd;
  const pnl_pct = perf.initial_value_usd > 0
    ? (pnl_usd / perf.initial_value_usd) * 100
    : 0;
  const range_efficiency = perf.minutes_held > 0
    ? (perf.minutes_in_range / perf.minutes_held) * 100
    : 0;

  const closeReasonText = String(perf.close_reason || "").toLowerCase();
  const suspiciousAbsurdClosedPnl =
    Number.isFinite(pnl_pct) &&
    perf.initial_value_usd >= 20 &&
    pnl_pct <= -90 &&
    !closeReasonText.includes("stop loss");

  if (suspiciousAbsurdClosedPnl) {
    log("lessons_warn", `Skipped absurd closed PnL record for ${perf.pool_name || perf.pool}: pnl_pct=${pnl_pct.toFixed(2)} reason=${perf.close_reason}`);
    return { success: false, accounting_status: "suspicious", reason: "suspicious settled PnL" };
  }

  const entry = {
    ...perf,
    ...policyEvidence,
    ...extrema,
    position,
    close_attempt_id: closeAttemptId,
    owner_wallet: perf.owner_wallet ?? tracked?.owner_wallet ?? null,
    close_class: perf.close_class ?? null,
    decision_code: perf.decision_code ?? null,
    guard_branch: perf.guard_branch ?? triggerSnapshot?.trigger_branch ?? null,
    guard_episode_id: perf.guard_episode_id ?? triggerSnapshot?.trigger_episode_id ?? null,
    guard_trigger_id: perf.guard_trigger_id ?? triggerSnapshot?.trigger_id ?? null,
    guard_config_revision: perf.guard_config_revision ?? triggerSnapshot?.trigger_config_revision ?? null,
    trigger_snapshot: triggerSnapshot,
    filter_snapshot: filterSnapshot,
    signal_snapshot: signalSnapshot,
    outcome_code: normalizeOutcomeCode({
      decision_code: perf.decision_code,
      close_class: perf.close_class,
      trigger_snapshot: triggerSnapshot,
      close_trigger: perf.close_trigger ?? tracked?.last_close_trigger,
      close_reason: perf.close_reason,
    }),
    pnl_usd: Math.round(pnl_usd * 100) / 100,
    pnl_pct: Math.round(pnl_pct * 100) / 100,
    range_efficiency: Math.round(range_efficiency * 10) / 10,
    recorded_at: new Date().toISOString(),
  };

  let committed;
  try {
    committed = mutateLedger((data) => {
      if (validateCurrent && validateCurrent() !== true) {
        return { write: false, value: { failure: "close evidence changed before accounting commit" } };
      }
      const current = getTrackedPosition(position);
      const identityFields = ["position", "owner_wallet", "pool", "deployed_at", "lifecycle_generation", "exposure_attempt_id"];
      // Re-read under the ledger lock, including after lock contention. Never
      // substitute today's owner/lifecycle for missing historical identity.
      if ((tracked && !current) || (current && (identityFields.some(key => (current[key] ?? null) !== (entry[key] ?? null)) ||
          current.bin_range?.min !== tracked?.bin_range?.min || current.bin_range?.max !== tracked?.bin_range?.max))) {
        return { write: false, value: { failure: "tracked close lifecycle does not match performance" } };
      }
      const completed = data.performance.filter((record) => record?.position === position);
      const existing = completed[0];
      if (existing) {
        if (completed.length !== 1 || !validCompletedPerformance(existing) || !validCompletedPerformance(entry) ||
            identityFields.some(key => (existing[key] ?? null) !== (entry[key] ?? null)) ||
            ["initial_value_usd", "final_value_usd", "fees_earned_usd", "settled_pnl_usd", "settled_pnl_pct"]
              .some(key => Math.abs(existing[key] - entry[key]) > Math.max(0.01, Math.abs(existing[key]) * 0.000001)) ||
            data.performance.some(record => record !== existing && record?.close_attempt_id === closeAttemptId) ||
            data.performance_pending.filter(marker => marker?.position === position || marker?.close_attempt_id === closeAttemptId)
              .some(marker => marker.position !== position || marker.close_attempt_id !== closeAttemptId) ||
            data.performance_pending.filter(marker => marker?.position === position).length > 1) {
          return { write: false, value: { failure: "existing performance authority or lifecycle conflict" } };
        }
        const pendingForPosition = Array.isArray(data.performance_pending)
          ? data.performance_pending.find((pending) => pending?.position === position)
          : null;
        if (pendingForPosition && pendingForPosition.close_attempt_id !== closeAttemptId) {
          return { write: false, value: { failure: "existing performance does not match the active close attempt" } };
        }
        if (existing.close_attempt_id !== closeAttemptId) {
          return { write: false, value: { failure: "existing performance belongs to a different close attempt" } };
        }
        const pendingIndex = pendingForPosition
          ? data.performance_pending.indexOf(pendingForPosition)
          : -1;
        if (pendingIndex >= 0) data.performance_pending.splice(pendingIndex, 1);
        return {
          write: pendingIndex >= 0,
          value: { entry: existing, lesson: null, totalClosed: data.performance.length, idempotent: true },
        };
      }
      if (!Array.isArray(data.performance_pending)) {
        return { write: false, value: { failure: "performance_pending is missing or invalid" } };
      }
      const pendingIndex = data.performance_pending.findIndex((pending) => (
        pending?.position === position && pending?.close_attempt_id === closeAttemptId
      ));
      if (pendingIndex < 0) {
        return { write: false, value: { failure: "matching pending marker not found" } };
      }

      const lesson = derivLesson(entry);
      data.performance.push(entry);
      if (lesson) data.lessons.push(lesson);
      data.performance_pending.splice(pendingIndex, 1);
      return { value: { entry, lesson, totalClosed: data.performance.length, performance: [...data.performance], idempotent: false } };
    }, loadAccountingLedger);
  } catch (error) {
    log("lessons_error", `Failed to persist performance for ${position}: ${error.message}`);
    return { success: false, accounting_status: "persist_failed", retryable: true, reason: error.message };
  }
  if (committed.failure) {
    return { success: false, accounting_status: "pending_mismatch", reason: committed.failure };
  }
  if (committed.idempotent) {
    try {
      const repair = ensureTradeHistoryRecord(committed.entry, { source: "runtime" });
      if (repair.status === "created") rebuildTradeHistoryViews();
    } catch (error) {
      log("trade_history_warn", `Failed to repair trade history for ${position}: ${error.message}`);
    }
    return { success: true, recorded: false, idempotent: true, entry: committed.entry };
  }

  const { entry: durableEntry, lesson, totalClosed, performance } = committed;
  try {
    ensureTradeHistoryRecord(durableEntry, { source: "runtime" });
    rebuildTradeHistoryViews();
  } catch (error) {
    log("trade_history_warn", `Accounting committed but trade history projection failed for ${position}: ${error.message}`);
  }
  if (lesson) log("lessons", `New lesson: ${lesson.rule}`);
  if (lesson) {
    void pushHiveLesson(lesson);
  }

  // Durable accounting is complete; all downstream learning is best effort.
  try {
    if (perf.pool) {
      const { recordPoolDeploy } = await import("./pool-memory.js");
      recordPoolDeploy(perf.pool, {
        position,
        close_attempt_id: closeAttemptId,
        pool_name: perf.pool_name,
        base_mint: perf.base_mint,
        deployed_at: perf.deployed_at,
        bin_step: perf.bin_step,
        bin_range: perf.bin_range,
        fee_tvl_ratio: perf.fee_tvl_ratio,
        organic_score: perf.organic_score,
        amount_sol: perf.amount_sol,
        initial_value_usd: perf.initial_value_usd,
        final_value_usd: perf.final_value_usd,
        minutes_in_range: perf.minutes_in_range,
        closed_at: durableEntry.recorded_at,
        pnl_pct: durableEntry.pnl_pct,
        pnl_usd: durableEntry.pnl_usd,
        range_efficiency: durableEntry.range_efficiency,
        minutes_held: perf.minutes_held,
        fees_earned_usd: perf.fees_earned_usd,
        fees_earned_sol: perf.fees_earned_sol,
        fee_earned_pct: perf.initial_value_usd > 0 ? ((perf.fees_earned_usd || 0) / perf.initial_value_usd) * 100 : null,
        close_reason: perf.close_reason,
        close_trigger: perf.close_trigger ?? tracked?.last_close_trigger ?? null,
        close_class: durableEntry.close_class,
        decision_code: durableEntry.decision_code,
        guard_branch: durableEntry.guard_branch,
        guard_episode_id: durableEntry.guard_episode_id,
        guard_trigger_id: durableEntry.guard_trigger_id,
        guard_config_revision: durableEntry.guard_config_revision,
        trigger_snapshot: durableEntry.trigger_snapshot,
        filter_snapshot: durableEntry.filter_snapshot,
        signal_snapshot: durableEntry.signal_snapshot,
        outcome_code: durableEntry.outcome_code,
        strategy: perf.strategy,
        volatility: perf.volatility,
      });
    }

    const { config, reloadScreeningThresholds } = await import("./config.js");

  // Evolve screening thresholds every 20 closed positions
  if (totalClosed % MIN_EVOLVE_POSITIONS === 0) {
    const result = evolveThresholds(performance, config);
    if (result?.changes && Object.keys(result.changes).length > 0) {
      reloadScreeningThresholds();
      log("evolve", `Auto-evolved thresholds: ${JSON.stringify(result.changes)}`);
    }

  }

  // Darwinian signal weight recalculation cadence is configurable
  const darwinRecalcEvery = Number(config.darwin?.recalcEvery ?? 5);
  if (
    config.darwin?.enabled
    && Number.isFinite(darwinRecalcEvery)
    && darwinRecalcEvery > 0
    && totalClosed % darwinRecalcEvery === 0
  ) {
    const { recalculateWeights } = await import("./signal-weights.js");
    const wResult = recalculateWeights(performance, config);
    if (wResult.changes.length > 0) {
      log("evolve", `Darwin: adjusted ${wResult.changes.length} signal weight(s)`);
    }
  }

    void pushHivePerformanceEvent({
      ...durableEntry,
      base_mint: perf.base_mint || null,
      fees_earned_sol: perf.fees_earned_sol || 0,
      eventId: `close:${position}:${durableEntry.recorded_at}`,
    });
  } catch (error) {
    log("lessons_warn", `Post-performance evolution failed for ${position}: ${error.message}`);
  }

  return { success: true, recorded: true, idempotent: false, entry: durableEntry };
}

/**
 * Derive a lesson from a closed position's performance.
 * Only generates a lesson if the outcome was clearly good or bad.
 */
function derivLesson(perf) {
  const tags = [];
  const feeYieldPct = perf.initial_value_usd > 0
    ? ((perf.fees_earned_usd || 0) / perf.initial_value_usd) * 100
    : 0;

  // Categorize outcome
  const outcome = perf.pnl_pct >= 5 ? "good"
    : (perf.pnl_pct >= 0 && feeYieldPct >= 2) ? "good"
    : perf.pnl_pct >= 0 ? "neutral"
    : perf.pnl_pct >= -5 ? "poor"
    : "bad";

  if (outcome === "neutral") return null; // nothing interesting to learn

  // Build context description
  const context = [
    `${perf.pool_name}`,
    `strategy=${perf.strategy}`,
    `bin_step=${perf.bin_step}`,
    `volatility=${perf.volatility}`,
    `fee_tvl_ratio=${perf.fee_tvl_ratio}`,
    `organic=${perf.organic_score}`,
    `bin_range=${typeof perf.bin_range === 'object' ? JSON.stringify(perf.bin_range) : perf.bin_range}`,
  ].join(", ");

  let rule = "";

  if (outcome === "good" || outcome === "bad") {
    if (perf.range_efficiency < 30 && outcome === "bad") {
      rule = `AVOID: ${perf.pool_name}-type pools (volatility=${perf.volatility}, bin_step=${perf.bin_step}) with strategy="${perf.strategy}" — went OOR ${100 - perf.range_efficiency}% of the time. Consider wider bin_range or bid_ask strategy.`;
      tags.push("oor", perf.strategy, `volatility_${Math.round(perf.volatility)}`);
    } else if (perf.range_efficiency > 80 && outcome === "good") {
      rule = `PREFER: ${perf.pool_name}-type pools (volatility=${perf.volatility}, bin_step=${perf.bin_step}) with strategy="${perf.strategy}" — ${perf.range_efficiency}% in-range efficiency, PnL +${perf.pnl_pct}%.`;
      tags.push("efficient", perf.strategy);
    } else if (outcome === "bad" && perf.close_reason?.includes("volume")) {
      rule = `AVOID: Pools with fee_tvl_ratio=${perf.fee_tvl_ratio} that showed volume collapse — fees evaporated quickly. Minimum sustained volume check needed before deploying.`;
      tags.push("volume_collapse");
    } else if (outcome === "good") {
      rule = `WORKED: ${context} → PnL +${perf.pnl_pct}%, range efficiency ${perf.range_efficiency}%.`;
      tags.push("worked");
    } else {
      rule = `FAILED: ${context} → PnL ${perf.pnl_pct}%, range efficiency ${perf.range_efficiency}%. Reason: ${perf.close_reason}.`;
      tags.push("failed");
    }
  }

  if (!rule) return null;

  const closeReasonText = String(perf.close_reason || "").toLowerCase();
  const positiveEvidence =
    feeYieldPct >= 1 ||
    (perf.fees_earned_usd || 0) >= 3 ||
    perf.pnl_pct >= 3;
  const negativeEvidence =
    perf.pnl_pct <= -5 ||
    perf.range_efficiency <= 30 ||
    closeReasonText.includes("out of range") ||
    closeReasonText.includes("oor") ||
    closeReasonText.includes("low yield") ||
    closeReasonText.includes("volume");

  let confidence = 0.35;
  if (outcome === "good") {
    confidence = positiveEvidence ? 0.82 : 0.22;
  } else if (outcome === "bad") {
    confidence = negativeEvidence ? 0.88 : 0.45;
  } else if (outcome === "poor") {
    confidence = negativeEvidence ? 0.68 : 0.32;
  }

  return {
    id: generateLessonId(),
    rule,
    tags,
    outcome,
    sourceType: "performance",
    confidence: Math.round(confidence * 100) / 100,
    context,
    pnl_pct: perf.pnl_pct,
    fees_earned_usd: perf.fees_earned_usd,
    initial_value_usd: perf.initial_value_usd,
    range_efficiency: perf.range_efficiency,
    close_reason: perf.close_reason,
    pool: perf.pool,
    created_at: new Date().toISOString(),
  };
}

// ─── Adaptive Threshold Evolution ──────────────────────────────

/**
 * Analyze closed position performance and evolve screening thresholds.
 * Uses bucket-based net-PnL analysis with bidirectional adjustment.
 * Only considers the most recent EVOLVE_WINDOW trades for relevance.
 *
 * @param {Array}  perfData - Array of performance records (from lessons.json)
 * @param {Object} config   - Live config object (mutated in place)
 * @returns {{ changes: Object, rationale: Object } | null}
 */
// FUTURE: Consider exploration budget — periodically deploy in filtered ranges
// to validate they remain unprofitable. Without this, survivorship bias compounds.
export function evolveThresholds(perfData, config) {
  try {
    if (!Array.isArray(perfData) || perfData.length < MIN_EVOLVE_POSITIONS) return null;
    if (!config?.screening) return null;

    const recent = perfData.slice(-EVOLVE_WINDOW);
    if (recent.length < MIN_EVOLVE_POSITIONS) return null;

    const changes   = {};
    const rationale = {};

    // ── minOrganic — raise if low-organic tokens consistently fail
    {
      const result = evolveMinOrganic(recent, config.screening.minOrganic);
      if (result) {
        changes.minOrganic = result.value;
        rationale.minOrganic = result.reason;
      }
    }

    if (Object.keys(changes).length === 0) return { changes: {}, rationale: {} };

    // ── Log detailed decision ─────────────────────────────────────
    log("evolve", `Decision detail [window=${recent.length}]: ${JSON.stringify({ changes, rationale })}`);

    // ── Persist changes to user-config.json (atomic write) ────────
    let userConfig = {};
    if (fs.existsSync(USER_CONFIG_PATH)) {
      try { userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8")); } catch { /* ignore */ }
    }

    Object.assign(userConfig, changes);
    userConfig._lastEvolved = new Date().toISOString();
    userConfig._positionsAtEvolution = perfData.length;

    const tmpConfigPath = USER_CONFIG_PATH + ".tmp";
    try {
      fs.writeFileSync(tmpConfigPath, JSON.stringify(userConfig, null, 2));
      fs.renameSync(tmpConfigPath, USER_CONFIG_PATH);
    } catch (err) {
      log("evolve_error", `Failed to persist evolved config: ${err.message}`);
    }

    // Apply to live config object immediately
    const s = config.screening;
    if (changes.minOrganic != null) s.minOrganic = changes.minOrganic;

    // Log a lesson summarizing the evolution
    saveMutation((data) => {
      data.lessons.push({
        id: generateLessonId(),
        rule: `[AUTO-EVOLVED @ ${perfData.length} positions] ${Object.entries(changes).map(([k, v]) => `${k}=${v}`).join(", ")} — ${Object.values(rationale).join("; ")}`,
        tags: ["evolution", "config_change"],
        outcome: "manual",
        created_at: new Date().toISOString(),
      });
    });

    return { changes, rationale };
  } catch (error) {
    log("evolve_error", `evolveThresholds failed: ${error.message}`);
    return null;
  }
}
// ─── Evolve: minOrganic (with recent window) ──────────────────────

function evolveMinOrganic(recent, current) {
  if (!isFiniteNum(current)) current = 60;

  const minClamp = 60;
  const maxClamp = 90;

  const winners = recent.filter(p => isFiniteNum(p.pnl_pct) && p.pnl_pct > 0);
  const losers = recent.filter(p => isFiniteNum(p.pnl_pct) && p.pnl_pct < -5);

  const winnerOrganics = winners.map(p => p.organic_score).filter(isFiniteNum);
  const loserOrganics = losers.map(p => p.organic_score).filter(isFiniteNum);

  if (loserOrganics.length < 2 || winnerOrganics.length < 1) return null;

  const avgLoserOrganic = avg(loserOrganics);
  const avgWinnerOrganic = avg(winnerOrganics);

  // Only adjust if there's a clear gap (winners consistently more organic)
  if (avgWinnerOrganic - avgLoserOrganic < 10) return null;

  // Set floor just below worst winner
  const minWinnerOrganic = Math.min(...winnerOrganics);
  const target = Math.max(minWinnerOrganic - 3, current);
  const newVal = clamp(Math.round(nudge(current, target, MAX_CHANGE_PER_STEP)), minClamp, maxClamp);

  if (newVal === current) return null;

  return {
    value: newVal,
    reason: `Winner avg organic ${avgWinnerOrganic.toFixed(0)} vs loser avg ${avgLoserOrganic.toFixed(0)} — raised from ${current} → ${newVal}`,
  };
}

// ─── Bucket Builder ───────────────────────────────────────────────

/**
 * Build sorted buckets for a given numeric field.
 * Each bucket contains: { lower, upper, count, netPnlUsd, netPnlPct, winRate, trades }
 */
function buildBuckets(trades, field, step) {
  if (!Array.isArray(trades) || trades.length === 0 || !field || !isFiniteNum(step) || step <= 0) {
    return [];
  }

  // Filter trades with valid field value and pnl data
  const valid = trades.filter(t =>
    t != null && isFiniteNum(t[field]) && isFiniteNum(t.pnl_usd)
  );

  if (valid.length === 0) return [];

  // Determine range
  const values = valid.map(t => t[field]);
  const minVal = Math.floor(Math.min(...values) / step) * step;
  const maxVal = Math.ceil(Math.max(...values) / step) * step;

  const buckets = [];
  for (let lower = minVal; lower < maxVal; lower += step) {
    const upper = lower + step;
    const inBucket = valid.filter(t => t[field] >= lower && t[field] < upper);

    if (inBucket.length === 0) continue;

    const wins = inBucket.filter(t => t.pnl_pct > 0).length;
    buckets.push({
      lower,
      upper,
      count: inBucket.length,
      netPnlUsd: inBucket.reduce((s, t) => s + (t.pnl_usd || 0), 0),
      netPnlPct: inBucket.reduce((s, t) => s + (t.pnl_pct || 0), 0),
      winRate: wins / inBucket.length,
    });
  }

  // Sort by lower bound ascending
  buckets.sort((a, b) => a.lower - b.lower);
  return buckets;
}

// ─── Helpers ───────────────────────────────────────────────────

function isFiniteNum(n) {
  return typeof n === "number" && isFinite(n);
}

function avg(arr) {
  return arr.reduce((s, x) => s + x, 0) / arr.length;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/** Move current toward target by at most maxChange fraction. */
function nudge(current, target, maxChange) {
  const delta = target - current;
  const maxDelta = current * maxChange;
  if (Math.abs(delta) <= maxDelta) return target;
  return current + Math.sign(delta) * maxDelta;
}

// ─── Manual Lessons ────────────────────────────────────────────

/**
 * Add a manual lesson (e.g. from operator observation).
 *
 * @param {string}   rule
 * @param {string[]} tags
 * @param {Object}   opts
 * @param {boolean}  opts.pinned - Always inject regardless of cap
 * @param {string}   opts.role   - "SCREENER" | "MANAGER" | "GENERAL" | null (all roles)
 */
export function addLesson(rule, tags = [], { pinned = false, role = null } = {}) {
  const safeRule = sanitizeLessonText(rule);
  if (!safeRule) return;
  const lesson = {
    id: generateLessonId(),
    rule: safeRule,
    tags,
    outcome: "manual",
    sourceType: tags.includes("self_tune") || tags.includes("config_change") ? "config_change" : "manual",
    pinned: !!pinned,
    role: role || null,
    created_at: new Date().toISOString(),
  };
  saveMutation((data) => data.lessons.push(lesson));
  log("lessons", `Manual lesson added${pinned ? " [PINNED]" : ""}${role ? ` [${role}]` : ""}: ${safeRule}`);
  void pushHiveLesson(lesson);
}

/**
 * Pin a lesson by ID — pinned lessons are always injected regardless of cap.
 */
export function pinLesson(id) {
  const lesson = saveMutation((data) => {
    const found = data.lessons.find((item) => item.id === id);
    if (!found) return null;
    found.pinned = true;
    return { ...found };
  });
  if (!lesson) return { found: false };
  log("lessons", `Pinned lesson ${id}: ${lesson.rule.slice(0, 60)}`);
  return { found: true, pinned: true, id, rule: lesson.rule };
}

/**
 * Unpin a lesson by ID.
 */
export function unpinLesson(id) {
  const lesson = saveMutation((data) => {
    const found = data.lessons.find((item) => item.id === id);
    if (!found) return null;
    found.pinned = false;
    return { ...found };
  });
  if (!lesson) return { found: false };
  return { found: true, pinned: false, id, rule: lesson.rule };
}

/**
 * List lessons with optional filters — for agent browsing via Telegram.
 */
export function listLessons({ role = null, pinned = null, tag = null, limit = 30 } = {}) {
  const data = load();
  let lessons = [...data.lessons];

  if (pinned !== null) lessons = lessons.filter((l) => !!l.pinned === pinned);
  if (role)            lessons = lessons.filter((l) => !l.role || l.role === role);
  if (tag)             lessons = lessons.filter((l) => l.tags?.includes(tag));

  return {
    total: lessons.length,
    lessons: lessons.slice(-limit).map((l) => ({
      id: l.id,
      rule: l.rule.slice(0, 120),
      tags: l.tags,
      outcome: l.outcome,
      pinned: !!l.pinned,
      role: l.role || "all",
      created_at: l.created_at?.slice(0, 10),
    })),
  };
}

/**
 * Remove a lesson by ID.
 */
export function removeLesson(id) {
  return saveMutation((data) => {
    const before = data.lessons.length;
    data.lessons = data.lessons.filter((l) => l.id !== id);
    return before - data.lessons.length;
  });
}

/**
 * Remove lessons matching a keyword in their rule text (case-insensitive).
 */
export function removeLessonsByKeyword(keyword) {
  const kw = keyword.toLowerCase();
  return saveMutation((data) => {
    const before = data.lessons.length;
    data.lessons = data.lessons.filter((l) => !l.rule.toLowerCase().includes(kw));
    return before - data.lessons.length;
  });
}

/**
 * Clear ALL lessons (keeps performance data).
 */
export function clearAllLessons() {
  return saveMutation((data) => {
    const count = data.lessons.length;
    data.lessons = [];
    return count;
  });
}

/**
 * Clear ALL performance records.
 */
export function clearPerformance() {
  return { success: false, rejected: true, reason: "Performance accounting cannot be cleared at runtime" };
}

// ─── Lesson Retrieval ──────────────────────────────────────────

// Tags that map to each agent role — used for role-aware lesson injection
const ROLE_TAGS = {
  SCREENER: ["screening", "narrative", "strategy", "deployment", "token", "volume", "entry", "bundler", "holders", "organic"],
  MANAGER:  ["management", "risk", "oor", "fees", "position", "hold", "close", "pnl", "rebalance", "claim"],
  GENERAL:  [], // all lessons
};

/**
 * Get lessons formatted for injection into the system prompt.
 * Structured injection with three tiers:
 *   1. Pinned        — always injected, up to PINNED_CAP
 *   2. Role-matched  — lessons tagged for this agentType, up to ROLE_CAP
 *   3. Recent        — fill remaining slots up to RECENT_CAP
 *
 * @param {Object} opts
 * @param {string} [opts.agentType]  - "SCREENER" | "MANAGER" | "GENERAL"
 * @param {number} [opts.maxLessons] - Override total cap (default 35)
 */
export function getLessonsForPrompt(opts = {}) {
  // Support legacy call signature: getLessonsForPrompt(20)
  if (typeof opts === "number") opts = { maxLessons: opts };

  const { agentType = "GENERAL", maxLessons } = opts;
  const isScreener = agentType === "SCREENER";

  function shouldExcludeFromPrompt(lesson) {
    if (!isScreener) return false;
    const tags = Array.isArray(lesson?.tags)
      ? lesson.tags.map((t) => String(t || "").toLowerCase())
      : [];
    const sourceType = String(lesson?.sourceType || "").toLowerCase();
    const rule = String(lesson?.rule || "");
    if (sourceType === "config_change") return true;
    if (tags.includes("evolution") || tags.includes("config_change") || tags.includes("self_tune")) return true;
    if (/\[AUTO-EVOLVED\b/i.test(rule)) return true;
    return false;
  }

  const data = load();
  if (data.lessons.length === 0) return null;

  // Smaller caps for automated cycles — they don't need the full lesson history
  const isAutoCycle = agentType === "SCREENER" || agentType === "MANAGER";
  const PINNED_CAP  = isAutoCycle ? 5  : 10;
  const ROLE_CAP    = isAutoCycle ? 6  : 15;
  const RECENT_CAP  = maxLessons ?? (isAutoCycle ? 10 : 35);

  const outcomePriority = { bad: 0, poor: 1, failed: 1, good: 2, worked: 2, manual: 1, neutral: 3, evolution: 2 };
  const byPriority = (a, b) => (outcomePriority[a.outcome] ?? 3) - (outcomePriority[b.outcome] ?? 3);

  // ── Tier 1: Pinned ──────────────────────────────────────────────
  // Respect role even for pinned lessons — a pinned SCREENER lesson shouldn't pollute MANAGER
  const pinned = data.lessons
    .filter((l) => !shouldExcludeFromPrompt(l))
    .filter((l) => l.pinned && (!l.role || l.role === agentType || agentType === "GENERAL"))
    .sort(byPriority)
    .slice(0, PINNED_CAP);

  const usedIds = new Set(pinned.map((l) => l.id));

  // ── Tier 2: Role-matched ────────────────────────────────────────
  const roleTags = ROLE_TAGS[agentType] || [];
  const roleMatched = data.lessons
    .filter((l) => {
      if (usedIds.has(l.id)) return false;
      if (shouldExcludeFromPrompt(l)) return false;
      // Include if: lesson has no role restriction OR matches this role
      const roleOk = !l.role || l.role === agentType || agentType === "GENERAL";
      // Include if: lesson has role-relevant tags OR no tags (general)
      const tagOk  = roleTags.length === 0 || !l.tags?.length || l.tags.some((t) => roleTags.includes(t));
      return roleOk && tagOk;
    })
    .sort(byPriority)
    .slice(0, ROLE_CAP);

  roleMatched.forEach((l) => usedIds.add(l.id));

  // ── Tier 3: Recent fill ─────────────────────────────────────────
  const remainingBudget = RECENT_CAP - pinned.length - roleMatched.length;
  const recent = remainingBudget > 0
    ? data.lessons
        .filter((l) => !usedIds.has(l.id))
        .filter((l) => !shouldExcludeFromPrompt(l))
        .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))
        .slice(0, remainingBudget)
    : [];

  const selected = [...pinned, ...roleMatched, ...recent];
  const shared = getSharedLessonsForPrompt({
    agentType,
    maxLessons: isAutoCycle ? 4 : 6,
  });
  if (selected.length === 0 && !shared) return null;

  const sections = [];
  if (pinned.length)      sections.push(`── PINNED (${pinned.length}) ──\n` + fmt(pinned));
  if (roleMatched.length) sections.push(`── ${agentType} (${roleMatched.length}) ──\n` + fmt(roleMatched));
  if (recent.length)      sections.push(`── RECENT (${recent.length}) ──\n` + fmt(recent));
  if (shared)             sections.push(`── HIVEMIND ──\n${shared}`);

  return sections.join("\n\n");
}

function fmt(lessons) {
  return lessons.map((l) => {
    const date = l.created_at ? l.created_at.slice(0, 16).replace("T", " ") : "unknown";
    const pin  = l.pinned ? "📌 " : "";
    return `${pin}[${l.outcome.toUpperCase()}] [${date}] ${l.rule}`;
  }).join("\n");
}

/**
 * Get individual performance records filtered by time window.
 * Tool handler: get_performance_history
 *
 * @param {Object} opts
 * @param {number} [opts.hours=24]   - How many hours back to look
 * @param {number} [opts.limit=50]   - Max records to return
 */
export function getPerformanceHistory({ hours = 24, limit = 50 } = {}) {
  const data = load();
  const p = data.performance;

  if (p.length === 0) return { positions: [], count: 0, hours };

  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

  const filtered = p
    .filter((r) => r.recorded_at >= cutoff)
    .slice(-limit)
    .map((r) => ({
      pool_name: r.pool_name,
      pool: r.pool,
      strategy: r.strategy,
      pnl_usd: r.pnl_usd,
      pnl_pct: r.pnl_pct,
      fees_earned_usd: r.fees_earned_usd,
      range_efficiency: r.range_efficiency,
      minutes_held: r.minutes_held,
      close_reason: r.close_reason,
      closed_at: r.recorded_at,
    }));

  const totalPnl = filtered.reduce((s, r) => s + (r.pnl_usd ?? 0), 0);
  const wins = filtered.filter((r) => r.pnl_usd > 0).length;

  return {
    hours,
    count: filtered.length,
    total_pnl_usd: Math.round(totalPnl * 100) / 100,
    win_rate_pct: filtered.length > 0 ? Math.round((wins / filtered.length) * 100) : null,
    positions: filtered,
  };
}

/**
 * Get performance stats summary.
 */
export function getPerformanceSummary() {
  const data = load();
  const p = data.performance;

  if (p.length === 0) return null;

  const totalPnl = p.reduce((s, x) => s + (x.settled_pnl_usd ?? x.pnl_usd), 0);
  const avgPnlPct = p.reduce((s, x) => s + (x.settled_pnl_pct ?? x.pnl_pct), 0) / p.length;
  const avgRangeEfficiency = p.reduce((s, x) => s + x.range_efficiency, 0) / p.length;
  const wins = p.filter((x) => (x.settled_pnl_usd ?? x.pnl_usd) > 0).length;

  return {
    total_positions_closed: p.length,
    total_pnl_usd: Math.round(totalPnl * 100) / 100,
    avg_pnl_pct: Math.round(avgPnlPct * 100) / 100,
    avg_range_efficiency_pct: Math.round(avgRangeEfficiency * 10) / 10,
    win_rate_pct: Math.round((wins / p.length) * 100),
    total_lessons: data.lessons.length,
  };
}
