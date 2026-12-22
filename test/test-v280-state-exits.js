import assert from "node:assert/strict";
import vm from "node:vm";
import { test } from "node:test";
import { memory, tracked, management, observation, install, source, EPOCH } from "./test-v280-state-harness.js";

function tick(h, id, pnl = 1.2, mgmt = management(), config = { confirmTicks: 2, source: "rpc" }) {
  return h.context.evaluateTrailingExitV215("p", observation(id, pnl), config, mgmt);
}

test("AC08: drop reload discards A, seeds B and needs distinct C", () => {
  const h = memory();
  assert.equal(tick(h, "A", 1.4, management({ trailingDropPct: 0.5 })).pending_count, 1);
  const restarted = memory(h.snapshot().positions.p);
  const b = tick(restarted, "B");
  assert.equal(b.needs_confirmation, true);
  assert.equal(b.pending_count, 1);
  assert.equal(tick(restarted, "B"), null);
  assert.equal(tick(restarted, "C").needs_confirmation, false);
});

for (const [name, mgmt, pnl] of [
  ["trigger", { trailingTriggerPct: 1.5 }, {}],
  ["valuation mode", { solMode: true }, {}],
  ["authority threshold", { pnlSanityMaxDiffPct: 3 }, {}],
  ["source", {}, { source: "portfolio" }],
  ["confirm ticks", {}, { confirmTicks: 3 }],
]) {
  test(`relevant ${name} change starts fresh trailing evidence`, () => {
    const h = memory();
    tick(h, "A");
    const b = tick(h, "B", 1.2, management(mgmt), { confirmTicks: 2, source: "rpc", ...pnl });
    assert.equal(b.pending_count, 1);
    assert.equal(b.needs_confirmation, true);
    assert.equal(h.snapshot().positions.p.peak_pnl_pct, 2);
    assert.equal(h.snapshot().positions.p.trailing_active, true);
  });
}

test("disable/re-enable invalidates pending evidence, not armed status or peak", () => {
  const h = memory();
  tick(h, "A");
  assert.equal(tick(h, "B", 1.2, management({ trailingTakeProfit: false })), null);
  assert.equal(h.snapshot().positions.p.pending_trailing_confirm_count, 0);
  assert.equal(h.snapshot().positions.p.trailing_active, true);
  assert.equal(tick(h, "C").pending_count, 1);
});

test("a relevant reload invalidates evidence even when its first tick has no PnL", () => {
  const h = memory();
  tick(h, "A");
  assert.equal(tick(h, "invalid", Number.NaN, management({ trailingTakeProfit: false })), null);
  assert.equal(h.snapshot().positions.p.pending_trailing_confirm_count, 0);
  assert.equal(tick(h, "B").pending_count, 1);
});

test("legacy pending without policy identity is invalidated only once", () => {
  const h = memory(tracked({ pending_trailing_started_at: new Date(EPOCH).toISOString(),
    pending_trailing_current_pnl_pct: 1.2, pending_trailing_confirm_count: 1, pending_trailing_observation_id: "legacy" }));
  assert.equal(tick(h, "B").pending_count, 1);
  assert.equal(tick(h, "C").needs_confirmation, false);
});

test("unrelated reload keeps evidence; policy identity excludes instantaneous peak/floor", () => {
  for (const [from, to, value] of [[2, 2.1, 1.2], [4.9, 5, 2.9], [9.9, 10, 7.4]]) {
    const h = memory(tracked({ peak_pnl_pct: from }));
    tick(h, "A", value);
    const state = h.snapshot();
    state.positions.p.peak_pnl_pct = to;
    h.replace(state);
    assert.equal(tick(h, "B", value, management({ minClaimAmount: 99 })).needs_confirmation, false);
    assert.equal(h.snapshot().positions.p.trailing_stop_floor_pct, to - h.context.getDynamicTrailingDrop(to, management()));
  }
});

test("relevant reload retains submitted close intent and its pending trigger", () => {
  const h = memory(tracked({ close_intent_active: true, pending_close_trigger: "TRAILING_TP" }));
  const before = h.snapshot();
  assert.equal(tick(h, "A", 1.2, management({ trailingDropPct: 0.5 })), null);
  assert.deepEqual(h.snapshot(), before);
});

