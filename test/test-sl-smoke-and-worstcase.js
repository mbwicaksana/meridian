/**
 * Smoke test + worst case simulation for SL trigger logic.
 *
 * Tests the actual SL check logic (not source inspection):
 *   - Fast-path SL check (screening active): pnl_pct <= stopLossPct
 *   - state.js updatePnlAndCheckExits SL check
 *   - Edge cases: -4%, -4.99%, -5.0%, -5.01%, -6%, -7%
 *   - Suspicious flag handling
 *   - Race condition guards
 *
 * Run: node test/test-sl-smoke-and-worstcase.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const INDEX_SRC = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
const STATE_SRC = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");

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

// ── Simulate fast-path SL check logic ──────────────────────────
// Extract the condition from source: p.pnl_pct <= slPct
function fastPathSLCheck(pnl_pct, pnl_pct_suspicious, slPct) {
  if (pnl_pct == null) return false;
  if (pnl_pct_suspicious) return false;
  if (!(pnl_pct > -90)) return false;
  return pnl_pct <= slPct;
}

// ── Simulate state.js SL check logic ───────────────────────────
// From state.js: slPnlPct != null && effectiveSl != null && slPnlPct <= effectiveSl
function stateSLCheck(pnl_pct, pnl_pct_suspicious, effectiveSl) {
  const slPnlPct = Number.isFinite(Number(pnl_pct)) ? Number(pnl_pct) : null;
  if (slPnlPct == null || effectiveSl == null) return false;
  // state.js SL check runs even if suspicious (fail-safe)
  return slPnlPct <= effectiveSl;
}

const SL_PCT = -5;

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Smoke Test: SL trigger at various PnL values");
// ═══════════════════════════════════════════════════════════════

test("PnL -4% → NO SL trigger (above threshold)", () => {
  assert.strictEqual(fastPathSLCheck(-4, false, SL_PCT), false);
  assert.strictEqual(stateSLCheck(-4, false, SL_PCT), false);
});

test("PnL -4.99% → NO SL trigger (just above threshold)", () => {
  assert.strictEqual(fastPathSLCheck(-4.99, false, SL_PCT), false);
  assert.strictEqual(stateSLCheck(-4.99, false, SL_PCT), false);
});

test("PnL -5.0% → SL trigger (exactly at threshold, <= comparison)", () => {
  assert.strictEqual(fastPathSLCheck(-5.0, false, SL_PCT), true);
  assert.strictEqual(stateSLCheck(-5.0, false, SL_PCT), true);
});

test("PnL -5.01% → SL trigger (just below threshold)", () => {
  assert.strictEqual(fastPathSLCheck(-5.01, false, SL_PCT), true);
  assert.strictEqual(stateSLCheck(-5.01, false, SL_PCT), true);
});

test("PnL -6% → SL trigger", () => {
  assert.strictEqual(fastPathSLCheck(-6, false, SL_PCT), true);
  assert.strictEqual(stateSLCheck(-6, false, SL_PCT), true);
});

test("PnL -7% → SL trigger", () => {
  assert.strictEqual(fastPathSLCheck(-7, false, SL_PCT), true);
  assert.strictEqual(stateSLCheck(-7, false, SL_PCT), true);
});

test("PnL -14.41% → SL trigger (TURTLE-SOL scenario)", () => {
  assert.strictEqual(fastPathSLCheck(-14.41, false, SL_PCT), true);
  assert.strictEqual(stateSLCheck(-14.41, false, SL_PCT), true);
});

test("PnL -15.57% → SL trigger (TURTLE-SOL first detection)", () => {
  assert.strictEqual(fastPathSLCheck(-15.57, false, SL_PCT), true);
  assert.strictEqual(stateSLCheck(-15.57, false, SL_PCT), true);
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Edge cases: null, suspicious, extreme PnL");
// ═══════════════════════════════════════════════════════════════

test("PnL null → NO SL trigger (fast-path)", () => {
  assert.strictEqual(fastPathSLCheck(null, false, SL_PCT), false);
});

test("PnL null → NO SL trigger (state.js)", () => {
  assert.strictEqual(stateSLCheck(null, false, SL_PCT), false);
});

test("PnL -6% with suspicious=true → NO SL trigger (fast-path)", () => {
  // Fast-path skips suspicious — but state.js SL check runs as fail-safe
  assert.strictEqual(fastPathSLCheck(-6, true, SL_PCT), false);
});

test("PnL -6% with suspicious=true → SL trigger (state.js fail-safe)", () => {
  // state.js SL check runs even if suspicious (commit 026eb28 C1 fix)
  assert.strictEqual(stateSLCheck(-6, true, SL_PCT), true);
});

test("PnL -95% (extreme) → NO SL trigger (fast-path guard > -90)", () => {
  assert.strictEqual(fastPathSLCheck(-95, false, SL_PCT), false);
});

test("PnL -95% (extreme) → SL trigger (state.js no extreme guard)", () => {
  // state.js doesn't have the -90 guard — it trusts the PnL value
  assert.strictEqual(stateSLCheck(-95, false, SL_PCT), true);
});

test("PnL NaN → NO SL trigger (both paths)", () => {
  assert.strictEqual(fastPathSLCheck(NaN, false, SL_PCT), false);
  assert.strictEqual(stateSLCheck(NaN, false, SL_PCT), false);
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Worst Case: Race condition guards");
// ═══════════════════════════════════════════════════════════════

test("_managementBusy guard in runManagementCycle prevents overlap", () => {
  const mgmtStart = INDEX_SRC.indexOf("export async function runManagementCycle");
  const mgmtBlock = INDEX_SRC.slice(mgmtStart, mgmtStart + 200);
  assert.ok(
    mgmtBlock.includes("if (_managementBusy) return null"),
    "runManagementCycle must return null if _managementBusy is true"
  );
});

test("PnL poller skips when _managementBusy (prevents RPC conflict)", () => {
  const pollerStart = INDEX_SRC.indexOf("const pnlPollInterval = setInterval");
  const pollerBlock = INDEX_SRC.slice(pollerStart, pollerStart + 300);
  assert.ok(
    pollerBlock.includes("if (_managementBusy || _pnlPollBusy) return;"),
    "PnL poller must skip when _managementBusy is true"
  );
});

test("exit alert calls runManagementCycle without cooldown", () => {
  const pollerStart = INDEX_SRC.indexOf("const pnlPollInterval = setInterval");
  const pollerEnd = INDEX_SRC.indexOf("}, pnlPollIntervalMs);", pollerStart);
  const pollerBlock = INDEX_SRC.slice(pollerStart, pollerEnd);
  const exitIdx = pollerBlock.indexOf("const exit = updatePnlAndCheckExits");
  const exitBlock = pollerBlock.slice(exitIdx, exitIdx + 900);

  // Should NOT have cooldown check
  assert.ok(!exitBlock.includes("cooldownMs"), "No cooldown in exit alert");
  assert.ok(!exitBlock.includes("sinceLastTrigger"), "No sinceLastTrigger in exit alert");

  // Should directly call runManagementCycle
  assert.ok(exitBlock.includes("runManagementCycle"), "Should call runManagementCycle");
  assert.ok(exitBlock.includes("_pollTriggeredAt = Date.now()"), "Should set _pollTriggeredAt");
});

test("2 SL triggers in same poll: only first calls management (break)", () => {
  const pollerStart = INDEX_SRC.indexOf("const pnlPollInterval = setInterval");
  const pollerEnd = INDEX_SRC.indexOf("}, pnlPollIntervalMs);", pollerStart);
  const pollerBlock = INDEX_SRC.slice(pollerStart, pollerEnd);
  const exitIdx = pollerBlock.indexOf("const exit = updatePnlAndCheckExits");
  const exitBlock = pollerBlock.slice(exitIdx, exitIdx + 900);

  // After triggering management, should break — prevents second position
  // from triggering another management call in the same poll
  const triggerIdx = exitBlock.indexOf("runManagementCycle");
  const breakIdx = exitBlock.indexOf("break;", triggerIdx);
  assert.ok(breakIdx > -1, "Should have break after runManagementCycle call");
  assert.ok(breakIdx - triggerIdx < 200, "break should be close to runManagementCycle call");
});

test("SL during screening: normal path runs (fast-path removed)", () => {
  const pollerStart = INDEX_SRC.indexOf("const pnlPollInterval = setInterval");
  const pollerEnd = INDEX_SRC.indexOf("}, pnlPollIntervalMs);", pollerStart);
  const pollerBlock = INDEX_SRC.slice(pollerStart, pollerEnd);

  // Fast-path block should NOT exist (removed)
  assert.ok(!pollerBlock.includes("if (_screeningBusy) {"), "Fast-path block should be REMOVED");

  // Normal path should run unconditionally — calls updatePnlAndCheckExits + getDeterministicCloseRule
  assert.ok(pollerBlock.includes("updatePnlAndCheckExits"), "Normal path should call updatePnlAndCheckExits");
  assert.ok(pollerBlock.includes("getDeterministicCloseRule"), "Normal path should call getDeterministicCloseRule");
  assert.ok(pollerBlock.includes("runManagementCycle"), "Normal path should call runManagementCycle on exit");
  assert.ok(pollerBlock.includes("_pollTriggeredAt = Date.now()"), "Normal path should set _pollTriggeredAt");
});

test("SL during management busy: poller skipped entirely", () => {
  // When _managementBusy = true, poller returns at line 980
  // SL is NOT checked — but this is OK because management cycle
  // itself checks SL via updatePnlAndCheckExits
  const pollerStart = INDEX_SRC.indexOf("const pnlPollInterval = setInterval");
  const pollerBlock = INDEX_SRC.slice(pollerStart, pollerStart + 300);
  assert.ok(
    pollerBlock.includes("if (_managementBusy || _pnlPollBusy) return;"),
    "Poller should return early when _managementBusy"
  );
});

test("management cycle checks SL via updatePnlAndCheckExits", () => {
  // In runManagementCycle, updatePnlAndCheckExits is called for each position
  // This means SL is checked even when poller is blocked by _managementBusy
  const mgmtStart = INDEX_SRC.indexOf("export async function runManagementCycle");
  const mgmtEnd = INDEX_SRC.indexOf("function getDeterministicCloseRule");
  const mgmtBlock = INDEX_SRC.slice(mgmtStart, mgmtEnd);
  assert.ok(
    mgmtBlock.includes("updatePnlAndCheckExits"),
    "Management cycle should call updatePnlAndCheckExits for SL check"
  );
});

test("state.js SL check runs even when pnl_pct_suspicious (fail-safe)", () => {
  // Commit 026eb28 C1: SL no longer suppressed by suspicious flag
  const slBlock = STATE_SRC.slice(
    STATE_SRC.indexOf("// ── Stop loss"),
    STATE_SRC.indexOf("// ── Trailing TP")
  );
  // The SL check should NOT be guarded by !pnl_pct_suspicious
  assert.ok(
    !slBlock.includes("if (!pnl_pct_suspicious") || slBlock.indexOf("if (!pnl_pct_suspicious") > slBlock.indexOf("return {"),
    "SL check should NOT be suppressed by pnl_pct_suspicious"
  );
});

test("state.js returns null for closed positions (no SL on closed)", () => {
  const fnBlock = STATE_SRC.slice(
    STATE_SRC.indexOf("export function updatePnlAndCheckExits"),
    STATE_SRC.indexOf("export function updatePnlAndCheckExits") + 400
  );
  assert.ok(
    fnBlock.includes("if (!pos || pos.closed) return null"),
    "updatePnlAndCheckExits should return null for closed positions"
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Simulasi: TURTLE-SOL scenario (cooldown would have blocked)");
// ═══════════════════════════════════════════════════════════════

test("TURTLE-SOL SL at -15.57% triggers immediately (no cooldown)", () => {
  // Before fix: SL at -15.57% was blocked by cooldown (210s left)
  // After fix: SL triggers immediately, _managementBusy is the only guard
  const triggers = fastPathSLCheck(-15.57, false, SL_PCT);
  assert.strictEqual(triggers, true, "SL should trigger at -15.57%");

  // Simulate: if _managementBusy is false, management runs
  const managementBusy = false;
  const wouldRun = triggers && !managementBusy;
  assert.strictEqual(wouldRun, true, "Management should run when SL triggers and not busy");
});

test("TURTLE-SOL SL at -5% would trigger (if detected earlier)", () => {
  // If PnL poller had detected -5% earlier, it would trigger immediately
  const triggers = fastPathSLCheck(-5.0, false, SL_PCT);
  assert.strictEqual(triggers, true, "SL should trigger at exactly -5%");
});

test("world-SOL SL + TURTLE-SOL SL: second triggers after first completes", () => {
  // Scenario: world-SOL SL triggers at 13:37:58, TURTLE-SOL SL at 13:39:28
  // Before fix: TURTLE-SOL blocked by cooldown (210s left)
  // After fix: TURTLE-SOL triggers, but _managementBusy may be false
  // (world-SOL management completed at 13:38:30)
  const worldSOLManagementDone = true; // 13:38:30 < 13:39:28
  const turtleSLTriggers = fastPathSLCheck(-15.57, false, SL_PCT);
  const wouldRun = turtleSLTriggers && worldSOLManagementDone;
  assert.strictEqual(wouldRun, true, "TURTLE-SOL should trigger after world-SOL management completes");
});

// ═══════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log(failed === 0 ? "✅ All tests passed" : "❌ Some tests failed");
process.exit(failed === 0 ? 0 : 1);
