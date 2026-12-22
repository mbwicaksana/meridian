import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guardSettings, evaluateGuards } from '../entry-guards.js';
import { checkGuards, createBarReader, createPriorReader, guardPriceCurrent, measurePoolBars, SOL_MINT } from '../guard-evidence.js';
import { measureTokenPrice } from '../guard-price-shadow.js';
import { createWalletWriter } from '../wallet-write.js';
import { priceCoverage } from '../scripts/entry-price-report.js';
import { buildFilterSnapshot, cloneFilterSnapshot } from '../filter-snapshot.js';
import { bidDepth, createYieldObserver, measurePressure, startEntryShadow } from '../tools/entry-shadow.js';
import BN from 'bn.js';
import * as sdk from '@meteora-ag/dlmm';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';

const pool = 'A'.repeat(44), mint = 'B'.repeat(44), now = Date.parse('2026-12-20T00:35:40Z');
const end = Math.floor(now/60000)*60000;
const settings = guardSettings({entryRiskGuard:{mode:'live'},weakFeeOrganicGuard:{mode:'live'},repeatLowYieldGuard:{mode:'live'},
  earlyYieldDetection:{mode:'shadow'},uniqueTraderParticipation5m:{mode:'shadow'},sellPressureDepthRatio:{mode:'shadow'},poolVolumeConcentration:{mode:'shadow'}});
const candidate = {pool,mint,base:{mint},organic_score:70,fee_pct:1,active_tvl:20000,volume_window:11000,gmgn_token_info_bundler_pct:25,
  token_age_hours:72,fee_active_tvl_ratio:0.5,timeframe:'30m',holders:1000};
const prior = {pool,mint,closedAt:now-180*60000,outcome:'LOW_YIELD',ratio:50,position:'previous'};
const bars = {pool,mint,end,status:'complete',priceChangePct:-10};
const evaluate = (change={},prev=null,price=null,s=settings)=>evaluateGuards({...candidate,...change},s,prev,price,now);
const dip = settings.entryRiskGuard.poolPriceDeteriorationGuard;
const list=Array.from({length:30},(_,i)=>[end/1000-60*(30-i),10,11,8,i===29?9:10,1]);
const body=rows=>({meta:{base:{address:mint},quote:{address:SOL_MINT}},data:{attributes:{ohlcv_list:rows}}});
const response=rows=>({ok:true,json:async()=>body(rows)});
const withPrice=(overrides,mode='live')=>guardSettings({entryRiskGuard:{mode,poolPriceDeteriorationGuard:overrides}});

test('A is a prerequisite, neither a standalone veto nor an OR with either trigger',()=>{
  assert.equal(evaluate().block,null);
  assert.equal(evaluate({},prior).block.block_code,'entryRiskGuard');
  assert.equal(evaluate({},null,bars).block.block_code,'entryRiskGuard');
  for (const change of [{fee_pct:1.001},{active_tvl:19999},{gmgn_token_info_bundler_pct:24.99},{gmgn_token_info_bundler_pct:null},{active_tvl:null}]) {
    assert.equal(evaluate(change,prior,bars).block,null);
  }
  for (const change of [{pool:'other'},{mint:'other'},{ratio:0},{ratio:50.01},{closedAt:prior.closedAt-1},{closedAt:now+1}]) {
    assert.equal(evaluate({},{...prior,...change}).block,null);
  }
  for (const change of [{end:end-60000},{mint:'other'},{priceChangePct:-9.999},{status:'incomplete_window'}]) {
    assert.equal(evaluate({},null,{...bars,...change}).block,null);
  }
  assert.equal(evaluate({volume_window:10000},prior).block,null);
  const shadow=evaluate({},prior,bars,guardSettings({entryRiskGuard:{mode:'shadow'}}));
  assert.equal(shadow.block,null);assert.equal(shadow.observed.guard_risk_hit,true);
});

