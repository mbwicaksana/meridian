import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guardSettings, evaluateGuards } from '../entry-guards.js';
import { checkGuards, createBarReader, createPriorReader, measurePoolBars, SOL_MINT } from '../guard-evidence.js';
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
  const list=Array.from({length:30},(_,i)=>[end/1000-60*(30-i),10,11,8,i===29?9:10,1]);
  const body=rows=>({meta:{base:{address:mint},quote:{address:SOL_MINT}},data:{attributes:{ohlcv_list:rows}}});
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
  assert.equal((await checkGuards(candidate,settings,{...options,now:now+60000})).block,null);assert.equal(calls,2);
  const down=createBarReader(async()=>{throw Error('outage');});
  const result=await checkGuards(candidate,settings,{...options,readBars:down,history:()=>prior});
  assert.equal(result.observed.guard_deterioration_hit,null);assert.equal(result.block.block_code,'entryRiskGuard');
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
