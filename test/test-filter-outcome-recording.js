import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-filter-outcome-"));
process.env.MERIDIAN_STATE_PATH = path.join(tempDir, "state.json");
process.env.MERIDIAN_LESSONS_PATH = path.join(tempDir, "lessons.json");
process.env.MERIDIAN_POOL_MEMORY_PATH = path.join(tempDir, "pool-memory.json");
process.env.MERIDIAN_USER_CONFIG_PATH = path.join(tempDir, "user-config.json");
fs.writeFileSync(process.env.MERIDIAN_USER_CONFIG_PATH, "{}\n");
fs.writeFileSync(process.env.MERIDIAN_LESSONS_PATH, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));

const {
  buildFilterSnapshot,
  cloneFilterSnapshot,
  normalizeOutcomeCode,
  signalSnapshotFromFilter,
} = await import("../filter-snapshot.js");
const tracker = await import("../signal-tracker.js");
const state = await import("../state.js");
const lessons = await import("../lessons.js");
const poolMemory = await import("../pool-memory.js");

const candidate = {
  pool: "pool-1",
  name: "TEST-SOL",
  base: { mint: "mint-1", organic: 78 },
  quote: { organic: 44 },
  tvl: 12000,
  active_tvl: 9000,
  timeframe: "30m",
  volume_window: 4300,
  fee_window: 90,
  fee_active_tvl_ratio: 1.25,
  volatility: 4.2,
  volatility_timeframe: "30m",
  bin_step: 100,
  fee_pct: 1,
  mcap: 600000,
  holders: 1234,
  token_age_hours: 12,
  token_created_at: 1785283200,
  token_age_source: "gmgn_rank",
  gmgn: true,
  gmgn_total_fee_sol: 18,
  gmgn_trade_fee_sol: 2,
  gmgn_token_info_top10_pct: 41,
  gmgn_bot_degen_pct: 12,
  gmgn_bot_degen_count: 3,
  gmgn_token_info_bundler_pct: 5,
  gmgn_token_info_insider_pct: 2,
  gmgn_fresh_wallet_pct: 8,
  gmgn_dev_team_hold_pct: 1,
  gmgn_sniper_count: 4,
  gmgn_kol_wallets: 2,
  gmgn_score: 71,
  bundle_pct: 7,
  sniper_pct: 4,
  risk_level: 1,
  is_rugpull: false,
  is_wash: false,
  launchpad: "pump.fun",
  price_vs_ath_pct: 80,
  indicator_status: "passed",
};
const tokenInfo = {
  global_fees_sol: 20,
  audit: { top_holders_pct: "45.5", bot_holders_pct: "10.5" },
};
const screeningConfig = {
  source: "gmgn",
  matureTokenRiskGuardEnabled: true,
  highBaseFeeGuardEnabled: true,
  feeActiveTvlPriorityEnabled: true,
  minTvl: 3000,
  maxVolatility: 10,
  rpcUrl: "https://secret-rpc.invalid/?api-key=SECRET_RPC",
};
const gmgnConfig = {
  maxBotDegenRate: 0.5,
  maxTop10HolderRate: 0.6,
  indicatorRules: { requireBullishSupertrend: true },
  apiKey: "SECRET_GMGN",
  baseUrl: "https://secret.invalid",
};

const snapshot = buildFilterSnapshot({
  candidate,
  tokenInfo,
  smartWalletResult: { in_pool: [{ name: "redacted-wallet-name" }] },
  source: "gmgn",
  screeningConfig,
  gmgnConfig,
  capturedAt: "2026-07-29T00:00:00.000Z",
});

