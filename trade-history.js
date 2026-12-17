import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { atomicWriteJson, atomicWriteJsonExclusive, atomicWriteText } from "./utils/atomic-write.js";
import { cloneFilterSnapshot, normalizeOutcomeCode } from "./filter-snapshot.js";

const POLICY_EVIDENCE_FIELDS = Object.freeze([
  "young_token_risk_sizing",
  "token_created_at", "token_age_hours_at_deploy", "token_age_source", "token_age_observed_at",
  "age_sizing_authorized_at", "exposure_classification", "confirmed_exposure_count_before",
  "age_sizing_policy_id", "age_sizing_multiplier", "canonical_amount_sol", "raw_adjusted_amount_sol",
  "desired_adjusted_amount_sol", "adjusted_amount_sol", "minimum_deploy_sol", "minimum_clamped",
  "explicit_override", "explicit_amount_sol", "exposure_attempt_id", "exposure_ledger_revision",
]);
const EXTREMA_FIELDS = Object.freeze(["peak_pnl_pct", "peak_pnl_usd", "lowest_pnl_pct", "lowest_pnl_usd"]);
const CLOSE_EVIDENCE_FIELDS = Object.freeze(["fee_per_tvl_24h", "trigger_pnl_sol", "trigger_pnl_currency"]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDataDirectory = process.env.MERIDIAN_LESSONS_PATH
  ? path.dirname(process.env.MERIDIAN_LESSONS_PATH)
  : __dirname;
export const TRADE_HISTORY_PATH = process.env.MERIDIAN_TRADE_HISTORY_PATH || path.join(defaultDataDirectory, "trade-history");
const VIEW_LOCK_PATH = path.join(TRADE_HISTORY_PATH, ".views.lock");

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function safePosition(position) {
  const value = typeof position === "string" ? position.trim() : "";
  if (!/^[A-Za-z0-9_-]{3,128}$/.test(value)) throw new Error("invalid trade position identity");
  return value;
}

function dateParts(performance) {
  const date = new Date(performance.recorded_at);
  if (typeof performance.recorded_at !== "string" || !Number.isFinite(date.getTime())) throw new Error("trade requires a valid recorded_at");
  return [String(date.getUTCFullYear()), String(date.getUTCMonth() + 1).padStart(2, "0")];
}

export function buildTradeHistoryRecord(performance) {
  if (!plainObject(performance)) throw new Error("performance must be an object");
  const position = safePosition(performance.position);
  if (typeof performance.pnl_usd !== "number" || !Number.isFinite(performance.pnl_usd)
    || typeof performance.pnl_pct !== "number" || !Number.isFinite(performance.pnl_pct)) {
    throw new Error("performance requires finite pnl_usd and pnl_pct");
  }
  dateParts(performance);
  const filterSnapshot = cloneFilterSnapshot(performance.filter_snapshot);
  const snapshotStatus = filterSnapshot == null ? "unavailable_legacy" : "available";
  const outcomeCode = performance.outcome_code || normalizeOutcomeCode(performance);
  return {
    schema_version: 1,
    trade_id: `solana:${position}`,
    source: "lessons_performance",
    status: "closed",
    position,
    close_attempt_id: performance.close_attempt_id ?? null,
    market: {
      pool: performance.pool ?? null,
      pool_name: performance.pool_name ?? null,
      base_mint: performance.base_mint ?? null,
    },
    deploy: {
      deployed_at: performance.deployed_at ?? null,
      strategy: performance.strategy ?? null,
      bin_range: performance.bin_range ?? null,
      bin_step: performance.bin_step ?? null,
      volatility: performance.volatility ?? null,
      fee_tvl_ratio: performance.fee_tvl_ratio ?? null,
      organic_score: performance.organic_score ?? null,
      amount_sol: performance.amount_sol ?? null,
      initial_value_usd: performance.initial_value_usd ?? null,
      ...Object.fromEntries(POLICY_EVIDENCE_FIELDS.map((field) => [field, performance[field] ?? null])),
      snapshot_status: snapshotStatus,
      filter_snapshot: filterSnapshot,
      signal_snapshot: performance.signal_snapshot ?? null,
    },
    close: {
      recorded_at: performance.recorded_at ?? null,
      outcome_code: outcomeCode,
      close_reason: performance.close_reason ?? null,
      close_class: performance.close_class ?? null,
      decision_code: performance.decision_code ?? null,
      trigger_pnl_pct: performance.trigger_pnl_pct ?? performance.trigger_snapshot?.trigger_pnl_pct ?? null,
      trigger_pnl_usd: performance.trigger_pnl_usd ?? performance.trigger_snapshot?.trigger_pnl_usd ?? null,
      trigger_pnl_sol: performance.trigger_pnl_sol ?? performance.trigger_snapshot?.trigger_pnl_sol ?? null,
      trigger_pnl_currency: performance.trigger_pnl_currency ?? performance.trigger_snapshot?.trigger_pnl_currency ?? null,
      trigger_time: performance.trigger_time ?? performance.trigger_snapshot?.trigger_ts ?? null,
      trigger_observation_id: performance.trigger_observation_id ?? performance.trigger_snapshot?.trigger_observation_id ?? null,
      trigger_observed_at: performance.trigger_observed_at ?? performance.trigger_snapshot?.trigger_observed_at ?? null,
      fee_per_tvl_24h: performance.fee_per_tvl_24h ?? performance.trigger_snapshot?.trigger_fee_per_tvl_24h ?? null,
      trigger_snapshot: performance.trigger_snapshot ?? null,
      settlement: {
        status: performance.settlement_status ?? null,
        source: performance.settlement_source ?? null,
        initial_value_usd: performance.initial_value_usd ?? null,
        final_value_usd: performance.final_value_usd ?? null,
        fees_earned_usd: performance.fees_earned_usd ?? null,
        pnl_usd: performance.pnl_usd,
        pnl_pct: performance.pnl_pct,
        ...Object.fromEntries(EXTREMA_FIELDS.map((field) => [field, performance[field] ?? null])),
        settled_pnl_usd: performance.settled_pnl_usd ?? null,
        settled_pnl_pct: performance.settled_pnl_pct ?? null,
        cached_fallback_used: performance.cached_fallback_used ?? null,
        minutes_held: performance.minutes_held ?? null,
        minutes_in_range: performance.minutes_in_range ?? null,
        range_efficiency: performance.range_efficiency ?? null,
        // v2.7.0 observability. `minutes_in_range` and `range_efficiency` above
        // keep their original derivation; these carry the measured value and
        // state how it was obtained, so a legacy record is not mistaken for one.
        out_of_range_minutes_total: performance.out_of_range_minutes_total ?? null,
        out_of_range_excursions: performance.out_of_range_excursions ?? null,
        out_of_range_open_minutes: performance.out_of_range_open_minutes ?? null,
        range_time_source: performance.range_time_source ?? "legacy_single_timestamp",
        path_summary: performance.path_summary ?? null,
      },
    },
    references: {
      ...(Number.isFinite(Date.parse(performance.deployed_at))?{gradual_bid_ask_flip:`flips/${safePosition(performance.position)}-${Date.parse(performance.deployed_at)}.json`}:{}),
      trigger_id: performance.trigger_id ?? performance.trigger_snapshot?.trigger_id ?? null,
      guard_episode_id: performance.guard_episode_id ?? null,
      guard_branch: performance.guard_branch ?? null,
      guard_trigger_id: performance.guard_trigger_id ?? null,
      guard_config_revision: performance.guard_config_revision ?? null,
    },
  };
}

export function tradeHistoryFile(performance) {
  const [year, month] = dateParts(performance);
  return path.join(TRADE_HISTORY_PATH, "records", year, month, `${safePosition(performance.position)}.json`);
}

export function ensureTradeHistoryRecord(performance, options = {}) {
  const record = buildTradeHistoryRecord(performance);
  const filePath = tradeHistoryFile(performance);
  const expected = `${JSON.stringify(record, null, 2)}\n`;
  try {
    atomicWriteJsonExclusive(filePath, record);
    return { status: "created", file_path: filePath, record };
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const existing = fs.readFileSync(filePath, "utf8");
    let matchesLegacyRecord = false;
    try {
      const parsed = JSON.parse(existing);
      const comparable = structuredClone(record);
      if(!Object.hasOwn(parsed.references??{},'gradual_bid_ask_flip'))delete comparable.references.gradual_bid_ask_flip;
      for (const field of POLICY_EVIDENCE_FIELDS) {
        if (!Object.hasOwn(parsed.deploy || {}, field) && comparable.deploy[field] == null) {
          delete comparable.deploy[field];
        }
      }
      for (const field of EXTREMA_FIELDS) {
        if (!Object.hasOwn(parsed.close?.settlement || {}, field) && comparable.close.settlement[field] == null) {
          delete comparable.close.settlement[field];
        }
      }
      for (const field of CLOSE_EVIDENCE_FIELDS) {
        if (!Object.hasOwn(parsed.close || {}, field) && comparable.close[field] == null) {
          delete comparable.close[field];
        }
      }
      if (!Object.hasOwn(parsed.deploy || {}, "first_base_mint_shadow_sizing") && comparable.deploy.first_base_mint_shadow_sizing == null) {
        delete comparable.deploy.first_base_mint_shadow_sizing;
      }
      if (!Object.hasOwn(parsed.close?.settlement || {}, "first_base_mint_shadow_settlement") && comparable.close.settlement.first_base_mint_shadow_settlement == null) {
        delete comparable.close.settlement.first_base_mint_shadow_settlement;
      }
      matchesLegacyRecord = existing === `${JSON.stringify(comparable, null, 2)}\n`;
    } catch {
      // The conflict below is authoritative for malformed immutable records.
    }
    if (existing !== expected && !matchesLegacyRecord) {
      const conflict = new Error(`trade history conflict for ${performance.position}`);
      conflict.code = "TRADE_HISTORY_CONFLICT";
      throw conflict;
    }
    return { status: "exists", file_path: filePath, record };
  }
}

function recordFiles(directory, output = []) {
  if (!fs.existsSync(directory)) return output;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) recordFiles(target, output);
    else if (entry.isFile() && entry.name.endsWith(".json")) output.push(target);
  }
  return output;
}

