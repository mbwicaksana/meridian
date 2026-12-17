/**
 * Tests for executor.js safety checks (runSafetyChecks) via executeTool.
 * Covers deploy_position, swap_token, update_config, and close_position.
 * Run: node test/test-executor-safety.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

// ─── Setup: isolated config in temp dir ─────────────────────────────────────
const TEST_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-exec-test-"));
fs.writeFileSync(
  path.join(TEST_TMP, "user-config.json"),
  fs.readFileSync(path.join(ROOT, "user-config.json"))
);
const isolatedConfigPath = path.join(TEST_TMP, "user-config.json");
const isolatedConfig = JSON.parse(fs.readFileSync(isolatedConfigPath, "utf8"));
// This suite isolates executor guards; token-history cooldown has its own tests.
isolatedConfig.stopLossCooldownMinutes = 0;
isolatedConfig.minVolatility = 1.5;
isolatedConfig.maxBinsBelow = 69;
fs.writeFileSync(isolatedConfigPath, JSON.stringify(isolatedConfig, null, 2));
const isolatedLessonsPath = path.join(TEST_TMP, "lessons.json");
const emptyLessonsLedger = { lessons: [], performance: [], performance_pending: [] };
fs.writeFileSync(isolatedLessonsPath, JSON.stringify(emptyLessonsLedger, null, 2));
if (fs.existsSync(path.join(ROOT, "gmgn-config.json"))) {
  fs.writeFileSync(
    path.join(TEST_TMP, "gmgn-config.json"),
    fs.readFileSync(path.join(ROOT, "gmgn-config.json"))
  );
}
process.env.MERIDIAN_USER_CONFIG_PATH = path.join(TEST_TMP, "user-config.json");
process.env.MERIDIAN_GMGN_CONFIG_PATH = path.join(TEST_TMP, "gmgn-config.json");
process.env.MERIDIAN_LESSONS_PATH = isolatedLessonsPath;
process.env.DRY_RUN = "true";

// ─── Mock global.fetch to avoid real network calls ──────────────────────────
const FAKE_POOL_ADDRESS = "FakePool111111111111111111111111111111111111";
const FAKE_BASE_MINT = "FakeMint111111111111111111111111111111111111";

function makePoolDetail(overrides = {}) {
  return {
    pool_address: FAKE_POOL_ADDRESS,
    tvl: 50000,
    active_tvl: 50000,
    fee_pct: 2,
    fee_active_tvl_ratio: 1.5,
    volume: 5000,
    token_x: { address: "TestBaseMint", organic_score: 100 },
    volatility: 5.0,
    dlmm_params: { bin_step: 80 },
    ...overrides,
  };
}

function makePositionsResponse(positions = []) {
  const observedAt = new Date().toISOString();
  return {
    wallet: "FakeWallet",
    total_positions: positions.length,
    positions: positions.map((position) => ({ observed_at: observedAt, ...position })),
    complete: true,
    partial: false,
    scan_complete: true,
    observed_at: observedAt,
  };
}

const originalFetch = global.fetch;
const RealDate = global.Date;
const SAFE_TEST_NOW = Date.parse("2026-09-11T10:00:00.000Z");
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [SAFE_TEST_NOW])); }
  static now() { return SAFE_TEST_NOW; }
};

// Default mock: pool detail returns valid data, positions returns empty
let mockPoolDetail = makePoolDetail();
let mockPositions = makePositionsResponse();
let mockVolatilityPoolDetail = null; // fallback volatility fetch
let poolDiscoveryFetches = 0;

global.fetch = async (url, opts) => {
  const urlStr = String(url);

  // Pool Discovery API (fetchFreshPoolDetail)
  if (urlStr.includes("pool-discovery-api.datapi.meteora.ag/pools")) {
    poolDiscoveryFetches++;
    return {
      ok: true,
      json: async () => ({
        data: [urlStr.includes("timeframe=1h") && mockVolatilityPoolDetail
          ? mockVolatilityPoolDetail
          : mockPoolDetail],
      }),
    };
  }

  // Meteora portfolio API (getMyPositions)
  if (urlStr.includes("dlmm.datapi.meteora.ag/portfolio/open")) {
    return {
      ok: true,
      json: async () => mockPositions.positions.map((p) => ({
        pool_address: p.pool,
        position_address: p.position || "pos123",
        base_mint: p.base_mint || FAKE_BASE_MINT,
        ...p,
      })),
    };
  }

  // Agent Meridian relay (getMyPositions via relay)
  if (urlStr.includes("agentmeridian.xyz") && urlStr.includes("position")) {
    return {
      ok: true,
      json: async () => ({
        total_positions: mockPositions.total_positions,
        positions: mockPositions.positions,
        complete: mockPositions.complete,
        partial: mockPositions.partial,
        scan_complete: mockPositions.scan_complete,
        observed_at: mockPositions.observed_at,
      }),
    };
  }

  // Meteora PnL API
  if (urlStr.includes("dlmm.datapi.meteora.ag/pnl")) {
    return {
      ok: true,
      json: async () => ([]),
    };
  }

  // Fallback: return empty OK for any other fetch
  return {
    ok: true,
    json: async () => ({}),
    text: async () => "",
  };
};

// ─── Import executeTool after env setup ─────────────────────────────────────
const { executeTool, swapBaseToSolWithRetry } = await import("../tools/executor.js");
const { config } = await import("../config.js");

// ─── Test harness ───────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  \u2705 ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e.message });
    console.log(`  \u274C ${name}`);
    console.log(`     ${e.message}`);
  }
}

// Helper: build valid deploy args that pass all safety checks
function validDeployArgs(overrides = {}) {
  return {
    pool_address: FAKE_POOL_ADDRESS,
    base_mint: FAKE_BASE_MINT,
    amount_y: maxDeployAmount, // use configured max to satisfy min check
    amount_x: 0,
    bin_step: 80,
    bins_below: 40,
    bins_above: 0,
    ...overrides,
  };
}

// ─── Read config values for assertions ──────────────────────────────────────
const userConfig = JSON.parse(fs.readFileSync(path.join(TEST_TMP, "user-config.json"), "utf8"));
const minBinStep = userConfig.minBinStep;   // 60
const maxBinStep = userConfig.maxBinStep;   // 100
const maxDeployAmount = userConfig.maxDeployAmount; // 0.65
const maxVolatility = userConfig.maxVolatility;     // 12
const minFeeActiveTvlRatio = userConfig.minFeeActiveTvlRatio; // 0.05

// ═══════════════════════════════════════════════════════════════════════════════
console.log("\n── deploy_position safety checks ──");
// ═══════════════════════════════════════════════════════════════════════════════

await test("realized profit does not block deploy safety evaluation", async () => {
  fs.writeFileSync(isolatedLessonsPath, JSON.stringify({
    ...emptyLessonsLedger,
    performance: [{ position: "CapPosition", pnl_usd: 1000, recorded_at: new Date().toISOString() }],
  }));
  poolDiscoveryFetches = 0;

  const result = await executeTool("deploy_position", validDeployArgs());

  assert.notEqual(result.block_code, "daily_realized_profit_cap_reached");
  assert.ok(poolDiscoveryFetches > 0, "normal deploy safety checks remain reachable");
  fs.writeFileSync(isolatedLessonsPath, JSON.stringify(emptyLessonsLedger, null, 2));
});

await test("missing settlement ledger does not gate deploy safety evaluation", async () => {
  fs.rmSync(isolatedLessonsPath);
  poolDiscoveryFetches = 0;

  const result = await executeTool("deploy_position", validDeployArgs());

  assert.notEqual(result.block_code, "daily_profit_accounting_invalid");
  assert.ok(poolDiscoveryFetches > 0);
  fs.writeFileSync(isolatedLessonsPath, JSON.stringify(emptyLessonsLedger, null, 2));
});

await test("blocks deploy when amount_x > 0 (single-side SOL only)", async () => {
  mockPoolDetail = makePoolDetail();
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs({ amount_x: 1.0 }));
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("single-side SOL") || result.reason.includes("amount_x"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks deploy when bin_step < minBinStep", async () => {
  mockPoolDetail = makePoolDetail({ dlmm_params: { bin_step: minBinStep - 10 } });
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs());
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("bin_step") && result.reason.includes("min"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks deploy when bin_step > maxBinStep", async () => {
  mockPoolDetail = makePoolDetail({ dlmm_params: { bin_step: maxBinStep + 50 } });
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs());
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("bin_step") && result.reason.includes("max"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks deploy when fresh bin_step is unavailable", async () => {
  mockPoolDetail = makePoolDetail({ dlmm_params: null });
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs());
  assert.equal(result.blocked, true);
  assert.match(result.reason, /verify pool bin_step/);
});

await test("auto bins use fresh volatility and bin_step and preserve auto intent", async () => {
  mockPoolDetail = makePoolDetail({ volatility: 1.5, dlmm_params: { bin_step: 100 } });
  mockPositions = makePositionsResponse();
  const args = validDeployArgs({ bins_below: undefined, volatility: 9.9, bin_step: 50 });
  await executeTool("deploy_position", args);
  assert.equal(args._range_source, "auto");
  assert.equal(args.volatility, 1.5);
  assert.equal(args.bin_step, 100);
  assert.equal(args.bins_below, 36);
});

await test("auto bins use a fresh 1h volatility fallback when 30m is zero", async () => {
  mockPoolDetail = makePoolDetail({ volatility: 0, dlmm_params: { bin_step: 100 } });
  mockVolatilityPoolDetail = makePoolDetail({ volatility: 4.5 });
  mockPositions = makePositionsResponse();
  poolDiscoveryFetches = 0;
  const args = validDeployArgs({ bins_below: undefined, volatility: 9.9, bin_step: 50 });
  try {
    await executeTool("deploy_position", args);
    assert.equal(poolDiscoveryFetches, 2);
    assert.equal(args._range_source, "auto");
    assert.equal(args.volatility, 4.5);
    assert.equal(args.bin_step, 100);
    assert.ok(args.bins_below >= 35);
  } finally {
    mockVolatilityPoolDetail = null;
  }
});

await test("blocks deploy when both 30m and fresh 1h volatility are unusable", async () => {
  mockPoolDetail = makePoolDetail({ volatility: 0 });
  mockVolatilityPoolDetail = makePoolDetail({ volatility: 0 });
  mockPositions = makePositionsResponse();
  poolDiscoveryFetches = 0;
  try {
    const result = await executeTool("deploy_position", validDeployArgs({ bins_below: undefined }));
    assert.equal(poolDiscoveryFetches, 2);
    assert.equal(result.blocked, true);
    assert.match(result.reason, /30m and 1h/);
  } finally {
    mockVolatilityPoolDetail = null;
  }
});

await test("auto bins account for fresh bin_step and clamp at 69", async () => {
  mockPoolDetail = makePoolDetail({ volatility: 1.5, dlmm_params: { bin_step: 50 } });
  mockPositions = makePositionsResponse();
  const args = validDeployArgs({ bins_below: undefined });
  await executeTool("deploy_position", args);
  assert.equal(args._range_source, "auto");
  assert.equal(args.bins_below, 69);
});

await test("explicit bins survive fresh range validation", async () => {
  mockPoolDetail = makePoolDetail({ volatility: 1.5, dlmm_params: { bin_step: 100 } });
  mockPositions = makePositionsResponse();
  const args = validDeployArgs({ bins_below: 50, volatility: 9.9, bin_step: 50 });
  await executeTool("deploy_position", args);
  assert.equal(args._range_source, "explicit_bins");
  assert.equal(args.bins_below, 50);
  assert.equal(args.volatility, 1.5);
  assert.equal(args.bin_step, 100);
});

await test("all-zero range payload remains automatic while explicit zero percent is retryable", async () => {
  mockPoolDetail = makePoolDetail({ volatility: 1.5, dlmm_params: { bin_step: 100 } });
  mockPositions = makePositionsResponse();
  const autoArgs = validDeployArgs({ bins_below: 0, bins_above: 0, downside_pct: 0, upside_pct: 0 });
  await executeTool("deploy_position", autoArgs);
  assert.equal(autoArgs._range_source, "auto");
  assert.equal(autoArgs.bins_below, 36);
  assert.equal(Object.hasOwn(autoArgs, "downside_pct"), false);
  assert.equal(Object.hasOwn(autoArgs, "upside_pct"), false);

  const frozenAutoArgs = validDeployArgs({ _range_source: "auto", bins_below: 0, bins_above: 0, downside_pct: 0, upside_pct: 0 });
  await executeTool("deploy_position", frozenAutoArgs);
  assert.equal(frozenAutoArgs._range_source, "auto");
  assert.equal(frozenAutoArgs.bins_below, 36);
  assert.equal(Object.hasOwn(frozenAutoArgs, "downside_pct"), false);

  const invalid = await executeTool("deploy_position", validDeployArgs({ _range_source: "explicit_percent", downside_pct: 0 }));
  assert.equal(invalid.blocked, true);
  assert.equal(invalid.retryable_same_pool, true);
  assert.match(invalid.reason, /downside_pct must be a positive number/);
});

await test("blocks deploy when bins_below < MIN_SAFE_BINS_BELOW (35)", async () => {
  mockPoolDetail = makePoolDetail();
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs({ bins_below: 5, bins_above: 0 }));
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("bins_below") || result.reason.includes("below minimum"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks deploy when definitive wallet identity is unavailable", async () => {
  mockPoolDetail = makePoolDetail();
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs());
  assert.equal(result.blocked, true);
  assert.equal(result.preflight?.block_code, "wallet_balance_invalid");
});

await test("blocks deploy when pool fee/TVL below minFeeActiveTvlRatio", async () => {
  // Set fee_active_tvl_ratio below the configured minimum
  mockPoolDetail = makePoolDetail({ fee_active_tvl_ratio: 0.001 });
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs());
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("fee") && result.reason.includes("TVL"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks deploy when volatility > maxVolatility", async () => {
  // Set volatility above the configured maximum
  mockPoolDetail = makePoolDetail({ volatility: maxVolatility + 10 });
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs());
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.toLowerCase().includes("volatility"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks deploy when volatility < minVolatility (dead pool)", async () => {
  // Set volatility below the configured minimum (1.5 in user-config.json)
  mockPoolDetail = makePoolDetail({ volatility: 0.5 });
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs());
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.toLowerCase().includes("volatility"),
    `Unexpected reason: ${result.reason}`
  );
  assert.ok(
    result.reason.toLowerCase().includes("min"),
    `Reason should mention min: ${result.reason}`
  );
});

await test("passes deploy when volatility >= minVolatility", async () => {
  // Set volatility above the minimum (1.5) but within valid range
  mockPoolDetail = makePoolDetail({ volatility: 3.0 });
  mockPositions = makePositionsResponse();
  const result = await executeTool("deploy_position", validDeployArgs());
  // Should NOT be blocked due to volatility floor (may be blocked for other reasons like 0 SOL wallet)
  // Check that the reason does NOT mention minVolatility
  if (result.blocked) {
    assert.ok(
      !result.reason.toLowerCase().includes("minvolatility"),
      `Should not be blocked by minVolatility: ${result.reason}`
    );
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
console.log("\n── swap_token safety checks ──");
// ═══════════════════════════════════════════════════════════════════════════════

await test("blocks swap with amount=0", async () => {
  const result = await executeTool("swap_token", {
    input_mint: "SOL",
    output_mint: FAKE_BASE_MINT,
    amount: 0,
  });
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("amount must be"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks swap with negative amount", async () => {
  const result = await executeTool("swap_token", {
    input_mint: "SOL",
    output_mint: FAKE_BASE_MINT,
    amount: -5,
  });
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("amount must be"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks swap with excessive SOL (> maxDeployAmount * 2)", async () => {
  const excessiveAmount = maxDeployAmount * 2 + 1;
  const result = await executeTool("swap_token", {
    input_mint: "SOL",
    output_mint: FAKE_BASE_MINT,
    amount: excessiveAmount,
  });
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("exceeds safety limit"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("allows swap with reasonable amount", async () => {
  const result = await executeTool("swap_token", {
    input_mint: "SOL",
    output_mint: FAKE_BASE_MINT,
    amount: 0.1,
  });
  // Should not be blocked by safety checks
  assert.ok(
    result.blocked !== true,
    `Expected swap to pass safety, got blocked: ${result.reason || JSON.stringify(result)}`
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
console.log("\n── update_config safety checks ──");
// ═══════════════════════════════════════════════════════════════════════════════

await test("blocks maxDeployAmount change", async () => {
  const result = await executeTool("update_config", {
    changes: { maxDeployAmount: 999 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("maxDeployAmount") && result.reason.includes("safety-critical"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks maxPositions change", async () => {
  const result = await executeTool("update_config", {
    changes: { maxPositions: 100 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("maxPositions") && result.reason.includes("safety-critical"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks stopLossPct change", async () => {
  const result = await executeTool("update_config", {
    changes: { stopLossPct: -50 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("stopLossPct") && result.reason.includes("safety-critical"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks deployAmountSol change", async () => {
  const result = await executeTool("update_config", {
    changes: { deployAmountSol: 10 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("deployAmountSol") && result.reason.includes("safety-critical"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("allows minBinStep change", async () => {
  const result = await executeTool("update_config", {
    changes: { minBinStep: 50 },
  });
  assert.ok(
    result.blocked !== true,
    `Expected update_config to pass safety for minBinStep, got blocked: ${result.reason || JSON.stringify(result)}`
  );
});

await test("allows screeningSource change", async () => {
  const result = await executeTool("update_config", {
    changes: { screeningSource: "gmgn" },
  });
  assert.ok(
    result.blocked !== true,
    `Expected update_config to pass safety for screeningSource, got blocked: ${result.reason || JSON.stringify(result)}`
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
console.log("\n── close_position safety checks ──");
// ═══════════════════════════════════════════════════════════════════════════════

await test("does not block a non-stop-loss close", async () => {
  const result = await executeTool("close_position", {
    position_address: "FakePosition111111111111111111111111111111111",
    pool_address: FAKE_POOL_ADDRESS,
  });
  assert.ok(
    result.blocked !== true,
    `Expected close_position to pass safety, got blocked: ${result.reason || JSON.stringify(result)}`
  );
});

await test("release block catches canonical guard decision_code at every structured boundary", async () => {
  for (const args of [
    { position_address: "GuardPosition11111111111111111111111111111", decision_code: "CONTINUING_DETERIORATION_BELOW_FAST" },
    { position_address: "GuardPosition11111111111111111111111111111", branch: "CONTINUING_DETERIORATION_BELOW_SUSTAINED" },
    { position_address: "GuardPosition11111111111111111111111111111", trigger_snapshot: { decision_code: "CONTINUING_DETERIORATION_BELOW_FAST" } },
    { position_address: "GuardPosition11111111111111111111111111111", trigger_snapshot: { trigger_branch: "CONTINUING_DETERIORATION_BELOW_SUSTAINED" } },
  ]) {
    const result = await executeTool("close_position", args);
    assert.strictEqual(result.blocked, true, JSON.stringify(result));
    assert.strictEqual(result.block_code, "blocked_release_shadow_only");
  }
});

await test("release block ignores reason text and cannot be bypassed by conflicting structured fields", async () => {
  const reasonOnly = await executeTool("close_position", {
    position_address: "ReasonOnlyPosition11111111111111111111111111",
    reason: "CONTINUING_DETERIORATION_BELOW_FAST",
  });
  assert.notStrictEqual(reasonOnly.block_code, "blocked_release_shadow_only");

  const conflicting = await executeTool("close_position", {
    position_address: "GuardPosition11111111111111111111111111111",
    decision_code: "CONTINUING_DETERIORATION_BELOW_FAST",
    trigger_snapshot: { trigger_branch: "manual" },
  });
  assert.strictEqual(conflicting.block_code, "blocked_release_shadow_only");
});

await test("reloads config and fails closed when the stop-loss scan is not authoritative", async () => {
  const position = "FleaPosition11111111111111111111111111111111";
  mockPositions = makePositionsResponse([{
    position,
    pool: FAKE_POOL_ADDRESS,
    pair: "Flea-SOL",
    pnl_pct: -13.28,
  }]);
  const configPath = path.join(TEST_TMP, "user-config.json");
  const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
  persisted.stopLossPct = -50;
  persisted.emergencyPriceDropPct = -50;
  fs.writeFileSync(configPath, `${JSON.stringify(persisted, null, 2)}\n`);
  config.management.stopLossPct = -12;
  config.pnl.source = "legacy";
  config.api.lpAgentRelayEnabled = true;

  const result = await executeTool("close_position", {
    position_address: position,
    reason: "Stop loss: triggered at -13.28%, threshold -12% (stale)",
    exit_action: "STOP_LOSS",
    trigger_snapshot: { trigger_exit_action: "STOP_LOSS", trigger_pnl_pct: -13.28 },
  });

  assert.strictEqual(config.management.stopLossPct, -50);
  assert.strictEqual(result.blocked, true, JSON.stringify(result));
  assert.ok(result.reason.includes("blocked_incomplete_scan"), result.reason);
  config.api.lpAgentRelayEnabled = false;
  mockPositions = makePositionsResponse();
});

await test("does not authorize threshold fallback from a trigger snapshot", async () => {
  mockPositions = makePositionsResponse();
  const result = await executeTool("close_position", {
    position_address: "ThresholdPosition1111111111111111111111111111",
    reason: "Stop loss: PnL -50.00% <= -50%",
    exit_action: "STOP_LOSS",
    trigger_snapshot: { trigger_exit_action: "STOP_LOSS", trigger_pnl_pct: -50 },
  });
  assert.strictEqual(result.blocked, true, JSON.stringify(result));
  assert.ok(result.reason.includes("blocked_incomplete_scan"), result.reason);
});

await test("blocks stop-loss close when fresh PnL cannot be verified", async () => {
  mockPositions = makePositionsResponse();
  const result = await executeTool("close_position", {
    position_address: "UnknownPnlPosition111111111111111111111111111",
    reason: "Stop loss requested without a valid trigger value",
    exit_action: "STOP_LOSS",
    trigger_snapshot: { trigger_exit_action: "STOP_LOSS" },
  });
  assert.strictEqual(result.blocked, true, JSON.stringify(result));
  assert.ok(result.reason.includes("blocked_incomplete_scan"), result.reason);
});

// ═══════════════════════════════════════════════════════════════════════════════
console.log("\n── audit fix tests ──");
// ═══════════════════════════════════════════════════════════════════════════════

await test("blocks stopLossPct via case-insensitive key (StopLossPct)", async () => {
  const result = await executeTool("update_config", {
    changes: { StopLossPct: -50 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true for StopLossPct, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("safety-critical"),
    `Unexpected reason: ${result.reason}`
  );
});

await test("blocks stopLossPct via uppercase key (STOPLOSSPCT)", async () => {
  const result = await executeTool("update_config", {
    changes: { STOPLOSSPCT: -50 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true for STOPLOSSPCT, got: ${JSON.stringify(result)}`);
});

await test("blocks takeProfitPct change", async () => {
  const result = await executeTool("update_config", {
    changes: { takeProfitPct: 0.01 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true for takeProfitPct, got: ${JSON.stringify(result)}`);
});

await test("blocks trailingDropPct change", async () => {
  const result = await executeTool("update_config", {
    changes: { trailingDropPct: 0 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true for trailingDropPct, got: ${JSON.stringify(result)}`);
});

await test("blocks pnlSanityMaxDiffPct change", async () => {
  const result = await executeTool("update_config", {
    changes: { pnlSanityMaxDiffPct: 0 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true for pnlSanityMaxDiffPct, got: ${JSON.stringify(result)}`);
});

await test("blocks minFeePerTvl24h change", async () => {
  const result = await executeTool("update_config", {
    changes: { minFeePerTvl24h: 999 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true for minFeePerTvl24h, got: ${JSON.stringify(result)}`);
});

await test("blocks maxVolatility change", async () => {
  const result = await executeTool("update_config", {
    changes: { maxVolatility: 0 },
  });
  assert.ok(result.blocked === true, `Expected blocked=true for maxVolatility, got: ${JSON.stringify(result)}`);
});

await test("swap_token blocks non-SOL to non-SOL swap", async () => {
  const result = await executeTool("swap_token", {
    input_mint: FAKE_BASE_MINT,
    output_mint: "SomeOtherMint11111111111111111111111111111111111",
    amount: 100,
  });
  assert.ok(result.blocked === true, `Expected blocked=true for non-SOL swap, got: ${JSON.stringify(result)}`);
  assert.ok(
    result.reason.includes("SOL"),
    `Reason should mention SOL: ${result.reason}`
  );
});

await test("swap_token allows SOL to token swap", async () => {
  const result = await executeTool("swap_token", {
    input_mint: "SOL",
    output_mint: FAKE_BASE_MINT,
    amount: 0.1,
  });
  assert.ok(result.blocked !== true, `Expected SOL→token swap to pass, got: ${JSON.stringify(result)}`);
});

await test("swap_token blocks NaN amount", async () => {
  const result = await executeTool("swap_token", {
    input_mint: "SOL",
    output_mint: FAKE_BASE_MINT,
    amount: "abc",
  });
  assert.ok(result.blocked === true, `Expected blocked=true for NaN amount, got: ${JSON.stringify(result)}`);
});

await test("swapBaseToSolWithRetry succeeds on first dry-run attempt", async () => {
  const result = await swapBaseToSolWithRetry(FAKE_BASE_MINT, "test helper", {
    attempts: 3,
    delayMs: 1,
    readBalance: async () => ({ raw_amount: "100" }),
  });
  assert.ok(result?.dry_run === true, `Expected dry_run result, got: ${JSON.stringify(result)}`);
});

await test("executor.js defines swapBaseToSolWithRetry helper", async () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  assert.ok(src.includes("export async function swapBaseToSolWithRetry"), "executor.js should define swapBaseToSolWithRetry");
  assert.ok(src.includes("autoSwapRetryAttempts"), "helper should use autoSwapRetryAttempts config");
  assert.ok(src.includes("autoSwapRetryDelayMs"), "helper should use autoSwapRetryDelayMs config");
  assert.ok(src.includes("missing tx or success=false"), "helper should treat missing tx or success=false as failure");
});

await test("executor.js auto-swap paths use retry helper", async () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  assert.ok(src.includes('swapBaseToSolWithRetry(result.base_mint, "close auto-swap"'), "close path should use retry helper");
  assert.ok(src.includes('swapBaseToSolWithRetry(result.base_mint, "claim auto-swap"'), "claim path should use retry helper");
});

await test("clear_lessons rejects performance deletion and definitions do not offer it", async () => {
  const before = fs.readFileSync(isolatedLessonsPath, "utf8");
  const result = await executeTool("clear_lessons", { mode: "performance" });
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.rejected, true);
  assert.strictEqual(fs.readFileSync(isolatedLessonsPath, "utf8"), before);

  const definitions = (await import("../tools/definitions.js")).tools;
  const clearLessons = definitions.find((tool) => tool.function.name === "clear_lessons");
  assert.deepStrictEqual(clearLessons.function.parameters.properties.mode.enum, ["keyword", "all"]);
  assert.ok(clearLessons.function.description.includes("explicitly rejected"));
});

await test("dlmm.js retries expired blockhash errors only outside close submission", async () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  assert.ok(src.includes("function isExpiredBlockhashError(error)"), "dlmm.js should define expired blockhash classifier");
  assert.ok(src.includes('message.includes("block height exceeded")'), "classifier should detect block height exceeded");
  assert.ok(src.includes('message.includes("blockhash not found")'), "classifier should detect blockhash not found");
  assert.ok(!src.includes('sendAndConfirmTransactionWithRetry('), 'a timeout must not automatically re-sign claims or closes');
  assert.ok(src.includes('classifyExpiredUnlandedDeployEvidence('), 'deploy replacements require absence evidence');
  assert.ok(!src.includes("const retryable = isRetryableCloseError(result.error || \"\");"), "closePosition must not retry ambiguous submissions");
});

// ─── Cleanup & Summary ──────────────────────────────────────────────────────
global.fetch = originalFetch;
global.Date = RealDate;
fs.rmSync(TEST_TMP, { recursive: true, force: true });

console.log(`\n── Results: ${passed} passed, ${failed} failed ──`);
if (failures.length > 0) {
  console.log("\nFailures:");
  for (const f of failures) {
    console.log(`  - ${f.name}: ${f.error}`);
  }
}
process.exit(failed > 0 ? 1 : 0);
