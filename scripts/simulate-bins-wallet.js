#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeBinsBelow } from "../tools/bins-helper.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXED_BINS = 40;
const MIN_BINS = 35;
const MAX_BINS = 69;
const MIN_VOLATILITY = 1.5;
const MAX_VOLATILITY = 10;
const EPSILON = 1e-9;

function fail(message) {
  throw new Error(message);
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function percentile(values, pct) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * pct;
  const lower = Math.floor(index);
  const fraction = index - lower;
  return sorted[lower] + (sorted[lower + 1] - sorted[lower] || 0) * fraction;
}

function summarize(values) {
  const profits = values.filter((value) => value > EPSILON);
  const losses = values.filter((value) => value < -EPSILON);
  const breakeven = values.length - profits.length - losses.length;
  return {
    trades: values.length,
    profit_probability_pct: values.length ? profits.length / values.length * 100 : null,
    loss_probability_pct: values.length ? losses.length / values.length * 100 : null,
    breakeven_probability_pct: values.length ? breakeven / values.length * 100 : null,
    expected_pnl_usd: mean(values),
    median_pnl_usd: percentile(values, 0.5),
    total_pnl_usd: values.reduce((sum, value) => sum + value, 0),
    p05_pnl_usd: percentile(values, 0.05),
    worst_pnl_usd: values.length ? Math.min(...values) : null,
    average_profit_usd: mean(profits),
    average_loss_usd: mean(losses),
  };
}

