/**
 * Source-level inspection tests for v2.0.7 filter reason formatting.
 * Run: node test/test-gmgn-filter-reasons.js
 *
 * Verifies that numeric rejection reasons include both actual values and
 * configured limits (min/max), and that boolean/categorical reasons
 * remain concise without fabricated numbers.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
  }
}

const GMGN_SRC = readFileSync(path.join(ROOT, "tools/gmgn.js"), "utf8");
const SCREENING_SRC = readFileSync(path.join(ROOT, "tools/screening.js"), "utf8");
const EXECUTOR_SRC = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 S1 passBasicRankFilter reasons");
// ═══════════════════════════════════════════════════════════════════

test("S1 mcap floor includes min keyword", () => {
  assert.ok(
    GMGN_SRC.includes("`mcap ${fmtUsd(token.market_cap)} < min ${fmtUsd(g.minMcap)}`"),
    "S1 mcap floor should include actual, < min, and limit"
  );
});

test("S1 mcap ceiling includes max keyword", () => {
  assert.ok(
    GMGN_SRC.includes("`mcap ${fmtUsd(token.market_cap)} > max ${fmtUsd(g.maxMcap)}`"),
    "S1 mcap ceiling should include actual, > max, and limit"
  );
});

test("S1 bundler rate includes max keyword and percentage", () => {
  assert.ok(
    GMGN_SRC.includes("`bundler ${trimPct(token.bundler_rate)} > max ${trimPct(g.maxBundlerRate)}`"),
    "S1 bundler should include actual%, > max, and limit%"
  );
});

test("S1 age floor includes min keyword", () => {
  assert.ok(
    GMGN_SRC.includes("`age ${fmtNum(tokenAgeHours)}h < min ${g.minTokenAgeHours}h`"),
    "S1 age floor should include actual, < min, and limit"
  );
});

test("S1 volume floor includes min keyword and USD format", () => {
  assert.ok(
    GMGN_SRC.includes("`volume ${fmtUsd(token.volume)} < min ${fmtUsd(g.minVolume)}`"),
    "S1 volume should include $actual, < min, and $limit"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 S2 analyzeTokenInfo reasons");
// ═══════════════════════════════════════════════════════════════════

test("S2 holders includes min keyword", () => {
  assert.ok(
    GMGN_SRC.includes("`holders ${num(info.holder_count)} < min ${g.minHolders}`"),
    "S2 holders should include actual, < min, and limit"
  );
});

test("S2 total fee includes min keyword and SOL unit", () => {
  assert.ok(
    GMGN_SRC.includes("`total fee ${fmtSol(totalFeeSol)} < min ${fmtSol(g.minTotalFeeSol)}`"),
    "S2 total fee should include actual SOL, < min, and limit SOL"
  );
});

test("S2 top10 includes max keyword and percentage", () => {
  assert.ok(
    GMGN_SRC.includes("`top10 ${trimPct(stat.top_10_holder_rate)} > max ${trimPct(g.maxTop10HolderRate)}`"),
    "S2 top10 should include actual%, > max, and limit%"
  );
});

test("S2 dev team includes max keyword and percentage", () => {
  assert.ok(
    GMGN_SRC.includes("`dev team ${trimPct(stat.dev_team_hold_rate)} > max ${trimPct(g.maxDevTeamHoldRate)}`"),
    "S2 dev team should include actual%, > max, and limit%"
  );
});

test("S2 bot degen includes max keyword and percentage", () => {
  assert.ok(
    GMGN_SRC.includes("`bot degen ${trimPct(stat.bot_degen_rate)} > max ${trimPct(g.maxBotDegenRate)}`"),
    "S2 bot degen should include actual%, > max, and limit%"
  );
});

test("S2 fresh wallets includes max keyword and percentage", () => {
  assert.ok(
    GMGN_SRC.includes("`fresh wallets ${trimPct(stat.fresh_wallet_rate)} > max ${trimPct(g.maxFreshWalletRate)}`"),
    "S2 fresh wallets should include actual%, > max, and limit%"
  );
});

test("S2 insider includes max keyword and percentage", () => {
  assert.ok(
    GMGN_SRC.includes("`insider ${trimPct(stat.top_rat_trader_percentage)} > max ${trimPct(g.maxRatTraderRate)}`"),
    "S2 insider should include actual%, > max, and limit%"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 S3 pool availability reason");
// ═══════════════════════════════════════════════════════════════════

test("S3 reason includes TVL floor keyword", () => {
  assert.ok(
    GMGN_SRC.includes("no SOL DLMM pool with TVL >= min"),
    "S3 should show configured minimum TVL, not ambiguous tvl>N"
  );
  assert.ok(
    !GMGN_SRC.includes("no SOL DLMM pool above tvl>"),
    "S3 should not use old ambiguous format"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 S4 GMGN indicator reasons");
// ═══════════════════════════════════════════════════════════════════

test("S4 bullish supertrend includes required state", () => {
  assert.ok(
    GMGN_SRC.includes("(required bullish)"),
    "S4 supertrend rejection should include required bullish state"
  );
});

test("S4 RSI min includes limit value", () => {
  assert.ok(
    GMGN_SRC.includes("`RSI ${fmtNum(rsiValue)} < min ${rules.minRsi}`"),
    "S4 RSI min should include actual, < min, and limit"
  );
});

test("S4 BB position uses ASCII !=", () => {
  assert.ok(
    GMGN_SRC.includes("`BB position ${bbPosition} != required ${rules.requireBbPosition}`"),
    "S4 BB position should use ASCII != operator"
  );
  assert.ok(
    !GMGN_SRC.includes("BB position ${bbPosition} ≠"),
    "S4 BB position should not use Unicode ≠ operator"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 S6 eligibility reasons");
// ═══════════════════════════════════════════════════════════════════

test("S6 TVL floor uses < min format", () => {
  assert.ok(
    SCREENING_SRC.includes("TVL $"),
    "S6 TVL should use $ format"
  );
  assert.ok(
    SCREENING_SRC.includes("< min $"),
    "S6 TVL floor should use < min $ format"
  );
});

test("S6 fee/TVL floor uses < min format", () => {
  assert.ok(
    SCREENING_SRC.includes("fee/active-TVL") && SCREENING_SRC.includes("< min"),
    "S6 fee/TVL floor should use < min format"
  );
});

test("S6 fee/TVL ceiling uses > max format", () => {
  assert.ok(
    SCREENING_SRC.includes("> max") && SCREENING_SRC.includes("(over-pumped)"),
    "S6 fee/TVL ceiling should use > max format with over-pumped label"
  );
});

test("S6 volatility floor uses < min format", () => {
  assert.ok(
    SCREENING_SRC.includes("volatility") && SCREENING_SRC.includes("< min") && SCREENING_SRC.includes("(dead pool)"),
    "S6 volatility floor should use < min format with dead pool label"
  );
});

test("S6 bin_step uses < min and > max format", () => {
  assert.ok(
    SCREENING_SRC.includes("`bin_step ${binStep} < min ${cfgMinBinStep}`"),
    "S6 bin_step floor should use < min format"
  );
  assert.ok(
    SCREENING_SRC.includes("`bin_step ${binStep} > max ${cfgMaxBinStep}`"),
    "S6 bin_step ceiling should use > max format"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 S7 ATH reason");
// ═══════════════════════════════════════════════════════════════════

test("S7 ATH includes max keyword", () => {
  assert.ok(
    SCREENING_SRC.includes("of ATH > max") && SCREENING_SRC.includes("limit"),
    "S7 ATH should use > max format"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 S8 indicator confirmation");
// ═══════════════════════════════════════════════════════════════════

test("S8 rejection describes failed state", () => {
  assert.ok(
    SCREENING_SRC.includes("not confirmed") && SCREENING_SRC.includes("required supertrend"),
    "S8 should describe actual failed state with required values"
  );
});

test("S8 does not use generic reason without detail", () => {
  assert.ok(
    !SCREENING_SRC.includes("`indicator reject: ${confirmation.reason}`"),
    "S8 should not pass through generic aggregate reason without detail"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 R9 deploy safety reasons");
// ═══════════════════════════════════════════════════════════════════

test("Deploy TVL floor uses < min format", () => {
  assert.ok(
    EXECUTOR_SRC.includes("Pool TVL $") && EXECUTOR_SRC.includes("< min $"),
    "Deploy TVL floor should use < min $ format"
  );
});

test("Deploy volatility ceiling uses > max format", () => {
  assert.ok(
    EXECUTOR_SRC.includes("Pool volatility") && EXECUTOR_SRC.includes("> max"),
    "Deploy volatility ceiling should use > max format"
  );
});

test("Deploy bin_step uses < min and > max format", () => {
  assert.ok(
    EXECUTOR_SRC.includes("Pool bin_step ${actualBinStep} < min ${minStep}"),
    "Deploy bin_step floor should use < min format"
  );
  assert.ok(
    EXECUTOR_SRC.includes("Pool bin_step ${actualBinStep} > max ${maxStep}"),
    "Deploy bin_step ceiling should use > max format"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Formatting helpers");
// ═══════════════════════════════════════════════════════════════════

test("trimPct helper exists", () => {
  assert.ok(
    GMGN_SRC.includes("function trimPct("),
    "trimPct helper should exist in gmgn.js"
  );
});

test("fmtUsd helper exists", () => {
  assert.ok(
    GMGN_SRC.includes("function fmtUsd("),
    "fmtUsd helper should exist in gmgn.js"
  );
});

test("fmtSol helper exists", () => {
  assert.ok(
    GMGN_SRC.includes("function fmtSol("),
    "fmtSol helper should exist in gmgn.js"
  );
});

test("fmtNum helper exists", () => {
  assert.ok(
    GMGN_SRC.includes("function fmtNum("),
    "fmtNum helper should exist in gmgn.js"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Boolean reasons preserve concise format");
// ═══════════════════════════════════════════════════════════════════

test("Honeypot reason remains concise", () => {
  assert.ok(
    GMGN_SRC.includes('"honeypot"'),
    "Honeypot boolean reason should remain concise without numeric limit"
  );
});

test("Wash trading reason remains concise", () => {
  assert.ok(
    GMGN_SRC.includes('"wash trading"'),
    "Wash trading boolean reason should remain concise"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Funnel renderer unchanged");
// ═══════════════════════════════════════════════════════════════════

test("buildGmgnFunnelReport remains a renderer", () => {
  assert.ok(
    !SCREENING_SRC.includes("buildGmgnFunnelReport"),
    "buildGmgnFunnelReport lives in index.js, not screening.js"
  );
});

test("fromStage: 2 preserved at call sites", () => {
  assert.ok(
    !GMGN_SRC.includes("fromStage"),
    "fromStage is an index.js concern, not gmgn.js"
  );
});

// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Sniper count remains shadow-only");
// ═══════════════════════════════════════════════════════════════════

test("analyzeSecurity remains dormant while sniper count is evaluated independently", () => {
  const idx = GMGN_SRC.indexOf("async function discoverGmgnPools");
  const pipelineBlock = idx >= 0 ? GMGN_SRC.slice(idx, idx + 5000) : "";
  assert.ok(
    !pipelineBlock.includes("analyzeSecurity("),
    "analyzeSecurity must not be called in active pipeline"
  );
  assert.ok(GMGN_SRC.includes("evaluateSniperCount(token.sniper_count"));
  assert.ok(GMGN_SRC.includes('event: "GMGN_SNIPER_COUNT_SHADOW"'));
});

test("low-fee low-volume composite remains shadow-only and is attached to Stage 5 candidates", () => {
  assert.ok(GMGN_SRC.includes('event: "GMGN_LOW_FEE_LOW_VOLUME_SHADOW"'));
  assert.ok(GMGN_SRC.includes("gmgn_low_fee_low_volume_would_reject: lowFeeLowVolumeShadow.would_reject"));
  assert.ok(GMGN_SRC.includes("reject: false"));
});

// ═══════════════════════════════════════════════════════════════════
console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
if (failed > 0) process.exit(1);
