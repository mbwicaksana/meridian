import assert from "node:assert/strict";
import { agentLoop, executeDeterministicCycle } from "../deterministic-runtime.js";
import { config } from "../config.js";
const pool = "11111111111111111111111111111111";
const candidates = [{ pool, name: "TEST-SOL", base: { mint: pool }, fee_active_tvl_ratio: 1, volume_window: 500,
  timeframe: "30m", active_tvl: 2000, token_age_hours: 12, fee_pct: 2, organic_score: 60 }];
let calls = 0, finished = 0;
const options = { candidates, toolExecutionContext: async () => ({ marker: 1 }), onToolFinish: async () => finished++ };
const result = await executeDeterministicCycle(options, async (name, args, context) => {
  calls++; assert.equal(name, "deploy_position"); assert.equal(args.pool_name, "TEST-SOL"); assert.equal(args.amount_sol, undefined); assert.equal(context.marker, 1);
  return { success: true };
});
assert.match(result.content, /DEPLOYED/); assert.equal(calls, 1); assert.equal(finished, 1);
assert.match(result.content, /DEPLOYED\nTEST-SOL\n/);
await assert.rejects(executeDeterministicCycle({ ...options, toolExecutionContext: async () => { throw Error("expired"); } }, async () => calls++), /expired/);
assert.equal(calls, 1);
const pending = await executeDeterministicCycle(options, async () => { calls++; return { success: false, reason: "confirmation_pending" }; });
assert.match(pending.content, /NO DEPLOY/); assert.equal(calls, 2);
assert.match((await agentLoop("buy anything")).content, /disabled/);
assert.match((await agentLoop("close text", 1, [], "MANAGER")).content, /unsupported/);
Object.assign(config.screening, {matureTokenRiskGuardEnabled: true, highBaseFeeGuardEnabled: true,
  feeActiveTvlPriorityEnabled: true, minFeeActiveTvlRatio: 0.4, maxFeeActiveTvlRatio: 8});
const [preferred] = candidates;
const fallback = {...preferred, pool: '2'.repeat(32), fee_active_tvl_ratio: 6};
const risk = {...preferred, pool: '3'.repeat(32), token_age_hours: 168, volume_window: 1000, fee_active_tvl_ratio: 1.9};
const highFee = {...preferred, pool: '4'.repeat(32), fee_pct: 5, fee_active_tvl_ratio: 1.95};
const picks = [];
const simulate = candidates => executeDeterministicCycle({...options, candidates}, async (_, args) => {
  picks.push(args.pool_address);
  return {success: false, reason: 'confirmation_pending'};
});
await simulate([fallback, risk, highFee, preferred]);
await simulate([highFee, risk, fallback]);
await simulate([risk, highFee]);
assert.deepEqual(picks, [preferred.pool, fallback.pool], 'no retry after ambiguous result and no attempt when all are blocked');
console.log("Deterministic runtime guards, single attempt, pending and no-LLM command handling passed");
