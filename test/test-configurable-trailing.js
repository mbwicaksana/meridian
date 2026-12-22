import assert from "node:assert/strict";
import { getDynamicTrailingDrop, getTrailingStopFloorPct } from "../state.js";
import { ageBasedTrailingSettings, normalizeTrailingTiers } from "../trailing-tiers.js";
assert.equal(ageBasedTrailingSettings().mode,'off');
for (const invalid of [null, [], {mode:'automatic'}, {afterMinutes:0}, {afterMinutes:1.5}, {afterMinutes:'60'},
  {triggerPct:0}, {triggerPct:'3'}, {mode:'live',triggerPct:5}, {mode:'live',triggerPct:2.4}, {afterMinute:60}]) {
  assert.throws(()=>ageBasedTrailingSettings(invalid,4,2.5));
}
const settings = { trailingDropPct: 1, trailingDropTiers: [{ peakPct: 5, dropPct: 1 }, { peakPct: 10, dropPct: 1.5 }] };
for (const [peak, gap] of [[4, 1], [4.99, 1], [5, 1], [9.99, 1], [10, 1.5], [20, 1.5]]) {
  assert.equal(getDynamicTrailingDrop(peak, settings), gap);
  assert.equal(getTrailingStopFloorPct(peak, settings), peak - gap);
}
assert.equal(getDynamicTrailingDrop(5, {}), 2);
assert.equal(getDynamicTrailingDrop(10, {}), 2.5);
assert.equal(getDynamicTrailingDrop(10, { trailingDropAt10Pct: -1 }), 2.5);
console.log("Configurable trailing boundary tests passed");
const dynamic = { trailingDropPct: 0.5, trailingDropTiers: [
  { peakPct: 17, dropPct: 3 }, { peakPct: 3, dropPct: 0.8 }, { peakPct: 8, dropPct: 1.2 },
] };
for (const [peak, gap] of [[2.99, 0.5], [3, 0.8], [7.99, 0.8], [8, 1.2], [16.99, 1.2], [17, 3]]) {
  assert.equal(getDynamicTrailingDrop(peak, dynamic), gap);
}
assert.equal(getDynamicTrailingDrop(50, { trailingDropPct: 0.7, trailingDropTiers: [] }), 0.7);
for (const invalid of [null, {}, [{ peakPct: 1, dropPct: 0 }], [{ peakPct: -1, dropPct: 1 }],
  [{ peakPct: 1, dropPct: 1 }, { peakPct: 1, dropPct: 2 }]]) assert.equal(normalizeTrailingTiers(invalid), null);
