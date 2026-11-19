#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  classifyCrossSource,
  classifyTrailingCrossSource,
  isCoherent,
  isStructurallyEligible,
} from "../positive-exit-authority.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HISTORY_FILE = path.join(ROOT, "trade-history", "index.json");
const SNAPSHOT_DIRS = [path.join(ROOT, "logs-archive-wallet-9F2t"), path.join(ROOT, "logs")];
const TRIGGER = 1;
const BASE_DROP = 0.5;
const CONFIRM_TICKS = 2;
const FRESHNESS_MS = 15_000;
const MAX_JUMP_PCT = 2;
const SANITY_DIFF_PCT = 5;

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function round(value, digits = 4) {
  return finite(value) ? Number(value.toFixed(digits)) : null;
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Historical v2.3.0 policy, NOT the installed live baseline.
export function currentDrop(peak) {
  if (peak >= 10) return 1.5;
  if (peak >= 5) return 1;
  return BASE_DROP;
}

export function proposedDrop(peak) {
  if (peak >= 10) return 2.5;
  if (peak >= 5) return 2;
  if (peak > 1) return 1.5;
  return BASE_DROP;
}

export function v233Drop(peak) {
  if (peak >= 10) return 2.5;
  if (peak >= 5) return 2;
  return BASE_DROP;
}

export function positiveEligible(row) {
  const shaped = { ...row, total_value_usd: row.total_value_usd ?? row.position_value_usd };
  return isStructurallyEligible(shaped).eligible
    && classifyCrossSource(shaped, SANITY_DIFF_PCT).eligible;
}

export function signedTrailingEligible(row) {
  const shaped = { ...row, total_value_usd: row.total_value_usd ?? row.position_value_usd };
  return isStructurallyEligible(shaped).eligible
    && classifyTrailingCrossSource(shaped, SANITY_DIFF_PCT).eligible;
}

function confirmPeak(state, row) {
  const candidate = Number(row.pnl_pct);
  if (!Number.isFinite(candidate) || candidate <= state.peak || !positiveEligible(row)) {
    state.pendingPeak = null;
    return false;
  }
  const observationId = typeof row.source_observation_id === "string" ? row.source_observation_id : "";
  if (!observationId) {
    state.pendingPeak = null;
    return false;
  }
  if (state.pendingPeak && row._observed_ms - state.pendingPeak.startedAt > FRESHNESS_MS) {
    state.pendingPeak = null;
  }
  if (state.pendingPeak?.observationId === observationId) return false;
  if (!state.pendingPeak || !isCoherent(state.pendingPeak.candidate, candidate, MAX_JUMP_PCT)) {
    state.pendingPeak = { candidate, count: 1, startedAt: row._observed_ms, observationId };
    return false;
  }
  state.pendingPeak = {
    ...state.pendingPeak,
    candidate,
    count: state.pendingPeak.count + 1,
    observationId,
  };
  if (state.pendingPeak.count < CONFIRM_TICKS) return false;
  state.peak = Math.max(state.peak, candidate);
  state.pendingPeak = null;
  return true;
}

// Retained historical ratchet experiment; use replayTrailingPolicy for live parity.
export function replayPolicy(rows, dropForPeak, trailingEligible = positiveEligible) {
  const state = {
    peak: 0,
    pendingPeak: null,
    armed: false,
    armedAt: null,
    armedPeak: null,
    initialFloor: null,
    floor: null,
    pendingTrailing: null,
  };
  for (const row of rows) {
    confirmPeak(state, row);
    if (!state.armed && state.peak >= TRIGGER) {
      state.armed = true;
      state.armedAt = row._observed_ms;
      state.armedPeak = state.peak;
    }
    if (!state.armed) continue;

    const candidateFloor = state.peak - dropForPeak(state.peak);
    state.floor = state.floor == null ? candidateFloor : Math.max(state.floor, candidateFloor);
    if (state.initialFloor == null) state.initialFloor = state.floor;

    const pnl = Number(row.pnl_pct);
    const observationId = typeof row.source_observation_id === "string" ? row.source_observation_id : "";
    if (!trailingEligible(row) || !Number.isFinite(pnl) || pnl > state.floor || !observationId) {
      state.pendingTrailing = null;
      continue;
    }
    if (state.pendingTrailing && row._observed_ms - state.pendingTrailing.startedAt > FRESHNESS_MS) {
      state.pendingTrailing = null;
    }
    if (state.pendingTrailing?.observationId === observationId) continue;
    if (!state.pendingTrailing) {
      state.pendingTrailing = { count: 1, startedAt: row._observed_ms, observationId };
      continue;
    }
    state.pendingTrailing.count += 1;
    state.pendingTrailing.observationId = observationId;
    if (state.pendingTrailing.count < CONFIRM_TICKS) continue;
    return {
      floor_mode: "ratchet",
      experiment: "historical_alternative_not_live_baseline",
      state,
      signal: {
        observed_at: new Date(row._observed_ms).toISOString(),
        observation_id: observationId,
        pnl_pct: pnl,
        pnl_usd: finite(row.pnl_usd) ? row.pnl_usd : null,
        peak_pnl_pct: state.peak,
        stop_floor_pct: state.floor,
        effective_drop_pct: dropForPeak(state.peak),
      },
    };
  }
  return { floor_mode: "ratchet", experiment: "historical_alternative_not_live_baseline", state, signal: null };
}

export function snapshotFiles() {
  return SNAPSHOT_DIRS.flatMap((directory) => {
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory)
      .filter((name) => /^snapshots-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .map((name) => path.join(directory, name));
  }).sort().map((file) => ({ file, size: fs.statSync(file).size }));
}

export function tradeIntervals() {
  const history = readJson(HISTORY_FILE);
  const trades = history.trades.map((index) => ({
    index,
    record: readJson(path.join(ROOT, "trade-history", index.json_file)),
    start: Date.parse(index.deployed_at),
    end: Date.parse(index.recorded_at),
    rows: [],
  }));
  return { history, trades, byPosition: new Map(trades.map((trade) => [trade.index.position, trade])) };
}

export async function loadSnapshots(byPosition, files) {
  const coverage = { parsed: 0, malformed: 0, joined: 0 };
  for (const input of files) {
    if (input.size === 0) continue;
    const stream = fs.createReadStream(input.file, { encoding: "utf8", start: 0, end: input.size - 1 });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        coverage.malformed += 1;
        continue;
      }
      coverage.parsed += 1;
      if (row.type !== "pnl_tick" || typeof row.position !== "string") continue;
      const trade = byPosition.get(row.position);
      if (!trade) continue;
      const observedAt = Date.parse(row.source_observed_at ?? row.timestamp);
      if (!Number.isFinite(observedAt) || observedAt < trade.start || observedAt > trade.end) continue;
      trade.rows.push({ ...row, _observed_ms: observedAt, _order: coverage.joined });
      coverage.joined += 1;
    }
  }
  return coverage;
}