test('repeat veto expires exactly after 24h; fee recovery and rounded organic are independent',()=>{
  const y={fee_active_tvl_ratio:.499,fee_pct:2};
  const previous={...prior,closedAt:now-86400000};
  assert.equal(evaluate(y,previous).block.block_code,'repeatLowYieldGuard');
  assert.equal(evaluate(y,{...previous,closedAt:previous.closedAt-1}).block,null);
  assert.equal(evaluate(y,{...previous,outcome:'STAGNATION'}).block,null);
  assert.equal(evaluate({...y,token_age_hours:71.99},previous).block,null);
  assert.equal(evaluate({...y,organic_score:69}).block.block_code,'weakFeeOrganicGuard');
  assert.equal(evaluate({...y,organic_score:69.01}).block,null);
  assert.equal(evaluate({organic_score:60},previous).block,null);
  assert.equal(evaluate({...y,organic_score:null}).block,null);
  assert.equal(evaluate({...y,timeframe:'5m',organic_score:60},previous).block,null);
});

test('invalid modes and unsafe thresholds cannot silently authorize entry',()=>{
  for(const bad of [{entryRiskGuard:{mode:'LIVE'}},{entryRiskGuard:{mode:'live',poolPriceDeteriorationGuard:{maxPriceChangePct:10}}},
    {weakFeeOrganicGuard:{maxOrganicScore:70}},{repeatLowYieldGuard:{previousCloseMaxAgeHours:0}},
    {earlyYieldDetection:{mode:'live'}},{sellPressureDepthRatio:{depthLevelsPct:[0,5]}},{poolVolumeConcentration:{mode:'live'}}]) {
    assert.throws(()=>guardSettings(bad));
  }
  assert.equal(evaluate({},prior,bars,guardSettings({})).block,null);
  for (const change of [{candleFetchLimit:29},{requiredClosedCandles:29},{candleResolution:'5m'},
    {maxRetries:2},{requestTimeoutMs:0},{maxTotalDurationMs:14001},{retryDelayMs:1.5},
    {primaryProvider:'gmgn'},{meteoraFallbackMode:'live'},{gmgnComparisonMode:'live'},{unavailablePolicy:'pass'}]) {
    assert.throws(()=>withPrice(change));
  }
});

test('latest authoritative same-pool entry is reloaded after an atomic index change',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'guard-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const history=createPriorReader(dir), json_file='records/2026/12/previous.json';
  fs.mkdirSync(path.join(dir,'records/2026/12'),{recursive:true});
  const row={position:'previous',pool,base_mint:mint,recorded_at:new Date(prior.closedAt).toISOString(),deployed_at:new Date(prior.closedAt-900000).toISOString(),
    json_file,outcome_code:'LOW_YIELD',settlement_source:'meteora_closed_api',settlement_status:'authoritative'};
  fs.writeFileSync(path.join(dir,json_file),JSON.stringify({position:row.position,market:{pool,base_mint:mint},close:{recorded_at:row.recorded_at},
    deploy:{deployed_at:row.deployed_at,filter_snapshot:{pool,base_mint:mint,observed:{pool_volume_timeframe:'30m',pool_volume_window_usd:600,active_tvl:1200}}}}));
  const update=trades=>{fs.writeFileSync(path.join(dir,'next'),JSON.stringify({trades}));fs.renameSync(path.join(dir,'next'),path.join(dir,'index.json'));};
  update([row]);assert.deepEqual(history(pool,mint,now),prior);assert.equal(history(pool,'other',now),null);
  update([{...row,position:'next',recorded_at:new Date(now-60000).toISOString(),outcome_code:'TRAILING_TP'},row]);
  assert.equal(history(pool,mint,now).outcome,'TRAILING_TP');assert.equal(history(pool,mint,now).ratio,null);
});

test('only complete closed pool windows count, with identity and minute-scoped cache',async()=>{
  const measure=rows=>measurePoolBars(body(rows),pool,mint,end);
  assert.equal(measure([...list,[end/1000,10,12,1,1,20000]]).priceChangePct,-10);
  assert.equal(measure(list).volume,30);assert.equal(measure(list).recent,5);
  assert.equal(measure(list.slice(1)).status,'incomplete_window');
  assert.equal(measure([...list.slice(1),list[1]]).status,'incomplete_window');
  assert.equal(measurePoolBars(body(list),pool,'other',end).status,'identity_mismatch');
  let calls=0;
  const readBars=createBarReader(async url=>{calls++;assert.match(url,/currency=usd/);return {ok:true,json:async()=>body(list)};});
  const options={readBars,history:()=>null,now};
  assert.equal((await checkGuards(candidate,settings,options)).block.block_code,'entryRiskGuard');
  await checkGuards(candidate,settings,options);assert.equal(calls,1);
  const next=await checkGuards(candidate,withPrice({maxRetries:0}),{...options,now:now+60000});
  assert.equal(next.block.block_code,'entry_price_unavailable');assert.equal(calls,2);
  const down=createBarReader(async()=>{throw Error('outage');});
  const result=await checkGuards(candidate,settings,{...options,readBars:down,history:()=>prior});
  assert.equal(result.observed.guard_deterioration_hit,null);assert.equal(result.block.block_code,'entryRiskGuard');
});

