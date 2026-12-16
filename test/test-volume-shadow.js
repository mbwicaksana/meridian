import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFilterSnapshot, cloneFilterSnapshot, signalSnapshotFromFilter } from '../filter-snapshot.js';
import { collectVolumeShadow, measuredVolumeShadow, checkVolumeEntry, volumePolicy, volumeBlock } from '../volume-shadow.js';
import { entryPolicyConfig } from '../config.js';
import { buildTradeHistoryRecord } from '../trade-history.js';
import { volumeShadowReport } from '../scripts/volume-shadow-report.js';

const capturedAt = '2026-11-20T05:01:13.000Z';
const end = Date.parse('2026-11-20T05:00:00.000Z');
const candidate = { pool:'pool', base:{mint:'mint'}, gmgn:true, mcap:100000,
  timeframe:'30m', volume_window:600, volume:12345, token_volume_5m_usd:500,
  token_volume_rank_at:'2026-11-20T04:59:00.000Z', pool_volume_observed_at:'2026-11-20T05:00:59.000Z' };
const snapshot = (patch={}, enabled=true) => buildFilterSnapshot({candidate:{...candidate,...patch},
  screeningConfig:{volumeRatioShadowEnabled:enabled},capturedAt});
const candles = Array.from({length:30},(_,i)=>({time:end-(i+1)*60000,volume:'100',amount:'1000000',low:'0.00009',high:'0.00011'}));
const identity = {position:'pos',pool:'pool',mint:'mint',attemptId:'attempt'};

test('configuration migration, off and invalid limits',()=>{
  assert.equal(entryPolicyConfig({volumeRatioShadowEnabled:true}).volumeRatioPolicy.tokenVolumeMcap30m.mode,'shadow');
  const off=entryPolicyConfig({volumeRatioPolicy:{tokenVolumeMcap5m:{mode:'off'}},volumeRatioShadowEnabled:true});
  assert.equal(off.volumeRatioShadowEnabled,false);
  assert.equal(buildFilterSnapshot({candidate,capturedAt,screeningConfig:off}).observed.volume_shadow_status,undefined);
  for (const rule of [{mode:'live'},{mode:'LIVE',minPct:1},{mode:'live',minPct:-1},{mode:'live',minPct:'1'},
    {mode:'shadow',minPct:3,maxPct:2},{mode:'live',maxPct:101},{mode:'live',minPct:2,interval:'5m'}]) {
    assert.throws(()=>volumePolicy({poolTokenVolumeShare30m:rule}));
  }
  for(const bad of [{feeActiveTvlPriorityMinPct:2},{firstExposureSizing:{enabled:true,sizeMultiplier:2,tokenAgeHoursBelow:5}},
    {poolVolumeActiveTvlBoundaryPct:null},{matureTokenRiskMinAgeHours:-1},{highBaseFeeMinPct:'5'}])assert.throws(()=>entryPolicyConfig(bad));
});

test('5m only: inclusive limits, missing live evidence defers, no 30m requests or stale policy reuse',async()=>{
  const policy=volumePolicy({tokenVolumeMcap5m:{mode:'live',minPct:.5,maxPct:1}});
  const check=patch=>checkVolumeEntry({candidate:{...candidate,...patch},policy,now:()=>Date.parse(capturedAt),request:()=>assert.fail()});
  assert.equal((await check({})).block,null);
  assert.equal((await check({token_volume_5m_usd:1000})).block,null);
  assert.equal((await check({token_volume_5m_usd:1001})).block.block_code,'volume_ratio_rejected');
  assert.equal((await check({token_volume_5m_usd:null})).block.block_code,'volume_ratio_unavailable');
  assert.equal((await check({token_volume_rank_at:'2020-01-01'})).block.block_code,'volume_ratio_unavailable');
  assert.equal((await check({})).observed.pool_token_volume_share_pct_30m,null);
});

test('shadow evaluates captured thresholds only, reports each policy separately and ignores impossible shares',async()=>{
  const create=minPct=>buildFilterSnapshot({candidate,capturedAt,screeningConfig:entryPolicyConfig({volumeRatioPolicy:{
    tokenVolumeMcap5m:{mode:'shadow'}, poolTokenVolumeShare30m:{mode:'shadow',minPct}}})});
  const records=[];
  for(const min of [10,25]) {
    const snap=create(min);
    assert.equal(snap.observed.token_volume_mcap_5m_would_reject,null);
    assert.deepEqual(cloneFilterSnapshot(snap),snap);
    await collectVolumeShadow({...identity,snapshot:snap,request:async()=>({data:{list:candles}}),log:()=>{},save:(_,r)=>Object.assign(snap.observed,r)});
    assert.equal(snap.observed.token_volume_mcap_pct_30m,null);
    assert.equal(snap.observed.pool_token_volume_share_30m_would_reject,min>20);
    assert.equal(volumeBlock(snap.observed,snap.thresholds.screening.volumeRatioPolicy),null);
    records.push({position:`id${min}`,market:{base_mint:'mint',pool:'pool'},deploy:{filter_snapshot:snap},close:{outcome_code:'LOW_YIELD',settlement:{status:'authoritative',settled_pnl_pct:.5}}});
  }
  const report=volumeShadowReport(records);
  assert.equal(report.metrics.token_volume_mcap_pct_30m.off,2);
  assert.deepEqual(report.metrics.pool_token_volume_share_pct_30m.shadow_comparisons.map(x=>x.would_reject.trades),[0,1]);
  assert.equal(volumeBlock({pool_token_volume_share_pct_30m:101},volumePolicy({poolTokenVolumeShare30m:{mode:'live',minPct:2}})).block_code,'volume_ratio_unavailable');
});

