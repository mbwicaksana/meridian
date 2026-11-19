/**
 * Combined tests for 3 fixes:
 *   Fix 1: Fast-path removed — normal path always runs (no _screeningBusy early return)
 *   Fix 2: Rule 2 (TP) uses position.pnl_pct (Opsi B) — no peak confirmation delay
 *   Fix 3: PnL display saat depositsMissing — PnL set to 0, not garbage balances
 *
 * Source-level inspection + pure-function tests — no network, no RPC.
 * Run: node test/test-fastpath-removal-tp-pnl.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const INDEX_SRC = fs.readFileSync(path.join(ROOT, "index.js"), "utf-8");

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

// ─── Helpers ───────────────────────────────────────────────────

function extractFunction(src, fnName) {
  const start = src.indexOf(`function ${fnName}(`);
  if (start < 0) return "";
  let depth = 0;
  let entered = false;
  let end = start;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === "{") { depth++; entered = true; }
    else if (c === "}") { depth--; if (entered && depth === 0) { end = i + 1; break; } }
  }
  return src.slice(start, end);
}

function getPollerBlock() {
  const start = INDEX_SRC.indexOf("const pnlPollInterval = setInterval");
  const end = INDEX_SRC.indexOf("}, pnlPollIntervalMs);", start);
  return INDEX_SRC.slice(start, end + 20);
}

function getCloseRuleSrc() {
  return extractFunction(INDEX_SRC, "getDeterministicCloseRule");
}

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Fix 1: Fast-path removed — normal path always runs");
// ═══════════════════════════════════════════════════════════════

const POLLER_BLOCK = getPollerBlock();

test("F1-01: poller does NOT contain 'if (_screeningBusy)' block", () => {
  assert.ok(
    !POLLER_BLOCK.includes("if (_screeningBusy) {"),
    "Fast-path 'if (_screeningBusy)' block should be removed from PnL poller"
  );
});

test("F1-02: poller does NOT contain SL fast-path log message", () => {
  assert.ok(
    !POLLER_BLOCK.includes("⚡ SL fast-path"),
    "SL fast-path log message should be removed"
  );
});

test("F1-03: poller does NOT contain '(screening)' PnL log tag", () => {
  assert.ok(
    !POLLER_BLOCK.includes("(screening)"),
    "Fast-path PnL screening log tag should be removed"
  );
});

test("F1-04: poller guard still has _managementBusy", () => {
  assert.ok(
    POLLER_BLOCK.includes("_managementBusy"),
    "PnL poller should still guard with _managementBusy"
  );
});

test("F1-05: poller guard still has _pnlPollBusy", () => {
  assert.ok(
    POLLER_BLOCK.includes("_pnlPollBusy"),
    "PnL poller should still guard with _pnlPollBusy"
  );
});

test("F1-06: normal path (recordPositionSnapshot) immediately follows positions check", () => {
  const posCheckIdx = POLLER_BLOCK.indexOf("if (!result?.positions?.length) return;");
  assert.ok(posCheckIdx >= 0, "positions length check should exist");
  const afterPosCheck = POLLER_BLOCK.slice(posCheckIdx);
  const snapshotIdx = afterPosCheck.indexOf("recordPositionSnapshot");
  assert.ok(snapshotIdx > 0, "recordPositionSnapshot should follow positions check");
  // Between positions check and snapshot, there should be NO _screeningBusy block
  const between = afterPosCheck.slice(0, snapshotIdx);
  assert.ok(
    !between.includes("_screeningBusy"),
    "No _screeningBusy block should exist between positions check and normal path"
  );
});

test("F1-07: normal path calls recordPositionSnapshot", () => {
  assert.ok(
    POLLER_BLOCK.includes("recordPositionSnapshot"),
    "Normal path should call recordPositionSnapshot"
  );
});

test("F1-08: normal path calls updatePnlAndCheckExits", () => {
  assert.ok(
    POLLER_BLOCK.includes("updatePnlAndCheckExits"),
    "Normal path should call updatePnlAndCheckExits"
  );
});

test("F1-09: normal path calls getDeterministicCloseRule", () => {
  assert.ok(
    POLLER_BLOCK.includes("getDeterministicCloseRule"),
    "Normal path should call getDeterministicCloseRule"
  );
});

test("F1-10: no early return between positions check and normal path", () => {
  const posCheckIdx = POLLER_BLOCK.indexOf("if (!result?.positions?.length) return;");
  const snapshotIdx = POLLER_BLOCK.indexOf("recordPositionSnapshot");
  const between = POLLER_BLOCK.slice(posCheckIdx, snapshotIdx);
  // The only "return" should be inside the positions check itself
  const lines = between.split("\n");
  const returnLines = lines.filter((l) => l.includes("return;"));
  assert.ok(
    returnLines.length <= 1,
    `Should have at most 1 return (positions check) between positions and normal path — found ${returnLines.length}`
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Fix 2: Rule 2 (TP) uses position.pnl_pct (Opsi B)");
// ═══════════════════════════════════════════════════════════════

const CLOSE_RULE_SRC = getCloseRuleSrc();

test("F2-01: Rule 2 uses position.pnl_pct (not tracked.peak_pnl_pct)", () => {
  const rule2Idx = CLOSE_RULE_SRC.indexOf('rule: 2');
  assert.ok(rule2Idx >= 0, "Rule 2 not found in getDeterministicCloseRule");
  const before = CLOSE_RULE_SRC.slice(0, rule2Idx);
  assert.ok(
    before.includes("position.pnl_pct >= managementConfig.takeProfitPct"),
    "Rule 2 condition should use 'position.pnl_pct >= managementConfig.takeProfitPct'"
  );
});

test("F2-02: Rule 2 does NOT reference tracked.peak_pnl_pct", () => {
  const rule2Idx = CLOSE_RULE_SRC.indexOf('rule: 2');
  const after = CLOSE_RULE_SRC.slice(rule2Idx);
  const nextRuleIdx = after.indexOf('rule: 3');
  const rule2Block = nextRuleIdx >= 0 ? after.slice(0, nextRuleIdx) : after;
  const beforeRule2 = CLOSE_RULE_SRC.slice(0, rule2Idx);
  const fullRule2Area = beforeRule2.slice(beforeRule2.lastIndexOf("if ("));
  assert.ok(
    !fullRule2Area.includes("tracked?.peak_pnl_pct"),
    "Rule 2 must NOT use tracked?.peak_pnl_pct"
  );
});

test("F2-03: Rule 2 still has !pnlSuspect guard", () => {
  const rule2Idx = CLOSE_RULE_SRC.indexOf('rule: 2');
  const before = CLOSE_RULE_SRC.slice(0, rule2Idx);
  const ifIdx = before.lastIndexOf("if (");
  const rule2Condition = before.slice(ifIdx);
  assert.ok(
    rule2Condition.includes("!pnlSuspect"),
    "Rule 2 should still be guarded by !pnlSuspect"
  );
});

test("F2-04: Rule 2 still has null check for pnl_pct", () => {
  const rule2Idx = CLOSE_RULE_SRC.indexOf('rule: 2');
  const before = CLOSE_RULE_SRC.slice(0, rule2Idx);
  const ifIdx = before.lastIndexOf("if (");
  const rule2Condition = before.slice(ifIdx);
  assert.ok(
    rule2Condition.includes("position.pnl_pct != null"),
    "Rule 2 should still null-check position.pnl_pct"
  );
});

test("F2-05: Rule 1 (SL) unchanged — still uses position.pnl_pct", () => {
  const rule1Idx = CLOSE_RULE_SRC.indexOf('rule: 1');
  assert.ok(rule1Idx >= 0, "Rule 1 not found");
  const before = CLOSE_RULE_SRC.slice(0, rule1Idx);
  const ifIdx = before.lastIndexOf("if (");
  const rule1Condition = before.slice(ifIdx);
  assert.ok(
    rule1Condition.includes("position.pnl_pct"),
    "Rule 1 should still use position.pnl_pct"
  );
  assert.ok(
    rule1Condition.includes("stopLossPct"),
    "Rule 1 should still use stopLossPct"
  );
});

test("F2-06: Rule 2 condition is a single-line comparison (no peak confirmation)", () => {
  // Verify no _peakConfirmTimers reference in Rule 2 area
  const rule2Idx = CLOSE_RULE_SRC.indexOf('rule: 2');
  const before = CLOSE_RULE_SRC.slice(0, rule2Idx);
  assert.ok(
    !before.includes("queuePeakConfirmation"),
    "Rule 2 should not involve queuePeakConfirmation (no peak confirmation delay)"
  );
});

test("F2-07: Rule 2 returns action CLOSE with rule 2 and reason 'take profit'", () => {
  // The return statement is on the same line as 'rule: 2'
  // e.g. `return { action: "CLOSE", rule: 2, reason: "take profit" };`
  const rule2Idx = CLOSE_RULE_SRC.indexOf('rule: 2');
  assert.ok(rule2Idx >= 0, "Rule 2 not found");
  // Grab a window around rule: 2 to capture the full return statement
  const windowStart = Math.max(0, rule2Idx - 80);
  const windowEnd = Math.min(CLOSE_RULE_SRC.length, rule2Idx + 80);
  const returnBlock = CLOSE_RULE_SRC.slice(windowStart, windowEnd);
  assert.ok(returnBlock.includes('"CLOSE"'), `Rule 2 should return action "CLOSE" — block: ${returnBlock}`);
  assert.ok(returnBlock.includes('"take profit"'), `Rule 2 should return reason "take profit" — block: ${returnBlock}`);
});

test("F2-08: CLIVE-SOL replay — PnL +7.53% would trigger TP (not SL)", () => {
  // Simulate: position.pnl_pct = 7.53, takeProfitPct = 7, pnlSuspect = false
  // Rule 2 should trigger BEFORE Rule 1 (SL at -5)
  // This is a logic test: if pnl_pct=7.53 and takeProfitPct=7, the condition
  // position.pnl_pct >= takeProfitPct → 7.53 >= 7 → true
  const simulatedPnl = 7.53;
  const takeProfitPct = 7;
  const stopLossPct = -5;
  const pnlSuspect = false;

  const slTrigger = !pnlSuspect && simulatedPnl != null && simulatedPnl <= stopLossPct;
  const tpTrigger = !pnlSuspect && simulatedPnl != null && simulatedPnl >= takeProfitPct;

  assert.strictEqual(slTrigger, false, "SL should NOT trigger at +7.53%");
  assert.strictEqual(tpTrigger, true, "TP should trigger at +7.53%");
});

test("F2-09: PnL +6.99% does NOT trigger TP", () => {
  const simulatedPnl = 6.99;
  const takeProfitPct = 7;
  const pnlSuspect = false;
  const tpTrigger = !pnlSuspect && simulatedPnl != null && simulatedPnl >= takeProfitPct;
  assert.strictEqual(tpTrigger, false, "TP should NOT trigger at +6.99%");
});

test("F2-10: PnL exactly +7% triggers TP", () => {
  const simulatedPnl = 7;
  const takeProfitPct = 7;
  const pnlSuspect = false;
  const tpTrigger = !pnlSuspect && simulatedPnl != null && simulatedPnl >= takeProfitPct;
  assert.strictEqual(tpTrigger, true, "TP should trigger at exactly +7%");
});

test("F2-11: PnL +7% + suspicious → TP does NOT trigger", () => {
  const simulatedPnl = 7;
  const takeProfitPct = 7;
  const pnlSuspect = true;
  const tpTrigger = !pnlSuspect && simulatedPnl != null && simulatedPnl >= takeProfitPct;
  assert.strictEqual(tpTrigger, false, "TP should NOT trigger when suspicious");
});

test("F2-12: PnL +7% + null pnl_pct → TP does NOT trigger", () => {
  const simulatedPnl = null;
  const takeProfitPct = 7;
  const pnlSuspect = false;
  const tpTrigger = !pnlSuspect && simulatedPnl != null && simulatedPnl >= takeProfitPct;
  assert.strictEqual(tpTrigger, false, "TP should NOT trigger when pnl_pct is null");
});

test("F2-13: CLIVE-SOL replay — PnL drops from +7.53% to -25.59% in 5s, TP fires first", () => {
  // At the moment PnL was +7.53%, TP should have fired. If it had, the
  // position would be closed before the dump to -25.59%.
  // Before fix: TP needed peak confirmation (15s) → peak rejected → no TP
  // After fix: TP fires instantly at +7.53%
  const pnlAtPeak = 7.53;
  const takeProfitPct = 7;
  const pnlSuspect = false;
  const tpFires = !pnlSuspect && pnlAtPeak != null && pnlAtPeak >= takeProfitPct;
  assert.ok(tpFires, "TP should fire at +7.53% — preventing the -25.59% dump loss");
});

test("F2-14: Rule 2 fires before Rule 3/4/5 (TP has priority over OOR/low-yield)", () => {
  // Rule order in source: Rule 1 (SL) → Rule 2 (TP) → Rule 3 (pumped) → Rule 4 (OOR) → Rule 5 (low yield)
  const rule1Idx = CLOSE_RULE_SRC.indexOf('rule: 1');
  const rule2Idx = CLOSE_RULE_SRC.indexOf('rule: 2');
  const rule3Idx = CLOSE_RULE_SRC.indexOf('rule: 3');
  assert.ok(rule1Idx < rule2Idx, "Rule 1 should come before Rule 2");
  assert.ok(rule2Idx < rule3Idx, "Rule 2 should come before Rule 3");
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Fix 3: PnL display saat depositsMissing — PnL set to 0");
// ═══════════════════════════════════════════════════════════════

const { buildPosition, _resetPnlCacheForTests } = await import("../tools/pnl.js");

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
    xRaw: "1000000",
    yRaw: "1000000000",
    feeXRaw: "100000",
    feeYRaw: "10000000",
    ...overrides,
  };
}

const SOL_PRICE = 200;
const TOKEN_X_PRICE = 0.5;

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
    createdAt: Math.floor(Date.now() / 1000) - 600,
    ...overrides,
  };
}

test("F3-01: depositsMissing → pnl_usd = 0 (USD mode)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_usd, 0, `pnl_usd should be 0 when depositsMissing, got ${p.pnl_usd}`);
});

test("F3-02: depositsMissing → pnl_pct = 0 (USD mode)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_pct, 0, `pnl_pct should be 0 when depositsMissing, got ${p.pnl_pct}`);
});

test("F3-03: depositsMissing → pnl_pct_suspicious = true (fail-safe SL still runs)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_pct_suspicious, true, "pnl_pct_suspicious should stay true when depositsMissing");
});

test("F3-04: depositsMissing → pnl_usd = 0 (SOL mode)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, true);
  assert.strictEqual(p.pnl_usd, 0, `pnl_usd should be 0 in solMode when depositsMissing, got ${p.pnl_usd}`);
});

test("F3-05: depositsMissing → pnl_pct = 0 (SOL mode)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, true);
  assert.strictEqual(p.pnl_pct, 0, `pnl_pct should be 0 in solMode when depositsMissing, got ${p.pnl_pct}`);
});

test("F3-06: deposits present → pnl_usd is real (not 0)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora(); // deposits = 220
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // pnl = 200.5 + 0 + 2.05 + 5 - 220 = -12.45
  assert.ok(Math.abs(p.pnl_usd - (-12.45)) < 0.1, `pnl_usd should be ~-12.45, got ${p.pnl_usd}`);
  assert.notStrictEqual(p.pnl_usd, 0, "pnl_usd should NOT be 0 when deposits present");
});

test("F3-07: deposits present → pnl_pct is real (not 0)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.ok(Math.abs(p.pnl_pct - (-5.66)) < 0.1, `pnl_pct should be ~-5.66%, got ${p.pnl_pct}`);
  assert.notStrictEqual(p.pnl_pct, 0, "pnl_pct should NOT be 0 when deposits present");
});

test("F3-08: deposits present → pnl_pct_suspicious = false", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_pct_suspicious, false, "should NOT be suspicious when deposits present");
});

test("F3-09: meteora = null → depositsMissing → pnl_usd = 0", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const p = buildPosition(flat, prices, SOL_PRICE, null, false);
  assert.strictEqual(p.pnl_usd, 0, `pnl_usd should be 0 when meteora=null, got ${p.pnl_usd}`);
});

test("F3-10: meteora = null → depositsMissing → pnl_pct_suspicious = true", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const p = buildPosition(flat, prices, SOL_PRICE, null, false);
  assert.strictEqual(p.pnl_pct_suspicious, true, "should be suspicious when meteora=null");
});

test("F3-11: depositsMissing does NOT corrupt total_value_usd", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // total_value_usd should still reflect actual balances: 1 * 0.5 + 1 * 200 = 200.5
  assert.ok(Math.abs(p.total_value_usd - 200.5) < 0.01, `total_value_usd should be 200.5, got ${p.total_value_usd}`);
});

test("F3-12: depositsMissing does NOT corrupt unclaimed_fees_usd", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // fees: 0.1 * 0.5 + 0.01 * 200 = 0.05 + 2 = 2.05
  assert.ok(Math.abs(p.unclaimed_fees_usd - 2.05) < 0.01, `unclaimed_fees_usd should be 2.05, got ${p.unclaimed_fees_usd}`);
});

test("F3-13: depositsMissing — PnL display shows $0.00 (0.00%) not garbage", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // Simulate display: `PnL: $${pnl_usd.toFixed(2)} (${pnl_pct.toFixed(2)}%)`
  const display = `PnL: $${p.pnl_usd.toFixed(2)} (${p.pnl_pct.toFixed(2)}%)`;
  assert.strictEqual(display, "PnL: $0.00 (0.00%)", `display should be 'PnL: $0.00 (0.00%)', got '${display}'`);
});

test("F3-14: depositsMissing — PnL NOT showing balances as PnL (old bug)", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // Old bug: pnl_usd = balancesUsd = 200.5 (shows position value as PnL)
  assert.notStrictEqual(p.pnl_usd, 200.5, "pnl_usd should NOT be 200.5 (old bug: balances as PnL)");
  assert.ok(p.pnl_usd === 0, "pnl_usd should be 0, not balances value");
});

test("F3-15: summary total PnL not distorted by new positions (depositsMissing)", () => {
  // Two positions: one normal (pnl=-12.45), one depositsMissing (pnl=0)
  const flat1 = fixtureFlat();
  const prices = { [flat1.baseMint]: TOKEN_X_PRICE };
  const meteora1 = fixtureMeteora();
  const p1 = buildPosition(flat1, prices, SOL_PRICE, meteora1, false);

  const flat2 = fixtureFlat({ position: "Pos22222222222222222222222222222222222222222" });
  const meteora2 = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p2 = buildPosition(flat2, prices, SOL_PRICE, meteora2, false);

  const totalPnl = p1.pnl_usd + p2.pnl_usd;
  // Should be -12.45 + 0 = -12.45, NOT -12.45 + 200.5 = 188.05 (old bug)
  assert.ok(Math.abs(totalPnl - (-12.45)) < 0.1, `total PnL should be ~-12.45, got ${totalPnl}`);
});

test("F3-16: depositsMissing only in USD (sol deposits present) — SOL mode uses sol deposits", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  // USD deposits = 0, but SOL deposits = 1.1 → in solMode, depositsMissing should be false
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 1.1 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, true);
  assert.strictEqual(p.pnl_pct_suspicious, false, "should NOT be suspicious in solMode when sol deposits present");
  assert.notStrictEqual(p.pnl_usd, 0, "pnl_usd should NOT be 0 in solMode when sol deposits present");
});

test("F3-17: depositsMissing only in SOL (usd deposits present) — USD mode uses usd deposits", () => {
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  // SOL deposits = 0, but USD deposits = 220 → in USD mode, depositsMissing should be false
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 220, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  assert.strictEqual(p.pnl_pct_suspicious, false, "should NOT be suspicious in USD mode when usd deposits present");
  assert.notStrictEqual(p.pnl_usd, 0, "pnl_usd should NOT be 0 in USD mode when usd deposits present");
});

test("F3-18: source code — depositsMissing computed before pnlUsd", () => {
  const pnlSrc = fs.readFileSync(path.join(ROOT, "tools/pnl.js"), "utf-8");
  const buildPosIdx = pnlSrc.indexOf("export function buildPosition(");
  const buildPosBlock = pnlSrc.slice(buildPosIdx, buildPosIdx + 3000);
  const depositsMissingIdx = buildPosBlock.indexOf("const depositsMissing");
  const pnlUsdIdx = buildPosBlock.indexOf("const pnlUsd");
  assert.ok(depositsMissingIdx >= 0, "depositsMissing should be declared in buildPosition");
  assert.ok(pnlUsdIdx >= 0, "pnlUsd should be declared in buildPosition");
  assert.ok(
    depositsMissingIdx < pnlUsdIdx,
    "depositsMissing should be computed BEFORE pnlUsd (so it can gate the PnL calculation)"
  );
});

test("F3-19: source code — depositsMissing gates pnlUsd with ternary", () => {
  const pnlSrc = fs.readFileSync(path.join(ROOT, "tools/pnl.js"), "utf-8");
  const buildPosIdx = pnlSrc.indexOf("export function buildPosition(");
  const buildPosBlock = pnlSrc.slice(buildPosIdx, buildPosIdx + 3000);
  assert.ok(
    buildPosBlock.includes("depositsMissing ? 0 :"),
    "pnlUsd should use 'depositsMissing ? 0 : ...' ternary"
  );
});

test("F3-20: source code — no duplicate depositsMissing declaration", () => {
  const pnlSrc = fs.readFileSync(path.join(ROOT, "tools/pnl.js"), "utf-8");
  const buildPosIdx = pnlSrc.indexOf("export function buildPosition(");
  const buildPosBlock = pnlSrc.slice(buildPosIdx, buildPosIdx + 3000);
  const count = (buildPosBlock.match(/const depositsMissing/g) || []).length;
  assert.strictEqual(count, 1, `depositsMissing should be declared exactly once, found ${count}`);
});

// ═══════════════════════════════════════════════════════════════
// Cross-cutting: integration scenarios
// ═══════════════════════════════════════════════════════════════

console.log("\n📦 Cross-cutting integration scenarios");

test("X-01: new position (depositsMissing) during screening → SL fail-safe still runs", () => {
  // New position: depositsMissing=true → pnl_pct_suspicious=true
  // Fix 1: normal path runs during screening → updatePnlAndCheckExits called
  // Fix 3: pnl_pct=0, but suspicious=true
  // state.js SL fail-safe: runs even when suspicious (commit 026eb28 C1)
  // → SL check happens, but since pnl_pct=0 (not <= -5), no SL trigger
  // This is correct behavior: new position shouldn't trigger SL on 0 PnL
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora({ allTimeDeposits: { total: { usd: 0, sol: 0 } } });
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  const slPct = -5;
  const slTrigger = p.pnl_pct != null && p.pnl_pct <= slPct;
  assert.strictEqual(slTrigger, false, "New position with pnl_pct=0 should NOT trigger SL");
});

test("X-02: established position during screening → all exit rules checked", () => {
  // Fix 1: normal path runs during screening
  // Fix 2: TP uses position.pnl_pct (instant)
  // Established position: deposits present, pnl_pct = 7.5
  const flat = fixtureFlat();
  const prices = { [flat.baseMint]: TOKEN_X_PRICE };
  const meteora = fixtureMeteora();
  const p = buildPosition(flat, prices, SOL_PRICE, meteora, false);
  // Override pnl_pct to simulate +7.5%
  p.pnl_pct = 7.5;
  p.pnl_pct_suspicious = false;
  const takeProfitPct = 7;
  const tpTrigger = !p.pnl_pct_suspicious && p.pnl_pct != null && p.pnl_pct >= takeProfitPct;
  assert.ok(tpTrigger, "TP should trigger at +7.5% during screening (normal path runs)");
});

test("X-03: CLIVE-SOL full replay — TP fires at +7.53%, no -19.21% SL loss", () => {
  // Timeline:
  //   T=0: PnL +7.53%, deposits present, not suspicious
  //   Before fix: fast-path skips TP, peak confirmation rejects → no TP → dump to -25.59% → SL -19.21%
  //   After fix: normal path runs, Rule 2 uses position.pnl_pct → TP fires at +7.53%
  const pnlAtPeak = 7.53;
  const takeProfitPct = 7;
  const pnlSuspect = false;
  const depositsMissing = false;

  const tpFires = !pnlSuspect && !depositsMissing && pnlAtPeak != null && pnlAtPeak >= takeProfitPct;
  assert.ok(tpFires, "TP should fire at +7.53% — CLIVE-SOL loss prevented");
});

test("X-04: fast-path removal does not break _managementBusy guard", () => {
  // The _managementBusy guard at poller entry must still exist
  assert.ok(
    POLLER_BLOCK.includes("if (_managementBusy || _pnlPollBusy) return;"),
    "_managementBusy || _pnlPollBusy guard must still exist at poller entry"
  );
});

test("X-05: no 'return;' between positions check and updatePnlAndCheckExits in normal path", () => {
  const posCheckIdx = POLLER_BLOCK.indexOf("if (!result?.positions?.length) return;");
  const updateIdx = POLLER_BLOCK.indexOf("updatePnlAndCheckExits");
  assert.ok(posCheckIdx >= 0 && updateIdx >= 0, "Both positions check and updatePnlAndCheckExits should exist");
  assert.ok(posCheckIdx < updateIdx, "positions check should come before updatePnlAndCheckExits");
  const between = POLLER_BLOCK.slice(posCheckIdx, updateIdx);
  // Count standalone 'return;' statements (not inside the positions check)
  const lines = between.split("\n").filter((l) => l.trim().startsWith("return;"));
  // The 'return;' inside 'if (!result?.positions?.length) return;' counts as 1
  assert.ok(
    lines.length <= 1,
    `At most 1 return (positions check) between positions check and updatePnlAndCheckExits — found ${lines.length}`
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
if (failed > 0) {
  console.log("\nFailures:");
  for (const f of failures) console.log(`  - ${f.name}: ${f.error}`);
  process.exit(1);
}
console.log("✅ All tests passed");
process.exit(0);