test('cheap live vetoes win before price, including when acceleration would also reject',async()=>{
  let requests=0;
  const run=(input,previous=prior,policy=settings)=>checkGuards({...candidate,...input},policy,{
    history:()=>previous,now,readBars:async()=>{requests++;return bars;}});
  assert.equal((await run({fee_active_tvl_ratio:.49,organic_score:68})).block.block_code,'weakFeeOrganicGuard');
  assert.equal((await run({fee_active_tvl_ratio:.49})).block.block_code,'repeatLowYieldGuard');
  assert.equal((await run({})).block.block_code,'entryRiskGuard');
  assert.equal((await run({active_tvl:19999})).block,null);
  assert.equal((await run({gmgn_token_info_bundler_pct:null})).block,null);
  assert.equal((await run({},null,withPrice({enabled:false}))).block,null);
  assert.equal(requests,0);
  const weakShadow=guardSettings({weakFeeOrganicGuard:{mode:'shadow'},entryRiskGuard:{mode:'live'}});
  assert.equal((await run({fee_active_tvl_ratio:.49,organic_score:60},null,weakShadow)).block.block_code,'entryRiskGuard');
  assert.equal(requests,1);
});

test('60-bar buffer does not fill a gap, retry pins the cutoff, and authorization expires at rollover',async()=>{
  const older=Array.from({length:30},(_,i)=>[end/1000-60*(60-i),100,100,100,100,999]);
  const flat=list.map(row=>[...row.slice(0,4),10,0]);
  const calls=[],events=[];
  const readBars=createBarReader(async url=>{
    calls.push(url);
    return response([...older,...(calls.length===1?flat.slice(0,-2):flat),[end/1000,10,10,1,1,100]].reverse());
  });
  const policy=withPrice({retryDelayMs:1});
  const run=()=>checkGuards(candidate,policy,{stage:'deploy',history:()=>null,now:end+59999,readBars,log:(n,s)=>events.push(JSON.parse(s))});
  const result=await run();
  assert.equal(result.block,null);
  assert.equal(calls.length,2);assert.equal(calls[0],calls[1]);
  const p=new URL(calls[0]).searchParams;
  assert.equal(p.get('limit'),'60');assert.equal(p.get('before_timestamp'),String(end/1000-1));
  assert.equal(p.get('include_empty_intervals'),'true');assert.equal(p.get('aggregate'),'1');
  const first=events[0].guard_candle_attempts[0];
  assert.equal(first.failureReason,'missing_latest_candles');assert.equal(first.latestCandleLagSec,120);
  assert.equal(first.missingCandles,2);assert.equal(first.validCandles,28);
  assert.equal(result.observed.guard_price_change_30m_pct,0);assert.equal(result.observed.guard_candle_retries,1);
  assert.equal(guardPriceCurrent(result.observed,policy,end+59999),true);
  assert.equal(guardPriceCurrent(result.observed,policy,end+60000),false);
  const cached=await run();assert.equal(calls.length,2);assert.equal(cached.observed.guard_candle_cached,true);
  assert.equal(cached.observed.guard_candle_retries,0);assert.equal(events[1].guard_candle_attempts.length,0);
  const snapshot=buildFilterSnapshot({candidate:{...candidate,guard_observation:result.observed},capturedAt:now,screeningConfig:policy});
  assert.equal(cloneFilterSnapshot(snapshot).observed.guard_candle_first_status,'incomplete_window');
});

