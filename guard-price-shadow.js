import { measureClosedWindow, SOL_MINT } from './guard-candles.js';

const minute = 60_000;
const number = v => typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN;

// This is a token-wide comparison, never a pool price source. Keep the
// measurement distinct even when the token has only one known pool.
export function measureTokenPrice(payload, mint, end) {
  const data = payload?.data?.data ?? payload?.data ?? payload;
  if ((data?.address != null && data.address !== mint) || (data?.chain != null && data.chain !== 'sol')) {
    return {status:'identity_mismatch'};
  }
  if (!Array.isArray(data?.list)) return {status:'invalid_response'};
  const rows = data.list.map(row => {
    const time = number(row?.time);
    return [time >= 1e12 ? time/1000 : time, ...['open','high','low','close','volume'].map(k => number(row?.[k]))];
  });
  return measureClosedWindow(rows,end);
}

// Several pool selections, shortlist checks and pre-sign refreshes may share
// one token/minute. Coalesce their observation even when admission is busy.
const windows = new Map();
async function tokenWindow(mint,end,{request,expectedEpoch,transport,signal}) {
  if (!request) return {status:'unavailable'};
  const key = `${mint}:${end}:${expectedEpoch ?? ''}`;
  if (!windows.has(key)) {
    if (windows.size >= 80) windows.delete(windows.keys().next().value);
    const fetchWindow = async () => {
      try {
        const payload = await request('/v1/market/token_kline',{
          consumer:'price_shadow',maxRetriesOverride:0,deadlineAt:(transport?.now ?? Date.now)()+3500,
          expectedEpoch,transport,signal,params:{chain:'sol',address:mint,resolution:'1m',from:end-30*minute,to:end},
        });
        return measureTokenPrice(payload,mint,end);
      } catch (error) {
        return {status:error?.code === 'gmgn_admission_busy' ? 'provider_busy' : 'unavailable'};
      }
    };
    windows.set(key,fetchWindow());
  }
  return windows.get(key);
}

export async function compareGuardPrices({identity,input,bars,dip,now,log,...context}) {
  const {pool,mint} = identity;
  const price = bars.status === 'complete' ? bars.priceChangePct : null;
  const threshold = dip.maxPriceChangePct;
  const compare = (status,value) => {
    const valid = Number.isFinite(value);
    const hit = valid ? value <= threshold + 1e-10 : null;
    return {status,change_pct:valid ? value : null,would_reject:hit,
      delta_pp:price != null && valid ? value-price : null,
      agrees:price != null && valid ? hit === (price <= threshold + 1e-10) : null};
  };
  const event = {...identity,shadow_only:true,checked_at:new Date(now).toISOString(),end:bars.end,threshold_pct:threshold,
    gecko_pool_usd:compare(bars.status,price)};
  if (dip.meteoraFallbackMode === 'shadow') {
    const sample = input.meteora_price_30m;
    const at = Date.parse(sample?.observedAt);
    const status = !sample ? 'unavailable' : sample.pool !== pool || sample.mint !== mint || sample.quote !== SOL_MINT
      ? 'identity_mismatch' : !(input.timeframe === '30m' && at <= now && now-at < minute) ? 'stale_window' : 'observed';
    event.meteora_pool_raw = {...compare(status,status === 'observed' ? sample.value : null),observed_at:sample?.observedAt ?? null};
  }
  if (dip.gmgnComparisonMode === 'shadow') {
    const token = await tokenWindow(mint,bars.end,context);
    event.gmgn_token = compare(token.status,token.priceChangePct);
  }
  log('entry_price_shadow',JSON.stringify(event));
}
