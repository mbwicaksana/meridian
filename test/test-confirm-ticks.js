import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-confirm-"));
process.env.MERIDIAN_USER_CONFIG_PATH = path.join(ROOT, "user-config.json");
process.env.MERIDIAN_GMGN_CONFIG_PATH = path.join(ROOT, "gmgn-config.json");

const realState = path.join(ROOT, "state.json");
const backupState = fs.existsSync(realState) ? fs.readFileSync(realState, "utf8") : null;

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.message}`);
  }
}

function restoreState() {
  if (backupState == null) {
    fs.rmSync(realState, { force: true });
    return;
  }
  fs.writeFileSync(realState, backupState);
}

try {
  const state = await import("../state.js");
  const { trackPosition, getTrackedPosition, confirmPeak, registerExitSignal, updateLowestPnlObservation } = state;

  console.log("\n📦 confirmTicks");

  const pos = "TestPos1111111111111111111111111111111111111";
  trackPosition({ position: pos, pool: "Pool", pool_name: "TEST-SOL", strategy: "bid_ask", amount_sol: 1 });

  test("confirmPeak needs 2 ticks by default", () => {
    assert.strictEqual(confirmPeak(pos, 8, 2), false);
    assert.strictEqual(confirmPeak(pos, 8.5, 2), true);
    assert.ok((getTrackedPosition(pos)?.peak_pnl_pct ?? 0) >= 8.5);
  });

  test("tracked position persists the lowest reliable observed PnL", () => {
    const management = { trailingTakeProfit: false, trailingTriggerPct: 3, stopLossPct: -100, outOfRangeWaitMinutes: 30, minFeePerTvl24h: 0 };
    state.updatePnlAndCheckExits(pos, { pnl_pct: -2.5, pnl_true_usd: -1.25, pnl_pct_suspicious: false, in_range: true }, management);
    state.updatePnlAndCheckExits(pos, { pnl_pct: -1, pnl_pct_suspicious: false, in_range: true }, management);
    state.updatePnlAndCheckExits(pos, { pnl_pct: -90, pnl_pct_suspicious: true, in_range: true }, management);
    assert.equal(state.getTrackedPosition(pos)?.lowest_pnl_pct, -2.5);
    assert.equal(state.getTrackedPosition(pos)?.lowest_pnl_usd, -1.25);
  });

  test("fast poll observations update lowest PnL without exit evaluation", () => {
    assert.equal(updateLowestPnlObservation(pos, { pnl_pct: -3.5, pnl_true_usd: -1.75, pnl_pct_suspicious: false }), true);
    assert.equal(updateLowestPnlObservation(pos, { pnl_pct: -99, pnl_true_usd: -50, pnl_pct_suspicious: true }), false);
    assert.equal(updateLowestPnlObservation(pos, { pnl_pct: null, pnl_true_usd: null }), false);
    assert.equal(getTrackedPosition(pos)?.lowest_pnl_pct, -3.5);
    assert.equal(getTrackedPosition(pos)?.lowest_pnl_usd, -1.75);
  });

test("confirmPeak resets when candidate falls below current peak", () => {
  confirmPeak(pos, 10, 2);
  confirmPeak(pos, 9, 2);
  assert.strictEqual(getTrackedPosition(pos)?.pending_peak_confirm_count ?? 1, 1);
});

  test("registerExitSignal needs consecutive matching ticks", () => {
    let r = registerExitSignal(pos, "STOP_LOSS", 2);
    assert.strictEqual(r.fire, false);
    r = registerExitSignal(pos, "STOP_LOSS", 2);
    assert.strictEqual(r.fire, true);
  });

  test("registerExitSignal resets on signal clear", () => {
    registerExitSignal(pos, "RULE_5", 2);
    registerExitSignal(pos, null, 2);
    assert.strictEqual(getTrackedPosition(pos)?.pending_exit_count ?? 0, 0);
  });
} finally {
  restoreState();
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
process.exit(failed > 0 ? 1 : 0);
