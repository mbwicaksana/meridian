import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {install} from './test-v280-state-harness.js';
import {fromClosedCandles} from '../fallback-indicators.js';
import {partialPortfolioReport, buildPortfolioSnapshot} from '../portfolio-report.js';
import {createRecoveryGuard} from '../recovery-guard.js';
import {parseRiskFlags} from '../tools/okx.js';
import {gmgnPriceEvidence} from '../tools/gmgn.js';
import {tokenEntryBlock} from '../token-entry-risk.js';
import {getMeteoraData, _resetPnlCacheForTests} from '../tools/pnl.js';
import {walletWriter} from '../wallet-write.js';

test('candle data preceding a gap cannot poison the valid closed suffix; duplicate and malformed recent candles fail',()=>{
  const end=1800000000;
  const bars=Array.from({length:89},(_,i)=>[end-(i+1)*900,10,12,9,10+i/100]);
  const old=[end-92*900,0,0,0,0];
  assert.deepEqual(fromClosedCandles([old,...bars],end),fromClosedCandles(bars,end));
  assert.throws(()=>fromClosedCandles([...bars,bars[0]],end),/duplicate/);
  assert.throws(()=>fromClosedCandles([[bars[0][0],10,9,8,10],...bars.slice(1)],end),/OHLC/);
});

test('risk check preserves partial coverage and rejects invalid identities, paid/missing data and explicit positives',()=>{
  const policy={source:'gmgn',blockOkxRugpull:true,requireOkxRiskCheck:true,athFilterPct:-15};
  const info={address:'mint',chain:'sol',price:{price:'0.0085'},ath_price:0.01};
  assert.equal(gmgnPriceEvidence(info,'other'),null);
  assert.equal(gmgnPriceEvidence({...info,price:{price:'not a number'}},'mint').priceVsAthPct,null);
  assert.equal(gmgnPriceEvidence({...info,price:0.0085},'mint').priceVsAthPct,gmgnPriceEvidence(info,'mint').priceVsAthPct);
  const data={riskLevel:'2',allAnalysis:{lowRiskList:[{riskKey:'isHoneypot',newRiskLabel:'No'}]}};
  const risk=parseRiskFlags(data,'mint');
  assert.equal(risk.risk_coverage,'partial');assert.equal(risk.is_wash,null);assert.equal(risk.is_rugpull,null);
  assert.equal(tokenEntryBlock(policy,{},85,risk),null);
  assert.equal(tokenEntryBlock(policy,{},85,parseRiskFlags({...data,tokenContractAddress:'other'},'mint')).block_code,'okx_unavailable');
  assert.equal(tokenEntryBlock(policy,{},85,parseRiskFlags({riskLevel:2},'mint')).block_code,'okx_unavailable');
  for(const [riskKey,code] of [['isWash','okx_wash'],['isLiquidityRemoval','okx_rugpull']]) {
    const positive=parseRiskFlags({...data,swapAnalysis:{highRiskList:[{riskKey,newRiskLabel:'Yes'}]}},'mint');
    assert.equal(tokenEntryBlock(policy,{},85,positive).block_code,code);
  }
});

test('OKX Soft Mode tolerates unavailable checks but still rejects positive flags and missing ATH', () => {
  const soft = {requireOkxRiskCheck:false, blockOkxRugpull:true, athFilterPct:-15};
  for (const risk of [null, {risk_checked:false}, {risk_checked:true,is_wash:null,is_rugpull:null}]) {
    assert.equal(tokenEntryBlock(soft, {}, 80, risk), null);
  }
  assert.equal(tokenEntryBlock(soft, {}, 80, {is_wash:true}).block_code, 'okx_wash');
  assert.equal(tokenEntryBlock(soft, {}, 80, {is_rugpull:true}).block_code, 'okx_rugpull');
  assert.equal(tokenEntryBlock(soft, {}, null, null).block_code, 'ath_unavailable');
});

test('an empty deposit expires without signature change and concurrent readers share a single refresh',async ctx=>{
  const position='11111111111111111111111111111111';
  const conn={getSignaturesForAddress:async()=>[{signature:'same'}]};
  const read=()=>getMeteoraData(conn,'wallet',[{pool:'p',position,active:0,binStep:100}]);
  let calls=0, now=Date.now();
  ctx.mock.method(Date,'now',()=>now);
  ctx.mock.method(globalThis,'fetch',async()=>{
    calls++;
    return {ok:true,json:async()=>({positions:calls===1?[]:[{positionAddress:position,allTimeDeposits:{total:{usd:100,sol:1}}}]})};
  });
  _resetPnlCacheForTests();
  assert.equal((await read()).provenanceByPosition[position].reported_pnl_cache_ttl_ms,2000);
  now+=500;await read();assert.equal(calls,1);
  now+=2500;
  const [a,b]=await Promise.all([read(),read()]);
  assert.equal(calls,2);assert.equal(a.byPosition[position].allTimeDeposits.total.usd,100);assert.deepEqual(a.byPosition,b.byPosition);
  now+=3000;await read();assert.equal(calls,2);
});