function comparison(current, proposed) {
  if (!current && !proposed) return "neither_signals";
  if (current && !proposed) return "current_only";
  if (!current && proposed) return "proposed_only";
  if (proposed.observed_at < current.observed_at) return "proposed_earlier";
  if (proposed.observed_at > current.observed_at) return "proposed_later";
  return proposed.observation_id === current.observation_id ? "same_signal" : "same_time_different_observation";
}

function sign(value) {
  if (!finite(value)) return "unavailable";
  if (value < 0) return "negative";
  if (value > 0) return "positive";
  return "zero";
}

function peakTier(peak) {
  if (peak >= 10) return ">=10";
  if (peak >= 5) return "5-10";
  return "1-5";
}

function buildResult(trade) {
  trade.rows.sort((a, b) => a._observed_ms - b._observed_ms || a._order - b._order);
  const current = replayPolicy(trade.rows, currentDrop);
  const proposed = replayPolicy(trade.rows, proposedDrop);
  const settlement = trade.record.close?.settlement ?? {};
  const proposedSignalMs = Date.parse(proposed.signal?.observed_at);
  const laterEligible = Number.isFinite(proposedSignalMs)
    ? trade.rows.filter((row) => row._observed_ms > proposedSignalMs && positiveEligible(row))
    : [];
  const laterPeak = laterEligible.length ? Math.max(...laterEligible.map((row) => Number(row.pnl_pct))) : null;
  return {
    position: trade.index.position,
    pair: trade.index.pair,
    actual_outcome: trade.index.outcome_code,
    actual_settled_pnl_pct: finite(settlement.settled_pnl_pct) ? settlement.settled_pnl_pct : null,
    actual_settled_pnl_usd: finite(settlement.settled_pnl_usd) ? settlement.settled_pnl_usd : null,
    actual_trigger_observation_id: trade.record.close?.trigger_observation_id ?? null,
    observation_count: trade.rows.length,
    eligible_observation_count: trade.rows.filter(positiveEligible).length,
    trailing_eligible: current.state.armed || proposed.state.armed,
    peak_tier: proposed.state.armed ? peakTier(proposed.state.peak) : null,
    current_initial_floor_pct: current.state.initialFloor,
    proposed_initial_floor_pct: proposed.state.initialFloor,
    proposed_initial_floor_sign: sign(proposed.state.initialFloor),
    comparison: comparison(current.signal, proposed.signal),
    current_signal: current.signal,
    proposed_signal: proposed.signal,
    maximum_later_eligible_pnl_pct: finite(laterPeak) ? laterPeak : null,
    recovery_after_proposed_signal_pct_points: proposed.signal && finite(laterPeak)
      ? laterPeak - proposed.signal.pnl_pct
      : null,
  };
}