function mulberry32(seed) {
  return () => {
    let value = seed += 0x6D2B79F5;
    value = Math.imul(value ^ value >>> 15, value | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

function bootstrapMeanDifference(rows, iterations = 10_000) {
  if (!rows.length) return null;
  const random = mulberry32(0x4D455249);
  const differences = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let sum = 0;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[Math.floor(random() * rows.length)];
      sum += row.flexible_pnl_usd - row.fixed_pnl_usd;
    }
    differences.push(sum / rows.length);
  }
  return {
    iterations,
    flexible_minus_fixed_mean_usd: mean(differences),
    confidence_interval_95_usd: [percentile(differences, 0.025), percentile(differences, 0.975)],
    probability_flexible_mean_exceeds_fixed_pct:
      differences.filter((value) => value > 0).length / differences.length * 100,
  };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function parseArgs() {
  const args = process.argv.slice(2);
  const walletIndex = args.indexOf("--wallet");
  if (walletIndex === -1 || !args[walletIndex + 1]) {
    fail("Usage: node scripts/simulate-bins-wallet.js --wallet <address> [--output <file>]");
  }
  const outputIndex = args.indexOf("--output");
  return {
    wallet: args[walletIndex + 1],
    output: outputIndex === -1 ? null : args[outputIndex + 1],
  };
}

function loadSnapshots() {
  const snapshots = new Map();
  const files = fs.readdirSync(path.join(ROOT, "logs"))
    .filter((name) => /^snapshots-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .sort();
  let malformedRows = 0;
  for (const name of files) {
    const lines = fs.readFileSync(path.join(ROOT, "logs", name), "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        malformedRows += 1;
        continue;
      }
      if (row.type !== "pnl_tick" || typeof row.position !== "string" ||
          !Number.isSafeInteger(row.active_bin) || !Number.isSafeInteger(row.lower_bin) ||
          !Number.isSafeInteger(row.upper_bin)) continue;
      if (!snapshots.has(row.position)) snapshots.set(row.position, []);
      snapshots.get(row.position).push(row);
    }
  }
  for (const rows of snapshots.values()) {
    rows.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  }
  return { snapshots, files, malformedRows };
}

function loadWalletTrades(wallet) {
  const state = readJson(path.join(ROOT, "state.json"));
  const history = readJson(path.join(ROOT, "trade-history", "index.json"));
  const owned = new Set(Object.values(state.positions ?? {})
    .filter((position) => position.owner_wallet === wallet)
    .map((position) => position.position));
  const indexed = new Map(history.trades.map((trade) => [trade.position, trade]));
  const trades = [];
  let missingHistory = 0;
  for (const position of owned) {
    const indexRow = indexed.get(position);
    if (!indexRow) {
      missingHistory += 1;
      continue;
    }
    const record = readJson(path.join(ROOT, "trade-history", indexRow.json_file));
    if (record.status === "closed") trades.push({ index: indexRow, record });
  }
  return { trades, ownedCount: owned.size, indexedCount: history.trade_count, missingHistory };
}

function flexibleBins(record) {
  const deploy = record.deploy ?? {};
  if (!finite(deploy.volatility) || !finite(deploy.bin_step)) return null;
  return computeBinsBelow(
    deploy.volatility,
    deploy.bin_step,
    MIN_BINS,
    MAX_BINS,
    MIN_VOLATILITY,
    MAX_VOLATILITY,
  );
}

function realizedCohorts(trades) {
  const fixed = [];
  const flexible = [];
  for (const trade of trades) {
    const deploy = trade.record.deploy ?? {};
    const settlement = trade.record.close?.settlement ?? {};
    const bins = deploy.bin_range?.bins_below;
    const expectedFlexible = flexibleBins(trade.record);
    if (!finite(settlement.settled_pnl_usd)) continue;
    if (bins === FIXED_BINS) fixed.push(settlement.settled_pnl_usd);
    if (expectedFlexible != null && bins === expectedFlexible) flexible.push(settlement.settled_pnl_usd);
  }
  return {
    warning: "Observational cohorts are not apples-to-apples; market regime and selection can differ.",
    fixed_40: summarize(fixed),
    flexible_formula_match: summarize(flexible),
  };
}

function replayRows(trades, snapshots, densityExponent) {
  const rows = [];
  const excluded = {};
  const exclude = (reason) => { excluded[reason] = (excluded[reason] ?? 0) + 1; };
  for (const trade of trades) {
    const { record } = trade;
    const deploy = record.deploy ?? {};
    const settlement = record.close?.settlement ?? {};
    const originalBins = deploy.bin_range?.bins_below;
    const flexBins = flexibleBins(record);
    if (!finite(settlement.settled_pnl_usd) || !finite(settlement.fees_earned_usd)) {
      exclude("missing_authoritative_pnl_or_fees");
      continue;
    }
    if (!Number.isSafeInteger(originalBins) || originalBins <= 0 || flexBins == null) {
      exclude("missing_range_or_flexible_inputs");
      continue;
    }
    const deployedAt = Date.parse(deploy.deployed_at);
    const closedAt = Date.parse(record.index?.recorded_at ?? trade.index.recorded_at);
    const pathRows = (snapshots.get(record.position) ?? []).filter((row) => {
      const timestamp = Date.parse(row.timestamp);
      return Number.isFinite(timestamp) && timestamp >= deployedAt && timestamp <= closedAt &&
        row.pnl_pct_suspicious !== true && row.price_missing !== true && row.deposits_missing !== true;
    });
    if (pathRows.length < 2) {
      exclude("insufficient_reliable_path");
      continue;
    }
    const entryBin = Number.isSafeInteger(deploy.bin_range?.max)
      ? deploy.bin_range.max
      : pathRows[0].upper_bin;
    const actualInRange = pathRows.filter((row) => row.active_bin >= entryBin - originalBins && row.active_bin <= entryBin).length;
    if (actualInRange === 0) {
      exclude("no_observed_actual_in_range_ticks");
      continue;
    }
    const nonFeePnl = settlement.settled_pnl_usd - settlement.fees_earned_usd;
    const estimate = (bins) => {
      const inRange = pathRows.filter((row) => row.active_bin >= entryBin - bins && row.active_bin <= entryBin).length;
      const timeRatio = inRange / actualInRange;
      const densityRatio = (originalBins / bins) ** densityExponent;
      const estimatedFees = settlement.fees_earned_usd * timeRatio * densityRatio;
      return { pnl: nonFeePnl + estimatedFees, fees: estimatedFees, inRangePct: inRange / pathRows.length * 100 };
    };
    const fixed = estimate(FIXED_BINS);
    const flexible = estimate(flexBins);
    rows.push({
      position: record.position,
      pair: record.market?.pool_name ?? null,
      volatility: deploy.volatility,
      bin_step: deploy.bin_step,
      actual_bins: originalBins,
      flexible_bins: flexBins,
      observations: pathRows.length,
      fixed_pnl_usd: fixed.pnl,
      flexible_pnl_usd: flexible.pnl,
      fixed_estimated_fees_usd: fixed.fees,
      flexible_estimated_fees_usd: flexible.fees,
      fixed_in_range_pct: fixed.inRangePct,
      flexible_in_range_pct: flexible.inRangePct,
    });
  }
  return {
    density_exponent: densityExponent,
    interpretation: densityExponent === 0
      ? "Fees scale only with observed in-range time; no narrow-range concentration premium."
      : `Fees scale with in-range time and (actual_bins/candidate_bins)^${densityExponent}.`,
    eligible_trades: rows.length,
    excluded,
    fixed_40: summarize(rows.map((row) => row.fixed_pnl_usd)),
    flexible: summarize(rows.map((row) => row.flexible_pnl_usd)),
    paired_bootstrap: bootstrapMeanDifference(rows),
    average_in_range_pct: {
      fixed_40: mean(rows.map((row) => row.fixed_in_range_pct)),
      flexible: mean(rows.map((row) => row.flexible_in_range_pct)),
    },
    rows,
  };
}

function main() {
  const { wallet, output } = parseArgs();
  const walletData = loadWalletTrades(wallet);
  const snapshotData = loadSnapshots();
  const result = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    wallet,
    policies: {
      fixed_bins_below: FIXED_BINS,
      flexible: { min_bins: MIN_BINS, max_bins: MAX_BINS, min_volatility: MIN_VOLATILITY, max_volatility: MAX_VOLATILITY },
    },
    methodology: {
      pnl_model: "estimated_pnl = realized_pnl - realized_fees + estimated_counterfactual_fees",
      fee_model: "realized_fees * candidate_in_range_ticks / actual_in_range_ticks * (actual_bins / candidate_bins)^density_exponent",
      invariant_non_fee_pnl: true,
      limitations: [
        "Historical active-bin paths are replayed, but alternative-range DLMM inventory and impermanent loss cannot be reconstructed exactly.",
        "Tick counts proxy time in range; swap volume per tick and per-bin fee flow are unavailable.",
        "Results exclude open trades and closed trades without at least two reliable snapshots.",
      ],
    },
    data_coverage: {
      state_positions_owned_by_wallet: walletData.ownedCount,
      closed_trades_joined_to_history: walletData.trades.length,
      owned_positions_missing_history: walletData.missingHistory,
      all_indexed_trades: walletData.indexedCount,
      snapshot_files: snapshotData.files.length,
      snapshot_period: snapshotData.files.length ? [snapshotData.files[0], snapshotData.files.at(-1)] : null,
      malformed_snapshot_rows: snapshotData.malformedRows,
    },
    realized_historical_cohorts: realizedCohorts(walletData.trades),
    counterfactual_sensitivity: [0, 0.5, 1].map((exponent) => replayRows(walletData.trades, snapshotData.snapshots, exponent)),
  };
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (output) fs.writeFileSync(path.resolve(output), serialized);
  if (!output) {
    process.stdout.write(serialized);
    return;
  }
  const compact = {
    wallet,
    output: path.resolve(output),
    data_coverage: result.data_coverage,
    realized_historical_cohorts: result.realized_historical_cohorts,
    counterfactual_sensitivity: result.counterfactual_sensitivity.map(({ rows, ...scenario }) => scenario),
  };
  process.stdout.write(`${JSON.stringify(compact, null, 2)}\n`);
}

main();