test('shadow switch and timestamps do not replace trading signals or infer missing data',()=>{
  assert.equal(snapshot({},false).observed.volume_shadow_status,undefined);
  assert.deepEqual(signalSnapshotFromFilter(snapshot()),signalSnapshotFromFilter(snapshot({},false)));
  assert.equal(signalSnapshotFromFilter(snapshot()).volume,600);
  assert.equal(snapshot().observed.token_volume_mcap_pct_5m,0.5);
  assert.equal(snapshot({token_volume_5m_usd:null}).observed.token_volume_5m_usd,null);
  assert.equal(snapshot({token_volume_rank_at:'2026-11-20T05:07:00Z'}).observed.token_volume_mcap_pct_5m,null);
  assert.equal(snapshot({timeframe:'5m'}).observed.volume_shadow_status,'missing_pool_window');
  assert.equal(snapshot({mcap:0}).observed.token_volume_mcap_pct_5m,null);
  assert.deepEqual(cloneFilterSnapshot(snapshot()),snapshot());
});

test('only 30 complete pre-entry minutes count; duplicate, missing and swapped units are invalid',()=>{
  const measure=(rows,patch)=>measuredVolumeShadow(snapshot(patch).observed,rows,capturedAt);
  const r=measure([...candles,{time:end,volume:99999},{time:end-31*60000,volume:1000}]);
  assert.equal(r.token_volume_30m_usd,3000);assert.equal(r.token_volume_mcap_pct_30m,3);
  assert.equal(r.pool_token_volume_share_pct_30m,20);
  assert.equal(measure(candles.slice(1)).token_volume_30m_usd,null);
  assert.equal(measure([...candles,candles[0]]).volume_shadow_status,'invalid_candle');
  assert.equal(measure(candles.map(x=>({...x,volume:x.amount,amount:x.volume}))).volume_shadow_status,'invalid_units');
  assert.equal(measure(candles.map(x=>({...x,volume:' '}))).token_volume_30m_usd,null);
  assert.equal(measure(candles.map(x=>({...x,volume:0,amount:0}))).pool_token_volume_share_pct_30m,null);
  assert.equal(measure(candles,{volume_window:3100}).volume_shadow_status,'share_above_100');
  assert.equal(measure(candles,{volume_window:0}).pool_token_volume_share_pct_30m,0);
});

test('without retry configuration a busy provider produces missing values in one attempt',async()=>{
  let attempts=0,saved;
  const opts={...identity,snapshot:snapshot(),request:async()=>{attempts++;throw Object.assign(Error(),{code:'gmgn_admission_busy'});},
    save:(_,data)=>{saved=data;return true;},log:()=>{}};
  await collectVolumeShadow({...opts,mint:'other'});
  await collectVolumeShadow({...opts,snapshot:snapshot({},false)});
  await collectVolumeShadow(opts);
  assert.equal(attempts,1);assert.equal(saved.volume_shadow_status,'provider_busy');
  assert.equal(saved.token_volume_30m_usd,null);
});

const retry = { enabled:true, maxRetries:2, retryDelaysSec:[5,15] };
const busy = () => Object.assign(Error(),{code:'gmgn_admission_busy'});

test('busy retries keep the original minute window across a clock boundary and save once', async()=>{
  const snap=snapshot();
  const start=Date.parse(capturedAt)+46000;
  let clock=start;
  const calls=[], saves=[];
  await collectVolumeShadow({...identity,snapshot:snap,retry,now:()=>clock,wait:async ms=>{clock+=ms;},
    isPending:id=>{assert.deepEqual(id,{...identity,capturedAt});return true;},log:()=>{},
    request:async(route,opts)=>{
      calls.push({at:clock-start,opts});
      clock+=100;
      if(calls.length<3)throw busy();
      return {data:{list:[...candles,{time:end,volume:90000}]}};
    }, save:(_,result)=>saves.push(result)});
  assert.deepEqual(calls.map(c=>c.at),[0,5000,15000]);
  for(const {at,opts} of calls){
    assert.deepEqual(opts.params,{chain:'sol',address:'mint',resolution:'1m',from:end-1800000,to:end});
    assert.equal(opts.deadlineAt,start+at+5000);
    assert.equal(opts.consumer,'volume_shadow');assert.equal(opts.maxRetriesOverride,0);
  }
  assert.equal(saves.length,1);assert.equal(saves[0].volume_shadow_retries,2);
  assert.equal(saves[0].volume_shadow_status,'complete');assert.equal(saves[0].token_volume_30m_usd,3000);
});

