import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BN from 'bn.js';
import * as sdk from '@meteora-ag/dlmm';
import { DatabaseSync } from 'node:sqlite';
import { entryPolicyConfig } from '../config.js';
import { readWalletBaseline } from '../wallet-snapshots.js';
import { applyLiveDeployReservations, authorizePreSignSolBalance } from '../tools/dlmm.js';
import { resolveDeploySizing, calendarSizingCurrent, recomputeFinalBaseMintAgePolicy, youngEntryCurrent } from '../deploy-sizing.js';
import { screenYoungEntry } from '../guard-evidence.js';
import { buildFilterSnapshot,cloneFilterSnapshot } from '../filter-snapshot.js';
import { positionDepth, observeSignedSizing, portfolioRiskShadow, repeatSizingShadow } from '../tools/entry-shadow.js';
import { createDailyLossObserver } from '../daily-loss-shadow.js';
import { buildDeploySizingReportDetails } from '../deploy-report.js';

const now=Date.parse('2026-12-21T03:00:00Z'), at=new Date(now).toISOString(),wallet='wallet',mint='mint';
const captured_at='2026-12-20T14:00:00.000Z';
const baseline={wallet,status:'captured',captured_at,lamports:30e9};
const settings=entryPolicyConfig({fixedSlotAllocation:{enabled:true},youngLowMarketCapGuard:{mode:'live'},
  repeatExposureRiskSizing:{mode:'shadow'},positionDepthRatio:{mode:'shadow'},portfolioRiskBudget:{mode:'shadow'},
  dailyRealizedLossLimit:{mode:'shadow',alerts:true}});
const config={activePositionTierSizingEnabled:false,maxPositions:3,maxDeployAmount:10,deployAmountSol:.3,gasReserve:.15,
  fixedSlotAllocation:settings.fixedSlotAllocation};
const scan=n=>({wallet,complete:true,scan_complete:true,partial:false,source_observed_at:at,total_positions:n,
  positions:Array.from({length:n},(_,i)=>({position:'pos'+i,pool:'pool'+i,base_mint:'mint'+i}))});
const size=(sol,n=0,snap=baseline,cfg=config)=>resolveDeploySizing({wallet,sol},scan(n),cfg,at,()=>snap);
function authorize(sizing,age,count,cap=300000,options={}) {
  return recomputeFinalBaseMintAgePolicy(sizing,{activeWallet:wallet,baseMint:mint,confirmedExposureCount:count,
    tokenAgeEvidence:{base_mint:mint,age_source:'gmgn_token_info',token_age_hours:age,age_observed_at:at,
      token_created_at:new Date(now-age*3600000).toISOString()},authorizedAt:at,exposureLedgerRevision:7,
    minDeployTokenAgeHours:4,deployAmountSol:.3,ageAwareSizingEnabled:false,
    youngLowMarketCapGuard:settings.youngLowMarketCapGuard,marketCapEvidence:{responseMint:mint,marketCap:cap,receivedAt:at},
    ...options}).policy;
}
function tmp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'calendar-sizing-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;
}

test('latest captured native SOL wins by timestamp, including unfinished next day, two daily captures and wallet switches',t=>{
  const file=path.join(tmp(t),'days.json');
  const save=days=>fs.writeFileSync(file,JSON.stringify({version:1,days}));
  const get=()=>readWalletBaseline(wallet,now,file);
  assert.equal(get(),null);
  const morning={...baseline,captured_at:'2026-12-19T17:30:00.000Z',lamports:20e9};
  save([baseline,morning,{...baseline,wallet:'other',captured_at:at,lamports:100e9},{status:'open_positions',report_date:'2026-12-21'}]);
  assert.equal(get().lamports,30e9);
  const saved=size(30,0,get());assert.equal(calendarSizingCurrent(saved,wallet,now,get),true);
  save([morning,baseline,{...baseline,captured_at:at,lamports:24e9}]);
  assert.equal(calendarSizingCurrent(saved,wallet,now,get),false);
  assert.equal(size(30,1,get()).canonical_amount_sol,8);
  for(const invalid of [{wallet:'other'},{captured_at:'broken'},{captured_at:'2027-01-01T00:00:00.000Z'},
    {lamports:-1},{lamports:'30000000000'},{lamports:1.1},{lamports:1e20}]) {
    save([{...baseline,...invalid}]);assert.equal(get(),null);
    assert.equal(size(50,0,get()).block_code,'wallet_calendar_unavailable');
  }
  save([morning,{...baseline,lamports:0}]);assert.equal(size(20,0,get()).block_code,'canonical_amount_below_minimum');
  fs.writeFileSync(file,'{');assert.equal(get(),null);
});

