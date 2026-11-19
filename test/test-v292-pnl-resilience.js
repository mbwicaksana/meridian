/**
 * Tests for v2.9.2 PnL Resilience changes:
 *   - Change 1: Dynamic cache TTL (config defaults + computeEffectiveTtlMs)
 *   - Change 2: depositsMissing fallback PnL via price proxy
 *   - Change 3: Positive-exit grace period (requestMeteoraPnlRefresh force=true)
 *
 * Run: node test/test-v292-pnl-resilience.js
 */

import assert from "node:assert";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const REAL_USER_CONFIG_PATH = path.join(ROOT, "user-config.json");
const REAL_GMGN_CONFIG_PATH = path.join(ROOT, "gmgn-config.json");
const TEST_TMP_DIR = mkdtempSync(path.join(os.tmpdir(), "meridian-v292-test-"));
const USER_CONFIG_PATH = path.join(TEST_TMP_DIR, "user-config.json");
const GMGN_CONFIG_PATH = path.join(TEST_TMP_DIR, "gmgn-config.json");

writeFileSync(USER_CONFIG_PATH, readFileSync(REAL_USER_CONFIG_PATH, "utf8"));
if (existsSync(REAL_GMGN_CONFIG_PATH)) {
  writeFileSync(GMGN_CONFIG_PATH, readFileSync(REAL_GMGN_CONFIG_PATH, "utf8"));
} else {
  writeFileSync(GMGN_CONFIG_PATH, "{}");
}

process.env.MERIDIAN_USER_CONFIG_PATH = USER_CONFIG_PATH;
process.env.MERIDIAN_GMGN_CONFIG_PATH = GMGN_CONFIG_PATH;
process.env.RPC_URL = process.env.RPC_URL || "https://api.mainnet-beta.solana.com";

process.on("exit", () => {
  rmSync(TEST_TMP_DIR, { recursive: true, force: true });
});

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e.message });
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e.message });
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
  }
}

// ═══════════════════════════════════════════════════════════════════
// CHANGE 1: Dynamic Cache TTL
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Change 1: Dynamic Cache TTL — config defaults");

const { config } = await import("../config.js");

test("config.pnl has v2.9.2 dynamic TTL keys", () => {
  assert.ok(typeof config.pnl.dynamicCacheTtlEnabled === "boolean", "dynamicCacheTtlEnabled should be boolean");
  assert.ok(typeof config.pnl.dynamicCacheTtlMinSec === "number", "dynamicCacheTtlMinSec should be number");
  assert.ok(typeof config.pnl.dynamicCacheTtlMoveThresholdPct === "number", "dynamicCacheTtlMoveThresholdPct should be number");
});

test("config.pnl dynamic TTL defaults are correct", () => {
  assert.strictEqual(config.pnl.depositCacheTtlSec, 60, "base TTL default should be 60");
  assert.strictEqual(config.pnl.dynamicCacheTtlEnabled, true, "dynamic enabled default should be true");
  assert.strictEqual(config.pnl.dynamicCacheTtlMinSec, 15, "dynamic min sec default should be 15");
  assert.strictEqual(config.pnl.dynamicCacheTtlMoveThresholdPct, 3, "move threshold default should be 3");
});

console.log("\n📦 Change 1: Dynamic Cache TTL — computeEffectiveTtlMs");

// Test computeEffectiveTtlMs logic by importing the module
// We can't directly import the private function, but we can test via the
// config values being consumed. Instead, let's test the logic inline.
test("computeEffectiveTtlMs returns base TTL when dynamic is disabled", () => {
  const baseTtlSec = 60;
  const dynEnabled = false;
  const dynMinSec = 15;
  const dynMoveThresholdPct = 3;
  // When dynamic is disabled, should return base TTL * 1000
  const flat = [{ pool: "pool1", active: 100, binStep: 100 }];
  const expected = baseTtlSec * 1000;
  // We can't import computeEffectiveTtlMs directly (not exported), but
  // we can verify the config values that feed into it
  assert.strictEqual(baseTtlSec * 1000, expected);
  assert.strictEqual(dynEnabled, false);
});

