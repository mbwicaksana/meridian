import BN from 'bn.js';
import { readPoolBars, SOL_MINT } from '../guard-evidence.js';

// Concentration can reuse a completed window. It never needs to initiate a
// second request or consume the live price guard's longer transport budget.
const concentrationRead = {candleFetchLimit:30,requestTimeoutMs:3500,maxTotalDurationMs:3500,maxRetries:0};

// Use the confirmed accounts from the required pre-deploy rent check. Measure
// SOL strictly BELOW the current bin, before our own liquidity is present.
export function bidDepth({sdk, program, pubkey, mint, keys, accounts, pair, slot, levels}) {
  if (!Number.isSafeInteger(slot) || !pair?.owner?.equals(program.programId)) throw Error('invalid_bank');
  const lb = sdk.decodeAccount(program,'lbPair',pair.data);
  if (lb.tokenXMint.toString()!==mint || lb.tokenYMint.toString()!==SOL_MINT || !(lb.binStep>0)) throw Error('wrong_pair');
  const arrays = new Map(accounts.map((account,i)=>{
    if (!account?.owner?.equals(program.programId)) throw Error('missing_array');
    const a = sdk.decodeAccount(program,'binArray',account.data);
    if (!a.lbPair.equals(pubkey) || !sdk.deriveBinArray(pubkey,a.index,program.programId)[0].equals(keys[i])) throw Error('wrong_array');
    return [a.index.toString(),a];
  }));
  const depth = {};
  for (const level of levels) {
    const count = Math.floor(-Math.log1p(-level/100)/Math.log1p(lb.binStep/10000));
    let raw = 0n, empty = 0;
    for (let i=1; i<=count; i++) {
      const id = lb.activeId-i;
      const array = arrays.get(sdk.binIdToBinArrayIndex(new BN(id)).toString());
      if (!array) { raw = null; break; }
      const amount = BigInt(sdk.getBinFromBinArray(id,array).amountY.toString());
      if (!amount) empty++;
      raw += amount;
    }
    depth[level] = raw==null || !count ? null : {bins:count,empty,sol:Number(raw)/1e9};
  }
  return {slot,active_bin:lb.activeId,bin_step:lb.binStep,depth};
}

export function measurePressure(trades, mint, cutoff, book, windows) {
  if (!Array.isArray(trades) || !trades.length) return null;
  const seen = new Set(), swaps = [];
  for (const row of trades) {
    const t = row?.attributes, at = Date.parse(t?.block_timestamp);
    if (!row?.id || seen.has(row.id) || !Number.isFinite(at)) return null;
    seen.add(row.id);
    if (at>=cutoff) continue;
    const sell = t.from_token_address===mint && t.to_token_address===SOL_MINT;
    const buy = t.from_token_address===SOL_MINT && t.to_token_address===mint;
    const sol = Number(sell ? t.to_token_amount : t.from_token_amount);
    if ((!sell && !buy) || t.kind!==(sell?'sell':'buy') || !(sol>0) || !Number.isFinite(sol) || t.is_anomalous) return null;
    swaps.push({at,sell,sol});
  }
  const result = {};
  for (const window of windows) {
    const start = cutoff-window*60_000;
    // Gecko returns at most 300 trades. A truncated page is not a full window.
    if (!swaps.some(t=>t.at<start)) { result[window]=null; continue; }
    let buys=0,sells=0,count=0;
    for (const t of swaps) {
      if (t.at<start) continue;
      count++;
      if (t.sell) sells+=t.sol;
      else buys+=t.sol;
    }
    const net = Math.max(0,sells-buys);
    result[window]={count,buy_sol:buys,sell_sol:sells,net_sell_sol:net,pressure_pct:Object.fromEntries(
      Object.entries(book?.depth ?? {}).map(([k,v])=>[k,v?.sol>0 ? net/v.sol*100 : null]))};
  }
  return result;
}