assert.equal(snapshot.schema_version, 1);
assert.equal(snapshot.observed.fee_active_tvl_ratio, 1.25);
assert.equal(snapshot.observed.pool_volume_active_tvl_pct, 4300 / 9000 * 100);
assert.equal(snapshot.observed.pool_volume_timeframe, "30m");
assert.equal(snapshot.thresholds.screening.matureTokenRiskGuardEnabled, true);
assert.equal(snapshot.thresholds.screening.highBaseFeeGuardEnabled, true);
assert.equal(snapshot.thresholds.screening.feeActiveTvlPriorityEnabled, true);
assert.equal(snapshot.observed.jupiter_bot_holder_pct, 10.5);
assert.equal(snapshot.observed.gmgn_bot_degen_pct, 12);
assert.equal(snapshot.observed.okx_bundle_holding_pct, 7);
assert.equal(snapshot.observed.price_as_pct_of_ath, 80);
assert.equal(snapshot.observed.smart_wallets_present, true);
assert.equal(snapshot.observed.token_created_at, 1785283200);
assert.equal(snapshot.observed.token_age_source, "gmgn_rank");
assert.equal(snapshot.thresholds.screening.maxVolatility, 10);
assert.equal(snapshot.thresholds.gmgn.maxBotDegenRate, 0.5);
const serialized = JSON.stringify(snapshot);
for (const secret of ["SECRET_RPC", "SECRET_GMGN", "secret.invalid", "redacted-wallet-name"]) {
  assert.equal(serialized.includes(secret), false, `snapshot leaked ${secret}`);
}

candidate.tvl = 1;
screeningConfig.maxVolatility = 1;
gmgnConfig.indicatorRules.requireBullishSupertrend = false;
assert.equal(snapshot.observed.tvl, 12000);
assert.equal(snapshot.thresholds.screening.maxVolatility, 10);
assert.equal(snapshot.thresholds.gmgn.indicatorRules.requireBullishSupertrend, true);
assert.deepEqual(cloneFilterSnapshot(snapshot), snapshot);
assert.equal(signalSnapshotFromFilter(snapshot).volume, 4300);
assert.equal(cloneFilterSnapshot({ ...snapshot, apiKey: "INJECTED_SECRET" }), null);
assert.equal(cloneFilterSnapshot({ ...snapshot, thresholds: { ...snapshot.thresholds, gmgn: { ...snapshot.thresholds.gmgn, indicatorRules: { injectedSecret: "bad" } } } }), null);
const unavailableIndicatorSnapshot = buildFilterSnapshot({
  candidate: { ...candidate, indicator_status: null, indicator_confirmation: { confirmed: true, skipped: true }, gmgn_sniper_count: null, gmgn_sniper_wallets: 6 },
  screeningConfig: {},
  gmgnConfig: {},
  capturedAt: "2026-07-29T00:00:00.000Z",
});
assert.equal(unavailableIndicatorSnapshot.observed.indicator_status, "unavailable_fail_open");
assert.equal(unavailableIndicatorSnapshot.observed.gmgn_sniper_count, 6);
assert.equal(buildFilterSnapshot({
  candidate: { pool: "legacy-pool", token_age_hours: 12 },
  capturedAt: "2026-07-29T00:00:00.000Z",
}).observed.token_created_at, null);

tracker.stageFilterSnapshot("pool-1", snapshot);
assert.deepEqual(tracker.peekStagedFilterSnapshot("pool-1"), snapshot);
assert.deepEqual(tracker.consumeStagedFilterSnapshot("pool-1"), snapshot);
assert.equal(tracker.consumeStagedFilterSnapshot("pool-1"), null);

const realNow = Date.now;
try {
  let now = 1_000_000;
  Date.now = () => now;
  tracker.stageFilterSnapshot("expired-pool", snapshot);
  now += 10 * 60 * 1000 + 1;
  assert.equal(tracker.peekStagedFilterSnapshot("expired-pool"), null);
  assert.equal(tracker.getStagedPools().includes("expired-pool"), false);
} finally {
  Date.now = realNow;
}

