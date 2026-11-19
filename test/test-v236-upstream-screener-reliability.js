import assert from "node:assert/strict";
import fs from "node:fs";
import { applyDeploySessionResult, classifyDeployResult } from "../deploy-failure-classification.js";
import { studyPoolsWithSecondPass } from "../smart-wallet-refresh.js";
import { fetchLpAgentJson, studyTopLPers } from "../tools/study.js";

function response(status, body = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

const waits = [];
let calls = 0;
const recovered = await fetchLpAgentJson("https://test/retry", {
  fetchImpl: async () => (++calls < 5 ? response(503) : response(200, { ok: true })),
  wait: async (ms) => waits.push(ms),
});
assert.deepEqual(recovered, { ok: true });
assert.equal(calls, 5);
assert.deepEqual(waits, [2_000, 5_000, 12_000, 25_000]);

calls = 0;
await assert.rejects(() => fetchLpAgentJson("https://test/exhaust", {
  fetchImpl: async () => { calls += 1; return response(500); },
  wait: async () => {},
}), /LPAgent API error: 500/);
assert.equal(calls, 5);

for (const transientError of [
  Object.assign(new Error("network"), { networkError: true }),
  Object.assign(new Error("timeout"), { name: "TimeoutError" }),
]) {
  calls = 0;
  const result = await fetchLpAgentJson("https://test/transient", {
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw transientError;
      return response(200, { recovered: true });
    },
    wait: async () => {},
  });
  assert.deepEqual(result, { recovered: true });
  assert.equal(calls, 2);
}

for (const status of [400, 429]) {
  calls = 0;
  await assert.rejects(() => fetchLpAgentJson("https://test/permanent", {
    fetchImpl: async () => { calls += 1; return response(status); },
    wait: async () => assert.fail("permanent response must not sleep"),
  }));
  assert.equal(calls, 1);
}
calls = 0;
await assert.rejects(() => fetchLpAgentJson("https://test/invalid-json", {
  fetchImpl: async () => { calls += 1; return { ...response(200), json: async () => { throw new Error("invalid"); } }; },
  wait: async () => assert.fail("invalid JSON must not retry"),
}), /invalid JSON/);
assert.equal(calls, 1);

const order = [];
await studyTopLPers({ pool_address: "pool", limit: 4 }, {
  fetchImpl: async (url) => {
    order.push(url);
    return response(200, url.includes("/top-lp/")
      ? { topLpers: [], historicalOwners: [] }
      : { activePositionCount: 0, ownerCount: 0 });
  },
  wait: async () => {},
});
assert.equal(order.length, 2);
assert.match(order[0], /\/top-lp\/pool$/);
assert.match(order[1], /\/study-top-lp\/pool$/);

let secondEndpointCalled = false;
await assert.rejects(() => studyTopLPers({ pool_address: "pool" }, {
  fetchImpl: async (url) => {
    if (url.includes("/study-top-lp/")) secondEndpointCalled = true;
    return response(400);
  },
  wait: async () => {},
}));
assert.equal(secondEndpointCalled, false);

const attempts = new Map();
const poolWaits = [];
const pools = [{ pool: "a", name: "A" }, { pool: "b", name: "B" }, { pool: "c", name: "C" }];
const run = await studyPoolsWithSecondPass(pools, {
  study: async ({ pool_address }) => {
    const count = (attempts.get(pool_address) || 0) + 1;
    attempts.set(pool_address, count);
    if (pool_address === "b" && count === 1) throw new Error("temporary");
    if (pool_address === "c") throw new Error("persistent");
    return { lpers: [{ owner: `${pool_address}-${count}` }] };
  },
  wait: async (ms) => poolWaits.push(ms),
  delayMs: 2500,
});
assert.deepEqual([...attempts], [["a", 1], ["b", 2], ["c", 2]]);
assert.deepEqual(run.firstPassFailures.map((pool) => pool.pool), ["b", "c"]);
assert.deepEqual(run.secondPassFailures.map((pool) => pool.pool), ["c"]);
assert.equal(run.recovered, 1);
assert.deepEqual(run.successes.map(({ pool }) => pool.pool), ["a", "b"]);
assert.deepEqual(poolWaits, [2500, 2500, 2500, 2500]);
assert.equal(new Set(run.successes.map(({ pool }) => pool.pool)).size, run.successes.length);

const refreshSource = fs.readFileSync(new URL("../smart-wallet-refresh.js", import.meta.url), "utf8");
assert.match(refreshSource, /report\.study\.success = studyRun\.successes\.length/);
assert.match(refreshSource, /report\.study\.failed = studyRun\.secondPassFailures\.length/);
assert.match(refreshSource, /second-pass recovered/);

assert.deepEqual(classifyDeployResult({ success: true }, true), {
  class: "none", same_pool_retry_allowed: false, next_candidate_allowed: false, stop_deploy_session: false,
});
assert.equal(classifyDeployResult({ blocked: true, retryable_same_pool: true }).class, "local_correctable");
assert.equal(classifyDeployResult({ ambiguous: true }).class, "confirmation_pending");
assert.equal(classifyDeployResult({ partial: true }).stop_deploy_session, true);
assert.equal(classifyDeployResult({ blocked: true, block_code: "max_positions_reached" }).class, "permanent");
assert.equal(classifyDeployResult({ blocked: true, block_code: "entry_lock_busy" }).class, "transient");
assert.equal(classifyDeployResult({ success: false, error: "RPC unavailable" }).class, "transient");
const pendingTransition = applyDeploySessionResult({ deploy_attempt_count: 1, deploy_session_stopped: false }, { ambiguous: true });
assert.equal(pendingTransition.deploy_attempt_count, 2);
assert.equal(pendingTransition.deploy_session_stopped, true);
assert.equal(pendingTransition.lock_pool, true);
const fallbackTransition = applyDeploySessionResult({ deploy_attempt_count: 1, deploy_session_stopped: false }, { blocked: true, block_code: "max_positions_reached" });
assert.equal(fallbackTransition.deploy_session_stopped, false);
assert.equal(fallbackTransition.classification.next_candidate_allowed, true);
const correctionTransition = applyDeploySessionResult({ deploy_attempt_count: 1, deploy_session_stopped: false }, { retryable_same_pool: true });
assert.equal(correctionTransition.deploy_attempt_count, 1);
assert.equal(correctionTransition.lock_pool, false);

const agentSource = fs.readFileSync(new URL("../agent.js", import.meta.url), "utf8");
assert.match(agentSource, /deploySessionStopped/);
assert.match(agentSource, /deployStateTransition\.deploy_session_stopped/);
assert.match(agentSource, /prior submission is confirmation-pending/);
const indexSource = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
assert.match(indexSource, /confirmation_pending means STOP all deploy attempts immediately/);

const configSource = fs.readFileSync(new URL("../config.js", import.meta.url), "utf8");
const installed = JSON.parse(fs.readFileSync(new URL("../user-config.json", import.meta.url)));
const example = JSON.parse(fs.readFileSync(new URL("../user-config.json", import.meta.url)));
assert.match(configSource, /smartWalletRefreshDelayMs \?\? 2500/);
assert.equal(installed.smartWalletRefreshDelayMs, 2500);
assert.equal(example.smartWalletRefreshDelayMs, 2500);

console.log("v2.3.6 upstream and screener reliability tests passed");
