/**
 * Source-level inspection tests for index.js fixes.
 * Verifies:
 *   - stopCronJobs clears peak/trailing confirmation timers and the timer maps
 *   - getDeterministicCloseRule cooldown bypass for critical rules (Rule 1 & 3)
 *   - Rule 2 uses position.pnl_pct (Opsi B — instant TP, no peak confirmation)
 * Run: node test/test-index-cron.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

// ─── Test harness ──────────────────────────────────────────────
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

// ─── Read index.js source for inspection-based tests ────────────────────────
const indexSource = fs.readFileSync(path.join(ROOT, "index.js"), "utf-8");

console.log("\n── index.js cron & close-rule tests ──\n");

// ─── Extract stopCronJobs function body ─────────────────────────────────────
function extractFunction(src, fnName) {
  const start = src.indexOf(`function ${fnName}(`);
  if (start < 0) return "";
  // Find the matching closing brace by counting braces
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

const stopCronJobsSrc = extractFunction(indexSource, "stopCronJobs");
assert.ok(stopCronJobsSrc.length > 0, "stopCronJobs function not found in index.js");

// ─── Extract getDeterministicCloseRule function body ────────────────────────
const closeRuleSrc = extractFunction(indexSource, "getDeterministicCloseRule");
assert.ok(closeRuleSrc.length > 0, "getDeterministicCloseRule function not found in index.js");

// ─── Test 1: stopCronJobs clears _peakConfirmTimers ─────────────────────────
test("stopCronJobs still references _peakConfirmTimers", () => {
  assert.ok(
    stopCronJobsSrc.includes("_peakConfirmTimers"),
    "stopCronJobs should reference _peakConfirmTimers"
  );
});

// ─── Test 2: stopCronJobs clears _trailingDropConfirmTimers ─────────────────
test("stopCronJobs still references _trailingDropConfirmTimers", () => {
  assert.ok(
    stopCronJobsSrc.includes("_trailingDropConfirmTimers"),
    "stopCronJobs should reference _trailingDropConfirmTimers"
  );
});

// ─── Test 3: stopCronJobs clears all timers with clearTimeout ──────────────
test("stopCronJobs clears confirmation timers with clearTimeout", () => {
  assert.ok(
    stopCronJobsSrc.includes("clearTimeout"),
    "stopCronJobs should call clearTimeout on confirmation timers"
  );
});

// ─── Test 4: stopCronJobs calls .clear() on both timer maps ─────────────────
test("stopCronJobs calls .clear() on both timer maps", () => {
  const peakClearIdx = stopCronJobsSrc.indexOf("_peakConfirmTimers.clear()");
  const trailingClearIdx = stopCronJobsSrc.indexOf("_trailingDropConfirmTimers.clear()");
  assert.ok(peakClearIdx >= 0, "stopCronJobs should call _peakConfirmTimers.clear()");
  assert.ok(trailingClearIdx >= 0, "stopCronJobs should call _trailingDropConfirmTimers.clear()");
});

// ─── Test 5: cooldown bypass for Rule 1 (SL) ────────────────────────────────
test("getDeterministicCloseRule bypass cooldown for Rule 1 (SL)", () => {
  assert.ok(
    closeRuleSrc.includes("closeRule.rule === 1") || indexSource.includes("closeRule.rule === 1"),
    "cooldown bypass should check 'closeRule.rule === 1' for stop loss"
  );
});

// ─── Test 6: cooldown bypass for Rule 3 (pumped) ────────────────────────────
test("getDeterministicCloseRule bypass cooldown for Rule 3 (pumped)", () => {
  assert.ok(
    indexSource.includes("closeRule.rule === 3"),
    "cooldown bypass should check 'closeRule.rule === 3' for pumped above range"
  );
});

// ─── Test 7: cooldown bypass uses bypassCooldown variable ───────────────────
test("cooldown bypass uses bypassCooldown variable", () => {
  assert.ok(
    indexSource.includes("bypassCooldown"),
    "cooldown bypass should be captured in a 'bypassCooldown' variable"
  );
});

// ─── Test 8: cooldown bypass logs 'cooldown bypassed' ───────────────────────
test("cooldown bypass logs 'cooldown bypassed'", () => {
  assert.ok(
    indexSource.includes("cooldown bypassed"),
    "log message for bypass should contain 'cooldown bypassed'"
  );
});

// ─── Test 9: Rule 2 uses position.pnl_pct (Opsi B) ──────────────────────────
test("getDeterministicCloseRule Rule 2 uses position.pnl_pct", () => {
  assert.ok(
    closeRuleSrc.includes("position.pnl_pct >= managementConfig.takeProfitPct"),
    "Rule 2 (take profit) should use 'position.pnl_pct >= managementConfig.takeProfitPct' (Opsi B — instant TP)"
  );
  assert.ok(
    !closeRuleSrc.includes("tracked?.peak_pnl_pct >= managementConfig.takeProfitPct"),
    "Rule 2 should NOT use tracked?.peak_pnl_pct (old peak confirmation removed)"
  );
});

// ─── Test 10: Rule 2 does NOT use tracked.peak_pnl_pct ──────────────────────
test("getDeterministicCloseRule Rule 2 does NOT use tracked.peak_pnl_pct", () => {
  const rule2Idx = closeRuleSrc.indexOf('rule: 2');
  assert.ok(rule2Idx >= 0, "Rule 2 not found in getDeterministicCloseRule");
  const after = closeRuleSrc.slice(rule2Idx);
  const nextRuleIdx = after.indexOf('rule: 3');
  const rule2Block = nextRuleIdx >= 0 ? after.slice(0, nextRuleIdx) : after;
  const beforeRule2 = closeRuleSrc.slice(0, rule2Idx);
  const fullRule2Area = beforeRule2.slice(beforeRule2.lastIndexOf("if ("));
  assert.ok(
    !fullRule2Area.includes("tracked?.peak_pnl_pct"),
    "Rule 2 block must NOT use 'tracked?.peak_pnl_pct' — should use position.pnl_pct (Opsi B)"
  );
});

// ─── Test 11: Rule 1 still uses position.pnl_pct ────────────────────────────
test("getDeterministicCloseRule Rule 1 still uses position.pnl_pct", () => {
  // Rule 1's condition precedes the 'rule: 1' return — check the span from
  // the previous rule boundary (or function start) up to and including Rule 1.
  const rule1Idx = closeRuleSrc.indexOf('rule: 1');
  assert.ok(rule1Idx >= 0, "Rule 1 not found in getDeterministicCloseRule");
  // Walk backwards to find the start of the if-block containing 'rule: 1'
  // (it begins at the nearest 'if (' that precedes the return statement)
  const before = closeRuleSrc.slice(0, rule1Idx);
  const ifIdx = before.lastIndexOf('if (');
  const rule1Block = ifIdx >= 0 ? closeRuleSrc.slice(ifIdx, rule1Idx + 20) : closeRuleSrc.slice(0, rule1Idx + 20);
  assert.ok(
    rule1Block.includes("position.pnl_pct"),
    "Rule 1 (stop loss) block should still reference position.pnl_pct"
  );
});

// ─── Test 12: PnL poller records snapshots ─────────────────────────────────
test("PnL poller calls recordPositionSnapshot", () => {
  // Find the PnL poller loop — the normal path (after fast-path return) iterates
  // result.positions and calls recordPositionSnapshot.
  // Look for the occurrence AFTER the pnlPollInterval setInterval.
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  assert.ok(pollerStart >= 0, "PnL poller setInterval not found");
  const afterPoller = indexSource.slice(pollerStart);
  const snapshotIdx = afterPoller.indexOf("recordPositionSnapshot(p.pool, p)");
  assert.ok(snapshotIdx >= 0, "recordPositionSnapshot not found in PnL poller");
});

// ─── Test 13: PnL poller guard no longer blocks on _screeningBusy ──────────
test("PnL poller guard does NOT include _screeningBusy", () => {
  // The guard line should be: if (_managementBusy || _pnlPollBusy) return;
  // It must NOT contain _screeningBusy — otherwise SL is not checked during screening.
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  assert.ok(pollerStart >= 0, "PnL poller setInterval not found");
  const guardBlock = indexSource.slice(pollerStart, pollerStart + 200);
  const guardLine = guardBlock.slice(guardBlock.indexOf("if (_management"));
  const guardEnd = guardLine.indexOf("return;");
  const guard = guardLine.slice(0, guardEnd + 7);
  assert.ok(
    guard.includes("_managementBusy"),
    "Guard should include _managementBusy"
  );
  assert.ok(
    guard.includes("_pnlPollBusy"),
    "Guard should include _pnlPollBusy"
  );
  assert.ok(
    !guard.includes("_screeningBusy"),
    "Guard must NOT include _screeningBusy — SL must be checked during screening"
  );
});

// ─── Test 14: SL fast-path block REMOVED (normal path always runs) ──────────
test("SL fast-path block REMOVED — no 'if (_screeningBusy)' in poller", () => {
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  assert.ok(pollerStart >= 0, "PnL poller setInterval not found");
  const pollerEnd = indexSource.indexOf("}, pnlPollIntervalMs);", pollerStart);
  const pollerBlock = indexSource.slice(pollerStart, pollerEnd + 20);
  assert.ok(
    !pollerBlock.includes("if (_screeningBusy) {"),
    "Fast-path 'if (_screeningBusy)' block should be REMOVED — normal path always runs"
  );
});

// ─── Test 15: Normal path runs during screening (no early return) ──────────
test("Normal path (recordPositionSnapshot + updatePnlAndCheckExits) runs unconditionally", () => {
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  const pollerEnd = indexSource.indexOf("}, pnlPollIntervalMs);", pollerStart);
  const pollerBlock = indexSource.slice(pollerStart, pollerEnd + 20);
  assert.ok(
    pollerBlock.includes("recordPositionSnapshot"),
    "Normal path should call recordPositionSnapshot"
  );
  assert.ok(
    pollerBlock.includes("updatePnlAndCheckExits"),
    "Normal path should call updatePnlAndCheckExits"
  );
  assert.ok(
    pollerBlock.includes("getDeterministicCloseRule"),
    "Normal path should call getDeterministicCloseRule"
  );
});

// ─── Test 16: _managementBusy guard still at poller entry ──────────────────
test("PnL poller still has _managementBusy guard at entry", () => {
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  const guardBlock = indexSource.slice(pollerStart, pollerStart + 200);
  assert.ok(
    guardBlock.includes("_managementBusy"),
    "PnL poller should still guard with _managementBusy"
  );
  assert.ok(
    guardBlock.includes("_pnlPollBusy"),
    "PnL poller should still guard with _pnlPollBusy"
  );
  assert.ok(
    !guardBlock.includes("_screeningBusy"),
    "PnL poller should not guard on _screeningBusy"
  );
});

test("PnL poller uses confirmTicks consecutive confirmation", () => {
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  const pollerEnd = indexSource.indexOf("}, pnlPollIntervalMs);", pollerStart);
  const pollerBlock = indexSource.slice(pollerStart, pollerEnd + 20);
  assert.ok(pollerBlock.includes("confirmTicks"), "poller should read confirmTicks");
  assert.ok(pollerBlock.includes("confirmPeak(p.position, p.pnl_pct, confirmTicks)"), "poller should call confirmPeak");
  assert.ok(pollerBlock.includes("registerExitSignal(p.position, signal, confirmTicks)"), "poller should call registerExitSignal");
});

test("PnL poller closes directly after confirmed signal", () => {
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  const pollerEnd = indexSource.indexOf("}, pnlPollIntervalMs);", pollerStart);
  const pollerBlock = indexSource.slice(pollerStart, pollerEnd + 20);
  assert.ok(pollerBlock.includes("closing directly"), "poller should log closing directly");
  assert.ok(pollerBlock.includes("executeManagementActions([p], actMap, {})"), "poller should execute direct close path");
});

// ─── Test 17: No 'SL fast-path' log message in poller ──────────────────────
test("No 'SL fast-path' log message in poller (removed)", () => {
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  const pollerEnd = indexSource.indexOf("}, pnlPollIntervalMs);", pollerStart);
  const pollerBlock = indexSource.slice(pollerStart, pollerEnd + 20);
  assert.ok(
    !pollerBlock.includes("⚡ SL fast-path"),
    "SL fast-path log message should be REMOVED"
  );
});

// ─── Test 18: No '(screening)' PnL log tag in poller ───────────────────────
test("No '(screening)' PnL log tag in poller (removed)", () => {
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  const pollerEnd = indexSource.indexOf("}, pnlPollIntervalMs);", pollerStart);
  const pollerBlock = indexSource.slice(pollerStart, pollerEnd + 20);
  assert.ok(
    !pollerBlock.includes("(screening)"),
    "'(screening)' PnL log tag should be REMOVED"
  );
});

// ─── Test 19: Normal path (snapshot + exits) follows positions check ──
test("Normal path (snapshot + exits) follows positions check", () => {
  const posCheckIdx = indexSource.indexOf("if (!result?.positions?.length) return;");
  assert.ok(posCheckIdx >= 0, "positions length check should exist");
  const afterPosCheck = indexSource.slice(posCheckIdx);
  assert.ok(
    afterPosCheck.includes("recordPositionSnapshot(p.pool, p)"),
    "Normal path should still call recordPositionSnapshot"
  );
  assert.ok(
    afterPosCheck.includes("updatePnlAndCheckExits"),
    "Normal path should still call updatePnlAndCheckExits"
  );
});

// ─── Test 20: No early return between positions check and normal path ──────
test("No early return between positions check and normal path", () => {
  const posCheckIdx = indexSource.indexOf("if (!result?.positions?.length) return;");
  const snapshotIdx = indexSource.indexOf("recordPositionSnapshot");
  const between = indexSource.slice(posCheckIdx, snapshotIdx);
  const lines = between.split("\n").filter((l) => l.trim().startsWith("return;"));
  assert.ok(
    lines.length <= 1,
    `At most 1 return (positions check) between positions check and normal path — found ${lines.length}`
  );
});

// ─── Test 21: shutdown calls flushSnapshotsToDisk ─────────────────────────
test("shutdown calls flushSnapshotsToDisk", () => {
  assert.ok(
    indexSource.includes("flushSnapshotsToDisk"),
    "index.js should import and call flushSnapshotsToDisk in shutdown"
  );
  const shutdownIdx = indexSource.indexOf("async function shutdown(");
  assert.ok(shutdownIdx >= 0, "shutdown function not found");
  const shutdownBlock = indexSource.slice(shutdownIdx, shutdownIdx + 500);
  assert.ok(
    shutdownBlock.includes("flushSnapshotsToDisk"),
    "shutdown should call flushSnapshotsToDisk before process.exit"
  );
});

// ─── Test 22: getMyPositions errors are logged (not silently swallowed) ───
test("PnL poller logs getMyPosition errors instead of silent catch", () => {
  const pollerStart = indexSource.indexOf("const pnlPollInterval = setInterval(async () => {");
  // Only check the first 600 chars of the poller (the main getMyPositions call)
  const afterPoller = indexSource.slice(pollerStart, pollerStart + 600);
  const bareCatchCount = (afterPoller.match(/\.catch\(\(\) => null\)/g) || []).length;
  assert.ok(
    bareCatchCount === 0,
    `PnL poller main getMyPositions should not have silent .catch(() => null) — found ${bareCatchCount}`
  );
  assert.ok(
    afterPoller.includes("getMyPositions failed"),
    "PnL poller should log getMyPositions failures (not silently swallow)"
  );
});
// ─── Summary ──────────────────────────────────────────────────
console.log(`\n── Results: ${passed} passed, ${failed} failed, ${passed + failed} total ──`);
if (failed > 0) {
  console.log("\nFailures:");
  for (const f of failures) console.log(`  - ${f.name}: ${f.error}`);
  process.exit(1);
}
console.log("✅ All index.js tests passed");
process.exit(0);
