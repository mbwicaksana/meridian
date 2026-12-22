import { setTimeout as delay } from 'node:timers/promises';
import { PRICE_GUARD_DEFAULTS } from './entry-guards.js';

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
const address = s => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const MINUTE = 60_000;
const COUNT = PRICE_GUARD_DEFAULTS.requiredClosedCandles;

// Rows are [epoch seconds, open, high, low, close, volume]. Older buffer
// rows can explain lag, but can never replace a missing minute in [start,end).
export function measureClosedWindow(rows, end) {
  if (!Array.isArray(rows) || !Number.isSafeInteger(end) || end % MINUTE !== 0) return {status:'invalid_response'};
  const start = end - COUNT * MINUTE;
  const minutes = new Map();
  let latest = null, invalid = null;
  for (const row of rows) {
    if (!Array.isArray(row) || !Number.isSafeInteger(row[0])) {
      invalid = 'invalid_timestamp';
      continue;
    }
    const time = row[0] * 1000;
    if (time >= end) continue;
    if (time % MINUTE !== 0) {
      invalid = 'invalid_timestamp';
      continue;
    }
    if (![row[1],row[2],row[3],row[4]].every(n => Number.isFinite(n) && n > 0) ||
        row[3] > Math.min(row[1],row[4]) || row[2] < Math.max(row[1],row[4]) || !Number.isFinite(row[5]) || row[5] < 0) {
      if (time >= start) invalid = 'invalid_candle';
      continue;
    }
    if (latest == null || time > latest) latest = time;
    if (time < start) continue;
    if (minutes.has(time)) invalid = 'duplicate_candle';
    minutes.set(time,row);
  }
  const coverage = {validCandles:minutes.size, missingCandles:COUNT-minutes.size,
    latestCandleLagSec:latest == null ? null : (end-MINUTE-latest)/1000};
  if (invalid || minutes.size !== COUNT) return {...coverage,status:'incomplete_window',
    failureReason:invalid ?? (minutes.has(end-MINUTE) ? 'missing_candles' : 'missing_latest_candles')};
  const open = minutes.get(start)[1], close = minutes.get(end-MINUTE)[4];
  let volume = 0, recent = 0;
  for (let t = start; t < end; t += MINUTE) {
    const usd = minutes.get(t)[5];
    volume += usd;
    if (t >= end-5*MINUTE) recent += usd;
  }
  const priceChangePct = (close-open) * 100 / open;
  if (![volume,recent,priceChangePct].every(Number.isFinite)) return {...coverage,status:'invalid_response'};
  return {...coverage,status:'complete',open,close,priceChangePct,volume,recent,concentrationPct:volume>0 ? recent/volume*100 : null};
}

export function measurePoolBars(payload, pool, mint, end) {
  const id = {pool,mint,end};
  const meta = payload?.meta, data = payload?.data?.attributes;
  if (meta?.base?.address !== mint || meta?.quote?.address !== SOL_MINT ||
      [meta?.pool?.address,data?.pool_address].some(value => value != null && value !== pool)) {
    return {...id,status:'identity_mismatch'};
  }
  return {...id,...measureClosedWindow(data?.ohlcv_list,end)};
}

function cooldownUntil(header) {
  const now = Date.now();
  const until = /^\d+(\.\d+)?$/.test(header) ? now + Number(header)*1000 : Date.parse(header);
  return Math.max(now + MINUTE, Number.isFinite(until) ? until : 0);
}

function retryable(result) {
  return ['timeout','network_error','http_408','http_425'].includes(result.status) || /^http_5\d\d$/.test(result.status) ||
    ['missing_candles','missing_latest_candles'].includes(result.failureReason);
}

// Bound headers AND body. Even a transport ignoring abort cannot hold the
// wallet writer, publish late evidence, or overwrite a later successful read.
async function boundedRead(read, signal, timeoutMs) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort',stop,{once:true});
  const timer = setTimeout(stop,timeoutMs);
  const cancelled = new Promise(resolve => controller.signal.addEventListener('abort', () => {
    resolve({status:signal?.aborted ? 'cancelled' : 'timeout'});
  },{once:true}));
  try {
    return await Promise.race([cancelled,read(controller.signal)]);
  } catch (error) {
    return {status:error instanceof SyntaxError ? 'invalid_response' : 'network_error'};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',stop);
  }
}

export function createBarReader(request = (...args)=>fetch(...args)) {
  const cache = new Map();
  let retryAfter = 0;
  return async (pool,mint,now,signal,policy=PRICE_GUARD_DEFAULTS) => {
    const end = Math.floor(now/MINUTE)*MINUTE;
    const key = `${pool}:${mint}:${end}`;
    const started = performance.now();
    const remaining = () => policy.maxTotalDurationMs - (performance.now()-started);
    const attempts = [];
    const finish = (result,cached=false) => ({pool,mint,end,...result,cached,attempts,
      durationMs:Math.round(performance.now()-started),retryCount:Math.max(0,attempts.length-1),
      failureReason:result.status === 'complete' ? null : result.failureReason ?? result.status});
    if (!address(pool) || !address(mint) || !Number.isSafeInteger(end)) return finish({status:'invalid_identity'});
    if (signal?.aborted) return finish({status:'cancelled'});
    if (cache.has(key)) return finish(cache.get(key),true);
    const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=${policy.candleFetchLimit}&currency=usd&token=base&before_timestamp=${end/1000-1}&include_empty_intervals=true`;
    const read = async attemptSignal => {
      const response = await request(url,{signal:attemptSignal,redirect:'error'});
      if (!response.ok) {
        if (response.status===429) retryAfter = Math.max(retryAfter,cooldownUntil(response.headers?.get('retry-after')));
        if (response.body?.cancel) void Promise.resolve(response.body.cancel()).catch(()=>{});
        return {status:`http_${response.status}`};
      }
      return measurePoolBars(await response.json(),pool,mint,end);
    };
    for (;;) {
      if (signal?.aborted) return finish({status:'cancelled'});
      if (retryAfter > Date.now()) return finish({status:'rate_limited'});
      if (remaining() <= 0) return finish({status:'budget_exhausted'});
      const at = performance.now();
      const timeoutMs = Math.min(policy.requestTimeoutMs,Math.ceil(remaining()));
      let result = await boundedRead(read,signal,timeoutMs);
      const elapsed = performance.now()-at;
      if (signal?.aborted) result = {status:'cancelled'};
      else if (result.status === 'complete' && (elapsed > timeoutMs || remaining() <= 0)) result = {status:'timeout'};
      const {status,failureReason,validCandles,missingCandles,latestCandleLagSec} = result;
      attempts.push({status,failureReason,validCandles,missingCandles,latestCandleLagSec,durationMs:Math.round(elapsed)});
      if (status==='complete') {
        if (cache.size>=80) cache.delete(cache.keys().next().value);
        cache.set(key,result);
        return finish(result);
      }
      if (!retryable(result) || attempts.length > policy.maxRetries || policy.retryDelayMs >= remaining()) return finish(result);
      try { await delay(policy.retryDelayMs,undefined,{signal}); }
      catch { return finish({status:'cancelled'}); }
    }
  };
}

export const readPoolBars = createBarReader();