test('a missing minute remains unknown and only the affected live candidate is deferred',async()=>{
  let calls=0;
  const readBars=createBarReader(async()=>{calls++;return response(list.filter((_,i)=>i!==15));});
  const options={stage:'screening',history:()=>null,now,readBars};
  const policy=withPrice({retryDelayMs:0});
  const deferred=await checkGuards(candidate,policy,options);
  assert.equal(deferred.block.deferred,true);assert.equal(deferred.observed.guard_risk_hit,null);
  assert.equal(deferred.observed.guard_candle_missing,1);assert.equal(deferred.observed.guard_candle_lag_sec,0);
  assert.equal(deferred.observed.guard_candle_failure,'missing_candles');assert.equal(calls,2);
  assert.equal((await checkGuards({...candidate,fee_pct:2},policy,options)).block,null);assert.equal(calls,2);
  assert.equal((await checkGuards(candidate,withPrice({maxRetries:0},'shadow'),options)).block,null);
  assert.equal(calls,3);
  for (const invalid of [{...bars,mint:'other'},{...bars,end:end-60000},{...bars,priceChangePct:NaN},null]) {
    const result=await checkGuards(candidate,policy,{...options,readBars:async()=>invalid});
    assert.equal(result.block.deferred,true);
    assert.equal(guardPriceCurrent(result.observed,policy,now),false);
  }
});

test('rate-limit cooldown is shared, bad identity and malformed data are never retried',async()=>{
  let calls=0;
  const read=createBarReader(async()=>{calls++;return {ok:false,status:429,headers:new Headers({'retry-after':'120'})};});
  const policy={...dip,retryDelayMs:0};
  assert.equal((await read(pool,mint,now,undefined,policy)).status,'http_429');
  assert.equal((await read('D'.repeat(44),mint,now,undefined,policy)).status,'rate_limited');assert.equal(calls,1);
  const wrong=body(list);wrong.meta.base.address='other';
  for (const payload of [wrong,body([...list,list[0]]),body([[list[0][0],10,1,8,9,0],...list.slice(1)])]) {
    const invalid=await createBarReader(async()=>({ok:true,json:async()=>payload}))(pool,mint,now,undefined,policy);
    assert.equal(invalid.attempts.length,1);assert.equal(invalid.priceChangePct,undefined);
  }
});

test('timeout covers response body, caps total duration, and late success cannot fill cache',async()=>{
  let resolveBody, count=0;
  const reader=createBarReader(async()=>{
    if (++count===1) return {ok:true,json:()=>new Promise(resolve=>{resolveBody=resolve;})};
    return response(list);
  });
  const retry=await reader(pool,mint,now,undefined,{...dip,requestTimeoutMs:20,retryDelayMs:1});
  assert.equal(retry.attempts[0].status,'timeout');assert.equal(retry.status,'complete');assert.equal(count,2);
  resolveBody(body(list.slice(1)));
  assert.equal((await reader(pool,mint,now)).priceChangePct,-10);
  const stuck=createBarReader(()=>new Promise(()=>{}));
  const timed=await stuck(pool,mint,now,undefined,{...dip,maxTotalDurationMs:30,retryDelayMs:5});
  assert.equal(timed.status,'timeout');assert.equal(timed.attempts.length,1);assert.ok(timed.durationMs<1000);
});

test('confirmed stop cancels both a stalled fetch and retry sleep, releasing the unsigned wallet writer',async()=>{
  for (const phase of ['headers','backoff']) {
    const writer=createWalletWriter();let calls=0;
    const readBars=createBarReader(async()=>{
      calls++;setImmediate(()=>writer.prioritizeStop());
      if (phase==='headers') return new Promise(()=>{});
      return {ok:false,status:503};
    });
    const decision=await writer.run('deploy_position',null,()=>checkGuards(candidate,settings,{
      now,history:()=>null,readBars,entrySignal:writer.entrySignal,stage:'deploy'}));
    assert.equal(decision.block.deferred,true);assert.equal(decision.observed.guard_candle_status,'cancelled');
    assert.equal(calls,1);assert.equal(writer.canClose,true);
    assert.equal(await writer.run('close_position','p',async()=>true),true);
  }
});