const signalSnapshot = signalSnapshotFromFilter(snapshot);
assert.equal(state.trackPosition({
  position: "position-1",
  pool: "pool-1",
  pool_name: "TEST-SOL",
  strategy: "bid_ask",
  bin_range: { min: 1, max: 40 },
  amount_sol: 0.5,
  base_mint: "mint-1",
  token_created_at: "2026-07-28T12:00:00.000Z",
  token_age_hours_at_deploy: 12.0003,
  token_age_source: "meteora_pool_detail",
  token_age_observed_at: "2026-07-29T00:00:00.000Z",
  age_sizing_authorized_at: "2026-07-29T00:00:01.000Z",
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
  exposure_attempt_id: "exposure-attempt-1",
  exposure_ledger_revision: 7,
  bin_step: 100,
  volatility: 4.2,
  fee_tvl_ratio: 1.25,
  organic_score: 78,
  initial_value_usd: 50,
  signal_snapshot: signalSnapshot,
  filter_snapshot: snapshot,
  deployed_at: "2026-07-29T00:00:01.000Z",
}), true);

snapshot.observed.tvl = 2;
let tracked = state.getTrackedPosition("position-1");
assert.equal(tracked.filter_snapshot.observed.tvl, 12000);
assert.equal(tracked.age_sizing_policy_id, "BASE_MINT_AGE_AWARE_SIZING_V1");
assert.equal(tracked.confirmed_exposure_count_before, 0);
assert.equal(tracked.explicit_override, false);
const originalDeployedAt = tracked.deployed_at;
state.trackPosition({
  position: "position-1",
  pool: "pool-1",
  amount_sol: 0.6,
  filter_snapshot: null,
  signal_snapshot: null,
  _wideRangeFinalize: true,
});
tracked = state.getTrackedPosition("position-1");
assert.equal(tracked.filter_snapshot.observed.tvl, 12000);

state.trackPosition({
  position: "wide-position",
  pool: "pool-1",
  amount_sol: 0,
  _wideRangeIncomplete: true,
  deployed_at: "2026-07-29T00:01:00.000Z",
});
state.trackPosition({
  position: "wide-position",
  pool: "pool-1",
  amount_sol: 0.5,
  filter_snapshot: cloneFilterSnapshot(snapshot),
  signal_snapshot: signalSnapshot,
  _wideRangeFinalize: true,
});
const wide = state.getTrackedPosition("wide-position");
assert.equal(wide.deployed_at, "2026-07-29T00:01:00.000Z");
assert.equal(wide.rebalance_count, 0);
assert.equal(wide.wide_range_incomplete, false);
assert.equal(wide.filter_snapshot.schema_version, 1);
assert.equal(originalDeployedAt, "2026-07-29T00:00:01.000Z");

const invalidFilter = { schema_version: 1, observed: {}, thresholds: {}, apiKey: "secret" };
const cyclicSignal = {};
cyclicSignal.self = cyclicSignal;
assert.equal(state.trackPosition({
  position: "invalid-metadata-position",
  pool: "pool-invalid",
  amount_sol: 0.5,
  filter_snapshot: invalidFilter,
  signal_snapshot: cyclicSignal,
}), true);
assert.equal(state.getTrackedPosition("invalid-metadata-position").filter_snapshot, null);
assert.equal(state.getTrackedPosition("invalid-metadata-position").signal_snapshot, null);

