import assert from "node:assert/strict";
import {
  proposedDrop,
  replayPolicy,
  signedTrailingEligible,
  v233Drop,
} from "../scripts/simulate-tiered-trailing-drop.js";

function row(pnl, second, id, overrides = {}) {
  return {
    pnl_pct: pnl,
    pnl_pct_derived: pnl,
    reported_pnl_pct: pnl,
    reported_pnl_authority_valid: true,
    position_value_usd: 100,
    pnl_pct_suspicious: false,
    price_missing: false,
    deposits_missing: false,
    valuation_complete: true,
    scan_complete: true,
    source_observation_id: id,
    _observed_ms: Date.parse("2026-08-30T00:00:00.000Z") + second * 1000,
    ...overrides,
  };
}

function replay(values, drop) {
  return replayPolicy(values.map(([pnl, second, id]) => row(pnl, second, id)), drop, signedTrailingEligible);
}

const subFiveOnly = [
  [1.2, 0, "peak-1"], [1.2, 1, "peak-2"],
  [0.7, 2, "floor-1"], [0.7, 3, "floor-2"],
];
assert.equal(replay(subFiveOnly, proposedDrop).signal, null);
assert.equal(replay(subFiveOnly, v233Drop).signal.pnl_pct, 0.7);

const bothSubFive = [
  [2.5, 0, "peak-1"], [2.5, 1, "peak-2"],
  [2, 2, "v233-1"], [2, 3, "v233-2"],
  [1, 4, "v232-1"], [1, 5, "v232-2"],
];
assert.equal(replay(bothSubFive, v233Drop).signal.pnl_pct, 2);
assert.equal(replay(bothSubFive, proposedDrop).signal.pnl_pct, 1);

const signedSubFive = [
  [1.2, 0, "peak-1"], [1.2, 1, "peak-2"],
  [0.7, 2, "v233-1"], [0.7, 3, "v233-2"],
  [-0.31, 4, "v232-1"], [-0.31, 5, "v232-2"],
];
assert.equal(replay(signedSubFive, v233Drop).signal.pnl_pct, 0.7);
assert.equal(replay(signedSubFive, proposedDrop).signal.pnl_pct, -0.31);

for (const [peak, floor] of [[1, 0.5], [5, 3], [10, 7.5]]) {
  const rows = [
    [peak, 0, `${peak}-peak-1`], [peak, 1, `${peak}-peak-2`],
    [floor, 2, `${peak}-floor-1`], [floor, 3, `${peak}-floor-2`],
  ];
  const v232 = replay(rows, proposedDrop);
  const v233 = replay(rows, v233Drop);
  assert.equal(v233.signal.pnl_pct, floor, `v2.3.3 boundary peak ${peak}`);
  assert.equal(v232.signal.pnl_pct, floor, `unchanged v2.3.2 boundary peak ${peak}`);
  assert.equal(v233.signal.observation_id, v232.signal.observation_id);
}

const fabricated = row(-100, 2, "bad", {
  pnl_pct_suspicious: true,
  price_missing: true,
  valuation_complete: false,
  position_value_usd: 0,
});
const fabricatedReplay = replayPolicy([
  row(1.2, 0, "peak-1"), row(1.2, 1, "peak-2"),
  fabricated, { ...fabricated, source_observation_id: "bad-2", _observed_ms: fabricated._observed_ms + 1000 },
], v233Drop, signedTrailingEligible);
assert.equal(fabricatedReplay.signal, null);

console.log("v2.3.3 deterministic policy replay tests passed");