test('shadow providers compare the exact mint and cutoff and cannot authorize or veto a pool',async()=>{
  const rows=list.map(([time,open,high,low,close,volume])=>({time:time*1000,open:String(open),high,low,close,volume}));
  const payload={data:{address:mint,list:[...rows,{time:end,open:1,high:100,low:1,close:100,volume:100}]}};
  assert.equal(measureTokenPrice(payload,mint,end).priceChangePct,-10);
  assert.equal(measureTokenPrice(payload,'other',end).status,'identity_mismatch');
  assert.equal(measureTokenPrice({list:rows.slice(1)},mint,end).status,'incomplete_window');
  const policy=withPrice({meteoraFallbackMode:'shadow',gmgnComparisonMode:'shadow'});
  const sample={pool,mint,quote:SOL_MINT,value:0,observedAt:new Date(now).toISOString()};
  let release,calls=0,options;const events=[];
  const run=(price,meteora_price_30m=sample)=>checkGuards({...candidate,meteora_price_30m},policy,{
    stage:'screening',now,history:()=>null,readBars:async()=>price,
    gmgnRequest:async(path,opts)=>{calls++;options=opts;return new Promise(resolve=>{release=resolve;});},
    log:(name,s)=>events.push([name,JSON.parse(s)])});
  const deferred=await run({pool,mint,end,status:'timeout'});
  assert.equal(deferred.block.deferred,true);assert.equal(events[0][1].decision,'defer');
  assert.equal((await run({...bars,priceChangePct:1},{...sample,pool:'other'})).block,null);
  assert.equal((await run(bars)).block.block_code,'entryRiskGuard');
  assert.equal(options.consumer,'price_shadow');assert.equal(options.maxRetriesOverride,0);
  assert.deepEqual(options.params,{chain:'sol',address:mint,resolution:'1m',from:end-1800000,to:end});
  assert.equal(calls,1);assert.equal(events.length,3);
  release(payload);await new Promise(resolve=>setImmediate(resolve));
  const shadows=events.filter(([n])=>n==='entry_price_shadow').map(([,e])=>e);
  assert.equal(shadows.length,3);assert.ok(shadows.every(e=>e.shadow_only));
  assert.equal(shadows[0].gmgn_token.agrees,null);assert.equal(shadows[1].gmgn_token.agrees,false);
  assert.equal(shadows[1].meteora_pool_raw.status,'identity_mismatch');
  assert.equal(shadows[2].meteora_pool_raw.agrees,false);assert.equal(shadows[2].gmgn_token.agrees,true);
});

test('coverage separates cache, retry recovery and deferral, excluding pre-rollout and non-required reads',async()=>{
  const lines=['[time] [ENTRY_GUARD] {"stage":"screening","guard_candle_status":"complete"}'];
  const log=(name,text)=>lines.push(`[time] [${name.toUpperCase()}] ${text}`);
  const policy=withPrice({retryDelayMs:0,meteoraFallbackMode:'shadow'});
  let calls=0;
  const readBars=createBarReader(async()=>++calls===1 ? response(list.slice(1)) : calls===2 ? response(list) : {ok:false,status:429});
  const run=(input,at=now)=>checkGuards({...candidate,...input},policy,{log,stage:'screening',now:at,history:()=>null,readBars});
  await run({fee_pct:2});await run({});await run({});await run({},now+60000);await run({},now+120000);
  const report=await priceCoverage(lines), counts=report.stages['live:screening'];
  assert.equal(report.distinct_pool_windows,3);assert.equal(counts.evaluations,5);
  assert.equal(counts.price_required,4);assert.equal(counts.coverage_pct,50);
  assert.equal(counts.cache_hits,1);assert.equal(counts.first_requests,2);assert.equal(counts.first_success_pct,0);
  assert.equal(counts.retry_recovery_pct,100);assert.equal(counts.deferred,2);assert.equal(counts.price_rejections,2);
  assert.equal(counts.failures.rate_limited,1);assert.equal(report.shadow_comparisons.meteora_pool_raw.paired,0);
});

test('entry evidence survives strict snapshot cloning; missing or wrong Jupiter identity stays unknown',()=>{
  const args={candidate:{...candidate,guard_observation:evaluate().observed},capturedAt:now,screeningConfig:settings,
    tokenInfo:{mint,traders_5m:13,updated_at:new Date(now-3000).toISOString()}};
  const snap=buildFilterSnapshot(args);
  assert.equal(snap.observed.unique_trader_participation_5m_pct,1.3);
  assert.equal(snap.observed.guard_base_hit,true);assert.deepEqual(cloneFilterSnapshot(snap),snap);
  assert.equal(buildFilterSnapshot({...args,tokenInfo:{...args.tokenInfo,mint:'other'}}).observed.unique_traders_5m,null);
  snap.thresholds.screening.weakFeeOrganicGuard.other='bad';assert.equal(cloneFilterSnapshot(snap),null);
});

