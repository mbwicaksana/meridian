#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const POLICY = Object.freeze({
  policy_id: "BASE_MINT_AGE_AWARE_SIZING_V1",
  minimum_deploy_sol: 0.5,
  cohort_start_deployed_at: "2026-07-29T11:24:02.070Z",
  cohort_end_recorded_at: "2026-08-08T16:18:55.681Z",
  settlement_status: "authoritative",
  settlement_source: "meteora_closed_api",
  age_source: "filter_snapshot.observed.token_age_hours",
  pnl_source: "settled_pnl_usd",
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_LESSONS = path.join(ROOT, "lessons.json");
const DEFAULT_MANIFEST = path.join(ROOT, "fixtures/base-mint-age-sizing-2026-07-29_08-08/manifest.json");

function fail(message) {
  throw new Error(message);
}

function finite(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(`${field} must be a finite number`);
  return value;
}

function text(value, field) {
  if (typeof value !== "string" || !value) fail(`${field} must be a non-empty string`);
  return value;
}

function timestamp(value, field) {
  const source = text(value, field);
  if (!Number.isFinite(Date.parse(source))) fail(`${field} must be a valid timestamp`);
  return source;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

export function stableStringify(value) {
  return `${JSON.stringify(stableValue(value), null, 2)}\n`;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  } catch (error) {
    fail(`${label} cannot be read as JSON: ${error.message}`);
  }
}

function normalizeInput(row, index) {
  const prefix = `performance[${index}]`;
  const age = row.filter_snapshot?.observed?.token_age_hours;
  if (!Number.isSafeInteger(age) || age < 6) fail(`${prefix}.${POLICY.age_source} must be an integer >= 6`);
  if (row.settlement_status !== POLICY.settlement_status) fail(`${prefix}.settlement_status is not authoritative`);
  if (row.settlement_source !== POLICY.settlement_source) fail(`${prefix}.settlement_source is not meteora_closed_api`);
  return {
    position: text(row.position, `${prefix}.position`),
    deployed_at: timestamp(row.deployed_at, `${prefix}.deployed_at`),
    recorded_at: timestamp(row.recorded_at, `${prefix}.recorded_at`),
    base_mint: text(row.base_mint, `${prefix}.base_mint`),
    token_age_hours: age,
    amount_sol: finite(row.amount_sol, `${prefix}.amount_sol`),
    initial_value_usd: finite(row.initial_value_usd, `${prefix}.initial_value_usd`),
    settled_pnl_usd: finite(row.settled_pnl_usd, `${prefix}.settled_pnl_usd`),
    settlement_status: row.settlement_status,
    settlement_source: row.settlement_source,
  };
}

function multiplierFor(age, ordinal) {
  if (age < 12) return ordinal === 1 ? 0.25 : 1;
  if (age < 24) return ordinal === 1 ? 0.25 : 0.5;
  return 1;
}

function sum(rows, selector) {
  return rows.reduce((total, row) => total + selector(row), 0);
}

function drawdown(rows, selector) {
  let cumulative = 0;
  let peak = 0;
  let maximum = 0;
  for (const row of rows) {
    cumulative += selector(row);
    peak = Math.max(peak, cumulative);
    maximum = Math.max(maximum, peak - cumulative);
  }
  return maximum;
}

function cohortKey(row) {
  const ageTier = row.token_age_hours < 12 ? "6-<12h" : row.token_age_hours < 24 ? "12-<24h" : ">=24h";
  return `${ageTier}_${row.exposure_ordinal === 1 ? "first" : "repeat"}`;
}

