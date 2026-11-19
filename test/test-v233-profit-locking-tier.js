import assert from "node:assert/strict";
import {
  getDynamicTrailingDrop,
  getTrailingStopFloorPct,
} from "../state.js";
import { proposedDrop, v233Drop } from "../scripts/simulate-tiered-trailing-drop.js";

const management = { trailingDropPct: 0.5 };

for (const [peak, expected] of [
  [0.99, 0.5],
  [1, 0.5],
  [1.01, 0.5],
  [4.99, 0.5],
  [5, 2],
  [9.99, 2],
  [10, 2.5],
  [15, 2.5],
]) {
  assert.equal(getDynamicTrailingDrop(peak, management), expected, `production peak ${peak}`);
  assert.equal(v233Drop(peak), expected, `replay peak ${peak}`);
}

assert.equal(getDynamicTrailingDrop(Number.NaN, management), 0.5);
assert.equal(getDynamicTrailingDrop(undefined, undefined), 1);
assert.equal(getDynamicTrailingDrop(4.99, { trailingDropPct: 0.75 }), 0.75);
assert.equal(getDynamicTrailingDrop(5, { trailingDropPct: 0.75 }), 2);
assert.equal(proposedDrop(1.01), 1.5, "v2.3.2 replay baseline must remain available");

let floor = getTrailingStopFloorPct(1, management);
assert.equal(floor, 0.5);
floor = getTrailingStopFloorPct(1.01, management);
assert.equal(floor, 0.51);
floor = getTrailingStopFloorPct(4.99, management);
assert.equal(floor, 4.49);
floor = getTrailingStopFloorPct(5, management);
assert.equal(floor, 3, "5% tier transition must apply the 2pp dynamic drop");
floor = getTrailingStopFloorPct(5.02, management);
assert.equal(floor, 3.0199999999999996, "Pumpcat peak must use the 2pp tier");
floor = getTrailingStopFloorPct(6, management);
assert.equal(floor, 4);
floor = getTrailingStopFloorPct(7, management);
assert.equal(floor, 5);
floor = getTrailingStopFloorPct(9.99, management);
assert.equal(floor, 7.99);
floor = getTrailingStopFloorPct(10, management);
assert.equal(floor, 7.5, "10% tier transition must apply the 2.5pp dynamic drop");
floor = getTrailingStopFloorPct(11, management);
assert.equal(floor, 8.5);

assert.equal(getTrailingStopFloorPct(null, management), null);
assert.equal(getTrailingStopFloorPct(Number.NaN, management), null);
assert.equal(getTrailingStopFloorPct(1.1, management), 0.6000000000000001);

console.log("v2.3.3 profit-locking tier tests passed");