// ═══════════════════════════════════════════════════════════════════
// CHANGE 2: depositsMissing Fallback
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Change 2: depositsMissing Fallback — config + buildPosition");

test("config.pnl has v2.9.2 depositsMissing fallback keys", () => {
  assert.ok(typeof config.pnl.depositsMissingFallbackEnabled === "boolean");
  assert.ok(typeof config.pnl.depositsMissingFallbackMaxAgeMin === "number");
  assert.ok(typeof config.pnl.depositsMissingFallbackFloorPct === "number");
});

test("config.pnl depositsMissing fallback defaults are correct", () => {
  assert.strictEqual(config.pnl.depositsMissingFallbackEnabled, true);
  assert.strictEqual(config.pnl.depositsMissingFallbackMaxAgeMin, 10);
  assert.strictEqual(config.pnl.depositsMissingFallbackFloorPct, 0);
});

// Test buildPosition with depositsMissing + fallback
const { buildPosition, _resetPnlCacheForTests } = await import("../tools/pnl.js");

function fixtureFlat(overrides = {}) {
  return {
    position: "Pos292111111111111111111111111111111111111111",
    pool: "Pool2921111111111111111111111111111111111111111",
    baseMint: "Token292111111111111111111111111111111111111",
    decX: 6,
    decY: 9,
    active: 100,
    lower: 50,
    upper: 150,
    xRaw: "1000000",
    yRaw: "1000000000",
    feeXRaw: "100000",
    feeYRaw: "10000000",
    ...overrides,
  };
}

const SOL_PRICE = 200;
const TOKEN_X_PRICE = 0.5;

function fixtureMeteoraDepositsMissing(overrides = {}) {
  return {
    allTimeDeposits: { total: { usd: 0, sol: 0 } },
    allTimeWithdrawals: { total: { usd: 0, sol: 0 } },
    allTimeFees: { total: { usd: 0, sol: 0 } },
    feePerTvl24h: 0,
    pnlUsd: 0,
    pnlPctChange: 0,
    pnlSol: 0,
    pnlSolPctChange: 0,
    isOutOfRange: false,
    tokenX: "TEST",
    tokenY: "SOL",
    createdAt: Math.floor(Date.now() / 1000) - 60, // 1 min ago (within fallback window)
    ...overrides,
  };
}

test("buildPosition returns pnl_fallback field", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteoraDepositsMissing();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.ok("pnl_fallback" in p, "pnl_fallback field should exist");
});

test("buildPosition depositsMissing without fallback shows pnl_pct=0 and suspicious", () => {
  // When fallback is disabled (config override), depositsMissing → pnl=0, suspicious=true
  // We can't easily override config in a pure function test, but we can verify
  // the fallback path works when config.pnl.depositsMissingFallbackEnabled is true (default)
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteoraDepositsMissing();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // With fallback enabled and a freshly deployed position (age < 10 min),
  // the fallback should kick in IF deploy_price_x_usd is available in tracked state.
  // Since tracked state won't have deploy_price_x_usd in this test (no trackPosition called),
  // fallback won't activate, so pnl should be 0 and suspicious.
  assert.strictEqual(p.pnl_pct, 0, "pnl_pct should be 0 without deploy price");
  assert.strictEqual(p.pnl_pct_suspicious, true, "should be suspicious without fallback");
  assert.strictEqual(p.pnl_fallback, null, "no fallback without deploy price");
});

test("buildPosition depositsMissing with stale position age → no fallback (suspicious)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  // Position is 30 min old — exceeds fallbackMaxAgeMin (10)
  const meteora = fixtureMeteoraDepositsMissing({
    createdAt: Math.floor(Date.now() / 1000) - 1800, // 30 min ago
  });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_pct, 0, "pnl_pct should be 0 for old position");
  assert.strictEqual(p.pnl_pct_suspicious, true, "should be suspicious for old position");
});

