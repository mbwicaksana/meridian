import assert from "node:assert/strict";
import { reanchorDeployRetryRange } from "../deploy-retry-range.js";

// Both upward and downward price moves retain 60 below / zero above.
for (const active of [-550, -530, 100]) {
  const range = reanchorDeployRetryRange(active, 60);
  assert.equal(range.maxBinId, active);
  assert.equal(range.maxBinId - range.minBinId, 60);
}
for (const args of [[NaN, 60], [null, 60], [10, -1], [10, 70], [10, 1.5]]) {
  assert.throws(() => reanchorDeployRetryRange(...args));
}
console.log("Deploy retry range regression passed");
