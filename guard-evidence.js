import fs from 'node:fs';
import path from 'node:path';
import { TRADE_HISTORY_PATH } from './trade-history.js';
import { evaluateGuards, guardsActive, youngEntryDecision, youngExposureDecision } from './entry-guards.js';
import { classifyBaseMintExposure } from './base-mint-exposures.js';
export { createScreenExposureReader } from './base-mint-exposures.js';
import { volumeActiveTvlPct } from './pool-entry-policy.js';
import { walletWriter } from './wallet-write.js';
import { readPoolBars } from './guard-candles.js';
import { compareGuardPrices } from './guard-price-shadow.js';

export { SOL_MINT, readPoolBars, measurePoolBars, createBarReader } from './guard-candles.js';
const MINUTE = 60_000;

// Keep only the most recent immutable close per pool. Invalidate on atomic
// replacement of the index, including when a late settlement is reconciled.
export function createPriorReader(root = TRADE_HISTORY_PATH) {
  const file = path.join(root, 'index.json');
  let revision, latest;
  return (pool, mint, now) => {
    try {
      const st = fs.statSync(file);
      const key = `${st.ino}:${st.mtimeMs}:${st.size}`;
      if (revision !== key) {
        const index = JSON.parse(fs.readFileSync(file, 'utf8'));
        const next = new Map();
        for (const row of index.trades) {
          const closedAt = Date.parse(row.recorded_at);
          if (!Number.isFinite(closedAt) || !(closedAt > Date.parse(row.deployed_at))) continue;
          if ((next.get(row.pool)?.closedAt ?? 0) < closedAt) next.set(row.pool, { row, closedAt });
        }
        latest = next;
        revision = key;
      }
      const item = latest.get(pool);
      if (!item || item.closedAt >= now) return null;
      const {row,closedAt} = item;
      if (row.base_mint !== mint || row.settlement_status !== 'authoritative' || row.settlement_source !== 'meteora_closed_api') return null;
      if (!item.prior) {
        const prior = {pool,mint,position:row.position,closedAt,outcome:row.outcome_code,ratio:null};
        // A missing historical ratio does not invalidate a recorded exit code.
        if (/^records\/\d{4}\/\d{2}\/[a-zA-Z0-9_-]+\.json$/.test(row.json_file)) {
          try {
            const record = JSON.parse(fs.readFileSync(path.join(root,row.json_file),'utf8'));
            const snap = record.deploy?.filter_snapshot, o = snap?.observed;
            if (row.position === record.position && record.market?.pool === pool && record.market.base_mint === mint &&
                record.deploy?.deployed_at === row.deployed_at && record.close?.recorded_at === row.recorded_at &&
                snap?.pool === pool && snap.base_mint === mint && o?.pool_volume_timeframe === '30m') {
              prior.ratio = volumeActiveTvlPct({volume_window:o.pool_volume_window_usd,active_tvl:o.active_tvl});
            }
          } catch { /* unavailable reference */ }
        }
        item.prior = Object.freeze(prior);
      }
      return item.prior;
    } catch { return null; }
  };
}
export const previousPoolClose = createPriorReader();

// Cheap shortlist pruning only. Deployment re-reads both the exposure ledger
// and mint-bound price/supply under the wallet lease, including replacements.
export function screenYoungEntry(candidate,rule,wallet,log,now=Date.now(),classify=classifyBaseMintExposure,cap) {
  if (!['live','shadow'].includes(rule?.mode) && !['live','shadow'].includes(cap?.mode)) return null;
  const created=candidate.mint_created_at_ms;
  const age=Number.isSafeInteger(created) && created>=Date.UTC(2020,0) && created<=now ? (now-created)/3600000 : null;
  const marketCap=candidate.mint_market_cap_usd;
  const at=Date.parse(candidate.mint_market_cap_at);
  // Cached token info can be five minutes old. A stale or incomplete
  // shortlist quote is not a veto; require fresh evidence at authorization.
  const checkPrice=['live','shadow'].includes(rule?.mode) && marketCap>0 && at<=now && now-at<=60_000 &&
    (age==null || age<rule.tokenAgeHoursBelow) && marketCap<rule.marketCapUsdBelow;
  const checkCap=['live','shadow'].includes(cap?.mode) && (age==null || age<cap.tokenAgeHoursBelow);
  if (!checkPrice && !checkCap) return null;
  const mint=candidate.base?.mint;
  let count=null;
  try {
    if (wallet && mint) {
      const state=classify({wallet,baseMint:mint,create:false});
      if (state?.migration_status==='complete') count=state.confirmed_exposure_count;
    }
  } catch { /* Never assume a repeat from unverifiable history. */ }
  const result={observed:{},block:null};
  const record=(guard,mode,decision)=>{
    Object.assign(result.observed,decision.observed);
    result.block ??= decision.block;
    log?.('entry_guard',JSON.stringify({stage:'screening',pool:candidate.pool,mint,guard_checked_at:new Date(now).toISOString(),
      guard,mode,decision:decision.block?.deferred?'defer':decision.block?.block_code ?? 'pass',...decision.observed}));
  };
  if (checkCap) record('youngRepeatExposureCap',cap.mode,youngExposureDecision(cap,{count,age}));
  if (checkPrice) record('youngLowMarketCapGuard',rule.mode,youngEntryDecision(rule,{count,age,marketCap,observedAt:candidate.mint_market_cap_at}));
  return result;
}