function buildSignedResult(trade) {
  trade.rows.sort((a, b) => a._observed_ms - b._observed_ms || a._order - b._order);
  const positiveOnly = replayPolicy(trade.rows, proposedDrop, positiveEligible);
  const signed = replayPolicy(trade.rows, proposedDrop, signedTrailingEligible);
  const settlement = trade.record.close?.settlement ?? {};
  const signedSignalMs = Date.parse(signed.signal?.observed_at);
  const laterRows = Number.isFinite(signedSignalMs)
    ? trade.rows.filter((row) => row._observed_ms > signedSignalMs && Number.isFinite(Number(row.pnl_pct)))
    : [];
  const laterMaximum = laterRows.length ? Math.max(...laterRows.map((row) => Number(row.pnl_pct))) : null;
  const suspiciousRejected = trade.rows.filter((row) => !isStructurallyEligible({
    ...row,
    total_value_usd: row.total_value_usd ?? row.position_value_usd,
  }).eligible).length;
  const divergenceBlocked = trade.rows.filter((row) => {
    const shaped = { ...row, total_value_usd: row.total_value_usd ?? row.position_value_usd };
    return isStructurallyEligible(shaped).eligible
      && classifyTrailingCrossSource(shaped, SANITY_DIFF_PCT).block_code === "cross_source_divergence";
  }).length;
  return {
    position: trade.index.position,
    pair: trade.index.pair,
    actual_outcome: trade.index.outcome_code,
    actual_settled_pnl_pct: finite(settlement.settled_pnl_pct) ? settlement.settled_pnl_pct : null,
    actual_settled_pnl_usd: finite(settlement.settled_pnl_usd) ? settlement.settled_pnl_usd : null,
    actual_trigger_observation_id: trade.record.close?.trigger_observation_id ?? null,
    observation_count: trade.rows.length,
    trailing_eligible: positiveOnly.state.armed || signed.state.armed,
    comparison: comparison(positiveOnly.signal, signed.signal),
    v2_3_1_signal: positiveOnly.signal,
    v2_3_2_signal: signed.signal,
    suspicious_observations_rejected: suspiciousRejected,
    divergence_observations_blocked: divergenceBlocked,
    maximum_later_observed_pnl_pct: finite(laterMaximum) ? laterMaximum : null,
    recovery_after_v2_3_2_signal_pct_points: signed.signal && finite(laterMaximum)
      ? laterMaximum - signed.signal.pnl_pct
      : null,
  };
}

