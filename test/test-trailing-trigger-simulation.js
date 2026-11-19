import assert from "node:assert/strict";
import { dynamicDrop, peakEligible, replay, trailingEligible } from "../scripts/simulate-trailing-trigger.js";

function row(pnl, id, at, reported = pnl) {
  return {
    pnl_pct: pnl,
    pnl_pct_derived: pnl,
    reported_pnl_pct: reported,
    position_value_usd: 100,
    scan_complete: true,
    pnl_pct_suspicious: false,
    source_observation_id: id,
    _observed_ms: at,
  };
}

assert.equal(dynamicDrop(1), 0.5);
assert.equal(dynamicDrop(4.99), 0.5);
assert.equal(dynamicDrop(5), 2);
assert.equal(dynamicDrop(9.99), 2);
assert.equal(dynamicDrop(10), 2.5);

assert.equal(peakEligible(row(-0.1, "negative", 0)), false);
assert.equal(trailingEligible(row(-0.1, "negative", 0)), true);

const rows = [
  row(1.2, "peak-1", 1_000),
  row(1.25, "peak-2", 2_000),
  row(0.7, "breach-1", 3_000),
  row(0.6, "breach-2", 4_000),
];
assert.ok(replay(rows, 1).signal, "1% arm should signal after arming at a sub-2% peak");
assert.equal(replay(rows, 2).signal, null, "2% arm must remain unarmed below 2%");

const tierTransition = replay([
  row(4.8, "r1", 1_000), row(4.9, "r2", 2_000),
  row(5.1, "r3", 3_000), row(5.2, "r4", 4_000),
], 1);
assert.equal(tierTransition.state.floor, 3.2, "crossing 5% must apply the wider 2pp dynamic tier");

const exactFreshness = replay([
  row(1.1, "f1", 1_000), row(1.2, "f2", 16_000),
  row(0.6, "f3", 17_000), row(0.5, "f4", 32_000),
], 1);
assert.ok(exactFreshness.signal, "observations exactly 15 seconds apart remain confirmable");

const stalePeak = replay([row(1.1, "s1", 1_000), row(1.2, "s2", 16_001)], 1);
assert.equal(stalePeak.state.peak, 0, "peak confirmation beyond 15 seconds must reset");

const signedRows = [
  row(2.2, "peak-a", 1_000),
  row(2.25, "peak-b", 2_000),
  row(-0.1, "signed-a", 3_000, 0.1),
  row(-0.2, "signed-b", 4_000, 0),
];
assert.ok(replay(signedRows, 2).signal, "armed trailing must confirm with reliable signed PnL");

console.log("trailing trigger simulation tests passed");