export function depthLevels(settings) {
  return [...new Set([settings.sellPressureDepthRatio,settings.positionDepthRatio]
    .flatMap(rule=>rule?.mode==='shadow' ? rule.depthLevelsPct : []))];
}

// Use the same SDK, mint accounts, clock and exact Y amount as the signed
// strategy. Include the active bin in the plan, but never in bid depth.
export function positionDepth(book, range, lamports, levels, sdk, pool) {
  if (!book || !pool || !sdk || range?.strategy!=='bid_ask' || book.active_bin!==range.max || range.step!==book.bin_step ||
      !Number.isSafeInteger(range.min) || !Number.isSafeInteger(range.max) || !Number.isSafeInteger(lamports) || lamports<=0) return null;
  const width=range.max-range.min+1;
  if (width<2 || width>70) return null;
  const zero=new BN(0);
  const plan=sdk.toAmountsBothSideByStrategy(range.max,range.step,range.min,range.max,zero,new BN(lamports),zero,zero,
    sdk.StrategyType.BidAsk,pool.tokenX.mint,pool.tokenY.mint,pool.clock);
  const amounts=new Map(plan.map(b=>[b.binId,b.amountY.toNumber()]));
  if (amounts.size!==width || !amounts.has(range.max)) return null;
  return Object.fromEntries(levels.map(level=>{
    const d=book.depth?.[level];
    if (!Number.isSafeInteger(d?.bins) || d.bins<1 || !Number.isFinite(d.sol) || d.sol<0) return [level,null];
    let allocated=0;
    for(let offset=1;offset<=Math.min(d.bins,width-1);offset++) {
      const amount=amounts.get(range.max-offset);
      if (!Number.isSafeInteger(amount) || amount<0) return [level,null];
      allocated+=amount;
    }
    if (allocated>lamports) return [level,null];
    const own=allocated/1e9;
    return [level,{bins:d.bins,allocated_sol:own,existing_sol:d.sol,ratio_pct:d.sol>0 ? 100*own/d.sol : null,
      share_pct:own+d.sol>0 ? 100*own/(own+d.sol) : null}];
  }));
}

export function repeatSizingShadow(policy, fee, evidence, rule, now=Date.now()) {
  const at=Date.parse(evidence?.receivedAt);
  const rate=evidence?.botDegenPct;
  const bot=evidence?.responseMint===policy.base_mint && at<=now && now-at<=60000 && Number.isFinite(rate) && rate>=0 && rate<=100 ? rate : null;
  const known=bot!=null && Number.isFinite(fee) && fee>=0;
  const eligible=!policy.explicit_override && policy.exposure_classification==='repeat' && policy.token_age_hours<rule.tokenAgeHoursBelow;
  const match=eligible ? (known ? fee===rule.baseFeePct && bot>=rule.gmgnBotDegenPctMin : null) : false;
  const cents=match ? Math.min(policy.adjusted_amount_cents,Math.floor(policy.canonical_amount_cents*Math.round(rule.sizeMultiplier*100)/100)) : null;
  return {match,base_fee_pct:fee ?? null,bot_degen_pct:bot,bot_observed_at:bot!=null ? evidence.receivedAt : null,age_hours:policy.token_age_hours,
    exposure:policy.exposure_classification,live_sol:policy.adjusted_amount_sol,multiplier:rule.sizeMultiplier,
    simulated_sol:match==null ? null : match ? cents/100 : policy.adjusted_amount_sol,
    below_minimum:match ? cents/100 < policy.minimum_deploy_sol : null};
}

