import assert from "node:assert/strict";
import { computeBinsBelow } from "../tools/bins-helper.js";
const policy = {80: 10, 100: 10};
for (const step of [50,80,100,125,200]) {
  for (const vol of [2,6,15]) {
    const args = [vol,step,35,50,2,15];
    const base = computeBinsBelow(...args);
    assert.equal(computeBinsBelow(...args,policy),base+(policy[step]??0));
    assert.equal(computeBinsBelow(...args,{[step]:0}),base);
    assert.equal(computeBinsBelow(...args,{[step]:20}),base+20);
  }
}
for (const invalid of [null, [], false, {80:-1}, {80:1.5}, {80:"10"}, {"0":10}, {"080":10}]) {
  assert.throws(()=>computeBinsBelow(6,80,35,50,2,15,invalid));
}
// Repeated fresh validations recompute from base, rather than accumulating offsets.
assert.equal(computeBinsBelow(15,80,35,50,2,15,policy),60);
assert.equal(computeBinsBelow(15,80,35,50,2,15,policy),60);
console.log("Auto-bin offset tests passed");