// The frozen cutoff must still be the latest closed minute at signature time.
// Never continue with an older window just because a retry crossed a minute.
export function guardPriceCurrent(observed, settings, now) {
  const risk = settings.entryRiskGuard;
  if (risk?.mode !== 'live' || !risk.poolPriceDeteriorationGuard.enabled) return true;
  if (!observed) return false;
  if (observed.guard_base_hit !== true) return true;
  return observed.guard_candle_status === 'complete' && observed.guard_candle_end === Math.floor(now/MINUTE)*MINUTE &&
    observed.guard_deterioration_hit === false && observed.guard_acceleration_hit !== true;
}

export async function checkGuards(candidate, settings, {stage, signal, log, history=previousPoolClose, readBars=readPoolBars,
  now=Date.now(), entrySignal=walletWriter.entrySignal, gmgnRequest, expectedEpoch, transport} = {}) {
  if (!guardsActive(settings)) return null;
  const input = {...candidate, mint:candidate.mint ?? candidate.base?.mint};
  const {pool,mint} = input;
  const prior = history(pool,mint,now);
  let result = evaluateGuards(input,settings,prior,null,now);
  const risk = settings.entryRiskGuard, dip = risk.poolPriceDeteriorationGuard;
  let bars;
  if (result.observed.guard_price_required) {
    const stop = signal ? AbortSignal.any([signal,entrySignal]) : entrySignal;
    const end = Math.floor(now/MINUTE)*MINUTE;
    try { if (!stop.aborted) bars = await readBars(pool,mint,now,stop,dip); }
    catch { bars = {pool,mint,end,status:'unavailable'}; }
    if (stop.aborted) bars = {pool,mint,end,status:'cancelled',attempts:bars?.attempts,durationMs:bars?.durationMs,retryCount:bars?.retryCount};
    else if (!bars || bars.pool !== pool || bars.mint !== mint || bars.end !== end ||
        (bars.status === 'complete' && !Number.isFinite(bars.priceChangePct))) {
      bars = {pool,mint,end,status:'invalid_evidence'};
    }
    result = evaluateGuards(input,settings,prior,bars,now);
    if (risk.mode === 'live' && dip.unavailablePolicy === 'defer' && result.observed.guard_deterioration_hit == null) {
      result.block = {block_code:'entry_price_unavailable',deferred:true,
        reason:`30m pool price unavailable (${bars.failureReason ?? bars.status}); defer until next screening`};
    }
  }
  const identity = {stage,pool,mint,decision:result.block?.deferred ? 'defer' : result.block?.block_code ?? 'pass'};
  log?.('entry_guard',JSON.stringify({...identity,block_code:result.block?.block_code ?? null,
    modes:[risk.mode,settings.weakFeeOrganicGuard.mode,settings.repeatLowYieldGuard.mode],...result.observed,
    ...(bars && {guard_candle_attempts:bars.attempts ?? []})}));
  if (bars && log && !['cancelled','invalid_identity'].includes(bars.status) &&
      (dip.meteoraFallbackMode === 'shadow' || dip.gmgnComparisonMode === 'shadow')) {
    void compareGuardPrices({identity,input,bars,dip,now,log,request:gmgnRequest,expectedEpoch,transport,signal:entrySignal})
      .catch(()=>{}); // Observation failures have no authority over entry.
  }
  return result;
}
