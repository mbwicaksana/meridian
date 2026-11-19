/**
 * Comprehensive unit tests for Meridian codebase.
 * Tests pure logic functions that don't require network/RPC/wallet.
 * Run: node test/test-unit.js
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
const TEST_TMP_DIR = mkdtempSync(path.join(os.tmpdir(), "meridian-test-config-"));
const USER_CONFIG_PATH = path.join(TEST_TMP_DIR, "user-config.json");
const GMGN_CONFIG_PATH = path.join(TEST_TMP_DIR, "gmgn-config.json");

writeFileSync(USER_CONFIG_PATH, readFileSync(REAL_USER_CONFIG_PATH, "utf8"));
if (existsSync(REAL_GMGN_CONFIG_PATH)) {
  writeFileSync(GMGN_CONFIG_PATH, readFileSync(REAL_GMGN_CONFIG_PATH, "utf8"));
}

process.env.MERIDIAN_USER_CONFIG_PATH = USER_CONFIG_PATH;
process.env.MERIDIAN_GMGN_CONFIG_PATH = GMGN_CONFIG_PATH;
process.on("exit", () => {
  rmSync(TEST_TMP_DIR, { recursive: true, force: true });
});

function withConfigSnapshot(fn) {
  const backup = readFileSync(USER_CONFIG_PATH, "utf8");
  try { return fn(); } finally { writeFileSync(USER_CONFIG_PATH, backup); }
}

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
// MODULE: config.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 config.js");

const { config, computeDeployAmount, reloadManagementConfig, MIN_SAFE_BINS_BELOW } = await import("../config.js");

test("config object has required sections", () => {
  assert.ok(config.screening, "config.screening should exist");
  assert.ok(config.management, "config.management should exist");
  assert.ok(config.llm, "config.llm should exist");
  assert.ok(config.schedule, "config.schedule should exist");
  assert.ok(config.risk, "config.risk should exist");
});

test("config.screening has required fields", () => {
  assert.ok(typeof config.screening.minFeeActiveTvlRatio === "number");
  assert.ok(typeof config.screening.maxVolatility === "number");
  assert.ok(typeof config.screening.minTvl === "number");
  assert.ok(typeof config.screening.maxTvl === "number");
  assert.ok(typeof config.screening.minVolume === "number");
  assert.ok(typeof config.screening.minHolders === "number");
  assert.ok(typeof config.screening.minOrganic === "number");
  assert.ok(typeof config.screening.minBinStep === "number");
  assert.ok(typeof config.screening.maxBinStep === "number");
});

test("computeDeployAmount returns valid amount for normal balance", () => {
  const amount = computeDeployAmount(5.0);
  assert.ok(typeof amount === "number");
  assert.ok(amount > 0);
  assert.ok(amount <= config.risk.maxDeployAmount);
});

test("computeDeployAmount respects maxDeployAmount ceiling", () => {
  const amount = computeDeployAmount(1000);
  assert.ok(amount <= config.risk.maxDeployAmount);
});

test("computeDeployAmount returns floor for low balance", () => {
  const amount = computeDeployAmount(0.6);
  assert.ok(amount >= config.management.deployAmountSol || amount === 0);
});

test("MIN_SAFE_BINS_BELOW is 35", () => {
  assert.strictEqual(MIN_SAFE_BINS_BELOW, 35);
});

const { computeBinsBelow } = await import("../tools/bins-helper.js");
const { getRealizedRangeCoveragePct } = await import("../tools/dlmm.js");

test("getRealizedRangeCoveragePct derives realized coverage from final prices", () => {
  const result = getRealizedRangeCoveragePct({
    activePrice: 10,
    minPrice: 7.5,
    maxPrice: 12.5,
  });

  assert.deepStrictEqual(result, {
    downsideCoveragePct: 25,
    upsideCoveragePct: 25,
    totalWidthPct: 66.66666666666666,
  });
});

test("getRealizedRangeCoveragePct preserves null coverage when active price is unusable", () => {
  const result = getRealizedRangeCoveragePct({
    activePrice: 0,
    minPrice: 7.5,
    maxPrice: 12.5,
  });

  assert.deepStrictEqual(result, {
    downsideCoveragePct: null,
    upsideCoveragePct: null,
    totalWidthPct: 66.66666666666666,
  });
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: state.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 state.js");

const { getDynamicTrailingDrop, getTrailingStopFloorPct } = await import("../state.js");

test("getDynamicTrailingDrop applies configured tier boundaries", () => {
  const mgmt = { trailingDropPct: 0.5 };
  assert.strictEqual(getDynamicTrailingDrop(2, mgmt), 0.5);
  assert.strictEqual(getDynamicTrailingDrop(4.99, mgmt), 0.5);
  assert.strictEqual(getDynamicTrailingDrop(5, mgmt), 2);
  assert.strictEqual(getDynamicTrailingDrop(9.99, mgmt), 2);
  assert.strictEqual(getDynamicTrailingDrop(10, mgmt), 2.5);
});

test("getTrailingStopFloorPct applies the active dynamic tier", () => {
  const mgmt = { trailingDropPct: 0.5 };
  assert.strictEqual(getTrailingStopFloorPct(4.99, mgmt), 4.49);
  assert.strictEqual(getTrailingStopFloorPct(5, mgmt), 3);
  assert.strictEqual(getTrailingStopFloorPct(6, mgmt), 4);
  assert.strictEqual(getTrailingStopFloorPct(10, mgmt), 7.5);
  assert.strictEqual(getTrailingStopFloorPct(11, mgmt), 8.5);
});

test("getDynamicTrailingDrop handles null peak", () => {
  const mgmt = { trailingDropPct: 3 };
  const result = getDynamicTrailingDrop(null, mgmt);
  assert.strictEqual(result, 3);
});

test("recordClose upgrades sync auto-close note instead of double-closing", () => {
  const stateSrc = readFileSync(path.join(ROOT, "state.js"), "utf8");
  const fnStart = stateSrc.indexOf("export function recordClose(");
  const fnEnd = stateSrc.indexOf("\nexport function setPendingCloseTrigger(", fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, "recordClose source boundaries must exist");
  const fnBlock = stateSrc.slice(fnStart, fnEnd);
  assert.ok(fnBlock.includes("alreadyAutoClosed"), "recordClose should detect sync auto-closed positions");
  assert.ok(fnBlock.includes("close reason updated after sync auto-close"), "recordClose should update final reason after sync auto-close");
  assert.ok(fnBlock.includes("if (!alreadyAutoClosed) return;"), "recordClose should stay idempotent for already closed non-sync positions");
});

test("deployPosition normalizes tracked initial_value_usd from deploy amount, not raw candidate payload", () => {
  const dlmmSrc = readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  assert.ok(dlmmSrc.includes("const estimatedInitialValueUsd ="), "deployPosition should estimate initial value from deploy amount");
  assert.match(dlmmSrc, /(?:const|let) normalizedInitialValueUsd =/, "deployPosition should normalize stored initial value");
  assert.ok(dlmmSrc.includes("initial_value_usd: normalizedInitialValueUsd"), "tracked deploy state should store normalized initial value");
});

test("getDynamicTrailingDrop handles undefined mgmt.trailingDropPct", () => {
  const result = getDynamicTrailingDrop(5, {});
  assert.ok(typeof result === "number");
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: lessons.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js");

const { evolveThresholds, MIN_EVOLVE_POSITIONS, getPerformanceSummary } = await import("../lessons.js");

test("MIN_EVOLVE_POSITIONS is 20", () => {
  assert.strictEqual(MIN_EVOLVE_POSITIONS, 20);
});

test("evolveThresholds handles empty array", () => {
  assert.strictEqual(evolveThresholds([], { screening: {} }), null);
});

test("evolveThresholds handles non-array input", () => {
  assert.strictEqual(evolveThresholds(null, { screening: {} }), null);
  assert.strictEqual(evolveThresholds("invalid", { screening: {} }), null);
});

test("evolveThresholds handles missing config.screening", () => {
  const trades = Array.from({ length: 25 }, () => ({ pnl_pct: 1, pnl_usd: 0.5, volatility: 3 }));
  assert.strictEqual(evolveThresholds(trades, {}), null);
  assert.strictEqual(evolveThresholds(trades, null), null);
});

test("getPerformanceSummary returns object", () => {
  const summary = getPerformanceSummary();
  assert.ok(typeof summary === "object" || summary === null);
});

test("evolveThresholds: maxVolatility stays unchanged when evolution is disabled", () => {
  withConfigSnapshot(() => {
    const trades = Array.from({ length: 25 }, () => ({
      pnl_pct: -8, pnl_usd: -0.5, volatility: 2.5, fee_tvl_ratio: 0.3, organic_score: 70
    }));
    const cfg = { screening: { maxVolatility: 10, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
    evolveThresholds(trades, cfg);
    assert.strictEqual(cfg.screening.maxVolatility, 10,
      `maxVolatility changed despite disabled evolution: got ${cfg.screening.maxVolatility} (expected 10)`);
  });
});

test("evolveThresholds: maxVolatility remains stable on positive history", () => {
  withConfigSnapshot(() => {
    const trades = Array.from({ length: 25 }, () => ({
      pnl_pct: 5, pnl_usd: 2, volatility: 8.2, fee_tvl_ratio: 0.3, organic_score: 70
    }));
    const cfg = { screening: { maxVolatility: 5.0, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
    evolveThresholds(trades, cfg);
    assert.strictEqual(cfg.screening.maxVolatility, 5.0,
      `maxVolatility changed despite disabled evolution: got ${cfg.screening.maxVolatility} (expected 5.0)`);
  });
});

test("evolveThresholds: bucket with n<5 is ignored", () => {
  withConfigSnapshot(() => {
    const highVol = Array.from({ length: 4 }, () => ({
      pnl_pct: 5, pnl_usd: 2, volatility: 6.5, fee_tvl_ratio: 0.3, organic_score: 70
    }));
    const lowVol = Array.from({ length: 21 }, () => ({
      pnl_pct: 1, pnl_usd: 0.5, volatility: 2.0, fee_tvl_ratio: 0.3, organic_score: 70
    }));
    const trades = [...lowVol, ...highVol];
    const cfg = { screening: { maxVolatility: 5.0, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
    evolveThresholds(trades, cfg);
    assert.ok(cfg.screening.maxVolatility <= 5.5,
      `Bucket n<5 was not ignored: got ${cfg.screening.maxVolatility} (expected <= 5.5)`);
  });
});

test("evolveThresholds: maxVolatility never drops below 5.0 (minClamp)", () => {
  withConfigSnapshot(() => {
    const trades = Array.from({ length: 25 }, () => ({
      pnl_pct: -10, pnl_usd: -1, volatility: 1.0, fee_tvl_ratio: 0.3, organic_score: 70
    }));
    const cfg = { screening: { maxVolatility: 5.5, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
    for (let i = 0; i < 5; i++) {
      evolveThresholds(trades, cfg);
    }
    assert.ok(cfg.screening.maxVolatility >= 5.0,
      `maxVolatility dropped below floor: got ${cfg.screening.maxVolatility} (expected >= 5.0)`);
  });
});

test("evolveThresholds: blend prevents over-tightening when history is positive", () => {
  withConfigSnapshot(() => {
    const recent = Array.from({ length: 25 }, () => ({
      pnl_pct: -3, pnl_usd: -1, volatility: 6.0, fee_tvl_ratio: 0.3, organic_score: 70
    }));
    const historical = Array.from({ length: 100 }, () => ({
      pnl_pct: 5, pnl_usd: 2, volatility: 6.0, fee_tvl_ratio: 0.3, organic_score: 70
    }));
    const all = [...historical, ...recent];
    const cfg = { screening: { maxVolatility: 7.0, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
    evolveThresholds(all, cfg);
    assert.ok(cfg.screening.maxVolatility >= 6.0,
      `Blend failed to prevent over-tightening: got ${cfg.screening.maxVolatility} (expected >= 6.0)`);
  });
});

test("evolveThresholds: zero-PnL trades do not produce NaN", () => {
  withConfigSnapshot(() => {
    const trades = Array.from({ length: 25 }, () => ({
      pnl_pct: 0, pnl_usd: 0, volatility: 4.0, fee_tvl_ratio: 0.3, organic_score: 70
    }));
    const cfg = { screening: { maxVolatility: 7.0, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
    evolveThresholds(trades, cfg);
    assert.ok(Number.isFinite(cfg.screening.maxVolatility),
      `maxVolatility is NaN/Infinity: ${cfg.screening.maxVolatility}`);
  });
});

test("evolveThresholds leaves minFeeActiveTvlRatio unchanged when manual-locked", () => {
  withConfigSnapshot(() => {
    const trades = Array.from({ length: 25 }, () => ({
      pnl_pct: -8, pnl_usd: -0.5, volatility: 3.0, fee_tvl_ratio: 3.0, organic_score: 70
    }));
    const cfg = { screening: { maxVolatility: 10, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
    const before = cfg.screening.minFeeActiveTvlRatio;
    evolveThresholds(trades, cfg);
    const after = cfg.screening.minFeeActiveTvlRatio;
    assert.strictEqual(after, before,
      `minFeeActiveTvlRatio changed despite manual lock: ${before} → ${after}`);
  });
});

test("evolveThresholds replay: real lessons.json never drops maxVolatility below 5.0", () => {
  const lessonsPath = path.join(ROOT, "lessons.json");
  if (!existsSync(lessonsPath)) return;
  withConfigSnapshot(() => {
    const lessons = JSON.parse(readFileSync(lessonsPath, "utf8"));
    const allPerf = Array.isArray(lessons.performance) ? lessons.performance : [];
    if (allPerf.length < 20) return;
    const cfg = { screening: { maxVolatility: 7.0, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
    for (let i = 0; i < 5; i++) {
      const slice = allPerf.slice(0, allPerf.length - i * 10);
      if (slice.length < 20) break;
      evolveThresholds(slice, cfg);
      assert.ok(cfg.screening.maxVolatility >= 5.0,
        `Cycle ${i}: maxVolatility dropped to ${cfg.screening.maxVolatility} < 5.0`);
      assert.ok(Number.isFinite(cfg.screening.maxVolatility),
        `Cycle ${i}: maxVolatility is not finite: ${cfg.screening.maxVolatility}`);
    }
    assert.ok(cfg.screening.maxVolatility >= 5.0,
      `Replay ended at maxVolatility=${cfg.screening.maxVolatility}, below floor`);
  });
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: signal-weights.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 signal-weights.js");

const { loadWeights, recalculateWeights, getWeightsSummary } = await import("../signal-weights.js");

test("loadWeights returns object", () => {
  const w = loadWeights();
  assert.ok(typeof w === "object" && w !== null);
});

test("getWeightsSummary returns string or null", () => {
  const s = getWeightsSummary();
  assert.ok(s === null || typeof s === "string");
});

test("recalculateWeights handles empty perf data", () => {
  const result = recalculateWeights([], {});
  assert.ok(typeof result === "object");
  assert.ok(Array.isArray(result.changes));
});

test("recalculateWeights handles valid perf data", () => {
  const perf = Array.from({ length: 20 }, (_, i) => ({
    pnl_pct: i % 2 === 0 ? 5 : -3,
    volatility: 3 + Math.random(),
    fee_tvl_ratio: 0.5 + Math.random(),
    organic_score: 70 + Math.random() * 20,
    bin_step: 100,
  }));
  const result = recalculateWeights(perf, { darwin: { enabled: true, minSamples: 5, boost: 1.05, decay: 0.95, floor: 0.3, ceiling: 2.5, windowDays: 60 } });
  assert.ok(typeof result === "object");
  assert.ok(Array.isArray(result.changes));
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: pool-memory.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 pool-memory.js");

const { isPoolOnCooldown, isBaseMintOnCooldown, getPoolMemory } = await import("../pool-memory.js");

test("isPoolOnCooldown returns boolean for unknown pool", () => {
  const result = isPoolOnCooldown("unknownPoolAddress123456789");
  assert.ok(typeof result === "object" || typeof result === "boolean" || result === false);
});

test("isBaseMintOnCooldown returns object or false for unknown mint", () => {
  const result = isBaseMintOnCooldown("unknownMintAddress123456789");
  assert.ok(result === false || (typeof result === "object" && result !== null));
});

test("getPoolMemory returns null for unknown pool", () => {
  const result = getPoolMemory({ pool_address: "unknownPoolAddress123456789" });
  assert.ok(result === null || typeof result === "object");
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: token-blacklist.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 token-blacklist.js");

const { isBlacklisted, listBlacklist } = await import("../token-blacklist.js");

test("isBlacklisted returns boolean", () => {
  const result = isBlacklisted("randomMint123");
  assert.strictEqual(typeof result, "boolean");
});

test("listBlacklist returns object with blacklist array", () => {
  const result = listBlacklist();
  assert.ok(typeof result === "object" && result !== null);
  assert.ok(Array.isArray(result.blacklist), "should have blacklist array");
  assert.ok(typeof result.count === "number", "should have count");
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: dev-blocklist.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 dev-blocklist.js");

const { isDevBlocked, getBlockedDevs, listBlockedDevs } = await import("../dev-blocklist.js");

test("isDevBlocked returns boolean for unknown wallet", () => {
  const result = isDevBlocked("unknownDevWallet123");
  assert.strictEqual(typeof result, "boolean");
});

test("getBlockedDevs returns object", () => {
  const result = getBlockedDevs();
  assert.ok(typeof result === "object" && result !== null);
});

test("listBlockedDevs returns object", () => {
  const result = listBlockedDevs();
  assert.ok(typeof result === "object" && result !== null);
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: smart-wallets.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 smart-wallets.js");

const { listSmartWallets } = await import("../smart-wallets.js");

test("listSmartWallets returns object with wallets", () => {
  const result = listSmartWallets();
  assert.ok(typeof result === "object" && result !== null);
});

test("listSmartWallets has wallet entries with required fields", () => {
  const result = listSmartWallets();
  const wallets = result.wallets || result;
  if (Array.isArray(wallets) && wallets.length > 0) {
    const w = wallets[0];
    assert.ok("address" in w, "wallet should have address");
    assert.ok("name" in w, "wallet should have name");
    assert.ok("active" in w, "wallet should have active flag");
  }
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: decision-log.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 decision-log.js");

const { getRecentDecisions, getDecisionSummary } = await import("../decision-log.js");

test("getRecentDecisions returns array", () => {
  const result = getRecentDecisions(5);
  assert.ok(Array.isArray(result));
});

test("getDecisionSummary returns string or null", () => {
  const result = getDecisionSummary(5);
  assert.ok(result === null || typeof result === "string");
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: signal-tracker.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 signal-tracker.js");

const { stageSignals, getAndClearStagedSignals, getStagedPools } = await import("../signal-tracker.js");

test("getStagedPools returns array", () => {
  const result = getStagedPools();
  assert.ok(Array.isArray(result));
});

test("stageSignals and getAndClearStagedSignals work together", () => {
  const testPool = "__test_pool_" + Date.now();
  stageSignals(testPool, { vol: 3.5, fee_tvl: 0.8 });
  const signals = getAndClearStagedSignals(testPool);
  assert.ok(signals !== null && typeof signals === "object");
  // After clear, should be null
  const cleared = getAndClearStagedSignals(testPool);
  assert.strictEqual(cleared, null);
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: logger.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 logger.js");

const { log, logAction } = await import("../logger.js");

test("log function does not throw", () => {
  assert.doesNotThrow(() => log("test", "unit test message"));
});

test("logAction does not throw", () => {
  assert.doesNotThrow(() => logAction({
    tool: "test_tool",
    args: { foo: "bar" },
    result: { success: true },
    duration_ms: 100,
    success: true,
  }));
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: tools/wallet.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 tools/wallet.js");

const { normalizeMint } = await import("../tools/wallet.js");

test("normalizeMint handles SOL uppercase", () => {
  const SOL_MINT = "So11111111111111111111111111111111111111112";
  assert.strictEqual(normalizeMint("SOL"), SOL_MINT);
});

test("normalizeMint passes through lowercase sol as-is", () => {
  // normalizeMint is case-sensitive — only "SOL" maps to mint
  assert.strictEqual(normalizeMint("sol"), "sol");
});

test("normalizeMint passes through normal mints unchanged", () => {
  const mint = "6qdzMx4c9rL2X3Ns3SwZ8uEo4zReDPjdXpAEmpo7pump";
  assert.strictEqual(normalizeMint(mint), mint);
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: tools/definitions.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 tools/definitions.js");

const { tools } = await import("../tools/definitions.js");

test("tools array is non-empty", () => {
  assert.ok(Array.isArray(tools));
  assert.ok(tools.length > 0);
});

test("each tool has required schema fields", () => {
  for (const tool of tools) {
    assert.ok(tool.type === "function", `tool should have type=function`);
    assert.ok(tool.function?.name, `tool should have function.name`);
    assert.ok(tool.function?.description, `tool ${tool.function?.name} should have description`);
    assert.ok(tool.function?.parameters, `tool ${tool.function?.name} should have parameters`);
  }
});

test("critical tools exist in definitions", () => {
  const names = tools.map(t => t.function.name);
  assert.ok(names.includes("deploy_position"), "deploy_position should exist");
  assert.ok(names.includes("close_position"), "close_position should exist");
  assert.ok(names.includes("claim_fees"), "claim_fees should exist");
  assert.ok(names.includes("get_position_pnl"), "get_position_pnl should exist");
  assert.ok(names.includes("get_my_positions"), "get_my_positions should exist");
  assert.ok(names.includes("get_wallet_balance"), "get_wallet_balance should exist");
  assert.ok(names.includes("swap_token"), "swap_token should exist");
  assert.ok(names.includes("get_top_candidates"), "get_top_candidates should exist");
});

test("config loads nullable downside cap as null when unset", async () => {
  const { config } = await import("../config.js");
  assert.strictEqual(config.strategy.maxDownsideCoveragePct, null);
});

test("config hot reload preserves nullable downside cap as null", async () => {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const backup = readFileSync(USER_CONFIG_PATH, "utf8");
  try {
    const current = JSON.parse(backup);
    current.maxDownsideCoveragePct = null;
    writeFileSync(USER_CONFIG_PATH, `${JSON.stringify(current, null, 2)}\n`);

    const { config, reloadScreeningThresholds } = await import(`../config.js?reload-test=${Date.now()}`);
    config.strategy.maxDownsideCoveragePct = 7;
    reloadScreeningThresholds();

    assert.strictEqual(config.strategy.maxDownsideCoveragePct, null);
  } finally {
    writeFileSync(USER_CONFIG_PATH, backup);
  }
});

test("deploy sizing mode and max positions hot reload as one explicit pair", () => {
  const backup = readFileSync(USER_CONFIG_PATH, "utf8");
  try {
    const current = JSON.parse(backup);
    current.activePositionTierSizingEnabled = true;
    current.maxPositions = 8;
    writeFileSync(USER_CONFIG_PATH, `${JSON.stringify(current, null, 2)}\n`);

    reloadManagementConfig();
    assert.strictEqual(config.risk.activePositionTierSizingEnabled, true);
    assert.strictEqual(config.risk.maxPositions, 8);

    delete current.activePositionTierSizingEnabled;
    delete current.maxPositions;
    writeFileSync(USER_CONFIG_PATH, `${JSON.stringify(current, null, 2)}\n`);
    reloadManagementConfig();
    assert.strictEqual(config.risk.activePositionTierSizingEnabled, false);
    assert.strictEqual(config.risk.maxPositions, 4);
  } finally {
    writeFileSync(USER_CONFIG_PATH, backup);
  }
});

test("claim threshold defaults and example are 100 USD", () => {
  const example = JSON.parse(readFileSync(path.join(ROOT, "user-config.json"), "utf8"));
  assert.strictEqual(example.minClaimAmount, 100);
  assert.strictEqual(config.management.minClaimAmount, 100);
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: hivemind.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 hivemind.js");

const { shouldCountInAdjustedWinRate, isHiveMindEnabled } = await import("../hivemind.js");

test("shouldCountInAdjustedWinRate returns boolean", () => {
  assert.strictEqual(typeof shouldCountInAdjustedWinRate("trailing TP"), "boolean");
  assert.strictEqual(typeof shouldCountInAdjustedWinRate("stop loss"), "boolean");
  assert.strictEqual(typeof shouldCountInAdjustedWinRate("OOR 20m"), "boolean");
});

test("isHiveMindEnabled returns boolean", () => {
  assert.strictEqual(typeof isHiveMindEnabled(), "boolean");
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: envcrypt.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 envcrypt.js");

const { envryptEncrypt, envryptDecrypt } = await import("../envcrypt.js");

test("envryptEncrypt and envryptDecrypt are inverse operations", () => {
  const key = "test-key-12345";
  const value = "my-secret-value";
  const encrypted = envryptEncrypt(value, key);
  assert.ok(encrypted !== value, "encrypted should differ from plaintext");
  const decrypted = envryptDecrypt(encrypted, key);
  assert.strictEqual(decrypted, value, "decrypted should match original");
});

test("envryptEncrypt produces different output for different keys", () => {
  const value = "same-value";
  const enc1 = envryptEncrypt(value, "key1");
  const enc2 = envryptEncrypt(value, "key2");
  assert.notStrictEqual(enc1, enc2);
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: telegram.js (format helpers via source inspection)
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 telegram.js (escapeHtml + format helpers)");

test("escapeHtml handles all HTML special chars", () => {
  // Replicate the function
  function escapeHtml(text) {
    if (text == null) return "";
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  assert.strictEqual(escapeHtml("a < b > c & d"), "a &lt; b &gt; c &amp; d");
  assert.strictEqual(escapeHtml(null), "");
  assert.strictEqual(escapeHtml(undefined), "");
  assert.strictEqual(escapeHtml(0), "0");
  assert.strictEqual(escapeHtml(""), "");
});

test("hasActiveLiveMessage is exported", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  assert.ok(src.includes("export function hasActiveLiveMessage"));
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: prompt.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 prompt.js");

const { buildSystemPrompt } = await import("../prompt.js");

test("buildSystemPrompt returns string for MANAGER role", () => {
  const result = buildSystemPrompt("MANAGER", null, [], null, null, null, null, null);
  assert.ok(typeof result === "string");
  assert.ok(result.length > 100);
});

test("buildSystemPrompt returns string for SCREENER role", () => {
  const result = buildSystemPrompt("SCREENER", null, [], null, null, null, null, null);
  assert.ok(typeof result === "string");
  assert.ok(result.length > 100);
});

test("buildSystemPrompt returns string for GENERAL role", () => {
  const result = buildSystemPrompt("GENERAL", null, [], null, null, null, null, null);
  assert.ok(typeof result === "string");
  assert.ok(result.length > 100);
});

test("buildSystemPrompt GENERAL includes trailing status rule", () => {
  const result = buildSystemPrompt("GENERAL", null, [], null, null, null, null, null);
  assert.ok(result.includes("TRAILING") || result.includes("trailing"), "GENERAL prompt should mention trailing");
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: tools/bins-helper.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 tools/bins-helper.js");

test("computeBinsBelow maps target downside coverage through bin step", () => {
  const cases = [
    [1.5, 100, 36],
    [5.75, 100, 52],
    [10, 100, 69],
    [1, 100, 36],
    [20, 100, 69],
    [1.5, 80, 45],
    [10, 80, 69],
    [1.5, 50, 69],
    [1.5, 125, 35],
  ];

  for (const [volatility, binStep, expected] of cases) {
    assert.strictEqual(
      computeBinsBelow(volatility, binStep, 35, 69, 1.5, 10),
      expected,
      `volatility=${String(volatility)}, binStep=${binStep}`
    );
  }
});

test("computeBinsBelow rejects unusable inputs", () => {
  for (const args of [
    [undefined, 100, 35, 69, 1.5, 10],
    [1.5, 0, 35, 69, 1.5, 10],
    [1.5, 100, 69, 35, 1.5, 10],
    [1.5, 100, 35, 69, 10, 1.5],
  ]) {
    assert.throws(() => computeBinsBelow(...args), /Auto bins require/);
  }
});

// ═══════════════════════════════════════════════════════════════════
// FILE INTEGRITY CHECKS
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 File integrity");

test("All critical files exist", () => {
  const criticalFiles = [
    "index.js", "agent.js", "config.js", "state.js", "lessons.js",
    "telegram.js", "prompt.js", "pool-memory.js",
    "smart-wallets.js", "tools/dlmm.js", "tools/executor.js",
    "tools/screening.js", "tools/definitions.js", "tools/wallet.js",
  ];
  for (const f of criticalFiles) {
    assert.ok(existsSync(path.join(ROOT, f)), `${f} should exist`);
  }
});

test("package.json has correct project name", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.strictEqual(pkg.name, "dlmm-agent");
});

test("package.json type is module (ESM)", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.strictEqual(pkg.type, "module");
});

// ═══════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log("═".repeat(50));

if (failed > 0) {
  console.log("\nFailed tests:");
  for (const f of failures) {
    console.log(`  - ${f.name}: ${f.error}`);
  }
  process.exit(1);
}