export function portfolioRiskShadow({wallet,positions,tracked,reservedLamports,amount,baseline,rule}) {
  const open=new Map(tracked.filter(t=>t.owner_wallet===wallet && t.closed===false).map(t=>[t.position,t]));
  const unknown={status:'unavailable',would_exceed:null};
  if (!(baseline>0) || !Number.isFinite(baseline) || !Number.isSafeInteger(reservedLamports) || reservedLamports<0 ||
      !Number.isFinite(amount) || amount<=0 || open.size!==positions.length) return unknown;
  let active=0;
  for(const pos of positions) {
    const t=open.get(pos.position);
    if (!t || t.pool!==pos.pool || t.base_mint!==(pos.base_mint ?? pos.baseMint) || !Number.isFinite(t.amount_sol) || t.amount_sol<=0) return unknown;
    active+=t.amount_sol;
  }
  const total=active+reservedLamports/1e9+amount;
  const stress=total*rule.stressLossPct/100;
  return {status:'complete',active_sol:active,reserved_sol:reservedLamports/1e9,planned_sol:amount,baseline_sol:baseline,
    stress_loss_pct:rule.stressLossPct,stress_loss_sol:stress,risk_pct:100*stress/baseline,max_risk_pct:rule.maxRiskPct,
    would_exceed:stress>baseline*rule.maxRiskPct/100};
}

// Log the exact signed size, including any last-minute age change or retry.
// Observers are never inputs to authorization or transaction construction.
export function observeSignedSizing({identity,settings,policy,evidence,book,range,sdk,pool,portfolio,emit,now=Date.now()}) {
  const write=(type,read)=>{
    let result;
    try { result=read(); } catch { result={status:'unavailable'}; }
    try { emit({...identity,type,shadow_only:true,...result}); } catch { /* no trading authority */ }
  };
  const depth=settings.positionDepthRatio;
  if (depth?.mode==='shadow') write('position_depth_shadow',()=>{
    const fresh=book?.observed_at<=now && now-book.observed_at<=60_000;
    const levels=fresh ? positionDepth(book,range,policy.adjusted_amount_lamports,depth.depthLevelsPct,sdk,pool) : null;
    return {levels,range,observed_at:book?.observed_at ?? null,slot:book?.slot ?? null,amount_sol:policy.adjusted_amount_sol,
      status:levels==null ? 'unavailable' : Object.values(levels).every(Boolean) ? 'complete' : 'partial'};
  });
  if (settings.repeatExposureRiskSizing?.mode==='shadow') write('repeat_sizing_shadow',()=>{
    const fee=pool?.getFeeInfo().baseFeeRatePercentage.toNumber();
    return repeatSizingShadow(policy,fee,evidence,settings.repeatExposureRiskSizing,now);
  });
  if (settings.portfolioRiskBudget?.mode==='shadow') write('portfolio_risk_shadow',()=>
    portfolioRiskShadow({...portfolio,tracked:portfolio.getTracked(),amount:policy.adjusted_amount_sol,rule:settings.portfolioRiskBudget}));
}