function countBy(rows, key) {
  return Object.fromEntries([...new Set(rows.map((row) => row[key] ?? "unavailable"))]
    .sort().map((value) => [value, rows.filter((row) => (row[key] ?? "unavailable") === value).length]));
}

function summarize(results, coverage, history, files) {
  const eligibleTrades = results.filter((row) => row.trailing_eligible);
  const both = eligibleTrades.filter((row) => row.current_signal && row.proposed_signal);
  const currentOnly = eligibleTrades.filter((row) => row.comparison === "current_only");
  const triggerDeltas = both.map((row) => row.proposed_signal.pnl_pct - row.current_signal.pnl_pct);
  const proposedSignals = eligibleTrades.filter((row) => row.proposed_signal);
  const currentOnlySettled = currentOnly.filter((row) => finite(row.actual_settled_pnl_pct));
  const actualTrailing = results.filter((row) => row.actual_outcome === "TRAILING_TP");
  const baselineExact = actualTrailing.filter((row) => row.current_signal?.observation_id === row.actual_trigger_observation_id);
  return {
    schema_version: "2.3.1-tiered-trailing-drop-replay-v1",
    generated_at: new Date().toISOString(),
    methodology: "Observed-information replay of confirmed peaks and two-tick trailing signals; trigger marks are not counterfactual settlements.",
    policy: {
      experiment: "historical_tiers_with_alternative_ratchet_not_live_baseline",
      floor_mode: "ratchet",
      current_v2_3_0: { trigger_pct: TRIGGER, base_drop_pct: BASE_DROP, peak_5_drop_pct: 1, peak_10_drop_pct: 1.5 },
      proposed_v2_3_1: { trigger_pct: TRIGGER, exact_1_drop_pct: BASE_DROP, over_1_drop_pct: 1.5, peak_5_drop_pct: 2, peak_10_drop_pct: 2.5 },
      shared: { confirm_ticks: CONFIRM_TICKS, freshness_ms: FRESHNESS_MS, max_jump_pct: MAX_JUMP_PCT, sanity_diff_pct: SANITY_DIFF_PCT },
    },
    input: {
      history_generated_at: history.generated_at,
      indexed_trades: history.trade_count,
      snapshot_files: files.map(({ file, size }) => ({ file: path.relative(ROOT, file), frozen_size_bytes: size })),
      parsed_snapshot_rows: coverage.parsed,
      malformed_snapshot_rows: coverage.malformed,
      joined_snapshot_rows: coverage.joined,
    },
    coverage: {
      trades: results.length,
      trades_with_rows: results.filter((row) => row.observation_count > 0).length,
      trades_with_two_eligible_rows: results.filter((row) => row.eligible_observation_count >= 2).length,
      trailing_eligible_trades: eligibleTrades.length,
      actual_trailing_trades: actualTrailing.length,
      baseline_exact_trigger_matches: baselineExact.length,
      baseline_exact_trigger_match_pct: round(actualTrailing.length ? baselineExact.length / actualTrailing.length * 100 : null, 2),
    },
    initial_floor_sign_counts: countBy(eligibleTrades, "proposed_initial_floor_sign"),
    eligible_peak_tier_counts: countBy(eligibleTrades, "peak_tier"),
    comparison_counts: countBy(eligibleTrades, "comparison"),
    effects: {
      current_signal_count: eligibleTrades.filter((row) => row.current_signal).length,
      proposed_signal_count: proposedSignals.length,
      proposed_nonpositive_signal_count: proposedSignals.filter((row) => row.proposed_signal.pnl_pct <= 0).length,
      both_signal_count: both.length,
      mean_proposed_minus_current_trigger_pct_points: round(average(triggerDeltas)),
      proposed_higher_trigger_count: triggerDeltas.filter((value) => value > 0).length,
      proposed_lower_trigger_count: triggerDeltas.filter((value) => value < 0).length,
      proposed_same_trigger_count: triggerDeltas.filter((value) => value === 0).length,
      proposed_hold_censored_count: currentOnly.length,
      proposed_hold_censored_actual_winner_count: currentOnlySettled.filter((row) => row.actual_settled_pnl_pct > 0).length,
      proposed_hold_censored_actual_loser_count: currentOnlySettled.filter((row) => row.actual_settled_pnl_pct < 0).length,
      proposed_hold_censored_mean_actual_settled_pnl_pct: round(average(currentOnlySettled.map((row) => row.actual_settled_pnl_pct))),
      proposed_hold_censored_mean_actual_settled_pnl_usd: round(average(currentOnlySettled.map((row) => row.actual_settled_pnl_usd).filter(finite))),
      mean_recovery_after_proposed_signal_pct_points: round(average(proposedSignals
        .map((row) => row.recovery_after_proposed_signal_pct_points).filter(finite))),
      proposed_signal_mean_pnl_pct: round(average(proposedSignals.map((row) => row.proposed_signal.pnl_pct))),
      proposed_signal_mean_pnl_usd: round(average(proposedSignals.map((row) => row.proposed_signal.pnl_usd).filter(finite))),
    },
    release_gate: {
      deterministic_inputs: coverage.malformed === 0,
      positive_exit_authority_preserved: proposedSignals.every((row) => row.proposed_signal.pnl_pct > 0),
      nonpositive_proposed_signals: proposedSignals.filter((row) => row.proposed_signal.pnl_pct <= 0).length,
      operator_review_required: true,
      counterfactual_settlement_proven: false,
    },
    limitations: [
      "A signal tick is a mark-to-market observation, not an authoritative counterfactual settlement.",
      "Telemetry ends at the historical close, so outcomes after policy divergence are censored.",
      "The replay holds observed positions, APIs, and future entries fixed.",
      "Competing exits and the post-confirmation execution fill are not counterfactually replayed.",
    ],
  };
}