test('calendar notional is constant until the next capture; free balance, reservations and cap only reduce spend',()=>{
  for (const [cash,n,age,count,expected] of [[30,0,5,0,5],[25,1,30,0,10],[15,2,5,1,10],
    [45,0,8,0,5],[45,1,24,0,10],[6.15,2,10,0,5],[6.15,2,28,0,6],[4.14,2,10,0,3.99]]) {
    const sizing=size(cash,n);assert.equal(sizing.canonical_amount_sol,10);assert.equal(sizing.allocation_divisor,3);
    const result=authorize(sizing,age,count);
    assert.equal(result.adjusted_amount_sol,expected);assert.equal(result.adjusted_amount_lamports,Math.round(expected*1e9));
    assert.equal(result.calendar_balance_lamports,30e9);
  }
  const small=size(20,1,{...baseline,lamports:20123456789});
  assert.equal(small.amount_sol,6.70);assert.equal(authorize(small,7,0).adjusted_amount_sol,3.35);
  const huge=size(45,2,{...baseline,lamports:45e9});assert.equal(huge.amount_sol,10);
  assert.equal(authorize(huge,15,0).adjusted_amount_sol,5);
  const report=buildDeploySizingReportDetails({sizing:small,policy:authorize(small,7,0)});
  assert.match(report,/Wallet Calendar: 20\.123456789 SOL \/ 3 slots/);
  assert.match(report,/Final deploy: 3\.35 SOL/);
  const a=applyLiveDeployReservations({wallet,sol:10.15,sol_lamports:10149999999},scan(1),{reserved_lamports:2e9,reserved_position_slots:1});
  const adjusted=resolveDeploySizing(a.walletBalance,a.positionScan,config,at,()=>baseline);
  assert.equal(adjusted.amount_sol,7.99);assert.equal(adjusted.reserved_position_slots,1);
  assert.equal(size(100,3).block_code,'max_positions_reached');
  assert.equal(size(.44).block_code,'canonical_amount_below_minimum');
  assert.equal(size(50,0,baseline,{...config,activePositionTierSizingEnabled:true,maxPositions:8}).block_code,'sizing_config_invalid');
  const auth={walletSol:10.15,walletLamports:10149999999,requiredSol:10,gasReserveSol:.15};
  assert.equal(authorizePreSignSolBalance(auth),false);
  assert.equal(authorizePreSignSolBalance({...auth,walletLamports:10150000000}),true);
});

test('first-only guard checks a fresh mint-specific cap at each signing and uses strict thresholds',()=>{
  const s=size(30),low=224999.99;
  assert.equal(authorize(s,7.99,0,low).block_code,'youngLowMarketCapGuard');
  assert.equal(authorize(s,7,0,low,{explicitAmountSol:1}).block_code,'youngLowMarketCapGuard');
  assert.equal(authorize(s,7,1,low).adjusted_amount_sol,10);
  assert.equal(authorize(s,8,0,low).adjusted_amount_sol,5);
  const accepted=authorize(s,7,0,225000);
  assert.equal(accepted.adjusted_amount_sol,5);
  assert.equal(youngEntryCurrent(accepted,settings.youngLowMarketCapGuard,now+60000),true);
  assert.equal(youngEntryCurrent(accepted,settings.youngLowMarketCapGuard,now+60001),false);
  for(const patch of [{responseMint:'wrong'},{receivedAt:new Date(now-60001).toISOString()},
    {receivedAt:new Date(now+1).toISOString()},{marketCap:NaN},{marketCap:0},{marketCap:null}]) {
    const evidence={responseMint:mint,marketCap:300000,receivedAt:at,...patch};
    assert.equal(authorize(s,6,0,300000,{marketCapEvidence:evidence}).block_code,'young_entry_unavailable');
    assert.equal(authorize(s,6,1,300000,{marketCapEvidence:evidence}).adjusted_amount_sol,10);
    assert.equal(authorize(s,8,0,300000,{marketCapEvidence:evidence}).adjusted_amount_sol,5);
  }
  const shadow=authorize(s,6,0,low,{youngLowMarketCapGuard:{...settings.youngLowMarketCapGuard,mode:'shadow'}});
  assert.equal(shadow.young_entry.guard_young_low_mcap_hit,true);assert.equal(shadow.adjusted_amount_sol,5);
  const snap=buildFilterSnapshot({candidate:{pool:'pool',base:{mint},guard_observation:accepted.young_entry},screeningConfig:settings,capturedAt:now});
  assert.deepEqual(cloneFilterSnapshot(snap),snap);
  assert.equal(snap.observed.guard_young_mcap_usd,225000);assert.equal(snap.thresholds.screening.fixedSlotAllocation.baseline,'wallet_calendar');
});

