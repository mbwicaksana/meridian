/**
 * Tests for SL cooldown removal + fast-path REMOVAL.
 *
 * Change 1: Exit alerts no longer have cooldown — rely on _managementBusy only
 * Change 2: Fast-path block REMOVED — normal path always runs (no _screeningBusy early return)
 *
 * Source-level inspection tests — no network, no RPC.
 * Run: node test/test-sl-cooldown-fastpath.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const INDEX_SRC = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ❌ ${name}`);
    console.error(`     ${e.message}`);
  }
}

// Locate the PnL poller block (after getMyPositions, before cron.schedule)
const pollerStart = INDEX_SRC.indexOf("const pnlPollInterval = setInterval");
const pollerEnd = INDEX_SRC.indexOf("}, pnlPollIntervalMs);", pollerStart);
const POLLER_BLOCK = INDEX_SRC.slice(pollerStart, pollerEnd + 20);

// Locate the exit alert block (after updatePnlAndCheckExits, inside poller)
const exitAlertAnchor = POLLER_BLOCK.indexOf("const exit = updatePnlAndCheckExits");
const EXIT_ALERT_BLOCK = POLLER_BLOCK.slice(exitAlertAnchor, exitAlertAnchor + 900);

// Fast-path block was REMOVED — no extraction needed, tests verify absence in POLLER_BLOCK

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Change 1: Exit alert cooldown removed");
// ═══════════════════════════════════════════════════════════════

test("exit alert block does NOT have cooldown check", () => {
  assert.ok(
    !EXIT_ALERT_BLOCK.includes("cooldownMs"),
    "Exit alert block should NOT contain cooldownMs"
  );
  assert.ok(
    !EXIT_ALERT_BLOCK.includes("sinceLastTrigger"),
    "Exit alert block should NOT contain sinceLastTrigger"
  );
});

test("exit alert does NOT log 'cooldown' message", () => {
  assert.ok(
    !EXIT_ALERT_BLOCK.includes("cooldown ("),
    "Exit alert block should NOT log cooldown message"
  );
});

test("exit alert directly triggers management (no conditional)", () => {
  assert.ok(
    EXIT_ALERT_BLOCK.includes("_pollTriggeredAt = Date.now()"),
    "Should set _pollTriggeredAt"
  );
  assert.ok(
    EXIT_ALERT_BLOCK.includes("triggering management"),
    "Should log 'triggering management'"
  );
  assert.ok(
    EXIT_ALERT_BLOCK.includes("runManagementCycle"),
    "Should call runManagementCycle"
  );
});

test("exit alert still has break after trigger", () => {
  const breakIdx = EXIT_ALERT_BLOCK.indexOf("break;");
  assert.ok(breakIdx > -1, "Should have break after exit alert");
});

test("trailing TP confirmation path still intact", () => {
  assert.ok(
    EXIT_ALERT_BLOCK.includes("TRAILING_TP") &&
    EXIT_ALERT_BLOCK.includes("needs_confirmation") &&
    EXIT_ALERT_BLOCK.includes("shouldUsePnlRecheck") &&
    EXIT_ALERT_BLOCK.includes("continue;"),
    "Trailing TP confirmation path should be intact"
  );
});

test("deterministic rules still have cooldown (unchanged)", () => {
  const detRuleStart = POLLER_BLOCK.indexOf("const closeRule = getDeterministicCloseRule");
  const detRuleBlock = POLLER_BLOCK.slice(detRuleStart, detRuleStart + 600);
  assert.ok(
    detRuleBlock.includes("cooldownMs"),
    "Deterministic rules should still have cooldownMs"
  );
  assert.ok(
    detRuleBlock.includes("bypassCooldown"),
    "Deterministic rules should still have bypassCooldown for Rule 1 and 3"
  );
});

test("_managementBusy guard exists in runManagementCycle", () => {
  const mgmtStart = INDEX_SRC.indexOf("export async function runManagementCycle");
  const mgmtBlock = INDEX_SRC.slice(mgmtStart, mgmtStart + 200);
  assert.ok(
    mgmtBlock.includes("if (_managementBusy)"),
    "runManagementCycle should have _managementBusy guard"
  );
});

test("PnL poller still has _managementBusy guard at entry", () => {
  assert.ok(
    POLLER_BLOCK.includes("if (_managementBusy || _pnlPollBusy) return;"),
    "PnL poller should still have _managementBusy guard at entry"
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Change 2: Fast-path REMOVED — normal path always runs");
// ═══════════════════════════════════════════════════════════════

test("fast-path block does NOT exist (removed)", () => {
  assert.ok(
    !POLLER_BLOCK.includes("if (_screeningBusy) {"),
    "Fast-path 'if (_screeningBusy)' block should be REMOVED from PnL poller"
  );
});

test("no '⚡ SL fast-path' log message in poller", () => {
  assert.ok(
    !POLLER_BLOCK.includes("⚡ SL fast-path"),
    "SL fast-path log message should be REMOVED"
  );
});

test("no '(screening)' PnL log tag in poller", () => {
  assert.ok(
    !POLLER_BLOCK.includes("(screening)"),
    "'(screening)' PnL log tag should be REMOVED"
  );
});

test("normal path (recordPositionSnapshot + updatePnlAndCheckExits) runs unconditionally", () => {
  assert.ok(
    POLLER_BLOCK.includes("recordPositionSnapshot"),
    "Normal path should call recordPositionSnapshot"
  );
  assert.ok(
    POLLER_BLOCK.includes("updatePnlAndCheckExits"),
    "Normal path should call updatePnlAndCheckExits"
  );
  assert.ok(
    POLLER_BLOCK.includes("getDeterministicCloseRule"),
    "Normal path should call getDeterministicCloseRule"
  );
});

test("no early return between positions check and normal path", () => {
  const posCheckIdx = POLLER_BLOCK.indexOf("if (!result?.positions?.length) return;");
  const snapshotIdx = POLLER_BLOCK.indexOf("recordPositionSnapshot");
  assert.ok(posCheckIdx >= 0, "positions length check should exist");
  assert.ok(snapshotIdx > posCheckIdx, "recordPositionSnapshot should follow positions check");
  const between = POLLER_BLOCK.slice(posCheckIdx, snapshotIdx);
  const returnLines = between.split("\n").filter((l) => l.trim().startsWith("return;"));
  assert.ok(
    returnLines.length <= 1,
    `At most 1 return (positions check) between positions check and normal path — found ${returnLines.length}`
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log(failed === 0 ? "✅ All tests passed" : "❌ Some tests failed");
process.exit(failed === 0 ? 0 : 1);
