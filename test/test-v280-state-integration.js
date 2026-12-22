// Run only via meridian-audit-sandbox.cjs: real modules, disposable source-derived fixtures.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { tracked, observation } from "./test-v280-state-harness.js";

assert.equal(process.cwd(), "/work", "real-module tests require the audit sandbox");
assert.equal(fs.existsSync("/home/bayu/meridian"), false);
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-v280-state-"));
after(() => fs.rmSync(directory, { recursive: true, force: true }));
const statePath = path.join(directory, "registry.json");
const configPath = path.join(directory, "settings.json");
const gmgnPath = path.join(directory, "discovery.json");
process.env.MERIDIAN_STATE_PATH = statePath;
process.env.MERIDIAN_USER_CONFIG_PATH = configPath;
process.env.MERIDIAN_GMGN_CONFIG_PATH = gmgnPath;
const settings = { trailingTakeProfit: true, trailingTriggerPct: 1, trailingDropPct: 0.5,
  pnlConfirmTicks: 2, pnlSource: "rpc", solMode: false, pnlSanityMaxDiffPct: 5, stopLossPct: -12, emergencyPriceDropPct: -12 };
fs.writeFileSync(configPath, JSON.stringify(settings));
fs.writeFileSync(gmgnPath, "{}");
const { config, reloadManagementConfig, reloadScreeningThresholds } = await import("../config.js");
const state = await import("../state.js");
function seed(extra = {}) {
  fs.writeFileSync(statePath, JSON.stringify({ positions: { p: tracked(extra) }, recentEvents: [] }));
}
function reload(extra) {
  Object.assign(settings, extra);
  fs.writeFileSync(configPath, JSON.stringify(settings));
  const result = reloadManagementConfig();
  assert.equal(result.accepted, true, JSON.stringify(result.errors));
  reloadScreeningThresholds();
}
const tick = (module, id, pnl = 1.2) => module.evaluateTrailingExitV215("p", observation(id, pnl), config.pnl, config.management);

test("AC08 real config reload and fresh state module do not combine old/new policy evidence", async () => {
  seed();
  assert.equal(tick(state, "A", 1.4).pending_count, 1);
  reload({ trailingDropPct: 0.75 });
  const restarted = await import("../state.js?v280-restart");
  assert.equal(tick(restarted, "B").pending_count, 1);
  assert.equal(tick(restarted, "B"), null);
  reload({ minClaimAmount: 99 });
  assert.equal(tick(restarted, "C").needs_confirmation, false);
  const before = restarted.getTrackedPosition("p");
  reload({ trailingTriggerPct: 1.5 });
  assert.equal(tick(restarted, "D"), null);
  assert.deepEqual(restarted.getTrackedPosition("p"), before, "submitted intent remains intact");
});

test("real reload handles confirmTicks, source, valuation mode and enabled changes", () => {
  for (const change of [{ pnlConfirmTicks: 3 }, { pnlSource: "portfolio" }, { solMode: true }, { trailingTakeProfit: false }]) {
    reload({ pnlConfirmTicks: 2, pnlSource: "rpc", solMode: false, trailingTakeProfit: true });
    seed();
    tick(state, "A");
    reload(change);
    const b = tick(state, "B");
    if (change.trailingTakeProfit === false) {
      assert.equal(b, null);
      assert.equal(state.getTrackedPosition("p").pending_trailing_confirm_count, 0);
    } else assert.equal(b.pending_count, 1);
    assert.equal(state.getTrackedPosition("p").trailing_active, true);
    assert.equal(state.getTrackedPosition("p").peak_pnl_pct, 2);
  }
});

test("real persistence refuses corrupt registry and preserves it across mutation", () => {
  fs.writeFileSync(statePath, "{torn registry");
  assert.throws(() => state.trackPosition({ position: "new", pool: "pool" }));
  assert.equal(fs.readFileSync(statePath, "utf8"), "{torn registry");
});

test('age-tier config reload, restart, invalid edits and removal preserve exit authority',async()=>{
  const ageBasedTrailing={mode:'live',afterMinutes:60,triggerPct:3};
  reload({trailingTriggerPct:4,trailingTakeProfit:true,trailingDropPct:1,ageBasedTrailing,
    youngRepeatExposureCap:{mode:'live',maxConfirmedExposures:10,tokenAgeHoursBelow:24}});
  assert.deepEqual(config.management.ageBasedTrailing,ageBasedTrailing);
  assert.equal(config.screening.youngRepeatExposureCap.maxConfirmedExposures,10);
  seed({trailing_active:false,peak_pnl_pct:3.09,deployed_at:new Date(Date.now()-61*60000).toISOString()});
  const sample=id=>observation(id,2.05,{source_observed_at:new Date().toISOString()});
  assert.equal(state.evaluateTrailingExitV215('p',sample('1'),config.pnl,config.management).pending_count,1);
  reload({ageBasedTrailing:{...ageBasedTrailing,triggerPct:2.99}});
  const after=await import('../state.js?age-restart');
  assert.equal(after.evaluateTrailingExitV215('p',sample('2'),config.pnl,config.management).pending_count,1);
  reload({ageBasedTrailing:{...ageBasedTrailing,afterMinutes:0},stopLossPct:-15,emergencyPriceDropPct:-15});
  assert.equal(config.management.ageBasedTrailing.triggerPct,2.99);
  assert.equal(config.management.stopLossPct,-15);
  assert.equal(after.evaluateTrailingExitV215('p',sample('3'),config.pnl,config.management).needs_confirmation,false);
  reload({ageBasedTrailing:undefined,youngRepeatExposureCap:undefined});
  assert.equal(config.management.ageBasedTrailing.mode,'off');
  assert.equal(config.screening.youngRepeatExposureCap.mode,'off');
  assert.equal(after.getTrackedPosition('p').close_intent_active,true);
});

test("real state sync preserves missing positions by default, then verifies closure/recovery", async () => {
  seed();
  const options = { walletAddress: "wallet", prepareCloseAccounting: () => ({ success: true }) };
  assert.equal((await state.syncOpenPositions([], options)).unverified, 1);
  assert.equal(state.getTrackedPositions(true).length, 1);
  assert.equal((await state.syncOpenPositions([], { ...options,
    verifyMissing: () => ({ verified: true, closed: true }) })).closed, 1);
  assert.equal((await state.syncOpenPositions(["p"], { ...options,
    verifyPresent: () => ({ verified: true, closed: false }) })).reopened, 1);
  assert.equal(state.getTrackedPosition("p").initial_value_usd, 100);
});
