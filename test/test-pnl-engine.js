/**
 * Tests for the RPC-Native PnL Engine, screening-scales, and GMGN feeSource.
 *
 * Pure-logic tests only — no network, no RPC. We exercise:
 *   - tools/pnl.js buildPosition() shape, math, and pnl_pct_suspicious flag
 *   - screening-scales.js timeframe normalization & scaling
 *   - config.pnl section presence + defaults
 *   - config.gmgn.feeSource defaults
 *
 * Run: node test/test-pnl-engine.js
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
const TEST_TMP_DIR = mkdtempSync(path.join(os.tmpdir(), "meridian-pnl-test-"));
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
// Provide a dummy RPC_URL so config.pnl.rpcUrl resolves without env setup.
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
// MODULE: screening-scales.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 screening-scales.js");

const {
  TIMEFRAME_SCREENING_SCALES,
  normalizeTimeframe,
  getScreeningDefaultsForTimeframe,
  scaleScreeningToTimeframe,
} = await import("../screening-scales.js");

test("TIMEFRAME_SCREENING_SCALES has all supported timeframes", () => {
  for (const tf of ["5m", "30m", "1h", "2h", "4h", "12h", "24h"]) {
    assert.ok(TIMEFRAME_SCREENING_SCALES[tf], `missing scale for ${tf}`);
    assert.ok(typeof TIMEFRAME_SCREENING_SCALES[tf].minFeeActiveTvlRatio === "number");
    assert.ok(typeof TIMEFRAME_SCREENING_SCALES[tf].minVolume === "number");
  }
});

test("normalizeTimeframe accepts valid timeframes", () => {
  assert.strictEqual(normalizeTimeframe("5m"), "5m");
  assert.strictEqual(normalizeTimeframe("24h"), "24h");
  assert.strictEqual(normalizeTimeframe("1H"), "1h"); // case-insensitive
  assert.strictEqual(normalizeTimeframe(" 4h "), "4h"); // trim
});

test("normalizeTimeframe falls back to default for invalid input", () => {
  assert.strictEqual(normalizeTimeframe(null), "5m");
  assert.strictEqual(normalizeTimeframe(undefined), "5m");
  assert.strictEqual(normalizeTimeframe(""), "5m");
  assert.strictEqual(normalizeTimeframe("invalid"), "5m");
  assert.strictEqual(normalizeTimeframe("15m"), "5m"); // not in supported set
});

test("getScreeningDefaultsForTimeframe returns full defaults", () => {
  const defaults = getScreeningDefaultsForTimeframe("1h");
  assert.strictEqual(defaults.timeframe, "1h");
  assert.strictEqual(defaults.minFeeActiveTvlRatio, 0.2);
  assert.strictEqual(defaults.minVolume, 10_000);
});

test("scaleScreeningToTimeframe returns scaled fields", () => {
  const scaled5m = scaleScreeningToTimeframe("5m");
  const scaled24h = scaleScreeningToTimeframe("24h");
  assert.ok(scaled5m.minFeeActiveTvlRatio < scaled24h.minFeeActiveTvlRatio);
  assert.strictEqual(scaled5m.minFeeActiveTvlRatio, 0.02);
  assert.strictEqual(scaled24h.minFeeActiveTvlRatio, 2.0);
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: config.js (pnl + gmgn.feeSource sections)
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 config.js — pnl + gmgn.feeSource");

const { config } = await import("../config.js");

test("config.pnl section exists with all fields", () => {
  assert.ok(config.pnl, "config.pnl should exist");
  assert.ok(typeof config.pnl.rpcUrl === "string", "rpcUrl should be a string");
  assert.ok(config.pnl.rpcUrl.length > 0, "rpcUrl should not be empty");
  assert.ok(typeof config.pnl.source === "string");
  assert.ok(typeof config.pnl.pollIntervalSec === "number");
  assert.ok(typeof config.pnl.depositCacheTtlSec === "number");
  assert.ok(typeof config.pnl.tpRequiresConfirmedPeak === "boolean");
  assert.ok(typeof config.pnl.tpSpikeGuardEnabled === "boolean");
  assert.ok(typeof config.pnl.maxPnlJumpPerTickPct === "number");
  assert.ok(typeof config.pnl.tpBlockOnSuspicious === "boolean");
});

test("config.pnl defaults are sensible", () => {
  assert.strictEqual(config.pnl.pollIntervalSec, 3, "default poll interval should be 3s");
  assert.strictEqual(config.pnl.depositCacheTtlSec, 60);
  assert.strictEqual(config.pnl.source, "rpc");
  assert.strictEqual(config.pnl.tpRequiresConfirmedPeak, true);
  assert.strictEqual(config.pnl.tpSpikeGuardEnabled, true);
  assert.strictEqual(config.pnl.maxPnlJumpPerTickPct, 2);
  assert.strictEqual(config.pnl.tpBlockOnSuspicious, true);
});

test("config.pnl.rpcUrl falls back to RPC_URL env", () => {
  // Test setup sets RPC_URL; ensure it propagates
  assert.ok(
    config.pnl.rpcUrl === process.env.RPC_URL || config.pnl.rpcUrl === process.env.PNL_RPC_URL,
    `expected rpcUrl to match RPC_URL or PNL_RPC_URL, got ${config.pnl.rpcUrl}`,
  );
});

test("config.gmgn.feeSource defaults to gmgn", () => {
  assert.ok(["gmgn", "jupiter"].includes(config.gmgn.feeSource));
  // With default user-config (no override) feeSource should be "gmgn"
  assert.strictEqual(config.gmgn.feeSource, "gmgn");
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: tools/pnl.js — buildPosition pure-function tests
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 tools/pnl.js — buildPosition");

const { buildPosition, _resetPnlCacheForTests } = await import("../tools/pnl.js");

// Helper to construct a flat-position fixture (matches computePositions internal shape)
function fixtureFlat(overrides = {}) {
  return {
    position: "Pos11111111111111111111111111111111111111111",
    pool: "Pool111111111111111111111111111111111111111",
    baseMint: "Token1111111111111111111111111111111111111",
    decX: 6,
    decY: 9,
    active: 100,
    lower: 50,
    upper: 150,
    xRaw: "1000000",       // 1 token X (6 decimals)
    yRaw: "1000000000",    // 1 SOL (9 decimals)
    feeXRaw: "100000",     // 0.1 token X
    feeYRaw: "10000000",   // 0.01 SOL
    ...overrides,
  };
}

const SOL_PRICE = 200; // $200/SOL for math
const TOKEN_X_PRICE = 0.5; // $0.50 per token X

function fixtureMeteora(overrides = {}) {
  return {
    allTimeDeposits: { total: { usd: 220, sol: 1.1 } },
    allTimeWithdrawals: { total: { usd: 0, sol: 0 } },
    allTimeFees: { total: { usd: 5, sol: 0.025 } },
    feePerTvl24h: 12.34,
    pnlUsd: 30,
    pnlPctChange: 13.6,
    pnlSol: 0.15,
    pnlSolPctChange: 13.6,
    isOutOfRange: false,
    tokenX: "TEST",
    tokenY: "SOL",
    createdAt: Math.floor(Date.now() / 1000) - 600, // 10 min ago
    ...overrides,
  };
}

test("buildPosition produces correct shape with all required fields", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  for (const key of [
    "position", "pool", "pair", "base_mint", "lower_bin", "upper_bin", "active_bin",
    "in_range", "unclaimed_fees_usd", "total_value_usd", "collected_fees_usd",
    "pnl_usd", "pnl_pct", "pnl_pct_derived", "pnl_pct_suspicious",
    "fee_per_tvl_24h", "age_minutes", "minutes_out_of_range",
    "reported_pnl_pct_raw", "derived_pnl_pct_raw", "pnl_inputs_raw",
  ]) {
    assert.ok(key in p, `missing field: ${key}`);
  }
});

test("buildPosition exposes raw forensic inputs for replay/debug", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(typeof p.pnl_inputs_raw, "object");
  assert.strictEqual(p.pnl_inputs_raw.price_x_usd, TOKEN_X_PRICE);
  assert.strictEqual(p.pnl_inputs_raw.sol_usd, SOL_PRICE);
  assert.ok("balances_usd" in p.pnl_inputs_raw);
  assert.ok("claimable_usd" in p.pnl_inputs_raw);
  assert.ok("deposits_usd" in p.pnl_inputs_raw);
  assert.ok("claimed_usd" in p.pnl_inputs_raw);
});

test("buildPosition computes balances + fees in USD correctly", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // 1 token X * $0.5 + 1 SOL * $200 = $200.5
  assert.ok(Math.abs(p.total_value_usd - 200.5) < 0.01, `total_value_usd: ${p.total_value_usd}`);
  // 0.1 token X * $0.5 + 0.01 SOL * $200 = $0.05 + $2.00 = $2.05
  assert.ok(Math.abs(p.unclaimed_fees_usd - 2.05) < 0.01, `unclaimed_fees_usd: ${p.unclaimed_fees_usd}`);
});

test("buildPosition computes pnl_pct from cost basis", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // pnl = 200.5 (balances) + 0 (withdrawals) + 2.05 (claimable) + 5 (claimed) - 220 (deposits) = -12.45
  // pct = -12.45 / 220 * 100 = -5.66%
  assert.ok(Math.abs(p.pnl_pct - (-5.66)) < 0.1, `pnl_pct: ${p.pnl_pct}`);
});

test("buildPosition flags suspicious when SOL price is missing (Jupiter outage)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, null, meteora, false);
  assert.strictEqual(p.pnl_pct_suspicious, true, "should be suspicious when solUsd=null");
});

test("buildPosition flags suspicious when token X price is missing while position holds X", () => {
  const flat = fixtureFlat(); // has xRaw > 0
  const prices = {}; // no priceX
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_pct_suspicious, true, "should be suspicious when priceX=0 but position holds X");
});

test("buildPosition does NOT flag suspicious when position has no token X", () => {
  const flat = fixtureFlat({ xRaw: "0", feeXRaw: "0" });
  const prices = {}; // no priceX
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_pct_suspicious, false, "no token X = priceX missing is harmless");
});

test("buildPosition flags suspicious when deposits are missing (cost basis = 0)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_pct_suspicious, true, "should be suspicious when deposits=0");
});

test("buildPosition flags suspicious when meteora is null (no deposit history)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const p = buildPosition(flat, prices, SOL_PRICE, null, false);
  assert.strictEqual(p.pnl_pct_suspicious, true, "should be suspicious when meteora=null");
});

  test("buildPosition computes in_range from active vs lower/upper bins", () => {
  const inRange = buildPosition(fixtureFlat({ active: 100 }), { [fixtureFlat().baseMint]: TOKEN_X_PRICE }, SOL_PRICE, fixtureMeteora(), false);
  const oor = buildPosition(fixtureFlat({ active: 200 }), { [fixtureFlat().baseMint]: TOKEN_X_PRICE }, SOL_PRICE, fixtureMeteora(), false);
  assert.strictEqual(inRange.in_range, true);
  assert.strictEqual(oor.in_range, false);
});

test("buildPosition reports correct values in solMode", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, true);
  // In solMode, total_value_usd field carries SOL value
  // balances_sol = balances_usd / sol_usd = 200.5 / 200 = 1.0025
  assert.ok(Math.abs(p.total_value_usd - 1.0025) < 0.001, `solMode total_value_usd: ${p.total_value_usd}`);
  // total_value_true_usd always carries USD value
  assert.ok(Math.abs(p.total_value_true_usd - 200.5) < 0.01);
});

test("buildPosition rounds numeric fields to 4 decimals (USD)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // Should have at most 4 decimal places
  for (const field of ["total_value_usd", "unclaimed_fees_usd", "pnl_usd"]) {
    const decimals = (String(p[field]).split(".")[1] || "").length;
    assert.ok(decimals <= 4, `${field} has ${decimals} decimals: ${p[field]}`);
  }
});

test("buildPosition pnl_pct_diff is a logged diagnostic, not used to gate suspicious", () => {
  // Construct a case with large diff but valid prices + deposits → NOT suspicious.
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ pnlPctChange: 999 }); // wildly off vs derived
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.ok(p.pnl_pct_diff > 100, `expected large diff, got ${p.pnl_pct_diff}`);
  assert.strictEqual(p.pnl_pct_suspicious, false, "diff alone should NOT trigger suspicious in RPC path");
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: tools/pnl.js — exported surface
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 tools/pnl.js — exports");

test("tools/pnl.js exports the expected public surface", async () => {
  const mod = await import("../tools/pnl.js");
  assert.ok(typeof mod.computePositions === "function");
  assert.ok(typeof mod.fetchDlmmPnlForPool === "function");
  assert.ok(typeof mod.buildPosition === "function");
  assert.ok(typeof mod.getPnlConnection === "function");
  assert.ok(typeof mod.resetPnlConnection === "function");
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: GMGN feeSource gate behavior (logic-level, no real GMGN call)
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 GMGN feeSource gate");

// Simulate the inline coalesce logic from index.js getLoneCandidateSkipReason
function pickGlobalFeesSol(feeSource, pool, tokenInfo) {
  const gmgnFee = Number(pool.gmgn_total_fee_sol);
  const jupFee = Number(tokenInfo.global_fees_sol);
  return feeSource === "gmgn" && Number.isFinite(gmgnFee) && gmgnFee > 0
    ? gmgnFee
    : (Number.isFinite(jupFee) ? jupFee : gmgnFee);
}

test("feeSource=gmgn prefers GMGN total_fee when present", () => {
  const v = pickGlobalFeesSol("gmgn", { gmgn_total_fee_sol: 50 }, { global_fees_sol: 30 });
  assert.strictEqual(v, 50);
});

test("feeSource=gmgn falls back to Jupiter when GMGN value is absent", () => {
  const v = pickGlobalFeesSol("gmgn", { gmgn_total_fee_sol: null }, { global_fees_sol: 30 });
  assert.strictEqual(v, 30);
});

test("feeSource=gmgn falls back to Jupiter when GMGN value is zero", () => {
  const v = pickGlobalFeesSol("gmgn", { gmgn_total_fee_sol: 0 }, { global_fees_sol: 30 });
  assert.strictEqual(v, 30);
});

test("feeSource=jupiter always uses Jupiter regardless of GMGN", () => {
  const v = pickGlobalFeesSol("jupiter", { gmgn_total_fee_sol: 999 }, { global_fees_sol: 30 });
  assert.strictEqual(v, 30);
});

test("feeSource gate produces 0 (safe-reject) when both sources are missing", () => {
  // Number(null) → 0 in both lanes. 0 < minTokenFeesSol triggers the safe-reject
  // branch in the caller, so missing data correctly fails the gate.
  const v = pickGlobalFeesSol("gmgn", { gmgn_total_fee_sol: null }, { global_fees_sol: null });
  assert.strictEqual(v, 0, `expected 0 (safe-reject) when no source has data, got ${v}`);
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: config.js — hot-reload for pnl + gmgnFeeSource
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 config.js — hot-reload");

import { writeFileSync as writeFileSyncForReload, readFileSync as readFileSyncForReload } from "node:fs";

function withConfigSnapshot(fn) {
  const backup = readFileSyncForReload(USER_CONFIG_PATH, "utf8");
  try {
    return fn();
  } finally {
    writeFileSyncForReload(USER_CONFIG_PATH, backup);
  }
}

await (async function testHotReload() {
  // We need a fresh module bind per test because reloadScreeningThresholds()
  // mutates the in-memory config singleton.
  const { config: cfg, reloadScreeningThresholds } = await import(
    `../config.js?reload-test-${Date.now()}`
  );

  await testAsync("reloadScreeningThresholds picks up config.pnl.pollIntervalSec changes", async () => {
    await withConfigSnapshot(async () => {
      const current = JSON.parse(readFileSyncForReload(USER_CONFIG_PATH, "utf8"));
      current.pnlPollIntervalSec = 12;
      writeFileSyncForReload(USER_CONFIG_PATH, JSON.stringify(current, null, 2));

      reloadScreeningThresholds();
      assert.strictEqual(cfg.pnl.pollIntervalSec, 12, `expected 12, got ${cfg.pnl.pollIntervalSec}`);
    });
  });

test("buildPosition can shape non-authoritative fallback data without range-state mutation", () => {
    const source = readFileSync(new URL("../tools/pnl.js", import.meta.url), "utf8");
    assert.ok(source.includes("mutateRangeState = true"));
    assert.ok(source.includes("if (mutateRangeState)"));
    assert.ok(source.includes("meteoraResult.provenanceByPosition[f.position], !fallbackUsed"));
  });

  test("RPC empty scan is reconciled without treating omission as closure", () => {
    const source = readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
    assert.ok(source.includes("await syncDefinitivePositionScan(completeResult)"));
    assert.ok(source.includes("verifyMissing: async (position, tracked)"));
    assert.ok(source.includes('scan_error: "Exact position reconciliation pending"'));
  });

  await testAsync("reloadScreeningThresholds picks up config.pnl.source changes", async () => {
    await withConfigSnapshot(async () => {
      const current = JSON.parse(readFileSyncForReload(USER_CONFIG_PATH, "utf8"));
      current.pnlSource = "meteora";
      writeFileSyncForReload(USER_CONFIG_PATH, JSON.stringify(current, null, 2));

      reloadScreeningThresholds();
      assert.strictEqual(cfg.pnl.source, "meteora");
    });
  });

  await testAsync("reloadScreeningThresholds picks up config.pnl.depositCacheTtlSec changes", async () => {
    await withConfigSnapshot(async () => {
      const current = JSON.parse(readFileSyncForReload(USER_CONFIG_PATH, "utf8"));
      current.pnlDepositCacheTtlSec = 600;
      writeFileSyncForReload(USER_CONFIG_PATH, JSON.stringify(current, null, 2));

      reloadScreeningThresholds();
      assert.strictEqual(cfg.pnl.depositCacheTtlSec, 600);
    });
  });

  await testAsync("reloadScreeningThresholds keeps RPC URL environment-owned", async () => {
    await withConfigSnapshot(async () => {
      const current = JSON.parse(readFileSyncForReload(USER_CONFIG_PATH, "utf8"));
      current.pnlRpcUrl = "https://custom-rpc.example.com";
      writeFileSyncForReload(USER_CONFIG_PATH, JSON.stringify(current, null, 2));

      reloadScreeningThresholds();
      assert.strictEqual(cfg.pnl.rpcUrl, process.env.PNL_RPC_URL || process.env.RPC_URL);
    });
  });

  await testAsync("reloadScreeningThresholds picks up config.gmgn.feeSource changes", async () => {
    await withConfigSnapshot(async () => {
      const current = JSON.parse(readFileSyncForReload(USER_CONFIG_PATH, "utf8"));
      current.gmgnFeeSource = "jupiter";
      writeFileSyncForReload(USER_CONFIG_PATH, JSON.stringify(current, null, 2));

      reloadScreeningThresholds();
      assert.strictEqual(cfg.gmgn.feeSource, "jupiter");
    });
  });

  await testAsync("reloadScreeningThresholds leaves config.pnl untouched when no override present", async () => {
    await withConfigSnapshot(async () => {
      const current = JSON.parse(readFileSyncForReload(USER_CONFIG_PATH, "utf8"));
      delete current.pnlPollIntervalSec;
      delete current.pnlSource;
      writeFileSyncForReload(USER_CONFIG_PATH, JSON.stringify(current, null, 2));

      // Set a sentinel value first so we can detect whether reload preserved it
      cfg.pnl.pollIntervalSec = 99;
      cfg.pnl.source = "rpc";
      reloadScreeningThresholds();
      assert.strictEqual(cfg.pnl.pollIntervalSec, 99, "should preserve when no override");
      assert.strictEqual(cfg.pnl.source, "rpc", "should preserve when no override");
    });
  });
})();

// ═══════════════════════════════════════════════════════════════════
// MODULE: dlmm.js — legacy-path enhanced suspicious logic
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 dlmm.js — legacy-path suspicious logic");

import { readFileSync as readSourceForPattern } from "node:fs";

const dlmmSrc = readSourceForPattern(path.join(ROOT, "tools/dlmm.js"), "utf8");

test("legacy path computes legacyDepositsUsd from binData allTimeDeposits", () => {
  assert.ok(
    dlmmSrc.includes("legacyDepositsUsd") &&
    dlmmSrc.includes("binData?.allTimeDeposits?.total?.usd"),
    "should derive legacyDepositsUsd from binData.allTimeDeposits.total.usd",
  );
});

test("legacy path treats deposits=0 as depositsMissing", () => {
  // The check is: depositsMissing = !!binData && legacyDepositsUsd <= 0
  assert.ok(
    /depositsMissing\s*=\s*!!binData\s*&&\s*legacyDepositsUsd\s*<=\s*0/.test(dlmmSrc),
    "should set depositsMissing when binData exists and legacyDepositsUsd <= 0",
  );
});

test("legacy path combines depositsMissing OR diffSuspicious into pnl_pct_suspicious", () => {
  assert.ok(
    /pnlPctSuspicious\s*=\s*depositsMissing\s*\|\|\s*diffSuspicious/.test(dlmmSrc),
    "pnlPctSuspicious should be (depositsMissing || diffSuspicious)",
  );
});

test("legacy path keeps diff-based check as additive guard", () => {
  assert.ok(
    /diffSuspicious\s*=\s*pnlPctDiff\s*!=\s*null\s*&&\s*pnlPctDiff\s*>\s*\(config\.management\.pnlSanityMaxDiffPct/.test(dlmmSrc),
    "should compute diffSuspicious from pnlPctDiff vs pnlSanityMaxDiffPct",
  );
});

test("legacy path solMode picks SOL deposit field", () => {
  // Verify solMode picks .sol path while non-solMode picks .usd path
  assert.ok(
    /config\.management\.solMode[\s\S]{0,200}allTimeDeposits\?\.total\?\.sol/.test(dlmmSrc),
    "solMode should read allTimeDeposits.total.sol",
  );
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: dlmm.js — RPC PnL path wiring (source-pattern)
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 dlmm.js — RPC path wiring");

test("dlmm.js imports computePositions from ./pnl.js", () => {
  assert.ok(
    /import\s*\{[^}]*\bcomputePositions\b[^}]*\}\s*from\s*["']\.\/pnl\.js["']/.test(dlmmSrc),
    "should import computePositions from ./pnl.js",
  );
});

test("getMyPositions short-circuits to RPC path when config.pnl.source === 'rpc'", () => {
  // Verify the RPC short-circuit appears BEFORE the LPAgent relay USAGE site
  // inside getMyPositions (skip the function definitions at top of file).
  const rpcIdx = dlmmSrc.indexOf('config.pnl?.source === "rpc"');
  // Find the LPAgent relay CALL after the RPC short-circuit (i.e. the one
  // inside getMyPositions, not the function declaration earlier in the file).
  const relayCallIdx = dlmmSrc.indexOf("if (shouldUseLpAgentRelay())", rpcIdx);
  assert.ok(rpcIdx > 0, "should have config.pnl.source === 'rpc' short-circuit");
  assert.ok(relayCallIdx > rpcIdx, "RPC short-circuit must come BEFORE the LPAgent relay call site (preferred path)");
});

test("getPositionPnl also short-circuits to RPC path when source === 'rpc'", () => {
  // Find the second occurrence (one in getMyPositions, one in getPositionPnl)
  const firstIdx = dlmmSrc.indexOf('config.pnl?.source === "rpc"');
  const secondIdx = dlmmSrc.indexOf('config.pnl?.source === "rpc"', firstIdx + 1);
  assert.ok(secondIdx > firstIdx, "should have RPC short-circuit in both getMyPositions and getPositionPnl");
});

test("RPC path falls back to legacy on error (no throw)", () => {
  const getMyPositionsBody = dlmmSrc.slice(
    dlmmSrc.indexOf("export async function getMyPositions"),
    dlmmSrc.indexOf("// ─── Close Position", dlmmSrc.indexOf("export async function getMyPositions")),
  );
  // The RPC branch catches compute failures and continues into the legacy path.
  assert.ok(
    /computePositions\(walletAddress\)[\s\S]*catch \(error\)[\s\S]*falling back to legacy path/.test(getMyPositionsBody),
    "RPC path should log a warning and fall back when computePositions fails",
  );
});

test("RPC path augments positions with buildTrailingStatus", () => {
  // After RPC fetch, dlmm.js should call buildTrailingStatus(p.position, p.pnl_pct)
  // so downstream callers see the same shape as legacy path
  assert.ok(
    /Object\.assign\(p, buildTrailingStatus\(p\.position, p\.pnl_pct\)\)/.test(dlmmSrc),
    "RPC positions should be augmented with buildTrailingStatus",
  );
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: index.js — PnL poller interval wiring
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 index.js — PnL poller wiring");

const indexSrc = readSourceForPattern(path.join(ROOT, "index.js"), "utf8");

test("index.js reads pnlPollIntervalSec from config.pnl with default 3", () => {
  assert.ok(
    /Math\.max\(1,\s*Number\(config\.pnl\?\.pollIntervalSec\s*\?\?\s*3\)\)/.test(indexSrc),
    "should read config.pnl.pollIntervalSec with fallback to 3",
  );
});

test("index.js poller interval clamps to >= 1 second (no zero/negative)", () => {
  // The Math.max(1, ...) guard prevents user from setting pollIntervalSec=0
  // which would cause a runaway setInterval.
  assert.ok(
    /Math\.max\(1,/.test(indexSrc),
    "should clamp pollIntervalSec to minimum 1 second",
  );
});

test("index.js setInterval uses pnlPollIntervalMs (not hardcoded)", () => {
  // Old code: }, 19_999);    New code: }, pnlPollIntervalMs);
  assert.ok(
    !/}, 19_999\)/.test(indexSrc),
    "should NOT have hardcoded 19_999 ms interval anymore",
  );
  assert.ok(
    /}, pnlPollIntervalMs\)/.test(indexSrc),
    "should use pnlPollIntervalMs variable",
  );
});

test("index.js logs the actual poller interval at startup", () => {
  assert.ok(
    /PnL poller interval:.*pollIntervalSec/.test(indexSrc),
    "should log the configured poll interval at cron startup",
  );
});

test("index.js GMGN feeSource gate prefers GMGN over Jupiter when feeSource='gmgn'", () => {
  // The implementation should pick gmgnFee when feeSource === "gmgn" AND gmgnFee is finite + > 0
  assert.ok(
    /feeSource\s*===\s*"gmgn"\s*&&\s*Number\.isFinite\(gmgnFee\)\s*&&\s*gmgnFee\s*>\s*0/.test(indexSrc),
    "GMGN preferred when feeSource='gmgn' AND value is valid",
  );
});

test("index.js GMGN gate falls back to Jupiter when feeSource='jupiter'", () => {
  // Verify the ternary `config.gmgn?.feeSource === "jupiter" ? "jupiter" : "gmgn"`
  assert.ok(
    /config\.gmgn\?\.feeSource\s*===\s*"jupiter"\s*\?\s*"jupiter"\s*:\s*"gmgn"/.test(indexSrc),
    "feeSource defaults to 'gmgn' unless explicitly 'jupiter'",
  );
});

// ═══════════════════════════════════════════════════════════════════
// MODULE: tools/pnl.js — connection management
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 tools/pnl.js — connection management");

const pnlConnMod = await import("../tools/pnl.js");
const resetPnlConnectionFn = pnlConnMod.resetPnlConnection;
const getPnlConnectionFn = pnlConnMod.getPnlConnection;
const resetPnlCacheFn = pnlConnMod._resetPnlCacheForTests;

test("getPnlConnection returns the same instance on repeated calls (singleton)", () => {
  resetPnlConnectionFn();
  const c1 = getPnlConnectionFn();
  const c2 = getPnlConnectionFn();
  assert.strictEqual(c1, c2, "getPnlConnection should be a singleton");
});

test("resetPnlConnection clears the cached connection so a new one is built", () => {
  const c1 = getPnlConnectionFn();
  resetPnlConnectionFn();
  const c2 = getPnlConnectionFn();
  assert.notStrictEqual(c1, c2, "after reset, a new Connection instance should be created");
});

test("getPnlConnection throws when no RPC URL is configured", async () => {
  resetPnlConnectionFn();
  // Snapshot env + config to restore after
  const originalRpcUrl = process.env.RPC_URL;
  const originalPnlRpcUrl = process.env.PNL_RPC_URL;
  const { config: liveConfig } = await import(`../config.js?reset-rpc=${Date.now()}`);
  const originalConfigRpcUrl = liveConfig.pnl.rpcUrl;
  try {
    delete process.env.RPC_URL;
    delete process.env.PNL_RPC_URL;
    liveConfig.pnl.rpcUrl = null;
    assert.throws(
      () => getPnlConnectionFn(),
      /no RPC URL configured/i,
      "should throw a clear error when no RPC URL is set",
    );
  } finally {
    if (originalRpcUrl !== undefined) process.env.RPC_URL = originalRpcUrl;
    if (originalPnlRpcUrl !== undefined) process.env.PNL_RPC_URL = originalPnlRpcUrl;
    liveConfig.pnl.rpcUrl = originalConfigRpcUrl;
    resetPnlConnectionFn();
  }
});

test("_resetPnlCacheForTests is idempotent and does not throw", () => {
  resetPnlCacheFn();
  resetPnlCacheFn(); // call twice
  // No assertion needed — just verify no throw
  assert.ok(true);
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
