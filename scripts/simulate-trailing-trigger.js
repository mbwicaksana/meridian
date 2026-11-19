#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { classifyCrossSource, classifyTrailingCrossSource, isCoherent, isStructurallyEligible } from "../positive-exit-authority.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HISTORY_FILE = path.join(ROOT, "trade-history", "index.json");
const SNAPSHOT_DIRS = [path.join(ROOT, "logs-archive-wallet-9F2t"), path.join(ROOT, "logs")];
const DEFAULT_CURRENT_TRIGGER = 1;
const DEFAULT_PROPOSED_TRIGGER = 2;
const DROP = 0.5;
const CONFIRM_TICKS = 2;
const FRESHNESS_MS = 15_000;
const MAX_JUMP_PCT = 2;
const SANITY_DIFF_PCT = 5;

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function round(value, digits = 4) {
  return finite(value) ? Number(value.toFixed(digits)) : null;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function snapshotFiles() {
  return SNAPSHOT_DIRS.flatMap((directory) => {
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory)
      .filter((name) => /^snapshots-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .map((name) => path.join(directory, name));
  }).sort().map((file) => ({ file, size: fs.statSync(file).size }));
}

function tradeIntervals() {
  const history = readJson(HISTORY_FILE);
  const trades = history.trades.map((index) => {
    const record = readJson(path.join(ROOT, "trade-history", index.json_file));
    return {
      index,
      record,
      start: Date.parse(index.deployed_at),
      end: Date.parse(index.recorded_at),
      rows: [],
    };
  });
  return { history, trades, byPosition: new Map(trades.map((trade) => [trade.index.position, trade])) };
}

async function loadSnapshots(byPosition, files) {
  let parsed = 0;
  let malformed = 0;
  let joined = 0;
  let duplicateObservations = 0;
  const seen = new Set();
  for (const input of files) {
    if (input.size === 0) continue;
    const stream = fs.createReadStream(input.file, { encoding: "utf8", start: 0, end: input.size - 1 });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { malformed += 1; continue; }
      parsed += 1;
      if (row.type !== "pnl_tick" || typeof row.position !== "string") continue;
      const trade = byPosition.get(row.position);
      if (!trade) continue;
      const observedAt = Date.parse(row.source_observed_at ?? row.timestamp);
      if (!Number.isFinite(observedAt) || observedAt < trade.start || observedAt > trade.end) continue;
      const observationKey = typeof row.source_observation_id === "string" && row.source_observation_id
        ? `${row.position}:${row.source_observation_id}`
        : null;
      if (observationKey && seen.has(observationKey)) {
        duplicateObservations += 1;
        continue;
      }
      if (observationKey) seen.add(observationKey);
      trade.rows.push({ ...row, _observed_ms: observedAt, _order: joined });
      joined += 1;
    }
  }
  return { parsed, malformed, joined, duplicateObservations };
}

function shapedObservation(row) {
  return {
    ...row,
    total_value_usd: row.total_value_usd ?? row.position_value_usd,
  };
}

export function peakEligible(row) {
  const shaped = shapedObservation(row);
  return isStructurallyEligible(shaped).eligible && classifyCrossSource(shaped, SANITY_DIFF_PCT).eligible;
}

export function trailingEligible(row) {
  const shaped = shapedObservation(row);
  return isStructurallyEligible(shaped).eligible && classifyTrailingCrossSource(shaped, SANITY_DIFF_PCT).eligible;
}

function clearPeakPending(state) {
  state.pendingPeak = null;
}

function confirmPeak(state, row) {
  const candidate = Number(row.pnl_pct);
  if (!Number.isFinite(candidate) || candidate <= state.peak) {
    clearPeakPending(state);
    return false;
  }
  if (!peakEligible(row) || typeof row.source_observation_id !== "string" || !row.source_observation_id) {
    clearPeakPending(state);
    return false;
  }
  const id = row.source_observation_id;
  if (state.pendingPeak && row._observed_ms - state.pendingPeak.startedAt > FRESHNESS_MS) clearPeakPending(state);
  if (state.pendingPeak?.observationId === id) return false;
  if (!state.pendingPeak) {
    state.pendingPeak = { candidate, count: 1, startedAt: row._observed_ms, observationId: id };
    return false;
  }
  if (!isCoherent(state.pendingPeak.candidate, candidate, MAX_JUMP_PCT)) {
    state.pendingPeak = { candidate, count: 1, startedAt: row._observed_ms, observationId: id };
    return false;
  }
  state.pendingPeak = { ...state.pendingPeak, candidate, count: state.pendingPeak.count + 1, observationId: id };
  if (state.pendingPeak.count < CONFIRM_TICKS) return false;
  state.peak = Math.max(state.peak, candidate);
  state.peakConfirmedAt = row._observed_ms;
  clearPeakPending(state);
  return true;
}