function csvCell(value) {
  if (value == null) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function indexBinRange(binRange) {
  if (!plainObject(binRange)) return null;
  const min = Number(binRange.min);
  const max = Number(binRange.max);
  const explicit = Number(binRange.bins_below);
  const binsBelow = Number.isSafeInteger(explicit) && explicit >= 0
    ? explicit
    : Number.isSafeInteger(min) && Number.isSafeInteger(max) && max >= min
      ? max - min
      : null;
  return { ...binRange, bins_below: binsBelow };
}

export function rebuildTradeHistoryViews() {
  fs.mkdirSync(TRADE_HISTORY_PATH, { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(VIEW_LOCK_PATH);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("trade history view rebuild already in progress");
    throw error;
  }
  try {
    const records = recordFiles(path.join(TRADE_HISTORY_PATH, "records"))
    .map((filePath) => ({ filePath, record: JSON.parse(fs.readFileSync(filePath, "utf8")) }))
    .sort((a, b) => String(a.record.close?.recorded_at || "").localeCompare(String(b.record.close?.recorded_at || "")) || a.record.position.localeCompare(b.record.position));
    const rows = records.map(({ filePath, record }) => ({
    position: record.position,
    pair: record.market?.pool_name ?? null,
    pool: record.market?.pool ?? null,
    base_mint: record.market?.base_mint ?? null,
    deployed_at: record.deploy?.deployed_at ?? null,
    recorded_at: record.close?.recorded_at ?? null,
    outcome_code: record.close?.outcome_code ?? null,
    close_reason: record.close?.close_reason ?? null,
    strategy: record.deploy?.strategy ?? null,
    bin_range: indexBinRange(record.deploy?.bin_range),
    amount_sol: record.deploy?.amount_sol ?? null,
    initial_value_usd: record.deploy?.initial_value_usd ?? null,
    ...Object.fromEntries(POLICY_EVIDENCE_FIELDS.map((field) => [field, record.deploy?.[field] ?? null])),
    settlement_status: record.close?.settlement?.status ?? null,
    settlement_source: record.close?.settlement?.source ?? null,
    pnl_usd: record.close?.settlement?.pnl_usd ?? null,
    pnl_pct: record.close?.settlement?.pnl_pct ?? null,
    settled_pnl_usd: record.close?.settlement?.settled_pnl_usd ?? null,
    settled_pnl_pct: record.close?.settlement?.settled_pnl_pct ?? null,
    fees_earned_usd: record.close?.settlement?.fees_earned_usd ?? null,
    actual_fee_per_tvl_24h: record.close?.fee_per_tvl_24h ?? null,
    ...Object.fromEntries(EXTREMA_FIELDS.map((field) => [field, record.close?.settlement?.[field] ?? null])),
    // v2.7.0: the index carries enough to render the close path without opening
    // every record. The full `path_summary` stays in the record itself.
    minutes_held: record.close?.settlement?.minutes_held ?? null,
    out_of_range_minutes_total: record.close?.settlement?.out_of_range_minutes_total ?? null,
    range_time_source: record.close?.settlement?.range_time_source ?? "legacy_single_timestamp",
    path_trough_at_minute: record.close?.settlement?.path_summary?.trough_at_minute ?? null,
    path_recovery_from_trough_pp: record.close?.settlement?.path_summary?.recovery_from_trough_pp ?? null,
    volatility: record.deploy?.volatility ?? null,
    fee_tvl_ratio: record.deploy?.fee_tvl_ratio ?? null,
    organic_score: record.deploy?.organic_score ?? null,
    snapshot_status: record.deploy?.snapshot_status ?? null,
    json_file: path.relative(TRADE_HISTORY_PATH, filePath),
    }));
    const generatedAt = new Date().toISOString();
    atomicWriteJson(path.join(TRADE_HISTORY_PATH, "index.json"), {
      schema_version: 1,
      generated_at: generatedAt,
      trade_count: rows.length,
      trades: rows,
    });
    const columns = Object.keys(rows[0] || {
      position: null, pair: null, pool: null, base_mint: null, deployed_at: null, recorded_at: null,
      outcome_code: null, close_reason: null, strategy: null, bin_range: null, amount_sol: null, initial_value_usd: null,
      ...Object.fromEntries(POLICY_EVIDENCE_FIELDS.map((field) => [field, null])),
      settlement_status: null, settlement_source: null, pnl_usd: null, pnl_pct: null, fees_earned_usd: null, actual_fee_per_tvl_24h: null,
      settled_pnl_usd: null, settled_pnl_pct: null,
      ...Object.fromEntries(EXTREMA_FIELDS.map((field) => [field, null])),
      volatility: null, fee_tvl_ratio: null, organic_score: null, snapshot_status: null, json_file: null,
    });
    const csv = [columns.join(","), ...rows.map((row) => columns.map((key) => csvCell(row[key])).join(","))].join("\n") + "\n";
    atomicWriteText(path.join(TRADE_HISTORY_PATH, "trades.csv"), csv);
    return { trade_count: rows.length, rows };
  } finally {
    try { fs.rmdirSync(VIEW_LOCK_PATH); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export function backfillTradeHistory(performance, { write = false } = {}) {
  if (!Array.isArray(performance)) throw new Error("performance must be an array");
  const positions = new Set();
  for (const row of performance) {
    const position = safePosition(row?.position);
    if (positions.has(position)) throw new Error(`duplicate performance position: ${position}`);
    positions.add(position);
    buildTradeHistoryRecord(row);
  }
  const expectedRecords = performance.map((row) => ({
    row,
    filePath: tradeHistoryFile(row),
  }));
  for (const expected of expectedRecords) {
    if (!fs.existsSync(expected.filePath)) continue;
    ensureTradeHistoryRecord(expected.row);
  }
  let created = 0;
  let existing = 0;
  if (write) {
    for (const { row } of expectedRecords) {
      const result = ensureTradeHistoryRecord(row);
      if (result.status === "created") created++;
      else existing++;
    }
    rebuildTradeHistoryViews();
  }
  return { scanned: performance.length, created, existing, write };
}
