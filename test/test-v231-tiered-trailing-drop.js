import assert from "node:assert/strict";
import { proposedDrop } from "../scripts/simulate-tiered-trailing-drop.js";

assert.equal(proposedDrop(0.99), 0.5);
assert.equal(proposedDrop(1), 0.5);
assert.equal(proposedDrop(1.01), 1.5);
assert.equal(proposedDrop(4.99), 1.5);
assert.equal(proposedDrop(5), 2);
assert.equal(proposedDrop(9.99), 2);
assert.equal(proposedDrop(10), 2.5);
assert.equal(proposedDrop(15), 2.5);

console.log("v2.3.1 historical tiered trailing-drop tests passed");