export function dynamicDrop(peak) {
  if (peak >= 10) return 2.5;
  if (peak >= 5) return 2;
  return DROP;
}

function evaluateTrailing(state, row, trigger) {
  if (!(state.peak > 0)) return null;
  if (!state.armed && state.peak >= trigger) {
    state.armed = true;
    state.armedAt = row._observed_ms;
    state.armedPeak = state.peak;
  }
  if (!state.armed) return null;
  const candidateFloor = state.peak - dynamicDrop(state.peak);
  state.floor = candidateFloor;
  if (!trailingEligible(row)) {
    state.pendingTrailing = null;
    return null;
  }
  const pnl = Number(row.pnl_pct);
  if (!Number.isFinite(pnl) || pnl > state.floor) {
    state.pendingTrailing = null;
    return null;
  }
  const id = typeof row.source_observation_id === "string" ? row.source_observation_id : "";
  if (!id) {
    state.pendingTrailing = null;
    return null;
  }
  if (state.pendingTrailing && row._observed_ms - state.pendingTrailing.startedAt > FRESHNESS_MS) {
    state.pendingTrailing = null;
  }
  if (state.pendingTrailing?.observationId === id) return null;
  if (!state.pendingTrailing) {
    state.pendingTrailing = { count: 1, startedAt: row._observed_ms, observationId: id };
    return null;
  }
  state.pendingTrailing.count += 1;
  state.pendingTrailing.observationId = id;
  if (state.pendingTrailing.count < CONFIRM_TICKS) return null;
  return {
    observed_at: new Date(row._observed_ms).toISOString(),
    observation_id: id,
    pnl_pct: pnl,
    pnl_usd: finite(row.pnl_usd) ? row.pnl_usd : null,
    position_value_usd: finite(row.position_value_usd) ? row.position_value_usd : null,
    peak_pnl_pct: state.peak,
    stop_floor_pct: state.floor,
    effective_drop_pct: dynamicDrop(state.peak),
    armed_at: new Date(state.armedAt).toISOString(),
    armed_peak_pnl_pct: state.armedPeak,
  };
}

export function replay(rows, trigger) {
  const state = {
    peak: 0,
    peakConfirmedAt: null,
    pendingPeak: null,
    armed: false,
    armedAt: null,
    armedPeak: null,
    floor: null,
    pendingTrailing: null,
  };
  for (const row of rows) {
    confirmPeak(state, row);
    const signal = evaluateTrailing(state, row, trigger);
    if (signal) return { signal, state };
  }
  return { signal: null, state };
}

function classifyComparison(current, proposed) {
  if (!current && !proposed) return "neither_signals";
  if (!current && proposed) return "proposed_only";
  if (current && !proposed) return "current_only";
  if (proposed.observed_at < current.observed_at) return "proposed_earlier";
  if (proposed.observed_at > current.observed_at) return "proposed_later";
  return proposed.observation_id === current.observation_id ? "same_signal" : "same_time_different_observation";
}