test('screening uses creation time instead of rank age, checks the correct wallet and never writes an exposure',()=>{
  const rule=settings.youngLowMarketCapGuard;
  const candidate={base:{mint},pool:'pool',token_age_hours:4,mint_created_at_ms:now-7*3600000,mcap:220000,
    mint_market_cap_usd:215000,mint_market_cap_at:at};
  let count=0;
  const lookup=args=>{assert.deepEqual(args,{wallet,baseMint:mint,create:false});return {migration_status:'complete',confirmed_exposure_count:count};};
  const check=c=>screenYoungEntry(c,rule,wallet,null,now,lookup);
  assert.equal(check(candidate).block.block_code,'youngLowMarketCapGuard');
  assert.equal(check({...candidate,mint_created_at_ms:now-11*3600000}),null);
  assert.equal(check({...candidate,mint_market_cap_usd:225000}),null);
  assert.equal(check({...candidate,mint_market_cap_at:captured_at}),null);
  assert.equal(check({...candidate,mint_created_at_ms:null}).block.deferred,true);
  count=1;assert.equal(check(candidate).block,null);
});

test('young mint cap includes entry one, allows #10, denies #11 even on override, and expires at 24h',()=>{
  const sizing=size(30);
  const opts=entryPolicyConfig({youngRepeatExposureCap:{mode:'live'}});
  const cap=opts.youngRepeatExposureCap;
  const decide=(age,count,extra={})=>authorize(sizing,age,count,3100000,{youngRepeatExposureCap:cap,...extra});
  const justYoung=24-1/3600000;
  assert.equal(decide(12,0).adjusted_amount_sol,5);
  const tenth=decide(justYoung,9);
  assert.equal(tenth.adjusted_amount_sol,10);
  assert.equal(tenth.young_exposure_cap.guard_cap_confirmed_before,9);
  assert.equal(tenth.young_exposure_cap.guard_young_repeat_cap_hit,false);
  assert.equal(decide(justYoung,10).block_code,'youngRepeatExposureCap');
  assert.equal(decide(22.52,14,{explicitAmountSol:1}).block_code,'youngRepeatExposureCap');
  assert.equal(decide(24,10).adjusted_amount_sol,10);
  assert.equal(decide(24.0001,40).adjusted_amount_sol,10);
  assert.equal(decide(18,null).block_code,'exposure_ledger_invalid');
  assert.equal(decide(18,10,{tokenAgeEvidence:null}).block_code,'token_age_unavailable');
  const shadow=decide(22,14,{youngRepeatExposureCap:{...cap,mode:'shadow'}});
  assert.equal(shadow.young_exposure_cap.guard_young_repeat_cap_hit,true);
  assert.equal(shadow.adjusted_amount_sol,10);
  const snap=buildFilterSnapshot({candidate:{pool:'q',base:{mint},guard_observation:tenth.young_exposure_cap},screeningConfig:opts,capturedAt:now});
  assert.deepEqual(cloneFilterSnapshot(snap),snap);
  assert.equal(snap.thresholds.screening.youngRepeatExposureCap.maxConfirmedExposures,10);
  assert.equal(snap.observed.guard_cap_confirmed_before,9);
  for (const bad of [0,-1,1.1,'10',null,Number.MAX_SAFE_INTEGER+1]) {
    assert.throws(()=>entryPolicyConfig({youngRepeatExposureCap:{mode:'live',maxConfirmedExposures:bad}}));
  }
});