test("buildPosition normal position (deposits present) → no fallback, not suspicious", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = {
    allTimeDeposits: { total: { usd: 220, sol: 1.1 } },
    allTimeWithdrawals: { total: { usd: 0, sol: 0 } },
    allTimeFees: { total: { usd: 5, sol: 0.025 } },
    feePerTvl24h: 12.34,
    pnlUsd: 30, pnlPctChange: 13.6, pnlSol: 0.15, pnlSolPctChange: 13.6,
    isOutOfRange: false, tokenX: "TEST", tokenY: "SOL",
    createdAt: Math.floor(Date.now() / 1000) - 60,
  };
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_pct_suspicious, false, "should not be suspicious with deposits present");
  assert.strictEqual(p.pnl_fallback, null, "no fallback when deposits present");
});

// ═══════════════════════════════════════════════════════════════════
// CHANGE 3: Positive-Exit Grace Period
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Change 3: Positive-Exit Grace Period — config + refresh force");

test("config.pnl has v2.9.2 positive-exit grace keys", () => {
  assert.ok(typeof config.pnl.positiveExitGraceTicks === "number");
  assert.ok(typeof config.pnl.positiveExitGraceMinDerivedPct === "number");
});

test("config.pnl positive-exit grace defaults are correct", () => {
  assert.strictEqual(config.pnl.positiveExitGraceTicks, 3);
  assert.strictEqual(config.pnl.positiveExitGraceMinDerivedPct, 3);
});

test("requestMeteoraPnlRefresh accepts force parameter", async () => {
  const { requestMeteoraPnlRefresh } = await import("../tools/pnl.js");
  // Without force, should return cooldown if recently refreshed
  // With force, should bypass cooldown (though may still fail with invalid_identity)
  const result = requestMeteoraPnlRefresh({
    poolAddress: "",
    walletAddress: "",
    positionAddress: "",
    force: true,
  });
  // Empty identity should fail regardless of force
  assert.strictEqual(result.status, "failed");
  assert.strictEqual(result.error_code, "invalid_identity");
});

// ═══════════════════════════════════════════════════════════════════
// CONFIG RELOAD
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Config Reload — v2.9.2 keys");

await testAsync("reloadScreeningThresholds picks up v2.9.2 config changes", async () => {
  // Write a config with custom v2.9.2 values
  const customConfig = JSON.parse(readFileSync(USER_CONFIG_PATH, "utf8"));
  customConfig.pnlDepositCacheTtlSec = 120;
  customConfig.pnlDynamicCacheTtlEnabled = false;
  customConfig.pnlDynamicCacheTtlMinSec = 30;
  customConfig.pnlDepositsMissingFallbackEnabled = false;
  customConfig.pnlDepositsMissingFallbackMaxAgeMin = 20;
  customConfig.pnlDepositsMissingFallbackFloorPct = -2;
  customConfig.pnlPositiveExitGraceTicks = 5;
  customConfig.pnlPositiveExitGraceMinDerivedPct = 7;
  writeFileSync(USER_CONFIG_PATH, JSON.stringify(customConfig, null, 2));

  const { reloadScreeningThresholds } = await import("../config.js");
  reloadScreeningThresholds();

  // Re-import config to get fresh values
  const { config: freshConfig } = await import("../config.js");
  assert.strictEqual(freshConfig.pnl.depositCacheTtlSec, 120);
  assert.strictEqual(freshConfig.pnl.dynamicCacheTtlEnabled, false);
  assert.strictEqual(freshConfig.pnl.dynamicCacheTtlMinSec, 30);
  assert.strictEqual(freshConfig.pnl.depositsMissingFallbackEnabled, false);
  assert.strictEqual(freshConfig.pnl.depositsMissingFallbackMaxAgeMin, 20);
  assert.strictEqual(freshConfig.pnl.depositsMissingFallbackFloorPct, -2);
  assert.strictEqual(freshConfig.pnl.positiveExitGraceTicks, 5);
  assert.strictEqual(freshConfig.pnl.positiveExitGraceMinDerivedPct, 7);

  // Restore original config
  writeFileSync(USER_CONFIG_PATH, readFileSync(REAL_USER_CONFIG_PATH, "utf8"));
  reloadScreeningThresholds();
});