function summarize(results, coverage, history, files, currentTrigger, proposedTrigger) {
  const comparable = results.filter((row) => row.current_signal && row.proposed_signal);
  const currentOnly = results.filter((row) => row.comparison === "current_only");
  const changed = results.filter((row) => !["same_signal", "neither_signals"].includes(row.comparison));
  const proposedSignals = results.filter((row) => row.proposed_signal);
  const actualTrailing = results.filter((row) => row.actual_outcome === "TRAILING_TP");
  const baselineMatches = actualTrailing.filter((row) => row.current_signal?.observation_id === row.actual_trigger_observation_id);
  const deltas = comparable.map((row) => row.proposed_signal.pnl_pct - row.current_signal.pnl_pct);
  const currentOnlySettled = currentOnly.filter((row) => finite(row.actual_settled_pnl_pct));
  return {
    generated_at: new Date().toISOString(),
    methodology: "Observed-information signal replay; trigger marks are not counterfactual settlements.",
    policy: {
      floor_mode: "recomputed",
      replay_completeness: "historical_trailing_only_competing_exits_and_close_intent_not_verified",
      current: { trailing_trigger_pct: currentTrigger, trailing_drop_pct: DROP },
      proposed: { trailing_trigger_pct: proposedTrigger, trailing_drop_pct: DROP },
      shared: { confirm_ticks: CONFIRM_TICKS, freshness_ms: FRESHNESS_MS, max_jump_pct: MAX_JUMP_PCT, sanity_diff_pct: SANITY_DIFF_PCT, dynamic_drop_tiers: { below_5: 0.5, peak_5: 2, peak_10: 2.5 }, trailing_cross_source_mode: "signed" },
      stagnation_model: "disabled_in_both_arms_to_isolate_trailing; this is a trailing-only signal study",
    },
    input: {
      history_generated_at: history.generated_at,
      indexed_trades: history.trade_count,
      snapshot_files: files.map(({ file, size }) => ({ file: path.relative(ROOT, file), frozen_size_bytes: size })),
      parsed_snapshot_rows: coverage.parsed,
      malformed_snapshot_rows: coverage.malformed,
      joined_snapshot_rows: coverage.joined,
      duplicate_observation_rows_skipped: coverage.duplicateObservations,
    },
    coverage: {
      trades: results.length,
      trades_with_rows: results.filter((row) => row.observation_count > 0).length,
      trades_with_two_peak_eligible_rows: results.filter((row) => row.peak_eligible_observation_count >= 2).length,
      trades_with_two_trailing_eligible_rows: results.filter((row) => row.trailing_eligible_observation_count >= 2).length,
      actual_trailing_trades: actualTrailing.length,
      baseline_exact_trigger_matches: baselineMatches.length,
      baseline_exact_trigger_match_pct: round(actualTrailing.length ? baselineMatches.length / actualTrailing.length * 100 : null, 2),
    },
    comparison_counts: Object.fromEntries([...new Set(results.map((row) => row.comparison))].sort().map((key) => [key, results.filter((row) => row.comparison === key).length])),
    effects: {
      changed_signal_paths: changed.length,
      current_signal_count: results.filter((row) => row.current_signal).length,
      proposed_signal_count: proposedSignals.length,
      proposed_positive_trigger_mark_count: proposedSignals.filter((row) => row.proposed_signal.pnl_pct > 0).length,
      proposed_zero_or_negative_trigger_mark_count: proposedSignals.filter((row) => row.proposed_signal.pnl_pct <= 0).length,
      both_signal_count: comparable.length,
      mean_proposed_minus_current_trigger_mark_pct_points: round(average(deltas)),
      proposed_higher_trigger_mark_count: deltas.filter((value) => value > 0).length,
      proposed_lower_trigger_mark_count: deltas.filter((value) => value < 0).length,
      proposed_same_trigger_mark_count: deltas.filter((value) => value === 0).length,
      current_only_count: currentOnly.length,
      current_only_censored_under_proposed_count: currentOnly.length,
      current_only_actual_baseline_profitable_count: currentOnlySettled.filter((row) => row.actual_settled_pnl_pct > 0).length,
      current_only_actual_baseline_nonpositive_count: currentOnlySettled.filter((row) => row.actual_settled_pnl_pct <= 0).length,
      current_only_actual_baseline_mean_settled_pct: round(average(currentOnlySettled.map((row) => row.actual_settled_pnl_pct))),
      current_only_actual_baseline_sum_settled_usd: round(currentOnlySettled.reduce((sum, row) => sum + (finite(row.actual_settled_pnl_usd) ? row.actual_settled_pnl_usd : 0), 0)),
      mean_proposed_minus_current_signal_minutes: round(average(comparable.map((row) => (Date.parse(row.proposed_signal.observed_at) - Date.parse(row.current_signal.observed_at)) / 60_000))),
    },
    limitations: [
      "A trigger tick is a mark-to-market observation, not an authoritative counterfactual settlement.",
      "Telemetry ends at the historical close, so later outcomes after a policy divergence are censored.",
      "The replay holds observed API data and trade selection fixed; earlier closes would alter portfolio capital and future entries.",
      "Competing exits are reported as actual outcomes but are not counterfactually replayed in this trailing-only study.",
      "Current-only actual settlements are outcomes under the historical baseline, not estimates of the proposed policy.",
    ],
  };
}