test("unchanged policy still expires stale confirmation windows", () => {
  const h = memory();
  tick(h, "A");
  h.at(16_000);
  assert.equal(tick(h, "B").pending_count, 1);
});

for (const armed of [false, true]) {
  for (const age of [239, 239.9, 240, 241]) {
    test(`AC07: full evaluators and scheduled dispatch agree, armed=${armed}, age=${age}`, () => {
      const h = memory(tracked({ trailing_active: armed, peak_pnl_pct: armed ? 2 : 0.2 }));
      const p = observation("tick", armed ? 1.8 : 0.2, { age_minutes: age });
      const mgmt = management();
      h.context._confirmedStops = new Map();
      install(h.context, "index.js", ["evaluateStagnationExit", "getDeterministicCloseRule", "prioritizeConfirmedStop"]);
      const a = h.context.evaluateStagnationExit(h.snapshot().positions.p, p, mgmt);
      const b = h.context.updatePnlAndCheckExits("p", p, mgmt);
      assert.equal(b?.action ?? null, armed ? null : "STAGNATION");
      assert.equal(a?.details.stagnation_last_resort ?? null, b?.stagnation_details.stagnation_last_resort ?? null);
      // Execute the actual scheduled classification/dispatch block, no scheduler or transactions.
      const text = source("index.js");
      const start = text.indexOf("    const confirmTicksV215 =", text.indexOf("const positionData = positions.map"));
      const end = text.indexOf("    // \u2500\u2500 Build JS report", start);
      assert.ok(start >= 0 && end > start);
      Object.assign(h.context, { config: { management: mgmt, pnl: { confirmTicks: 2 } }, positionData: [p], livePositions: {}, protectionScan: {},
        coordinatePositiveExit: () => {}, evaluateDirectTPV215: () => null,
        confirmAutomaticStopLoss: () => null, evaluateAndPersistGuard: () => null,
      });
      vm.runInContext(`${text.slice(start, end)}; globalThis.dispatch = actionMap.get('p');`, h.context, { timeout: 1000 });
      assert.equal(h.context.dispatch.action, armed ? "STAY" : "CLOSE");
    });
  }
}

test("null ceiling stays disabled and earlier protective exits retain priority", () => {
  const h = memory(tracked({ trailing_active: false, peak_pnl_pct: 1.1 }));
  assert.equal(h.context.updatePnlAndCheckExits("p", observation("n", 1.1), management({ trailingTakeProfit: false, stagnationMaxAgeMinutes: null })), null);
  assert.equal(h.context.updatePnlAndCheckExits("p", observation("sl", -13), management()).action, "STOP_LOSS");
  assert.equal(h.context.updatePnlAndCheckExits("p", observation("yield", 1.8, { fee_per_tvl_24h: 0.1 }), management()).action, "LOW_YIELD");
  const oor = memory(tracked({ out_of_range_since: new Date(EPOCH - 60 * 60_000).toISOString() }));
  assert.equal(oor.context.updatePnlAndCheckExits("p", observation("oor", 1.8, {
    in_range: false, active_bin: 3, lower_bin: 1, upper_bin: 2,
  }), management()).action, "OUT_OF_RANGE");
});

test("both stagnation evaluators reject invalid ceilings instead of falling through", () => {
  for (const ceiling of [0, 120, 240.5, "invalid"]) {
    const h = memory(tracked({ trailing_active: false, peak_pnl_pct: 0.2 }));
    install(h.context, "index.js", ["evaluateStagnationExit"]);
    const mgmt = management({ stagnationMaxAgeMinutes: ceiling });
    assert.equal(h.context.evaluateStagnationExit(h.snapshot().positions.p, observation("a", 0.2), mgmt), null);
    assert.equal(h.context.updatePnlAndCheckExits("p", observation("a", 0.2), mgmt), null);
  }
});

