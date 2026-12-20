import BN from 'bn.js';
import { readPoolBars, SOL_MINT } from '../guard-evidence.js';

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
    tasks.push(readBars(pool,mint,now).then(b=>emit({...id,type:'pool_concentration_shadow',status:b.status,end:b.end,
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