export function generateBaseMintAgeSizingReplay({ lessons = DEFAULT_LESSONS, manifest = null } = {}) {
  const source = readJson(lessons, "lessons");
  if (!Array.isArray(source.performance)) fail("lessons.performance must be an array");
  const expected = manifest ? readJson(manifest, "manifest") : null;

  const inputs = source.performance
    .filter((row) => row.deployed_at >= POLICY.cohort_start_deployed_at
      && row.recorded_at <= POLICY.cohort_end_recorded_at
      && row.settlement_status === POLICY.settlement_status
      && row.settlement_source === POLICY.settlement_source)
    .map(normalizeInput)
    .sort((a, b) => a.deployed_at.localeCompare(b.deployed_at) || a.position.localeCompare(b.position));
  if (inputs.length === 0) fail("no eligible source performance rows");

  const positionIds = inputs.map((row) => row.position);
  if (new Set(positionIds).size !== positionIds.length) fail("cohort contains duplicate position IDs");
  const cohortContentSha256 = sha256(stableStringify(inputs));
  const exposureCounts = new Map();
  const trades = inputs.map((row) => {
    const exposureOrdinal = (exposureCounts.get(row.base_mint) ?? 0) + 1;
    exposureCounts.set(row.base_mint, exposureOrdinal);
    const multiplier = multiplierFor(row.token_age_hours, exposureOrdinal);
    const desiredAmountSol = Math.floor(row.amount_sol * multiplier * 100) / 100;
    const finalAmountSol = Math.min(row.amount_sol, Math.max(POLICY.minimum_deploy_sol, desiredAmountSol));
    const pnlScale = finalAmountSol / row.amount_sol;
    return {
      ...row,
      exposure_ordinal: exposureOrdinal,
      multiplier,
      original_amount_sol: row.amount_sol,
      desired_amount_sol: desiredAmountSol,
      minimum_deploy_sol: POLICY.minimum_deploy_sol,
      minimum_clamped: finalAmountSol > desiredAmountSol,
      final_amount_sol: finalAmountSol,
      pnl_scale: pnlScale,
      simulated_pnl_usd: row.settled_pnl_usd * finalAmountSol / row.amount_sol,
    };
  });

  const cohortKeys = ["6-<12h_first", "6-<12h_repeat", "12-<24h_first", "12-<24h_repeat", ">=24h_first", ">=24h_repeat"];
  const cohorts = Object.fromEntries(cohortKeys.map((key) => {
    const rows = trades.filter((row) => cohortKey(row) === key);
    return [key, { trades: rows.length, historical_net_pnl_usd: sum(rows, (row) => row.settled_pnl_usd) }];
  }));
  const aggregates = {
    positions: trades.length,
    floor_clamps: trades.filter((row) => row.minimum_clamped).length,
    historical_net_pnl_usd: sum(trades, (row) => row.settled_pnl_usd),
    simulated_net_pnl_usd: sum(trades, (row) => row.simulated_pnl_usd),
    net_pnl_improvement_usd: sum(trades, (row) => row.simulated_pnl_usd - row.settled_pnl_usd),
    gross_winner_profit_removed_usd: sum(trades, (row) => row.settled_pnl_usd > 0 ? row.settled_pnl_usd - row.simulated_pnl_usd : 0),
    gross_loser_loss_avoided_usd: sum(trades, (row) => row.settled_pnl_usd < 0 ? row.simulated_pnl_usd - row.settled_pnl_usd : 0),
    historical_capital_proxy_usd: sum(trades, (row) => row.initial_value_usd),
    simulated_capital_proxy_usd: sum(trades, (row) => row.initial_value_usd * row.pnl_scale),
    capital_proxy_reduction_usd: sum(trades, (row) => row.initial_value_usd * (1 - row.pnl_scale)),
    historical_net_over_capital_pct: 0,
    simulated_net_over_capital_pct: 0,
    net_over_capital_improvement_percentage_points: 0,
    historical_maximum_single_loss_usd: Math.min(...trades.map((row) => row.settled_pnl_usd)),
    simulated_maximum_single_loss_usd: Math.min(...trades.map((row) => row.simulated_pnl_usd)),
    historical_realized_drawdown_usd: drawdown(trades, (row) => row.settled_pnl_usd),
    simulated_realized_drawdown_usd: drawdown(trades, (row) => row.simulated_pnl_usd),
    realized_drawdown_reduction_usd: 0,
    historical_losses_at_or_below_10_usd: trades.filter((row) => row.settled_pnl_usd <= -10).length,
    simulated_losses_at_or_below_10_usd: trades.filter((row) => row.simulated_pnl_usd <= -10).length,
    historical_losses_at_or_below_20_usd: trades.filter((row) => row.settled_pnl_usd <= -20).length,
    simulated_losses_at_or_below_20_usd: trades.filter((row) => row.simulated_pnl_usd <= -20).length,
    historical_losses_at_or_below_30_usd: trades.filter((row) => row.settled_pnl_usd <= -30).length,
    simulated_losses_at_or_below_30_usd: trades.filter((row) => row.simulated_pnl_usd <= -30).length,
  };
  aggregates.historical_net_over_capital_pct = aggregates.historical_net_pnl_usd / aggregates.historical_capital_proxy_usd * 100;
  aggregates.simulated_net_over_capital_pct = aggregates.simulated_net_pnl_usd / aggregates.simulated_capital_proxy_usd * 100;
  aggregates.net_over_capital_improvement_percentage_points = aggregates.simulated_net_over_capital_pct - aggregates.historical_net_over_capital_pct;
  aggregates.realized_drawdown_reduction_usd = aggregates.historical_realized_drawdown_usd - aggregates.simulated_realized_drawdown_usd;

  const report = {
    report_schema_version: 1,
    policy: POLICY,
    ordering: ["deployed_at ascending", "position ascending"],
    inclusion: {
      deployed_at_gte: POLICY.cohort_start_deployed_at,
      recorded_at_lte: POLICY.cohort_end_recorded_at,
      settlement_status: POLICY.settlement_status,
      settlement_source: POLICY.settlement_source,
    },
    exclusions: "all records outside the time boundary or without the required authoritative Meteora settlement authority",
    null_or_malformed_handling: "fail closed for every required included field",
    position_ids: positionIds,
    cohort_content_sha256: cohortContentSha256,
    aggregates,
    cohorts,
    trades,
  };

  // Cohort-specific counts and outcomes belong to the supplied manifest, not the algorithm.
  if (expected) {
    if (expected.cohort_content_sha256 !== cohortContentSha256) fail("cohort content hash does not match manifest");
    if (stableStringify(expected.position_ids) !== stableStringify(positionIds)) fail("position IDs do not match manifest");
    if (stableStringify(expected.aggregates) !== stableStringify(aggregates)) fail("aggregates do not match manifest");
    if (stableStringify(expected.cohorts) !== stableStringify(cohorts)) fail("cohorts do not match manifest");
    if (stableStringify(expected.trades) !== stableStringify(trades)) fail("per-trade replay does not match manifest");
  }
  return report;
}

function parseArgs(argv) {
  const options = { lessons: DEFAULT_LESSONS, manifest: DEFAULT_MANIFEST, writeManifest: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--lessons") options.lessons = argv[++index];
    else if (arg === "--manifest") options.manifest = argv[++index];
    else if (arg === "--write-manifest") {
      options.writeManifest = argv[++index];
      options.manifest = null;
    }
    else fail(`unknown argument: ${arg}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const report = generateBaseMintAgeSizingReplay(options);
    if (options.writeManifest) {
      const manifest = {
        manifest_schema_version: 1,
        description: "Locked authoritative cohort identity and exact replay aggregates for the v2.2.0 PRD evidence.",
        cohort_content_sha256: report.cohort_content_sha256,
        position_ids: report.position_ids,
        aggregates: report.aggregates,
        cohorts: report.cohorts,
        trades: report.trades,
      };
      fs.writeFileSync(path.resolve(options.writeManifest), stableStringify(manifest));
    }
    process.stdout.write(stableStringify(report));
  } catch (error) {
    process.stderr.write(`base-mint age sizing replay failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
