import assert from "node:assert/strict";
import {
  currentDrop,
  positiveEligible,
  proposedDrop,
  replayPolicy,
  signedTrailingEligible,
} from "../scripts/simulate-tiered-trailing-drop.js";

function row(pnl, second, id) {
  return {
    pnl_pct: pnl,
    pnl_pct_derived: pnl,
    reported_pnl_pct: pnl,
    position_value_usd: 100,
    pnl_pct_suspicious: false,
    price_missing: false,
    deposits_missing: false,
    scan_complete: true,
    source_observation_id: id,
    _observed_ms: Date.parse(`2026-08-27T00:00:${String(second).padStart(2, "0")}.000Z`),
  };
}

assert.equal(currentDrop(4.99), 0.5);
assert.equal(currentDrop(5), 1);
assert.equal(currentDrop(10), 1.5);
assert.equal(proposedDrop(1), 0.5);
assert.equal(proposedDrop(1.01), 1.5);
assert.equal(proposedDrop(5), 2);
assert.equal(proposedDrop(10), 2.5);

const exactActivation = replayPolicy([
  row(1, 0, "a"), row(1, 1, "b"), row(0.6, 2, "c"), row(0.5, 3, "d"), row(0.5, 4, "e"),
], proposedDrop);
assert.equal(exactActivation.state.armedPeak, 1);
assert.equal(exactActivation.state.initialFloor, 0.5);
assert.equal(exactActivation.signal.pnl_pct, 0.5);

const jumpedActivation = replayPolicy([
  row(1.1, 0, "a"), row(1.1, 1, "b"), row(0.2, 2, "c"), row(0.1, 3, "d"),
], proposedDrop);
assert.equal(jumpedActivation.state.armedPeak, 1.1);
assert.ok(Math.abs(jumpedActivation.state.initialFloor - (-0.4)) < 1e-12);
assert.equal(jumpedActivation.signal, null, "positive-exit authority must reject nonpositive confirmation evidence");

const signedActivation = replayPolicy([
  row(1.1, 0, "a"), row(1.1, 1, "b"), row(-0.5, 2, "c"), row(-0.5, 3, "d"),
], proposedDrop, signedTrailingEligible);
assert.equal(signedActivation.signal.pnl_pct, -0.5);

const positiveOnlyActivation = replayPolicy([
  row(1.1, 0, "a"), row(1.1, 1, "b"), row(-0.5, 2, "c"), row(-0.5, 3, "d"),
], proposedDrop, positiveEligible);
assert.equal(positiveOnlyActivation.signal, null);

const fabricatedRow = row(-100, 2, "bad");
Object.assign(fabricatedRow, {
  pnl_pct_suspicious: true,
  price_missing: true,
  position_value_usd: 0,
});
const fabricatedReplay = replayPolicy([
  row(1.1, 0, "a"), row(1.1, 1, "b"), fabricatedRow, { ...fabricatedRow, source_observation_id: "bad-2", _observed_ms: fabricatedRow._observed_ms + 1000 },
], proposedDrop, signedTrailingEligible);
assert.equal(fabricatedReplay.signal, null);

const belowTrigger = replayPolicy([row(0.9, 0, "a"), row(0.9, 1, "b")], proposedDrop);
assert.equal(belowTrigger.state.armed, false);

console.log("v2.3.1 tiered trailing replay tests passed");