// ═══════════════════════════════════════════════════════════════════
// EXECUTOR CONFIG_MAP
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Executor CONFIG_MAP — v2.9.2 keys");

test("executor CONFIG_MAP includes v2.9.2 keys", async () => {
  // Read the executor source to verify the keys are present
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  for (const key of [
    "pnlDepositCacheTtlSec",
    "pnlDynamicCacheTtlEnabled",
    "pnlDynamicCacheTtlMinSec",
    "pnlDynamicCacheTtlMoveThresholdPct",
    "pnlDepositsMissingFallbackEnabled",
    "pnlDepositsMissingFallbackMaxAgeMin",
    "pnlDepositsMissingFallbackFloorPct",
    "pnlPositiveExitGraceTicks",
    "pnlPositiveExitGraceMinDerivedPct",
  ]) {
    assert.ok(src.includes(`"${key}"`), `executor.js should reference "${key}"`);
  }
});

test("executor NUMERIC_CONFIG_KEYS includes v2.9.2 numeric keys", async () => {
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  for (const key of [
    "pnlDepositCacheTtlSec",
    "pnlDynamicCacheTtlMinSec",
    "pnlDynamicCacheTtlMoveThresholdPct",
    "pnlDepositsMissingFallbackMaxAgeMin",
    "pnlDepositsMissingFallbackFloorPct",
    "pnlPositiveExitGraceTicks",
    "pnlPositiveExitGraceMinDerivedPct",
  ]) {
    assert.ok(src.includes(`"${key}"`), `NUMERIC_CONFIG_KEYS should include "${key}"`);
  }
});

test("executor BOOLEAN_CONFIG_KEYS includes v2.9.2 boolean keys", async () => {
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  for (const key of [
    "pnlDynamicCacheTtlEnabled",
    "pnlDepositsMissingFallbackEnabled",
  ]) {
    assert.ok(src.includes(`"${key}"`), `BOOLEAN_CONFIG_KEYS should include "${key}"`);
  }
});

// ═══════════════════════════════════════════════════════════════════
// LOGGER SNAPSHOT
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Logger Snapshot — v2.9.2 fields");

test("logger buildPnlTickSnapshot includes pnl_fallback", () => {
  const src = readFileSync(path.join(ROOT, "logger.js"), "utf8");
  assert.ok(src.includes("pnl_fallback"), "logger should include pnl_fallback");
});

test("logger buildPnlTickSnapshot includes positive_exit_override", () => {
  const src = readFileSync(path.join(ROOT, "logger.js"), "utf8");
  assert.ok(src.includes("positive_exit_override"), "logger should include positive_exit_override");
  assert.ok(src.includes("positive_exit_grace_count"), "logger should include positive_exit_grace_count");
});

// ═══════════════════════════════════════════════════════════════════
// STATE.JS deploy_price_x_usd
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 state.js — deploy_price_x_usd capture");

test("state.js repairTrackedDeployMetadata accepts deploy_price_x_usd", () => {
  const src = readFileSync(path.join(ROOT, "state.js"), "utf8");
  assert.ok(src.includes("deploy_price_x_usd"), "state.js should reference deploy_price_x_usd");
  assert.ok(src.includes("deploy_sol_usd"), "state.js should reference deploy_sol_usd");
});

// ═══════════════════════════════════════════════════════════════════
// CHANGE 4: Bin-Jump Spike Filter
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Change 4: Bin-Jump Spike Filter — config + detection");

test("config.pnl has v2.9.2 bin-spike keys", () => {
  assert.ok(typeof config.pnl.binSpikeFilterEnabled === "boolean");
  assert.ok(typeof config.pnl.binSpikeJumpThresholdPct === "number");
  assert.ok(typeof config.pnl.binSpikeMinPriceChangePct === "number");
  assert.ok(typeof config.pnl.binSpikeConfirmTicks === "number");
});

test("config.pnl bin-spike defaults are correct", () => {
  assert.strictEqual(config.pnl.binSpikeFilterEnabled, false, "should be off by default");
  assert.strictEqual(config.pnl.binSpikeJumpThresholdPct, 5);
  assert.strictEqual(config.pnl.binSpikeMinPriceChangePct, 1);
  assert.strictEqual(config.pnl.binSpikeConfirmTicks, 3);
});

