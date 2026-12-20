import fs from 'node:fs';
import path from 'node:path';
import { TRADE_HISTORY_PATH } from './trade-history.js';
import { evaluateGuards, guardsActive } from './entry-guards.js';
import { volumeActiveTvlPct } from './pool-entry-policy.js';

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
const address = s => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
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

export function measurePoolBars(payload, pool, mint, end) {
  const unavailable = status => ({pool,mint,end,status});
  const bars = payload?.data?.attributes?.ohlcv_list;
  if (payload?.meta?.base?.address !== mint || payload.meta.quote?.address !== SOL_MINT) return unavailable('identity_mismatch');
  if (!Array.isArray(bars) || !Number.isSafeInteger(end) || end % MINUTE !== 0) return unavailable('invalid_response');
  const ordered = bars.filter(row => Array.isArray(row) && row[0]*1000 >= end-30*MINUTE && row[0]*1000 < end).sort((a,b)=>a[0]-b[0]);
  if (ordered.length !== 30 || ordered.some((row,i) => row[0] !== end/1000-(30-i)*60 ||
      ![row[1],row[2],row[3],row[4]].every(n=>Number.isFinite(n) && n>0) ||
      row[3] > Math.min(row[1],row[4]) || row[2] < Math.max(row[1],row[4]) || !Number.isFinite(row[5]) || row[5]<0)) return unavailable('incomplete_window');
  const open = ordered[0][1], close = ordered[29][4];
  const volume = ordered.reduce((s,r)=>s+r[5],0), recent = ordered.slice(-5).reduce((s,r)=>s+r[5],0);
  const priceChangePct = (close-open) * 100 / open;
  if (![volume,recent,priceChangePct].every(Number.isFinite)) return unavailable('invalid_response');
  return {pool,mint,end,status:'complete',open,close,priceChangePct,volume,recent,concentrationPct:volume>0 ? recent/volume*100 : null};
}

export function createBarReader(request = (...args)=>fetch(...args)) {
  const cache = new Map();
  let retryAfter = 0;
  return async (pool,mint,now,signal) => {
    const end = Math.floor(now/MINUTE)*MINUTE;
    const key = `${pool}:${mint}:${end}`;
    const unavailable = status => ({pool,mint,end,status});
    if (!address(pool) || !address(mint)) return unavailable('invalid_identity');
    if (cache.has(key)) return cache.get(key);
    if (retryAfter > Date.now()) return unavailable('rate_limited');
    try {
      const timeout = AbortSignal.timeout(3500);
      const response = await request(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=30&currency=usd&token=base&before_timestamp=${end/1000-1}&include_empty_intervals=true`,
        {signal:signal ? AbortSignal.any([signal,timeout]) : timeout, redirect:'error'});
      if (!response.ok) {
        if (response.status===429) retryAfter=Date.now()+Math.max(60,Number(response.headers?.get('retry-after'))||0)*1000;
        await response.body?.cancel();
        return unavailable(`http_${response.status}`);
      }
      const result = measurePoolBars(await response.json(),pool,mint,end);
      if (result.status==='complete') {
        if (cache.size>=80) cache.delete(cache.keys().next().value);
        cache.set(key,result);
      }
      return result;
    } catch { return unavailable('unavailable'); }
  };
}
export const readPoolBars = createBarReader();

export async function checkGuards(candidate, settings, {stage, signal, log, history=previousPoolClose, readBars=readPoolBars, now=Date.now()} = {}) {
  if (!guardsActive(settings)) return null;
  const input = {...candidate, mint:candidate.mint ?? candidate.base?.mint};
  const {pool,mint} = input;
  const prior = history(pool,mint,now);
  let result = evaluateGuards(input,settings,prior,null,now);
  const risk = settings.entryRiskGuard;
  if (risk.mode!=='off' && result.observed.guard_base_hit===true && risk.poolPriceDeteriorationGuard.enabled) {
    const bars = await readBars(pool,mint,now,signal);
    result = evaluateGuards(input,settings,prior,bars,now);
  }
  log?.('entry_guard',JSON.stringify({stage,pool,mint,decision:result.block?.block_code ?? 'pass',
    modes:[risk.mode,settings.weakFeeOrganicGuard.mode,settings.repeatLowYieldGuard.mode],...result.observed}));
  return result;
}