test("trigger and tier boundaries retain 1 / 0.75 / 2 / 2.5 semantics", () => {
  for (const [peak, drop] of [[0.99, 0.75], [1, 0.75], [4.99, 0.75], [5, 2], [9.99, 2], [10, 2.5]]) {
    const h = memory(tracked({ peak_pnl_pct: peak, trailing_active: false }));
    tick(h, "arm", peak);
    assert.equal(h.snapshot().positions.p.trailing_active, peak >= 1);
    assert.equal(h.context.getDynamicTrailingDrop(peak, management()), drop);
  }
});

const agePolicy = management({ trailingTriggerPct:4, trailingDropPct:1,
  ageBasedTrailing:{mode:'live',afterMinutes:60,triggerPct:3},
  trailingDropTiers:[{peakPct:5,dropPct:1},{peakPct:10,dropPct:1.5}], stopLossPct:-15 });
const aged = (ms,peak,extra={}) => memory(tracked({deployed_at:new Date(EPOCH-ms).toISOString(),
  peak_pnl_pct:peak,trailing_active:false,...extra}));

test('both poll and scheduled paths use the exact age of the current position, not mint or rounded API age',()=>{
  for (const [age,peak,armed] of [[3599999,3.99,false],[3599999,4,true],[3600000,2.99,false],[3600000,3,true],[3600001,3.1,true]]) {
    for (const scheduled of [false,true]) {
      const h=aged(age,peak,{token_age_hours_at_deploy:200});
      const p=observation('now',peak,{age_minutes:age<3600000?600:0});
      if (scheduled) h.context.updatePnlAndCheckExits('p',p,agePolicy);
      else h.context.evaluateTrailingExitV215('p',p,{confirmTicks:2},agePolicy);
      assert.equal(h.snapshot().positions.p.trailing_active,armed);
    }
  }
  for(const overrides of [{deployed_at:null},{deployed_at:'invalid'},{deployed_at:new Date(EPOCH+1).toISOString()},{peak_authority_version:null}]) {
    const h=aged(7200000,3.5,overrides);
    tick(h,'one',2,agePolicy);
    h.context.updatePnlAndCheckExits('p',observation('two',2),agePolicy);
    assert.equal(h.snapshot().positions.p.trailing_active,false);
  }
});

test('a verified earlier peak can arm at 60m, but stale, duplicated or conflicting evidence cannot close',()=>{
  const h=aged(3600000,3.1);
  const run=(id,pnl,extra={})=>h.context.evaluateTrailingExitV215('p',observation(id,pnl,extra),{confirmTicks:2},agePolicy);
  assert.equal(run('young',1,{source_observed_at:new Date(EPOCH-1).toISOString()}),null);
  assert.equal(h.snapshot().positions.p.trailing_active,false);
  assert.equal(run('one',2.1).pending_count,1);
  assert.equal(run('one',2.1),null);
  assert.equal(run('two',2,{reported_pnl_pct:10}).blocked,true);
  assert.equal(run('three',2).pending_count,1);
  assert.equal(run('old',2,{source_observed_at:new Date(EPOCH-16000).toISOString()}).blocked,true);
  assert.equal(run('four',2).pending_count,1);
  assert.equal(run('bounce',2.11),null);
  assert.equal(run('five',1).pending_count,1);
  h.at(3000);
  const result=run('six',.5,{source_observed_at:new Date(EPOCH+3000).toISOString()});
  assert.equal(result.action,'TRAILING_TP');assert.equal(result.needs_confirmation,false);
  assert.equal(h.snapshot().positions.p.close_intent_active,true);
  assert.equal(run('seven',1),null);
});

test('a position already armed before minute 60 retains pending evidence across the age boundary',()=>{
  const h=aged(3599000,4.5);
  assert.equal(tick(h,'first',3.5,agePolicy).pending_count,1);
  h.at(2000);
  const second=h.context.evaluateTrailingExitV215('p',observation('second',3.49,{source_observed_at:new Date(EPOCH+2000).toISOString()}),
    {confirmTicks:2,source:'rpc'},agePolicy);
  assert.equal(second.needs_confirmation,false);
  const emergency=aged(3600000,3.5);
  assert.equal(emergency.context.updatePnlAndCheckExits('p',observation('stop',-16),agePolicy).action,'STOP_LOSS');
});