test('bid depth crosses a negative bin array boundary and excludes active bin and X liquidity',()=>{
  const program=sdk.createProgram(new Connection('http://127.0.0.1:8899'));
  const pubkey=Keypair.generate().publicKey, base=Keypair.generate().publicKey;
  const account=(name,apply)=>{
    const data=Buffer.alloc(program.coder.accounts.size(name));
    Buffer.from(sdk.getAccountDiscriminator(name)).copy(data);
    const state=sdk.decodeAccount(program,name,data);
    apply(state);
    program.coder.accounts.accountLayouts.get(name).layout.encode(state,data,8);
    return {data,owner:program.programId};
  };
  const pair=account('lbPair',o=>Object.assign(o,{activeId:-68,binStep:100,tokenXMint:base,tokenYMint:new PublicKey(SOL_MINT)}));
  const keys=sdk.getBinArrayKeysCoverage(new BN(-88),new BN(-68),pubkey,program.programId);
  const accounts=sdk.getBinArrayIndexesCoverage(new BN(-88),new BN(-68)).map(index=>account('binArray',a=>{
    a.index=index;a.lbPair=pubkey;
    for (const [id,n] of [[-68,9],[-69,1],[-73,2],[-78,4],[-79,8]]) {
      if (!sdk.binIdToBinArrayIndex(new BN(id)).eq(index)) continue;
      Object.assign(sdk.getBinFromBinArray(id,a),{amountX:new BN(90000000),amountY:new BN(n*1e9)});
    }
  }));
  const args={sdk,program,pubkey,mint:base.toString(),keys,accounts,pair,slot:15,levels:[5,10,15]};
  const {depth}=bidDepth(args);
  assert.deepEqual(depth[5],{bins:5,empty:3,sol:3});assert.equal(depth[10].sol,7);assert.equal(depth[15].sol,15);
  assert.throws(()=>bidDepth({...args,keys:[...keys].reverse()}),/wrong_array/);
});

test('truncated flow stays unknown and SOL pressure excludes post-cutoff trades',async()=>{
  const trade=(i,sell,n)=>({id:String(i),attributes:{kind:sell?'sell':'buy',block_timestamp:new Date(now-i*60000).toISOString(),
    from_token_address:sell?mint:SOL_MINT,to_token_address:sell?SOL_MINT:mint,from_token_amount:n,to_token_amount:n}});
  const book={depth:{5:{sol:0},10:{sol:4}}};
  const rows=[trade(-1,true,100),trade(1,true,3),trade(2,false,1),trade(6,true,2)];
  const flow=measurePressure(rows,mint,now,book,[5,15]);
  assert.equal(flow[5].pressure_pct[10],50);assert.equal(flow[5].pressure_pct[5],null);assert.equal(flow[15],null);
  assert.equal(measurePressure(rows,'other',now,book,[5]),null);
  const emitted=[];
  await startEntryShadow({pool,mint,book,settings,emit:e=>emitted.push(e),now,readBars:async()=>({status:'unavailable'}),request:async()=>{throw Error('timeout');}});
  assert.equal(emitted.length,3);assert.ok(emitted.every(e=>e.shadow_only));assert.equal(emitted.find(e=>e.type==='sell_pressure_shadow').windows,null);
});

test('15 minute yield is observational once per lifecycle; incomplete history does not predict a close',()=>{
  const events=[], observe=createYieldObserver(e=>events.push(e));
  const p={position:'pos',pool,scan_complete:true,valuation_complete:true,pnl_pct_suspicious:false,claimable_usd_raw:0.03,claimed_usd_raw:0,sol_usd_raw:60};
  const tracked={position:'pos',pool,deployed_at:new Date(now).toISOString(),closed:false,token_age_hours_at_deploy:72,amount_sol:5,
    filter_snapshot:{observed:{guard_previous_outcome:'LOW_YIELD'}}};
  const tick=(at,t=tracked)=>observe({...p,source_observed_at:new Date(at).toISOString()},t,settings.earlyYieldDetection,at);
  for(let i=0;i<=301;i++) tick(now+i*3000);
  assert.equal(events.length,1);assert.equal(events[0].would_exit,true);assert.equal(events[0].accumulated_fee_pct,.01);
  assert.equal(tracked.closed,false);
  tick(now+1900000,{...tracked,deployed_at:new Date(now+1000000).toISOString()});assert.equal(events[1].would_exit,null);
});