test('raw missing flags and price proxies cannot complete recovery or stop confirmations',()=>{
  const guard=createRecoveryGuard();
  const config={management:{recoveryGuardMode:'enforce',stopLossSuppressPriceFailure:true,stopLossPct:-15}};
  const context=vm.createContext({config,registerStopLossObservation:({},{reliable})=>({fire:reliable})});
  install(context,'index.js',['confirmAutomaticStopLoss','buildTriggerSnapshot']);
  for(const bad of [{price_missing_raw:true},{deposits_missing_raw:true},{pnl_fallback:'deposits_missing_price_proxy'}]){
    const p={position:'p',scan_id:'scan',scan_complete:true,source_observed_at:new Date().toISOString(),source_observation_id:'id',pnl_pct:-20,...bad};
    const scan={positions:[p],total_positions:1,complete:true,scan_complete:true,partial:false};
    assert.equal(guard(p,scan,config.management,'generation').status,'invalid_observation');
    assert.equal(context.confirmAutomaticStopLoss({productionPosition:p,scanMetadata:scan}),null);
  }
  const snapshot=context.buildTriggerSnapshot({pnl_usd:0.1743,pnl_true_usd:11.4551,pnl_currency:'SOL'},null,{});
  assert.equal(snapshot.trigger_pnl_sol,0.1743);assert.equal(snapshot.trigger_pnl_usd,11.4551);
  assert.equal(context.buildTriggerSnapshot({pnl_usd:0.1743,pnl_currency:'SOL'},null,{}).trigger_pnl_usd,null);
});

test('partial wallet report lists priced subtotal only; incomplete scans still fail, unconfirmed sends never advance a baseline',async()=>{
  const wallet={wallet:'w',sol:1,sol_price:100,total_usd:100,tokens:[{balance:1,usd:100},{balance:10,usd:null}]};
  const scan={wallet:'w',positions:[],total_positions:0,complete:true,partial:false,scan_complete:true,source_observed_at:new Date().toISOString()};
  assert.throws(()=>buildPortfolioSnapshot(wallet,scan),/USD value/);
  assert.throws(()=>partialPortfolioReport(wallet,{...scan,complete:false}),/incomplete/);
  const sent=[];let stored=0,briefed=0,delivered=false;
  const context=vm.createContext({partialPortfolioReport,buildPortfolioSnapshot,_portfolioReportBusy:false,briefingBusy:false,
    telegramEnabled:()=>true,log:()=>{},getWalletBalances:async()=>wallet,getMyPositions:async()=>scan,
    getPortfolioReportSnapshot:()=>null,formatPortfolioReport:()=> 'full',setPortfolioReportSnapshot:()=>stored++,
    generateBriefing:async()=> 'brief',getLastBriefingDate:()=>null,setLastBriefingDate:()=>briefed++,
    sendHTML:async text=>{sent.push(text);return {ok:delivered,result:{message_id:1}};}});
  install(context,'index.js',['runPortfolioReport','runBriefing']);
  delivered=true;await context.runPortfolioReport();assert.equal(stored,0);assert.match(sent[0],/PARTIAL.*\n[\s\S]*\$100\.00/);
  wallet.tokens.pop();delivered=false;await context.runPortfolioReport();await context.runBriefing();assert.equal(stored+briefed,0);
  delivered=true;await context.runPortfolioReport();await context.runBriefing();assert.equal(stored,1);assert.equal(briefed,1);
});

test('pending close is retryable after restart only with matching lifecycle and finalized proof of absence or failure',async()=>{
  const signature='A'.repeat(87),tracked={position:'p',pool:'pool',owner_wallet:'wallet'};
  const marker={position:'p',close_attempt_id:'a',close_evidence:{transactions:[{signature,phase:'withdraw',expiry:60}]}};
  let height=78,status=null,history=null,resolved=0;
  const context=vm.createContext({walletWriter,getTrackedPosition:()=>tracked,verifyTrackedPosition:async()=>({verified:true,closed:false}),
    getConnection:()=>({getBlockHeight:async()=>height,getSignatureStatuses:async()=>({value:[status]}),getTransaction:async()=>history}),
    boundedRecoveryRead:fn=>fn(),resolvePerformancePendingFailure:()=>{resolved++;return {resolved:true};}});
  install(context,'tools/dlmm.js',['trackedPositionIdentity','releaseUnlandedClose']);
  const run=()=>context.releaseUnlandedClose(marker,tracked);
  assert.equal(await run(),false);height=100;history={meta:{err:null}};assert.equal(await run(),false);
  history=null;status={confirmationStatus:'finalized',err:null};assert.equal(await run(),false);
  status=null;await walletWriter.run('close_position','p',async()=>assert.equal(await run(),false));
  assert.equal(resolved,0);assert.equal(await run(),true);assert.equal(resolved,1);
});
