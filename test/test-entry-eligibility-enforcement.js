import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { entryQualityRejection } from "../entry-tightening.js";
import { ceilOrganicScore } from "../organic-score.js";

const index = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
const executor = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
const callbackStart = index.indexOf("toolExecutionContext: async ({ name, args }) => {");
const callbackEnd = index.indexOf(",\n        onToolStart:", callbackStart);
const callbackSource = index.slice(callbackStart, callbackEnd).replace("toolExecutionContext: ", "");

test("actual ordinary callback rejects absent pool before lock; eligible pool proceeds", async () => {
  const context = vm.createContext({
    passingByPool: new Map([["eligible", { pool: "eligible" }]]),
    workflowDeferred: null, opportunityTrigger: null, topCandidates: {},
    assertCandidateGenerationCurrent() {}, config: { screening: { source: "meteora" } },
    _entryBusy: false, entryLockHeld: false,
  });
  const callback = vm.runInContext(`(${callbackSource})`, context);
  await assert.rejects(callback({ name: "deploy_position", args: { pool_address: "rejected" } }), { code: "screening_candidate_not_eligible" });
  assert.equal(context._entryBusy, false);
  await callback({ name: "deploy_position", args: { pool_address: "eligible" } });
  assert.equal(context.entryLockHeld, true);
});

test("opportunity callback also refuses absent shortlist pool", async () => {
  const callback = vm.runInNewContext(`(${callbackSource})`, {
    passingByPool: new Map(), workflowDeferred: null, opportunityTrigger: { candidate_pool: "missing" },
  });
  await assert.rejects(callback({ name: "deploy_position", args: { pool_address: "missing" } }), { code: "screening_candidate_not_eligible" });
});

const start = executor.indexOf("async function validateDeployPoolThresholds(");
const end = executor.indexOf("\nfunction freezeDeployRangeSource", start);
async function preflight(organic, { minOrganic = 60, volume = 500, pool = "requested" } = {}) {
  const detail = { pool_address: pool, token_x: { address: "mint", organic_score: organic }, volume };
  const run = vm.runInNewContext(`${executor.slice(start, end)}\nvalidateDeployPoolThresholds`, {
    config: { screening: { minOrganic, minPoolVolume: 500 } },
    getVolatilityTimeframe: () => "5m", fetchFreshPoolDetail: async () => ({ detail }),
    buildMeteoraTokenAgeEvidence: () => null, poolDetailTvl: () => 5000,
    entryQualityRejection, ceilOrganicScore, readStopLossCooldown: () => null,
    numberOrNull: value => value == null ? null : Number(value),
    poolDetailFeeActiveTvlRatio: () => 1, poolDetailVolatility: () => 5,
    poolDetailBinStep: () => 80, freezeDeployRangeSource: () => "explicit_bins", log() {},
  });
  return run({ pool_address: "requested", organic_score: 100 }, {});
}

test("fresh organic rejects 59 despite caller score; accepts threshold 60 and numeric strings", async () => {
  assert.match((await preflight(59)).reason, /organic score 59 < min 60/);
  for (const value of [59.01, 59.78229968182076, "59.01", 60, "60", 100]) {
    assert.equal((await preflight(value)).pass, true);
    assert.equal(entryQualityRejection({ volume: 500, organic: value }, { minOrganic: 60, minPoolVolume: 500 }), null);
  }
});

test("missing and malformed fresh organic fail closed", async () => {
  for (const value of [undefined, null, "", " ", false, true, {}, [], "bad", NaN, Infinity, -1, 101]) {
    assert.match((await preflight(value)).reason, /organic score unavailable/, String(value));
  }
});

test("disabled threshold, volume and pool identity retain their contracts", async () => {
  assert.equal((await preflight(null, { minOrganic: 0 })).pass, true);
  assert.match((await preflight(90, { volume: 499 })).reason, /pool volume/);
  assert.match((await preflight(90, { pool: "other" })).reason, /identity/);
});