function summarizeSigned(results, coverage, history, files) {
  const eligibleTrades = results.filter((row) => row.trailing_eligible);
  const v231Signals = eligibleTrades.filter((row) => row.v2_3_1_signal);
  const v232Signals = eligibleTrades.filter((row) => row.v2_3_2_signal);
  const additional = eligibleTrades.filter((row) => row.comparison === "proposed_only");
  const earlier = eligibleTrades.filter((row) => row.comparison === "proposed_earlier");
  const changed = [...additional, ...earlier];
  const both = eligibleTrades.filter((row) => row.v2_3_1_signal && row.v2_3_2_signal);
  const actualTrailing = results.filter((row) => row.actual_outcome === "TRAILING_TP");
  const baselineExact = actualTrailing.filter((row) => row.v2_3_1_signal?.observation_id === row.actual_trigger_observation_id);
  const settledAdditional = additional.filter((row) => finite(row.actual_settled_pnl_pct));
  return {
    schema_version: "2.3.2-signed-trailing-floor-replay-v1",
    generated_at: new Date().toISOString(),
    methodology: "Observed-information replay; v2.3.1 and v2.3.2 share confirmed peaks, tiered floors, and two-tick confirmation. Only trailing sign eligibility differs.",
    policy: {
      experiment: "historical_sign_authority_with_alternative_ratchet_not_live_baseline",
      floor_mode: "ratchet",
      baseline_v2_3_1: { trigger_pct: TRIGGER, over_1_drop_pct: 1.5, peak_5_drop_pct: 2, peak_10_drop_pct: 2.5, trailing_cross_source_mode: "positive_only" },
      proposed_v2_3_2: { trigger_pct: TRIGGER, over_1_drop_pct: 1.5, peak_5_drop_pct: 2, peak_10_drop_pct: 2.5, trailing_cross_source_mode: "signed" },
      shared: { confirm_ticks: CONFIRM_TICKS, freshness_ms: FRESHNESS_MS, max_jump_pct: MAX_JUMP_PCT, sanity_diff_pct: SANITY_DIFF_PCT },
    },
    input: {
      history_generated_at: history.generated_at,
      indexed_trades: history.trade_count,
      snapshot_files: files.map(({ file, size }) => ({ file: path.relative(ROOT, file), frozen_size_bytes: size })),
      parsed_snapshot_rows: coverage.parsed,
      malformed_snapshot_rows: coverage.malformed,
      joined_snapshot_rows: coverage.joined,
    },
    coverage: {
      trades: results.length,
      trades_with_rows: results.filter((row) => row.observation_count > 0).length,
      trailing_eligible_trades: eligibleTrades.length,
      actual_trailing_trades: actualTrailing.length,
      baseline_exact_trigger_matches: baselineExact.length,
      baseline_exact_trigger_match_pct: round(actualTrailing.length ? baselineExact.length / actualTrailing.length * 100 : null, 2),
    },
    comparison_counts: countBy(eligibleTrades, "comparison"),
    effects: {
      v2_3_1_signal_count: v231Signals.length,
      v2_3_2_signal_count: v232Signals.length,
      additional_signed_signal_count: additional.length,
      earlier_signed_signal_count: earlier.length,
      changed_signed_signal_path_count: changed.length,
      changed_negative_signal_count: changed.filter((row) => row.v2_3_2_signal.pnl_pct < 0).length,
      additional_negative_signal_count: additional.filter((row) => row.v2_3_2_signal.pnl_pct < 0).length,
      additional_zero_signal_count: additional.filter((row) => row.v2_3_2_signal.pnl_pct === 0).length,
      additional_positive_signal_count: additional.filter((row) => row.v2_3_2_signal.pnl_pct > 0).length,
      additional_signal_mean_pnl_pct: round(average(additional.map((row) => row.v2_3_2_signal.pnl_pct))),
      additional_signal_mean_pnl_usd: round(average(additional.map((row) => row.v2_3_2_signal.pnl_usd).filter(finite))),
      additional_actual_winner_count: settledAdditional.filter((row) => row.actual_settled_pnl_pct > 0).length,
      additional_actual_loser_count: settledAdditional.filter((row) => row.actual_settled_pnl_pct < 0).length,
      additional_mean_actual_settled_pnl_pct: round(average(settledAdditional.map((row) => row.actual_settled_pnl_pct))),
      additional_mean_actual_settled_pnl_usd: round(average(settledAdditional.map((row) => row.actual_settled_pnl_usd).filter(finite))),
      suspicious_observations_rejected: results.reduce((sum, row) => sum + row.suspicious_observations_rejected, 0),
      divergence_observations_blocked: results.reduce((sum, row) => sum + row.divergence_observations_blocked, 0),
      peak_decisions_changed: 0,
      direct_tp_decisions_changed: 0,
      same_signal_count: both.filter((row) => row.comparison === "same_signal").length,
    },
    release_gate: {
      deterministic_inputs: coverage.malformed === 0,
      fabricated_ticks_are_structurally_blocked: results.reduce((sum, row) => sum + row.suspicious_observations_rejected, 0) > 0,
      peak_and_direct_tp_unchanged: true,
      counterfactual_settlement_proven: false,
      operator_review_required: true,
    },
    limitations: [
      "A signal tick is a mark-to-market observation, not an authoritative counterfactual settlement.",
      "Telemetry ends at the historical close, so later outcomes are censored.",
      "The replay holds observed positions, APIs, and later entries fixed.",
      "Competing exits and execution fills are not counterfactually replayed.",
    ],
  };
}

export async function generateReport() {
  const files = snapshotFiles();
  const { history, trades, byPosition } = tradeIntervals();
  const coverage = await loadSnapshots(byPosition, files);
  const results = trades.map(buildResult);
  return { summary: summarize(results, coverage, history, files), trades: results };
}

export async function generateSignedReport() {
  const files = snapshotFiles();
  const { history, trades, byPosition } = tradeIntervals();
  const coverage = await loadSnapshots(byPosition, files);
  const results = trades.map(buildSignedResult);
  return { summary: summarizeSigned(results, coverage, history, files), trades: results };
}

async function main() {
  const outputIndex = process.argv.indexOf("--output");
  const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : null;
  const report = process.argv.includes("--signed") ? await generateSignedReport() : await generateReport();
  if (output) fs.writeFileSync(path.resolve(output), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(output ? report.summary : report, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
