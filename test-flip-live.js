import test from 'node:test';
import assert from 'node:assert/strict';
import {eligible,resolvePending} from './tools/flip-live.js';
const p={position:'a',deployed_at:new Date(Date.now()-60000).toISOString(),strategy:'bid_ask',amount_x:0,closed:false,bin_step:100,active_bin_at_deploy:-531,bin_range:{min:-600,max:-531},filter_snapshot:{observed:{market_cap:300001}},token_age_hours_at_deploy:48};
const t={position:'a',active_bin:-547,source_observed_at:new Date().toISOString(),pnl_pct:-4,pnl_pct_suspicious:false,token_amount:12};
const c={mode:'live',minMarketCapUsd:300000,minTokenAgeHours:48,triggerPriceDropPct:15,maxRebalancesPerPosition:3};
test('article boundaries, anchor and hard stop',()=>{
  const ok=(entry={},tick={},cfg={},anchor=-531,n=0)=>eligible({...p,...entry},{...t,...tick},{...c,...cfg},-15,anchor,n);
  assert.ok(ok());
  for(const entry of [{token_age_hours_at_deploy:47.99},{filter_snapshot:{observed:{market_cap:300000}}},{pending_close_trigger:{}},{closed:true},{amount_x:1}])assert.ok(!ok(entry));
  for(const tick of [{active_bin:-546},{active_bin:-601},{pnl_pct:-15},{source_observed_at:null},{pnl_pct_suspicious:true}])assert.ok(!ok({},tick));
  assert.ok(!ok({},{},{mode:'shadow'}));
  assert.ok(!ok({},{},{},-547,1));
  assert.ok(ok({},{active_bin:-563},{},-547,1));
  assert.ok(!ok({},{active_bin:-595},{},-579,3));
});
test('unknown signature stays pending until expiry and history recheck',async()=>{
  const row={sig:'test',expiry:100};
  const rpc={getSignatureStatuses:async()=>({value:[null]}),getBlockHeight:async()=>100};
  assert.equal(await resolvePending(rpc,row),'pending');
  rpc.getBlockHeight=async()=>150;
  rpc.getTransaction=async()=>({meta:{err:null}});
  assert.equal(await resolvePending(rpc,row),'done');
  rpc.getTransaction=async()=>null;
  assert.equal(await resolvePending(rpc,row),'expired');
  rpc.getSignatureStatuses=async()=>({value:[{confirmationStatus:'finalized',err:{}}]});
  assert.equal(await resolvePending(rpc,row),'failed');
});
