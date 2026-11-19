import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-trade-history-"));
process.env.MERIDIAN_STATE_PATH = path.join(tempDir, "state.json");
process.env.MERIDIAN_LESSONS_PATH = path.join(tempDir, "lessons.json");
process.env.MERIDIAN_POOL_MEMORY_PATH = path.join(tempDir, "pool-memory.json");
process.env.MERIDIAN_TRADE_HISTORY_PATH = path.join(tempDir, "trade-history");
process.env.MERIDIAN_USER_CONFIG_PATH = path.join(tempDir, "user-config.json");
fs.writeFileSync(process.env.MERIDIAN_USER_CONFIG_PATH, "{}\n");
fs.writeFileSync(process.env.MERIDIAN_LESSONS_PATH, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));

const history = await import("../trade-history.js");
const lessons = await import("../lessons.js");

const emptyViews = history.rebuildTradeHistoryViews();
assert.equal(emptyViews.trade_count, 0);
assert.equal(JSON.parse(fs.readFileSync(path.join(history.TRADE_HISTORY_PATH, "index.json"), "utf8")).trade_count, 0);

const performance = {
  position: "PositionHistory111111111111111111111111111111",
  close_attempt_id: "attempt-history-1",
  pool: "PoolHistory1111111111111111111111111111111111",
  pool_name: "HISTORY-SOL",
  base_mint: "MintHistory111111111111111111111111111111111",
  deployed_at: "2026-07-29T01:00:00.000Z",
  recorded_at: "2026-07-29T02:00:00.000Z",
  strategy: "bid_ask",
  bin_range: { min: 1, max: 40, bins_below: 39, bins_above: 0 },
  bin_step: 100,
  volatility: 4.2,
  fee_tvl_ratio: 0.8,
  organic_score: 75,
  amount_sol: 0.5,
  token_created_at: "2026-07-28T19:00:00.000Z",
  token_age_hours_at_deploy: 6,
  token_age_source: "meteora_pool_detail",
  token_age_observed_at: "2026-07-29T01:00:00.000Z",
  age_sizing_authorized_at: "2026-07-29T01:00:00.500Z",
  exposure_classification: "first",
  confirmed_exposure_count_before: 0,
  age_sizing_policy_id: "BASE_MINT_AGE_AWARE_SIZING_V1",
  age_sizing_multiplier: 0.25,
  canonical_amount_sol: 1.4,
  raw_adjusted_amount_sol: 0.35,
  desired_adjusted_amount_sol: 0.35,
  adjusted_amount_sol: 0.5,
  minimum_deploy_sol: 0.5,
  minimum_clamped: true,
  explicit_override: false,
  explicit_amount_sol: null,
  exposure_attempt_id: "exposure-history-1",
  exposure_ledger_revision: 4,
  initial_value_usd: 50,
  final_value_usd: 53,
  fees_earned_usd: 1,
  pnl_usd: 4,
  pnl_pct: 8,
  peak_pnl_pct: 12,
  peak_pnl_usd: 6,
  lowest_pnl_pct: -3,
  lowest_pnl_usd: -1.5,
  minutes_held: 60,
  minutes_in_range: 55,
  range_efficiency: 91.7,
  close_reason: "Trailing TP, after \"peak\"",
  outcome_code: "TRAILING_TP",
  close_class: "TRAILING_TP",
  decision_code: "TRAILING_TP",
  settlement_status: "authoritative",
  settlement_source: "meteora_closed_api",
  filter_snapshot: {
    schema_version: 1,
    captured_at: "2026-07-29T01:00:00.000Z",
    source: "gmgn",
    pool: "PoolHistory1111111111111111111111111111111111",
    base_mint: "MintHistory111111111111111111111111111111111",
    candidate_name: "HISTORY-SOL",
    observed: { volatility: 4.2 },
    thresholds: { screening: {}, gmgn: {} },
    filter_result: "passed",
  },
  signal_snapshot: { volatility: 4.2 },
  trigger_snapshot: { trigger_fee_per_tvl_24h: 3.25 },
};