test('shortlist cap does not require a market cap quote or a matching pool, and uncertain evidence defers',()=>{
  const cap=entryPolicyConfig({youngRepeatExposureCap:{mode:'live'}}).youngRepeatExposureCap;
  const c={base:{mint},pool:'other',token_age_hours:35,mint_created_at_ms:now-22*3600000};
  const lookup=()=>({migration_status:'complete',confirmed_exposure_count:10});
  const run=(patch={},read=lookup)=>screenYoungEntry({...c,...patch},settings.youngLowMarketCapGuard,wallet,null,now,read,cap);
  assert.equal(run().block.block_code,'youngRepeatExposureCap');
  assert.equal(run({mint_created_at_ms:now-24*3600000,token_age_hours:5}),null);
  assert.equal(run({mint_created_at_ms:null}).block.deferred,true);
  assert.equal(run({},()=>({migration_status:'seeding'})).block.deferred,true);
  assert.equal(run({},()=>{throw Error('unavailable')}).block.deferred,true);
});

test('no malformed calendar or live shadow rules can silently change sizing',()=>{
  for (const rule of [{fixedSlotAllocation:{enabled:'true'}},{fixedSlotAllocation:{enabled:true,baseline:'balance'}},
    {fixedSlotAllocation:{enabled:true},activePositionTierSizingEnabled:true},{youngLowMarketCapGuard:{firstExposureOnly:false}},
    {repeatExposureRiskSizing:{mode:'live'}},{repeatExposureRiskSizing:{sizeMultiplier:1.25}},{portfolioRiskBudget:{mode:'live'}},
    {positionDepthRatio:{mode:'live'}},{dailyRealizedLossLimit:{mode:'live'}},{dailyRealizedLossLimit:{reduceAtPct:6,pauseAtPct:5}}]) {
    assert.throws(()=>entryPolicyConfig(rule));
  }
  assert.equal(entryPolicyConfig({}).fixedSlotAllocation.enabled,false);
});

test('depth uses only the planned bid bins in each window, matching Meteora SDK amounts',()=>{
  const zero=new BN(0), mintInfo={tlvData:Buffer.alloc(0),decimals:9};
  for(const [width,step,lamports] of [[50,100,10e9],[69,50,3350000000],[35,200,6700000000]]) {
    const range={min:-500-width,max:-500,step,strategy:'bid_ask'},levels=[5,10,15];
    const book={active_bin:-500,bin_step:step,depth:Object.fromEntries(levels.map(level=>[level,{
      bins:Math.floor(-Math.log1p(-level/100)/Math.log1p(step/10000)),sol:3}]))};
    const sdkBins=sdk.toAmountsBothSideByStrategy(-500,step,range.min,range.max,zero,new BN(lamports),zero,zero,sdk.StrategyType.BidAsk,mintInfo,mintInfo,{epoch:zero});
    const pool={tokenX:{mint:mintInfo},tokenY:{mint:mintInfo},clock:{epoch:zero}};
    const result=positionDepth(book,range,lamports,levels,sdk,pool);
    for (const level of levels) {
      const expected=sdkBins.filter(b=>b.binId<range.max && b.binId>=range.max-book.depth[level].bins).reduce((s,b)=>s+b.amountY.toNumber(),0);
      assert.equal(result[level].allocated_sol,expected/1e9);
      assert.ok(result[level].allocated_sol<lamports/1e9);assert.ok(result[level].share_pct<result[level].ratio_pct);
    }
    assert.equal(positionDepth({...book,active_bin:-501},range,lamports,levels,sdk,pool),null);
  }
});

