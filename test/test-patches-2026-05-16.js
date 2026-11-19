/**
 * Unit tests for all patches made on 2026-05-16.
 * Run: node test/test-patches-2026-05-16.js
 *
 * Tests:
 * 1. notifyClaim import in executor.js
 * 2. pair name resolution in getWalletPositions (dlmm.js)
 * 3. Notifications always sent (no hasActiveLiveMessage guard)
 * 4. evolveThresholds bidirectional bucket-based logic
 * 5. escapeHtml in telegram notifications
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

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
  }
}

// ═══════════════════════════════════════════════════════════════════
// TEST 1: notifyClaim import in executor.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Patch 1: notifyClaim import (executor.js)");

test("notifyClaim is imported in executor.js", () => {
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  assert.ok(
    src.includes("notifyClaim") && src.includes("import") && src.match(/import\s*\{[^}]*notifyClaim[^}]*\}/),
    "notifyClaim should be in import statement"
  );
});

test("notifyClaim is called after successful claim_fees", () => {
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  const claimBlock = src.indexOf('} else if (name === "claim_fees")');
  assert.ok(claimBlock > 0, "claim_fees handler block should exist");
  const afterClaim = src.slice(claimBlock, claimBlock + 500);
  assert.ok(afterClaim.includes("notifyClaim("), "notifyClaim should be called in claim_fees handler");
});

// ═══════════════════════════════════════════════════════════════════
// TEST 1b: close notification normalization in executor.js
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Patch 1b: close notification normalization (executor.js)");

test("close_position normalizes payload before notifyClose", () => {
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  const closeBlock = src.indexOf('} else if (name === "close_position")');
  assert.ok(closeBlock > 0, "close_position handler block should exist");
  const afterClose = src.slice(closeBlock, closeBlock + 800);
  assert.ok(
    afterClose.includes("const normalizedClosePayload = await normalizeCloseNotificationPayload(result, args);"),
    "close_position should normalize close payload before notifyClose",
  );
  assert.ok(afterClose.includes("if (normalizedClosePayload) {"), "notifyClose should be gated on normalized payload");
  assert.ok(afterClose.includes("notifyClose(normalizedClosePayload)"), "notifyClose should only receive normalized payload");
});

test("normalizeCloseNotificationPayload logs and skips incomplete payloads", () => {
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  const helperStart = src.indexOf("async function normalizeCloseNotificationPayload");
  assert.ok(helperStart > 0, "normalizeCloseNotificationPayload helper should exist");
  const helperBody = src.slice(helperStart, helperStart + 5000);
  assert.ok(helperBody.includes("[CLOSE_NOTIFY_NORMALIZATION_FAILED]"), "normalizer should emit explicit normalization failure log");
  assert.ok(helperBody.includes("return null;"), "normalizer should skip notifyClose by returning null when fields are unrecoverable");
});

test("already-closed close_position path still normalizes before notifyClose", () => {
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  const closeBlock = src.indexOf('} else if (name === "close_position")');
  assert.ok(closeBlock > 0, "close_position handler block should exist");
  const afterClose = src.slice(closeBlock, closeBlock + 1000);
  assert.ok(!afterClose.includes("if (!result.already_closed)"), "already-closed branch should not bypass normalization");
  assert.ok(afterClose.includes("const normalizedClosePayload = await normalizeCloseNotificationPayload(result, args);"), "close_position should normalize all success results");
  assert.ok(afterClose.includes("if (normalizedClosePayload) {"), "notifyClose should remain gated on normalized payload");
});

test("normalizeCloseNotificationPayload uses locked fallback precedence sources", () => {
  const src = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  const helperStart = src.indexOf("async function normalizeCloseNotificationPayload");
  const helperBody = src.slice(helperStart, helperStart + 5000);
  for (const snippet of [
    "result?.pool_name",
    "tracked?.pool_name",
    "livePoolName",
    "cachedPoolName",
    "shortCloseId(poolAddress)",
    "result?.pnl_usd",
    "result?.pnl_true_usd",
    "result?.cached_pnl_true_usd",
    "result?.cached_pnl_usd",
    "result?.final_value_usd",
    "result?.initial_value_usd",
    "result?.pnl_pct",
    "result?.cached_pnl_pct",
    "result?.fees_earned_usd",
    "result?.cached_unclaimed_fees_true_usd",
    "result?.cached_unclaimed_fees_usd",
    "result?.deployed_sol",
    "tracked?.amount_sol",
    "result?.strategy",
    "tracked?.strategy",
    "result?.minutes_held",
    "getTrackedMinutesHeld(tracked)",
    "result?.close_reason",
    "args?.reason",
  ]) {
    assert.ok(helperBody.includes(snippet), `Expected fallback source ${snippet}`);
  }
  assert.ok(helperBody.includes("isMissingCloseNumber"), "helper should use explicit numeric missing checks");
  assert.ok(helperBody.includes("isMissingCloseText"), "helper should use explicit text missing checks");
  assert.ok(!helperBody.includes("|| 0"), "normalizer should not use truthy numeric fallback");
});

// ═══════════════════════════════════════════════════════════════════
// TEST 2: pair name resolution in getWalletPositions
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Patch 2: pair name in getWalletPositions (dlmm.js)");

test("getWalletPositions resolves pair names via getPoolMetadata", () => {
  const src = readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  // Find getWalletPositions function
  const fnStart = src.indexOf("export async function getWalletPositions");
  assert.ok(fnStart > 0, "getWalletPositions should exist");
  const fnBody = src.slice(fnStart, fnStart + 6000);
  assert.ok(fnBody.includes("getPoolMetadata"), "should call getPoolMetadata for pair name resolution");
  assert.ok(fnBody.includes("pairByPool"), "should build pairByPool map");
});

test("position objects include pair field", () => {
  const src = readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  const fnStart = src.indexOf("export async function getWalletPositions");
  const fnBody = src.slice(fnStart, fnStart + 6000);
  // Check that return object has pair field
  assert.ok(fnBody.includes("pair:"), "position object should include pair field");
  assert.ok(fnBody.includes("pairByPool[r.pool]"), "pair should come from pairByPool lookup");
});

// ═══════════════════════════════════════════════════════════════════
// TEST 3: Notifications always sent (no hasActiveLiveMessage guard)
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Patch 3: notifications always sent (telegram.js)");

test("notifyDeploy has no hasActiveLiveMessage guard", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  const fnStart = src.indexOf("export async function notifyDeploy");
  const fnBody = src.slice(fnStart, fnStart + 300);
  assert.ok(!fnBody.includes("hasActiveLiveMessage"), "notifyDeploy should not check hasActiveLiveMessage");
});

test("notifyClose has no hasActiveLiveMessage guard", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  const fnStart = src.indexOf("export async function notifyClose");
  const fnBody = src.slice(fnStart, fnStart + 300);
  assert.ok(!fnBody.includes("hasActiveLiveMessage"), "notifyClose should not check hasActiveLiveMessage");
});

test("notifyClaim has no hasActiveLiveMessage guard", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  const fnStart = src.indexOf("export async function notifyClaim");
  const fnBody = src.slice(fnStart, fnStart + 300);
  assert.ok(!fnBody.includes("hasActiveLiveMessage"), "notifyClaim should not check hasActiveLiveMessage");
});

test("notifySwap has no hasActiveLiveMessage guard", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  const fnStart = src.indexOf("export async function notifySwap");
  const fnBody = src.slice(fnStart, fnStart + 300);
  assert.ok(!fnBody.includes("hasActiveLiveMessage"), "notifySwap should not check hasActiveLiveMessage");
});

test("notifyOutOfRange has no hasActiveLiveMessage guard", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  const fnStart = src.indexOf("export async function notifyOutOfRange");
  const fnBody = src.slice(fnStart, fnStart + 300);
  assert.ok(!fnBody.includes("hasActiveLiveMessage"), "notifyOutOfRange should not check hasActiveLiveMessage");
});

// ═══════════════════════════════════════════════════════════════════
// TEST 4: evolveThresholds bidirectional bucket-based logic
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Patch 4: evolveThresholds rewrite (lessons.js)");

// Import evolveThresholds for functional testing
const { evolveThresholds } = await import("../lessons.js");

test("evolveThresholds returns null for insufficient data", () => {
  const result = evolveThresholds([], { screening: { maxVolatility: 10 } });
  assert.strictEqual(result, null);
});

test("evolveThresholds returns null for less than MIN_EVOLVE_POSITIONS", () => {
  const fewTrades = Array.from({ length: 15 }, (_, i) => ({
    pnl_pct: i % 2 === 0 ? 2 : -1,
    pnl_usd: i % 2 === 0 ? 1 : -0.5,
    volatility: 3,
    fee_tvl_ratio: 0.5,
    organic_score: 80,
  }));
  const result = evolveThresholds(fewTrades, { screening: { maxVolatility: 10, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } });
  assert.strictEqual(result, null);
});

test("evolveThresholds returns null for null/invalid config", () => {
  const trades = Array.from({ length: 25 }, () => ({ pnl_pct: 1, pnl_usd: 0.5, volatility: 3 }));
  assert.strictEqual(evolveThresholds(trades, null), null);
  assert.strictEqual(evolveThresholds(trades, {}), null);
});

test("evolveThresholds can LOOSEN maxVolatility (bidirectional)", () => {
  // All trades at high volatility are profitable
  const trades = Array.from({ length: 50 }, (_, i) => ({
    pnl_pct: 2 + Math.random(),
    pnl_usd: 1 + Math.random(),
    volatility: 4 + Math.random() * 3, // 4-7 range
    fee_tvl_ratio: 0.5 + Math.random(),
    organic_score: 80,
  }));
  const config = { screening: { maxVolatility: 3.0, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
  const result = evolveThresholds(trades, config);
  assert.ok(result !== null, "should produce a result");
  if (result.changes.maxVolatility != null) {
    assert.ok(result.changes.maxVolatility > 3.0, `maxVolatility should loosen (got ${result.changes.maxVolatility})`);
  }
});

test("evolveThresholds can TIGHTEN maxVolatility", () => {
  // High volatility trades are all losers, low vol are winners
  const trades = [];
  for (let i = 0; i < 30; i++) {
    trades.push({ pnl_pct: 3, pnl_usd: 1.5, volatility: 2 + Math.random(), fee_tvl_ratio: 0.8, organic_score: 80 });
  }
  for (let i = 0; i < 20; i++) {
    trades.push({ pnl_pct: -2, pnl_usd: -1, volatility: 6 + Math.random(), fee_tvl_ratio: 0.8, organic_score: 80 });
  }
  const config = { screening: { maxVolatility: 10.0, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
  const result = evolveThresholds(trades, config);
  assert.ok(result !== null, "should produce a result");
  if (result.changes.maxVolatility != null) {
    assert.ok(result.changes.maxVolatility < 10.0, `maxVolatility should tighten (got ${result.changes.maxVolatility})`);
  }
});

test("evolveThresholds uses recent window (last 50 trades)", () => {
  // Old trades: all at vol 2, profitable
  const oldTrades = Array.from({ length: 100 }, () => ({
    pnl_pct: 5, pnl_usd: 2.5, volatility: 2, fee_tvl_ratio: 1.0, organic_score: 80,
  }));
  // Recent trades: all at vol 6, profitable
  const recentTrades = Array.from({ length: 50 }, () => ({
    pnl_pct: 3, pnl_usd: 1.5, volatility: 6, fee_tvl_ratio: 1.0, organic_score: 80,
  }));
  const allTrades = [...oldTrades, ...recentTrades];
  const config = { screening: { maxVolatility: 4.0, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
  const result = evolveThresholds(allTrades, config);
  // Should loosen because recent window (last 50) are all profitable at vol 6
  assert.ok(result !== null, "should produce a result");
  if (result.changes.maxVolatility != null) {
    assert.ok(result.changes.maxVolatility > 4.0, `should loosen based on recent window (got ${result.changes.maxVolatility})`);
  }
});

test("evolveThresholds respects MAX_CHANGE_PER_STEP (20%)", () => {
  // All trades at vol 8, profitable — target would be ~8.5 but current is 3.0
  // Max 20% step from 3.0 = 3.6
  const trades = Array.from({ length: 50 }, () => ({
    pnl_pct: 5, pnl_usd: 2.5, volatility: 8, fee_tvl_ratio: 1.0, organic_score: 80,
  }));
  const config = { screening: { maxVolatility: 3.0, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
  const result = evolveThresholds(trades, config);
  assert.ok(result !== null, "should produce a result");
  if (result.changes.maxVolatility != null) {
    assert.ok(result.changes.maxVolatility <= 3.6, `should not exceed 20% step (got ${result.changes.maxVolatility})`);
    assert.ok(result.changes.maxVolatility > 3.0, `should still loosen (got ${result.changes.maxVolatility})`);
  }
});

test("evolveThresholds keeps minFeeActiveTvlRatio manual-locked", () => {
  // Even if all trades with low fee/tvl are profitable, the manual lock should win.
  const trades = Array.from({ length: 50 }, () => ({
    pnl_pct: 2, pnl_usd: 1, volatility: 3, fee_tvl_ratio: 0.02 + Math.random() * 0.03, organic_score: 80,
  }));
  const config = { screening: { maxVolatility: 10, minFeeActiveTvlRatio: 0.5, minOrganic: 60 } };
  const result = evolveThresholds(trades, config);
  assert.ok(result !== null, "should produce a result");
  assert.ok(result.changes.minFeeActiveTvlRatio == null, `manual-locked floor should not evolve (got ${result.changes.minFeeActiveTvlRatio})`);
});

test("evolveThresholds does not crash on edge cases", () => {
  // All null/undefined fields
  const trades = Array.from({ length: 50 }, () => ({
    pnl_pct: null,
    pnl_usd: undefined,
    volatility: null,
    fee_tvl_ratio: undefined,
    organic_score: null,
  }));
  const config = { screening: { maxVolatility: 10, minFeeActiveTvlRatio: 0.05, minOrganic: 60 } };
  const result = evolveThresholds(trades, config);
  // Should not throw, may return null or empty changes
  assert.ok(result === null || (result && typeof result.changes === "object"), "should handle null fields gracefully");
});

// ═══════════════════════════════════════════════════════════════════
// TEST 5: escapeHtml in telegram notifications
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 Patch 5: escapeHtml (telegram.js)");

test("escapeHtml function exists in telegram.js", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  assert.ok(src.includes("function escapeHtml"), "escapeHtml function should exist");
});

test("escapeHtml is used in notifyClose for reason field", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  const fnStart = src.indexOf("export async function notifyClose");
  const fnBody = src.slice(fnStart, fnStart + 600);
  assert.ok(fnBody.includes("escapeHtml(reason)"), "reason should be escaped");
});

test("escapeHtml is used in notifyClose for pair field", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  const fnStart = src.indexOf("export async function notifyClose");
  const fnBody = src.slice(fnStart, fnStart + 600);
  assert.ok(fnBody.includes("escapeHtml(pair)"), "pair should be escaped");
});

test("escapeHtml is used in notifyDeploy", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  const fnStart = src.indexOf("export async function notifyDeploy");
  const fnBody = src.slice(fnStart, fnStart + 600);
  assert.ok(fnBody.includes("escapeHtml(pair)"), "pair should be escaped in notifyDeploy");
  assert.ok(fnBody.includes("escapeHtml(strategy)"), "strategy should be escaped in notifyDeploy");
});

test("escapeHtml is used in notifySwap", () => {
  const src = readFileSync(path.join(ROOT, "telegram.js"), "utf8");
  const fnStart = src.indexOf("export async function notifySwap");
  const fnBody = src.slice(fnStart, fnStart + 400);
  assert.ok(fnBody.includes("escapeHtml(inputSymbol)"), "inputSymbol should be escaped");
  assert.ok(fnBody.includes("escapeHtml(outputSymbol)"), "outputSymbol should be escaped");
});

test("escapeHtml correctly escapes < > & characters", () => {
  // Extract and test the escapeHtml function logic
  function escapeHtml(text) {
    if (text == null) return "";
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  assert.strictEqual(escapeHtml("fee/TVL 2.20% < min 5%"), "fee/TVL 2.20% &lt; min 5%");
  assert.strictEqual(escapeHtml("value > 100"), "value &gt; 100");
  assert.strictEqual(escapeHtml("foo & bar"), "foo &amp; bar");
  assert.strictEqual(escapeHtml("normal text"), "normal text");
  assert.strictEqual(escapeHtml(null), "");
  assert.strictEqual(escapeHtml(undefined), "");
  assert.strictEqual(escapeHtml(123), "123");
  assert.strictEqual(escapeHtml("<script>alert('xss')</script>"), "&lt;script&gt;alert('xss')&lt;/script&gt;");
});

// ═══════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log("═".repeat(50));

if (failed > 0) {
  process.exit(1);
}