const built = history.buildTradeHistoryRecord(performance);
assert.equal(built.trade_id, `solana:${performance.position}`);
assert.equal(built.deploy.snapshot_status, "available");
assert.equal(built.close.outcome_code, "TRAILING_TP");
assert.equal(built.close.settlement.pnl_usd, 4);
assert.equal(built.close.settlement.peak_pnl_usd, 6);
assert.equal(built.close.fee_per_tvl_24h, 3.25);
assert.equal(built.deploy.age_sizing_policy_id, "BASE_MINT_AGE_AWARE_SIZING_V1");
assert.equal(built.deploy.confirmed_exposure_count_before, 0);
assert.equal(built.deploy.explicit_override, false);

const first = history.ensureTradeHistoryRecord(performance);
assert.equal(first.status, "created");
const bytes = fs.readFileSync(first.file_path, "utf8");
const second = history.ensureTradeHistoryRecord(structuredClone(performance));
assert.equal(second.status, "exists");
assert.equal(fs.readFileSync(first.file_path, "utf8"), bytes);

const prePolicy = {
  ...performance,
  position: "PrePolicyPosition11111111111111111111111111111",
  token_created_at: undefined,
  token_age_hours_at_deploy: undefined,
  token_age_source: undefined,
  token_age_observed_at: undefined,
  age_sizing_authorized_at: undefined,
  exposure_classification: undefined,
  confirmed_exposure_count_before: undefined,
  age_sizing_policy_id: undefined,
  age_sizing_multiplier: undefined,
  canonical_amount_sol: undefined,
  raw_adjusted_amount_sol: undefined,
  desired_adjusted_amount_sol: undefined,
  adjusted_amount_sol: undefined,
  minimum_deploy_sol: undefined,
  minimum_clamped: undefined,
  explicit_override: undefined,
  explicit_amount_sol: undefined,
  exposure_attempt_id: undefined,
  exposure_ledger_revision: undefined,
};
const prePolicyRecord = history.buildTradeHistoryRecord(prePolicy);
for (const field of [
  "token_created_at", "token_age_hours_at_deploy", "token_age_source", "token_age_observed_at",
  "age_sizing_authorized_at", "exposure_classification", "confirmed_exposure_count_before",
  "age_sizing_policy_id", "age_sizing_multiplier", "canonical_amount_sol", "raw_adjusted_amount_sol",
  "desired_adjusted_amount_sol", "adjusted_amount_sol", "minimum_deploy_sol", "minimum_clamped",
  "explicit_override", "explicit_amount_sol", "exposure_attempt_id", "exposure_ledger_revision",
]) delete prePolicyRecord.deploy[field];
const prePolicyFile = history.tradeHistoryFile(prePolicy);
fs.mkdirSync(path.dirname(prePolicyFile), { recursive: true });
fs.writeFileSync(prePolicyFile, `${JSON.stringify(prePolicyRecord, null, 2)}\n`);
assert.equal(history.ensureTradeHistoryRecord(prePolicy).status, "exists");
assert.equal(fs.readFileSync(prePolicyFile, "utf8"), `${JSON.stringify(prePolicyRecord, null, 2)}\n`);
fs.rmSync(prePolicyFile);

assert.throws(
  () => history.ensureTradeHistoryRecord({ ...performance, pnl_usd: 99 }),
  (error) => error.code === "TRADE_HISTORY_CONFLICT",
);
assert.equal(fs.readFileSync(first.file_path, "utf8"), bytes);

const views = history.rebuildTradeHistoryViews();
assert.equal(views.trade_count, 1);
const index = JSON.parse(fs.readFileSync(path.join(history.TRADE_HISTORY_PATH, "index.json"), "utf8"));
assert.equal(index.trade_count, 1);
assert.equal(index.trades[0].position, performance.position);
assert.equal(index.trades[0].base_mint, performance.base_mint);
assert.equal(index.trades[0].age_sizing_multiplier, 0.25);
assert.equal(index.trades[0].initial_value_usd, 50);
assert.equal(index.trades[0].bin_range.bins_below, 39);
assert.equal(index.trades[0].fees_earned_usd, 1);
assert.equal(index.trades[0].peak_pnl_pct, 12);
assert.equal(index.trades[0].lowest_pnl_usd, -1.5);
assert.equal(index.trades[0].fee_tvl_ratio, 0.8);
assert.equal(index.trades[0].actual_fee_per_tvl_24h, 3.25);
const csv = fs.readFileSync(path.join(history.TRADE_HISTORY_PATH, "trades.csv"), "utf8");
assert.match(csv, /PositionHistory/);

