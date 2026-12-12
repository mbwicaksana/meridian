import test from 'node:test';
import assert from 'node:assert/strict';
import {replay, type Tick} from '../src/flip-shadow.js';

const entry={strategy:'bid_ask',amount_sol:5,bin_step:100,bin_range:{min:-600,max:-531}};
const cfg={mode:'shadow',triggerPriceDropPct:15,maxRebalancesPerPosition:3};
function tick(i:number,b:number):Tick {
  const at=new Date(1700000000000+i*1000).toISOString();
  return {position:'test',active_bin:b,lower_bin:-600,upper_bin:-531,bin_step:100,token_amount:1,pnl_pct:0,pnl_pct_suspicious:false,source_observed_at:at,timestamp:at};
}
test('sequential anchors, repeat replay, duplicate tick and cap',()=>{
  const ticks=[-546,-547,-563,-579,-595].map((b,i)=>tick(i,b));
  const result=replay(entry,ticks,cfg,-15)!;
  assert.deepEqual(result.flips.map(f=>[f.anchor,f.from,f.to]),[[-531,-546,-531],[-547,-562,-531],[-563,-578,-531]]);
  assert.deepEqual(replay(entry,ticks,cfg,-15),result);
  assert.equal(replay(entry,[ticks[1],tick(1,-580)],cfg,-15)?.flips.length,1);
  assert.ok(Math.abs(result.delta!)<1e-10);
  assert.ok(replay(entry,[...ticks,tick(6,-531)],cfg,-15)!.delta!>0);
});
test('rejects unsafe evidence, hard stop and live mode',()=>{
  assert.equal(replay(entry,[],{...cfg,mode:'live'},-15),null);
  const ticks=[tick(1,-601),{...tick(2,-560),pnl_pct_suspicious:true},{...tick(3,-560),token_amount:0},{...tick(4,-560),pnl_pct:-15},tick(5,-580)];
  assert.equal(replay(entry,ticks,cfg,-15)?.flips.length,0);
});
