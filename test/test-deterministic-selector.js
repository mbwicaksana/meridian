import assert from "node:assert/strict";
import { selectDeterministicCandidate } from "../deterministic-selector.js";
const a = "11111111111111111111111111111111", b = "22222222222222222222222222222222";
const pool = (id, fee = 1) => ({ pool: id, base: { mint: a }, fee_active_tvl_ratio: fee, volume_window: 500, organic_score: 60 });
const run = (candidates, extra = {}) => selectDeterministicCandidate({ candidates, settings: { min: 1 }, ...extra });
assert.deepEqual(run([pool(b), pool(a)]), run([pool(a), pool(b)]));
assert.equal(run([pool(a), pool(b, 2)]).selected_pool, b);
assert.equal(run([pool(a), { ...pool(b), volume_window: 501 }]).selected_pool, b);
assert.equal(run([pool(a), { ...pool(b), organic_score: 61 }]).selected_pool, b);
for (const bad of [null, undefined, "", " ", false, NaN, Infinity, -1]) {
  assert.equal(run([{ ...pool(a), fee_active_tvl_ratio: bad }]).selected_pool, null);
}
assert.equal(run([pool(a), pool(a)]).selected_pool, null);
assert.equal(run([pool(a), pool(b, 2)], { opportunity: { candidate_pool: a, candidate_base_mint: a } }).selected_pool, a);
assert.equal(run([pool(a)], { opportunity: { candidate_pool: b, candidate_base_mint: a } }).status, "exact_candidate_unavailable");
const candidates = [pool(a)]; const before = JSON.stringify(candidates); run(candidates); assert.equal(JSON.stringify(candidates), before);
assert.equal(run(candidates).executable, false);
assert.equal(run(candidates, { settings: { a: 1, b: 2 } }).config_revision, run(candidates, { settings: { b: 2, a: 1 } }).config_revision);
assert.notEqual(run(candidates).config_revision, run(candidates, { settings: { min: 2 } }).config_revision);
console.log("Deterministic shadow: ranking, permutation, invalid evidence, identity, opportunity, immutability and config revision passed");