test('retry limits, cancellation, rate limits and partial data do not trigger extra calls', async()=>{
  async function run(overrides={}) {
    const saves=[];let calls=0;
    await collectVolumeShadow({...identity,snapshot:snapshot(),retry,wait:async()=>{},log:()=>{},isPending:()=>true,
      save:(_,result)=>saves.push(result),...overrides,request:async()=>{
        calls++;
        if(overrides.request)return overrides.request(calls);
        throw busy();
      }});
    return [calls,saves.map(s=>s.volume_shadow_status)];
  }
  assert.deepEqual(await run(),[3,['provider_busy']]);
  assert.deepEqual(await run({retry:{...retry,maxRetries:1}}),[2,['provider_busy']]);
  for(const patch of [{enabled:false},{maxRetries:0},{maxRetries:3},{retryDelaysSec:[15,5]},{retryDelaysSec:[0,1]}]){
    assert.deepEqual(await run({retry:{...retry,...patch}}),[1,['provider_busy']]);
  }
  assert.deepEqual(await run({isPending:()=>false}),[1,[]]);
  assert.deepEqual(await run({request:n=>{if(n===1)throw busy();return {data:{list:candles}};}}),[2,['complete']]);
  assert.deepEqual(await run({request:()=>({data:{list:[]}})}),[1,['incomplete_window']]);
  for(const code of ['deferred_rate_limit','gmgn_auth_blocked','gmgn_admission_deadline','gmgn_admission_cancelled']){
    assert.deepEqual(await run({request:()=>{throw Object.assign(Error(),{code});}}),[1,['unavailable']]);
  }
});

test('confirmed entry to state to settlement and shadow report; stale attempts cannot overwrite it',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vol-shadow-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  process.env.MERIDIAN_STATE_PATH=path.join(dir,'state.json');
  const {trackPosition,isVolumeShadowPending,saveVolumeShadow,getTrackedPosition}=await import('../state.js');
  const snap=snapshot();
  trackPosition({position:'pos',pool:'pool',base_mint:'mint',amount_sol:1,filter_snapshot:snap,exposure_attempt_id:'attempt'});
  const patch=measuredVolumeShadow(snap.observed,candles,capturedAt);
  for(const wrong of [{attemptId:'old'},{mint:'other'},{pool:'other'},{capturedAt:'old'}]){
    assert.equal(saveVolumeShadow({...identity,capturedAt,...wrong},patch),false);
  }
  const before=getTrackedPosition('pos');
  assert.equal(isVolumeShadowPending({...identity,capturedAt}),true);
  for (const patch of [{closed:true},{close_intent_active:true},{pending_close_trigger:{}},{exposure_attempt_id:'replaced'}]) {
    assert.equal(isVolumeShadowPending({...identity,capturedAt},{positions:{pos:{...before,...patch}}}),false);
  }
  let calls=0;
  await collectVolumeShadow({...identity,snapshot:snap,save:saveVolumeShadow,retry,isPending:isVolumeShadowPending,wait:async()=>{},log:()=>{},request:async(route,opts)=>{
    if(++calls===1)throw busy();
    assert.equal(route,'/v1/market/token_kline');assert.equal(opts.maxRetriesOverride,0);
    assert.deepEqual(opts.params,{chain:'sol',address:'mint',resolution:'1m',from:end-1800000,to:end});
    return {data:{list:candles}};
  }});
  const after=getTrackedPosition('pos');
  assert.equal(isVolumeShadowPending({...identity,capturedAt}),false);
  assert.equal(saveVolumeShadow({...identity,capturedAt},patch),false);
  assert.equal(after.filter_snapshot.observed.volume_shadow_status,'complete');
  assert.deepEqual({...after,filter_snapshot:before.filter_snapshot},before);
  const r=buildTradeHistoryRecord({...after,recorded_at:new Date().toISOString(),pnl_usd:1,pnl_pct:1,
    settled_pnl_pct:1.125,settlement_status:'authoritative',outcome_code:'LOW_YIELD',minutes_held:40,fee_per_tvl_24h:12});
  assert.equal(r.deploy.filter_snapshot.observed.pool_token_volume_share_pct_30m,20);
  assert.equal(r.deploy.filter_snapshot.observed.volume_shadow_retries,1);
  const other=structuredClone(r);other.position='pos2';other.close.outcome_code='STOP_LOSS';other.close.settlement.settled_pnl_pct=-2;
  other.deploy.filter_snapshot.observed.pool_token_volume_share_pct_30m=150;
  const report=volumeShadowReport([r,other,r,{position:'old',deploy:{}}]);
  assert.equal(report.shadow_positions,2);assert.equal(report.settled.low_yield_pct,50);
  assert.equal(report.settled.stop_loss_pct,50);assert.equal(report.settled.profit_factor,.5625);
  assert.equal(report.metrics.pool_token_volume_share_pct_30m.valid,1);
  assert.equal(report.metrics.token_volume_mcap_pct_5m.valid,2);
  assert.equal(report.metrics.pool_token_volume_share_pct_30m.bands[0].avg_pnl_pct,1.125);
});