function csvCell(value) {
  const text = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function numericArg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = Number(process.argv[index + 1]);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a finite number > 0`);
  return value;
}

function optionalValueArg(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

export async function generateTrailingTriggerReport({
  currentTrigger = DEFAULT_CURRENT_TRIGGER,
  proposedTrigger = DEFAULT_PROPOSED_TRIGGER,
  cohortStart = null,
} = {}) {
  if (!Number.isFinite(currentTrigger) || currentTrigger <= 0 || !Number.isFinite(proposedTrigger) || proposedTrigger <= 0) {
    throw new Error("Trailing triggers must be finite numbers > 0");
  }
  const files = snapshotFiles();
  const { history, trades, byPosition } = tradeIntervals();
  const coverage = await loadSnapshots(byPosition, files);
  const cohortStartMs = cohortStart == null ? null : Date.parse(cohortStart);
  if (cohortStart != null && !Number.isFinite(cohortStartMs)) throw new Error("cohortStart must be a valid timestamp");
  const cohortTrades = cohortStartMs == null ? trades : trades.filter((trade) => trade.start >= cohortStartMs);
  const results = cohortTrades.map((trade) => {
    trade.rows.sort((a, b) => a._observed_ms - b._observed_ms || a._order - b._order);
    const current = replay(trade.rows, currentTrigger).signal;
    const proposed = replay(trade.rows, proposedTrigger).signal;
    const settlement = trade.record.close?.settlement ?? {};
    return {
      position: trade.index.position,
      pair: trade.index.pair,
      deployed_at: trade.index.deployed_at,
      recorded_at: trade.index.recorded_at,
      observation_count: trade.rows.length,
      peak_eligible_observation_count: trade.rows.filter(peakEligible).length,
      trailing_eligible_observation_count: trade.rows.filter(trailingEligible).length,
      actual_outcome: trade.index.outcome_code,
      actual_settled_pnl_pct: finite(settlement.settled_pnl_pct) ? settlement.settled_pnl_pct : null,
      actual_settled_pnl_usd: finite(settlement.settled_pnl_usd) ? settlement.settled_pnl_usd : null,
      actual_peak_pnl_pct: finite(settlement.peak_pnl_pct) ? settlement.peak_pnl_pct : null,
      actual_trigger_observation_id: trade.record.close?.trigger_observation_id ?? null,
      comparison: classifyComparison(current, proposed),
      current_signal: current,
      proposed_signal: proposed,
    };
  });
  const report = { summary: summarize(results, coverage, history, files, currentTrigger, proposedTrigger), trades: results };
  report.summary.input.cohort_start = cohortStartMs == null ? null : new Date(cohortStartMs).toISOString();
  return report;
}

async function main() {
  const output = optionalValueArg("--output");
  const detailsOutput = optionalValueArg("--details");
  const currentTrigger = numericArg("--current-trigger", DEFAULT_CURRENT_TRIGGER);
  const proposedTrigger = numericArg("--proposed-trigger", DEFAULT_PROPOSED_TRIGGER);
  const cohortStart = optionalValueArg("--cohort-start");
  const report = await generateTrailingTriggerReport({ currentTrigger, proposedTrigger, cohortStart });
  const results = report.trades;
  const printable = output ? report.summary : report;
  if (output) fs.writeFileSync(path.resolve(output), JSON.stringify(report, null, 2) + "\n");
  if (detailsOutput) {
    const columns = ["position", "pair", "actual_outcome", "actual_settled_pnl_pct", "actual_peak_pnl_pct", "comparison", "observation_count", "peak_eligible_observation_count", "trailing_eligible_observation_count", "current_signal", "proposed_signal"];
    const csv = [columns.join(","), ...results.map((row) => columns.map((column) => csvCell(row[column])).join(","))].join("\n") + "\n";
    fs.writeFileSync(path.resolve(detailsOutput), csv);
  }
  console.log(JSON.stringify(printable, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