// Fire-and-forget. The cutoff and book are fixed before submission, and the
// position/attempt tie the observation to its outcome even if entry is aborted.
export async function startEntryShadow({pool,mint,position,attemptId,settings,book,observed,emit,request=fetch,readBars=readPoolBars,now=Date.now()}) {
  const id={pool,mint,position,attempt_id:attemptId,cutoff:new Date(now).toISOString(),shadow_only:true};
  const tasks=[];
  if (settings.uniqueTraderParticipation5m?.mode==='shadow') {
    const elapsed=now-Date.parse(observed?.trader_participation_observed_at);
    const fresh=elapsed>=0 && elapsed<=60_000;
    emit({...id,type:'trader_participation_shadow',traders_5m:fresh ? observed.unique_traders_5m : null,
      holders:observed?.holders ?? null,observed_at:observed?.trader_participation_observed_at ?? null,
      participation_pct:fresh ? observed.unique_trader_participation_5m_pct : null});
  }
  if (settings.poolVolumeConcentration?.mode==='shadow') {
    tasks.push(readBars(pool,mint,now,undefined,concentrationRead).then(b=>emit({...id,type:'pool_concentration_shadow',status:b.status,end:b.end,
      volume_5m_usd:b.recent ?? null,volume_30m_usd:b.volume ?? null,share_pct:b.concentrationPct ?? null,price_change_30m_pct:b.priceChangePct ?? null})));
  }
  const pressure=settings.sellPressureDepthRatio;
  if (pressure?.mode==='shadow') {
    tasks.push((async()=>{
      let windows=null,status='unavailable';
      try {
        const res=await request(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/trades`,{signal:AbortSignal.timeout(4000),redirect:'error'});
        if (res.ok) {
          const body=await res.json();
          windows=measurePressure(body.data,mint,now,book,pressure.volumeWindowsMinutes);
          if (windows) status=book && Object.values(book.depth).every(Boolean) && Object.values(windows).every(Boolean) ? 'complete' : 'partial';
        } else { status=`http_${res.status}`; await res.body?.cancel(); }
      } catch { /* telemetry only */ }
      emit({...id,type:'sell_pressure_shadow',status,book:book ?? null,windows});
    })());
  }
  await Promise.allSettled(tasks);
}

// Observe the last reliable mark at or before the checkpoint, once per
// lifecycle. Never call the exit evaluator, claim, or change a position here.
export function createYieldObserver(emit) {
  const pending=new Map();
  return (p,tracked,c,now=Date.now())=>{
    if (c?.mode!=='shadow' || !tracked || tracked.closed!==false || p.position!==tracked.position || p.pool!==tracked.pool) return;
    const start=Date.parse(tracked.deployed_at), at=Date.parse(p.source_observed_at), end=start+c.checkAtMinutes*60_000;
    if (!Number.isFinite(start) || now<start || now>end+30000) return;
    const key=`${p.position}:${start}:${c.checkAtMinutes}`;
    if (pending.size>=64) for (const [id,v] of pending) if (v.end+30000<now) pending.delete(id);
    const state=pending.get(key) ?? {end,count:0,gap:0,last:null};
    if (state.done) return;
    pending.set(key,state);
    if (at>=start && at<=end && at<=now && now-at<=10000 && at>(state.last ?? 0) &&
        p.scan_complete===true && !p.scan_error && p.pnl_pct_suspicious===false && p.valuation_complete===true &&
        !p.price_missing_raw && !p.deposits_missing_raw && !p.pnl_fallback && p.claimed_usd_raw===0 &&
        Number.isFinite(p.claimable_usd_raw) && p.claimable_usd_raw>=0 && Number.isFinite(p.sol_usd_raw) && p.sol_usd_raw>0 &&
        Number.isFinite(tracked.amount_sol) && tracked.amount_sol>0) {
      state.gap=Math.max(state.gap,at-(state.last ?? start));
      state.count++;
      state.last=at;
      state.fees=p.claimable_usd_raw/p.sol_usd_raw/tracked.amount_sol*100;
    }
    if (now<end) return;
    state.done=true;
    const previous=tracked.filter_snapshot?.observed?.guard_previous_outcome ?? null;
    const age=tracked.token_age_hours_at_deploy;
    const valid=state.count>=10*c.checkAtMinutes && state.gap<=30000 && end-state.last<=15000 && Number.isFinite(state.fees);
    const eligible=Number.isFinite(age) && (!c.requirePreviousLowYield || previous!=null);
    emit({type:'early_yield_shadow',shadow_only:true,position:p.position,pool:p.pool,deployed_at:tracked.deployed_at,
      minutes:c.checkAtMinutes,previous_exit:previous,token_age_hours:age,observations:state.count,max_gap_ms:state.gap,
      observed_at:state.last,accumulated_fee_pct:valid ? state.fees : null,threshold_pct:c.maxAccumulatedFeePct,
      would_exit:valid && eligible ? age>=c.minTokenAgeHours && (!c.requirePreviousLowYield || previous==='LOW_YIELD') && state.fees<c.maxAccumulatedFeePct : null});
  };
}