test('shadow sizing reports actual and simulated amounts without changing deployment',()=>{
  const policy=Object.freeze(authorize(size(30),12,1));
  const evidence={responseMint:mint,botDegenPct:45,receivedAt:at};
  assert.equal(repeatSizingShadow(policy,2,evidence,settings.repeatExposureRiskSizing,now).simulated_sol,7.5);
  assert.equal(repeatSizingShadow(policy,2,evidence,settings.repeatExposureRiskSizing,now+61000).match,null);
  assert.equal(repeatSizingShadow(policy,1,evidence,settings.repeatExposureRiskSizing,now).match,false);
  const portfolio={wallet,positions:scan(1).positions,tracked:[{...scan(1).positions[0],owner_wallet:wallet,closed:false,amount_sol:10}],reservedLamports:0,baseline:30};
  const p=portfolioRiskShadow({...portfolio,rule:settings.portfolioRiskBudget,amount:10});
  assert.equal(p.would_exceed,true);assert.equal(p.stress_loss_sol,4.6);
  assert.equal(portfolioRiskShadow({...portfolio,tracked:[],rule:settings.portfolioRiskBudget,amount:10}).would_exceed,null);
  const events=[];
  observeSignedSizing({identity:{position:'p',replacement:1},settings,policy,portfolio:{...portfolio,getTracked:()=>portfolio.tracked},evidence,now,
    pool:{getFeeInfo:()=>({baseFeeRatePercentage:{toNumber:()=>2}})},emit:e=>events.push(e)});
  assert.equal(events.length,3);assert.ok(events.every(e=>e.shadow_only && e.replacement===1));
  assert.equal(events.find(e=>e.type==='repeat_sizing_shadow').simulated_sol,7.5);
  assert.equal(events.find(e=>e.type==='portfolio_risk_shadow').would_exceed,true);
  assert.equal(policy.adjusted_amount_sol,10);
});

test('daily loss uses verified SOL, excludes capital flows, waits for missing closes and suppresses duplicate alerts after restart',async t=>{
  const dir=tmp(t),calendarFile=path.join(dir,'calendar.json'),dbFile=path.join(dir,'returns.sqlite'),alertFile=path.join(dir,'sent.json');
  fs.writeFileSync(calendarFile,JSON.stringify({version:1,days:[baseline,{...baseline,lamports:5e9,captured_at:at}]}));
  const db=new DatabaseSync(dbFile);t.after(()=>db.close());
  db.exec('CREATE TABLE settlements(position TEXT,pool TEXT,deployed_at TEXT,closed_at INTEGER,initial_sol REAL,final_sol REAL,fees_sol REAL,pnl_sol REAL,recorded_at TEXT,initial_usd REAL,pnl_usd REAL,fee_usd REAL)');
  const store=db.prepare('INSERT INTO settlements VALUES(?,?,?,?,?,?,?,?,?,100,1,2)');
  const tracked=[],messages=[],events=[];
  let status='authoritative';
  const options={dbFile,calendarFile,alertFile,getWallet:()=>wallet,getTracked:()=>tracked,clock:()=>now,
    getClose:s=>({position:s.position,market:{pool:'q',base_mint:mint},deploy:{deployed_at:captured_at},
      close:{recorded_at:at,settlement:{source:'meteora_closed_api',status,cached_fallback_used:false,initial_value_usd:100,settled_pnl_usd:1,fees_earned_usd:2}}}),
    notify:async msg=>{messages.push(msg);return {ok:true};},emit:e=>events.push(e)};
  const check=()=>createDailyLossObserver(options)(settings.dailyRealizedLossLimit);
  const push=position=>tracked.push({position,pool:'q',base_mint:mint,owner_wallet:wallet,closed:true,deployed_at:captured_at,closed_at:at});
  push('one');await check();assert.equal(events.at(-1).status,'unavailable');
  store.run('one','q',captured_at,now-5000,5,3.95,.05,-1,at);
  status='provisional';await check();assert.equal(events.at(-1).reason,'close_evidence');assert.equal(messages.length,0);
  status='authoritative';
  await check();await check();assert.equal(messages.length,1);assert.equal(events.at(-1).action,'reduce');
  push('two');store.run('two','q',captured_at,now-100,3,2.5,0,-.5,at);
  await check();assert.equal(messages.length,2);assert.equal(events.at(-1).action,'pause');
  assert.equal(events.at(-1).baseline_sol,30);assert.equal(events.at(-1).shadow_only,true);
  await createDailyLossObserver({...options,clock:()=>now+86400000})(settings.dailyRealizedLossLimit);
  assert.equal(events.at(-1).action,'normal');assert.equal(messages.length,2);
});