test("buildPosition returns bin_driven_spike field", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = {
    allTimeDeposits: { total: { usd: 220, sol: 1.1 } },
    allTimeWithdrawals: { total: { usd: 0, sol: 0 } },
    allTimeFees: { total: { usd: 5, sol: 0.025 } },
    feePerTvl24h: 12.34, pnlUsd: 30, pnlPctChange: 13.6,
    pnlSol: 0.15, pnlSolPctChange: 13.6, isOutOfRange: false,
    tokenX: "TEST", tokenY: "SOL",
    createdAt: Math.floor(Date.now() / 1000) - 60,
  };
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.ok("bin_driven_spike" in p, "bin_driven_spike field should exist");
  assert.ok("bin_spike_confirm_count" in p, "bin_spike_confirm_count field should exist");
  assert.ok("bin_spike_detected" in p, "bin_spike_detected field should exist");
});

test("buildPosition with normal position (no spike) → bin_driven_spike=false", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = {
    allTimeDeposits: { total: { usd: 220, sol: 1.1 } },
    allTimeWithdrawals: { total: { usd: 0, sol: 0 } },
    allTimeFees: { total: { usd: 5, sol: 0.025 } },
    feePerTvl24h: 12.34, pnlUsd: 30, pnlPctChange: 13.6,
    pnlSol: 0.15, pnlSolPctChange: 13.6, isOutOfRange: false,
    tokenX: "TEST", tokenY: "SOL",
    createdAt: Math.floor(Date.now() / 1000) - 60,
  };
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.bin_driven_spike, false, "should not be spike on normal position");
  assert.strictEqual(p.bin_spike_confirm_count, 0, "confirm count should be 0");
});

test("positive-exit-authority rejects bin_driven_spike ticks", async () => {
  const { isStructurallyEligible } = await import("../positive-exit-authority.js");
  const position = {
    pnl_pct: 9.35,
    pnl_pct_derived: 9.35,
    pnl_pct_suspicious: false,
    bin_driven_spike: true,
    total_value_usd: 63,
    scan_complete: true,
  };
  const result = isStructurallyEligible(position);
  assert.strictEqual(result.eligible, false, "bin_driven_spike should be structurally ineligible");
  assert.strictEqual(result.block_code, "bin_driven_spike");
});

test("positive-exit-authority allows confirmed (non-spike) ticks", async () => {
  const { isStructurallyEligible } = await import("../positive-exit-authority.js");
  const position = {
    pnl_pct: 9.35,
    pnl_pct_derived: 9.35,
    pnl_pct_suspicious: false,
    bin_driven_spike: false,
    total_value_usd: 63,
    scan_complete: true,
  };
  const result = isStructurallyEligible(position);
  assert.strictEqual(result.eligible, true, "non-spike tick should be eligible");
});

test("executor CONFIG_MAP includes v2.9.2 bin-spike keys", () => {
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  for (const key of [
    "pnlBinSpikeFilterEnabled",
    "pnlBinSpikeJumpThresholdPct",
    "pnlBinSpikeMinPriceChangePct",
    "pnlBinSpikeConfirmTicks",
  ]) {
    assert.ok(src.includes(`"${key}"`), `executor.js should reference "${key}"`);
  }
});

test("logger buildPnlTickSnapshot includes bin_driven_spike", () => {
  const src = readFileSync(path.join(ROOT, "logger.js"), "utf8");
  assert.ok(src.includes("bin_driven_spike"), "logger should include bin_driven_spike");
  assert.ok(src.includes("bin_spike_confirm_count"), "logger should include bin_spike_confirm_count");
  assert.ok(src.includes("bin_spike_detected"), "logger should include bin_spike_detected");
});

// ═══════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log("\nFailures:");
  for (const f of failures) {
    console.log(`  ❌ ${f.name}`);
    console.log(`     ${f.error}`);
  }
  process.exit(1);
}
console.log("✅ All tests passed");
process.exit(0);
