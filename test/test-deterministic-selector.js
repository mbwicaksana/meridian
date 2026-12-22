import assert from "node:assert/strict";
import test from "node:test";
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

const screening = { matureTokenRiskGuardEnabled: true, highBaseFeeGuardEnabled: true,
  feeActiveTvlPriorityEnabled: true, minFeeActiveTvlRatio: 0.4, maxFeeActiveTvlRatio: 8 };
const candidate = (id, fee, overrides = {}) => ({ ...pool(id, fee), timeframe: '30m', volume_window: 500,
  active_tvl: 1000, fee_pct: 2, token_age_hours: 12, ...overrides });
const choose = (candidates, extra = {}) => run(candidates, {settings: {screening}, ...extra});

test('a preferred pool, even when requested exactly, cannot bypass the configured risk or ATH gates',()=>{
  const settings={screening:{...screening,source:'gmgn',requireOkxRiskCheck:true,blockOkxRugpull:true},gmgn:{athFilterPct:-15}};
  const valid={risk_checked:true,price_vs_ath_pct:85};
  const second=candidate(b,4,valid);
  for (const override of [{risk_checked:false},{is_rugpull:true},{is_wash:true},{price_vs_ath_pct:null},{price_vs_ath_pct:85.001}]) {
    const items=[candidate(a,1.5,{...valid,...override}),second];
    assert.equal(choose(items,{settings}).selected_pool,b);
    assert.equal(choose(items,{settings,opportunity:{candidate_pool:a,candidate_base_mint:a}}).selected_pool,null);
  }
});

test('OKX off ignores positive flags in a candidate even for exact opportunities',()=>{
  const settings={screening:{...screening,source:'gmgn',okxFilterEnabled:false,requireOkxRiskCheck:true,blockOkxRugpull:true},gmgn:{athFilterPct:-15}};
  const flagged=candidate(a,1.5,{is_wash:true,is_rugpull:true,price_vs_ath_pct:85});
  const opportunity={candidate_pool:a,candidate_base_mint:a};
  assert.equal(choose([flagged],{settings,opportunity}).selected_pool,a);
  assert.equal(choose([{...flagged,price_vs_ath_pct:86}],{settings,opportunity}).selected_pool,null);
});

test('custom R and B share a boundary; priority is half open and cannot override rejection', () => {
  const settings={screening:{...screening,matureTokenRiskMinAgeHours:72,highBaseFeeMinPct:3,
    poolVolumeActiveTvlBoundaryPct:40,feeActiveTvlPriorityMinPct:0.8,feeActiveTvlPriorityMaxPct:1.5}};
  const first=candidate(a,0.8,{volume_window:400,fee_pct:3,token_age_hours:71});
  const other=candidate(b,1.5);
  assert.equal(run([other,first],{settings}).selected_pool,a);
  assert.equal(run([other,{...first,token_age_hours:72}],{settings}).rejected[0].reason,'mature_token_risk');
  assert.equal(run([other,{...first,volume_window:399.9}],{settings}).rejected[0].reason,'high_base_fee');
});

test('1% is preferred, 2% falls back, and fee ties keep the existing deterministic ordering', () => {
  for (const [x,y,winner] of [[1,2,a],[1.99999,8,a],[0.99999,8,b],[1,1.5,b],[0.4,8,b],[8.01,0.4,b]]) {
    const inputs = [candidate(a,x),candidate(b,y)];
    assert.equal(choose(inputs).selected_pool, winner);
    assert.equal(choose(inputs.reverse()).selected_pool, winner);
  }
  assert.equal(choose([candidate(a,0.3999),candidate(b,8.01)]).selected_pool,null);
  assert.equal(choose([candidate(a,1),candidate(b,1,{volume_window: 501})]).selected_pool,b);
});

test('R and B override priority and exact opportunity requests; exactly 50% belongs to R only', () => {
  const risk = candidate(a,1.75,{token_age_hours:168});
  const highFee = candidate(b,1.25,{fee_pct:5,volume_window:499.99});
  const none = choose([risk,highFee]);
  assert.equal(none.selected_pool,null);
  assert.deepEqual(none.rejected.map(x=>x.reason),['mature_token_risk','high_base_fee']);
  const fallback = candidate(b,0.4,{fee_pct:5,token_age_hours:167.99});
  assert.equal(choose([risk,fallback]).selected_pool,b);
  assert.equal(choose([risk,fallback],{opportunity:{candidate_pool:a,candidate_base_mint:a}}).status,'exact_candidate_unavailable');
  assert.equal(choose([candidate(a,1.5),fallback],{opportunity:{candidate_pool:b,candidate_base_mint:a}}).selected_pool,b);
  assert.equal(choose([candidate(a,0.4,{token_age_hours:500,volume_window:499,fee_pct:4.99})]).selected_pool,a);
});

test('token volume and total TVL cannot substitute for missing pool metrics', () => {
  for (const patch of [{volume_window:null,volume:1000},{active_tvl:0,tvl:1000},{active_tvl:' '},
    {token_age_hours:null},{fee_pct:null,volume_window:400},{volume_window:false},{volume_window:Infinity}]) {
    assert.equal(choose([candidate(a,1.3,patch)]).selected_pool,null);
  }
});
