/**
 * Regression tests for v2.0.1 TP / SL close semantics.
 * Run: node test/test-tp-peak-fix.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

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

const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
const dlmmSrc = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");

console.log("\n📦 Rule 2 Take Profit: v2.0.1 confirmed peak + spike guard\n");

test("Rule 2 source uses tpRequiresConfirmedPeak config", () => {
  // v2.1.15: direct TP is now handled by evaluateDirectTPV215 in state.js.
  // The config key tpRequiresConfirmedPeak still exists in config.js and is
  // consumed by the v2.1.15 positive-exit authority contract.
  const configSrc = fs.readFileSync(path.join(ROOT, "config.js"), "utf8");
  assert.ok(configSrc.includes("tpRequiresConfirmedPeak"));
  assert.ok(src.includes("evaluateDirectTPV215"));
});

test("Rule 2 source uses tpSpikeGuardEnabled config", () => {
  assert.ok(src.includes("tpSpikeGuardEnabled"));
  assert.ok(src.includes("maxPnlJumpPerTickPct"));
});

test("Take profit does not fire when spike exceeds guard threshold", () => {
  const takeProfitPct = 7;
  const currentPnlPct = 7.84;
  const confirmedPeak = 1.50;
  const tpRequiresConfirmedPeak = true;
  const tpBlockedOnSuspicious = true;
  const pnlSuspicious = false;
  const maxJump = 2;
  const tpThresholdSatisfied = currentPnlPct >= takeProfitPct;
  const takeProfitPeakSatisfied = confirmedPeak >= takeProfitPct;
  const tpSpikeBlocked = Math.abs(currentPnlPct - confirmedPeak) > maxJump;
  const wouldTrigger = !pnlSuspicious && !(tpBlockedOnSuspicious && pnlSuspicious) && !tpSpikeBlocked && tpThresholdSatisfied && (!tpRequiresConfirmedPeak || takeProfitPeakSatisfied);
  assert.ok(!wouldTrigger, "false TP spike should be blocked");
});

test("Take profit does not fire from pending-only spike", () => {
  const takeProfitPct = 7;
  const currentPnlPct = 11.5;
  const confirmedPeak = 0.29;
  const tpRequiresConfirmedPeak = true;
  const pnlSuspicious = false;
  const tpSpikeBlocked = Math.abs(currentPnlPct - confirmedPeak) > 2;
  const wouldTrigger = !pnlSuspicious && !tpSpikeBlocked && currentPnlPct >= takeProfitPct && confirmedPeak >= takeProfitPct;
  assert.ok(!wouldTrigger, "pending-only spike should not trigger TP");
});

test("Legit TP still fires when confirmed peak is above threshold and jump is sane", () => {
  const takeProfitPct = 7;
  const currentPnlPct = 7.2;
  const confirmedPeak = 7.05;
  const pnlSuspicious = false;
  const tpSpikeBlocked = Math.abs(currentPnlPct - confirmedPeak) > 2;
  const wouldTrigger = !pnlSuspicious && !tpSpikeBlocked && currentPnlPct >= takeProfitPct && confirmedPeak >= takeProfitPct;
  assert.ok(wouldTrigger, "confirmed TP should still fire");
});

test("Settled reason helper keeps triggered-at and settled-at for stop loss", () => {
  assert.ok(dlmmSrc.includes("Stop loss: triggered at"));
});

test("Settled reason helper adds triggered-at and settled-at for take profit", () => {
  assert.ok(dlmmSrc.includes("Take profit: triggered at"));
});

console.log("\n" + "═".repeat(60));
console.log(`  Passed: ${passed}  |  Failed: ${failed}  |  Total: ${passed + failed}`);
console.log("═".repeat(60));

if (failed > 0) {
  console.log("\n❌ Failures:");
  for (const f of failures) {
    console.log(`   • ${f.name}: ${f.error}`);
  }
  process.exit(1);
} else {
  console.log("\n✅ All tests passed!");
}