const legacyRange = JSON.parse(fs.readFileSync(first.file_path, "utf8"));
delete legacyRange.deploy.bin_range.bins_below;
delete legacyRange.deploy.bin_range.bins_above;
fs.writeFileSync(first.file_path, `${JSON.stringify(legacyRange, null, 2)}\n`);
const legacyRangeViews = history.rebuildTradeHistoryViews();
assert.equal(legacyRangeViews.rows[0].bin_range.bins_below, 39);
assert.equal(legacyRangeViews.rows[0].fees_earned_usd, 1);

const legacy = {
  ...performance,
  position: "LegacyPosition1111111111111111111111111111111",
  close_attempt_id: undefined,
  filter_snapshot: undefined,
  signal_snapshot: undefined,
  outcome_code: undefined,
  token_created_at: undefined,
  token_age_hours_at_deploy: undefined,
  token_age_source: undefined,
  token_age_observed_at: undefined,
  age_sizing_authorized_at: undefined,
  exposure_classification: undefined,
  confirmed_exposure_count_before: undefined,
  age_sizing_policy_id: undefined,
  age_sizing_multiplier: undefined,
  canonical_amount_sol: undefined,
  raw_adjusted_amount_sol: undefined,
  desired_adjusted_amount_sol: undefined,
  adjusted_amount_sol: undefined,
  minimum_deploy_sol: undefined,
  minimum_clamped: undefined,
  explicit_override: undefined,
  explicit_amount_sol: undefined,
  exposure_attempt_id: undefined,
  exposure_ledger_revision: undefined,
};
const dryRun = history.backfillTradeHistory([legacy], { write: false });
assert.deepEqual(dryRun, { scanned: 1, created: 0, existing: 0, write: false });
assert.equal(fs.existsSync(history.tradeHistoryFile(legacy)), false);
const backfill = history.backfillTradeHistory([legacy], { write: true });
assert.equal(backfill.created, 1);
const legacyRecord = JSON.parse(fs.readFileSync(history.tradeHistoryFile(legacy), "utf8"));
assert.equal(legacyRecord.deploy.snapshot_status, "unavailable_legacy");
assert.equal(legacyRecord.deploy.filter_snapshot, null);
assert.equal(legacyRecord.deploy.token_created_at, null);
assert.equal(legacyRecord.deploy.age_sizing_policy_id, null);
assert.equal(legacyRecord.deploy.explicit_override, null);
assert.equal(legacyRecord.close.outcome_code, "TRAILING_TP");
assert.equal(history.backfillTradeHistory([legacy], { write: true }).existing, 1);
assert.throws(() => history.backfillTradeHistory([legacy, legacy], { write: false }), /duplicate performance position/);

const integrationPosition = "IntegrationPosition111111111111111111111111111";
const integrationAttempt = "integration-attempt";
assert.equal(lessons.beginPerformancePending(integrationPosition, integrationAttempt).success, true);
const result = await lessons.recordPerformance({
  position: integrationPosition,
  close_attempt_id: integrationAttempt,
  pool: "IntegrationPool111111111111111111111111111111",
  pool_name: "INTEGRATION-SOL",
  deployed_at: "2026-07-29T03:00:00.000Z",
  initial_value_usd: 50,
  final_value_usd: 51,
  fees_earned_usd: 1,
  amount_sol: 0.5,
  minutes_in_range: 30,
  minutes_held: 40,
  close_reason: "Take profit",
  decision_code: "TAKE_PROFIT",
});
assert.equal(result.success, true);
const integrationFile = history.tradeHistoryFile(result.entry);
assert.equal(fs.existsSync(integrationFile), true);
const integrationRecord = JSON.parse(fs.readFileSync(integrationFile, "utf8"));
assert.equal(integrationRecord.close.outcome_code, "TAKE_PROFIT");
assert.equal(integrationRecord.close.settlement.pnl_usd, result.entry.pnl_usd);

fs.rmSync(tempDir, { recursive: true, force: true });
console.log("trade history tests passed");