const attempt = "close-attempt-1";
assert.equal(lessons.beginPerformancePending("position-1", attempt).success, true);
const performanceResult = await lessons.recordPerformance({
  position: "position-1",
  close_attempt_id: attempt,
  lifecycle_generation: tracked.lifecycle_generation,
  exposure_attempt_id: tracked.exposure_attempt_id,
  pool: "pool-1",
  pool_name: "TEST-SOL",
  deployed_at: tracked.deployed_at,
  strategy: tracked.strategy,
  bin_range: tracked.bin_range,
  bin_step: tracked.bin_step,
  volatility: tracked.volatility,
  fee_tvl_ratio: tracked.fee_tvl_ratio,
  organic_score: tracked.organic_score,
  amount_sol: 0.5,
  initial_value_usd: 50,
  final_value_usd: 55,
  fees_earned_usd: 1,
  minutes_in_range: 50,
  minutes_held: 60,
  close_reason: "Trailing TP after confirmed drop",
  trigger_snapshot: { trigger_exit_action: "TRAILING_TP", trigger_pnl_pct: 5 },
  filter_snapshot: tracked.filter_snapshot,
  signal_snapshot: tracked.signal_snapshot,
  settlement_status: "authoritative",
});
assert.equal(performanceResult.success, true);
assert.equal(performanceResult.entry.outcome_code, "TRAILING_TP");
assert.deepEqual(performanceResult.entry.filter_snapshot, tracked.filter_snapshot);
assert.equal(performanceResult.entry.pnl_usd, 6);
assert.equal(performanceResult.entry.base_mint, "mint-1");
assert.equal(performanceResult.entry.age_sizing_multiplier, 0.25);
assert.equal(performanceResult.entry.minimum_clamped, true);

const memoryRow = poolMemory.load()["pool-1"].deploys[0];
assert.equal(memoryRow.position, "position-1");
assert.equal(memoryRow.close_attempt_id, attempt);
assert.equal(memoryRow.outcome_code, "TRAILING_TP");
assert.deepEqual(memoryRow.filter_snapshot, tracked.filter_snapshot);
poolMemory.recordPoolDeploy("pool-1", { ...memoryRow, pnl_usd: 7 });
const memoryAfterRetry = poolMemory.load()["pool-1"].deploys;
assert.equal(memoryAfterRetry.length, 1);
assert.equal(memoryAfterRetry[0].pnl_usd, 7);
const newerClosedAt = new Date(Date.parse(memoryRow.closed_at) + 1000).toISOString();
poolMemory.recordPoolDeploy("pool-1", {
  ...memoryRow,
  position: "newer-position",
  close_attempt_id: "newer-attempt",
  closed_at: newerClosedAt,
  pnl_usd: 2,
  pnl_pct: 4,
});
poolMemory.recordPoolDeploy("pool-1", { ...memoryRow, pnl_usd: 8 });
const projectionAfterOldReplay = poolMemory.load()["pool-1"];
assert.equal(projectionAfterOldReplay.deploys.length, 2);
assert.equal(projectionAfterOldReplay.last_deployed_at, newerClosedAt);
assert.equal(projectionAfterOldReplay.last_outcome, "profit");

const outcomes = [
  [{ decision_code: "STOP_LOSS" }, "STOP_LOSS"],
  [{ close_reason: "Take profit target reached" }, "TAKE_PROFIT"],
  [{ close_reason: "Trailing take profit confirmed" }, "TRAILING_TP"],
  [{ close_class: "LOW_YIELD_CHECK" }, "LOW_YIELD"],
  [{ close_trigger: "OOR" }, "OUT_OF_RANGE"],
  [{ close_reason: "Pumped above configured range" }, "PUMPED_ABOVE_RANGE"],
  [{ decision_code: "CONTINUING_DETERIORATION_BELOW_FAST" }, "CONTINUING_DETERIORATION"],
  [{ close_reason: "Manual operator instruction" }, "MANUAL"],
  [{ close_reason: "agent decision" }, "UNKNOWN"],
];
for (const [input, expected] of outcomes) assert.equal(normalizeOutcomeCode(input), expected);
assert.equal(normalizeOutcomeCode({ decision_code: "MANUAL", close_class: "STOP_LOSS" }), "MANUAL");
assert.equal(normalizeOutcomeCode({ decision_code: "UNRECOGNIZED", close_class: "TAKE_PROFIT", close_reason: "stop loss" }), "TAKE_PROFIT");

const dlmmSource = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
assert.ok((dlmmSource.match(/filter_snapshot: tracked\.filter_snapshot/g) || []).length >= 2);
assert.ok((dlmmSource.match(/signal_snapshot: tracked\.signal_snapshot/g) || []).length >= 2);

fs.rmSync(tempDir, { recursive: true, force: true });
console.log("filter outcome recording tests passed");
