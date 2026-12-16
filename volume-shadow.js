// Percentage points. Fixed metric windows are independent of discovery and chart settings.
const MINUTE = 60_000;
const WINDOW = 30 * MINUTE;
export const VOLUME_METRICS = Object.freeze({
  tokenVolumeMcap5m: 'token_volume_mcap_pct_5m',
  tokenVolumeMcap30m: 'token_volume_mcap_pct_30m',
  poolTokenVolumeShare30m: 'pool_token_volume_share_pct_30m',
});
const names = Object.keys(VOLUME_METRICS);
export const verdictKey = name => VOLUME_METRICS[name].replace('_pct_', '_') + '_would_reject';
const validBound = n => n === null || (Number.isFinite(n) && n >= 0);

export function volumePolicy(raw, legacyShadow = false) {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(key => !names.includes(key)))) throw Error('Invalid volumeRatioPolicy');
  return Object.fromEntries(names.map(name => {
    const rule = raw === undefined ? { mode: legacyShadow ? 'shadow' : 'off' } : raw[name] ?? { mode: 'off' };
    const { mode, minPct = null, maxPct = null } = rule;
    if (raw?.[name] === null || !['off','shadow','live'].includes(mode) ||
        Object.keys(rule).some(k => !['mode','minPct','maxPct'].includes(k)) ||
        !validBound(minPct) || !validBound(maxPct) || (minPct != null && maxPct != null && minPct > maxPct) ||
        (name === 'poolTokenVolumeShare30m' && (minPct > 100 || maxPct > 100)) ||
        (mode === 'live' && minPct == null && maxPct == null)) throw Error(`Invalid volumeRatioPolicy.${name}`);
    return [name, { mode, minPct, maxPct }];
  }));
}

export function needsWindow(policy, mode) {
  return names.slice(1).some(name => mode ? policy[name].mode === mode : policy[name].mode !== 'off');
}

function verdict(name, observed, policy) {
  const { mode, minPct, maxPct } = policy[name];
  const n = observed[VOLUME_METRICS[name]];
  if (mode === 'off' || (minPct == null && maxPct == null) || !Number.isFinite(n) || n < 0 ||
      (name === 'poolTokenVolumeShare30m' && n > 100)) return null;
  return (minPct != null && n < minPct) || (maxPct != null && n > maxPct);
}

export function volumeBlock(observed, policy) {
  for (const name of names) {
    if (policy[name].mode !== 'live') continue;
    const reject = verdict(name, observed, policy);
    if (reject == null) return { block_code:'volume_ratio_unavailable', reason:`${name}: missing or invalid evidence; defer` };
    if (reject) return { block_code:'volume_ratio_rejected', reason:`${name}: ${observed[VOLUME_METRICS[name]]}% outside configured bounds` };
  }
  return null;
}

function decisions(observed, policy) {
  return Object.fromEntries(names.map(name => [verdictKey(name), verdict(name, observed, policy)]));
}

const legacy = volumePolicy(undefined, true);
const emptyWindow = {
  token_volume_30m_usd: null, token_volume_mcap_pct_30m: null,
  pool_token_volume_share_pct_30m: null, token_volume_30m_candles: null,
  token_volume_fetched_at: null,
};
export const VOLUME_SHADOW_KEYS = Object.freeze([
  ...names.map(verdictKey), 'token_volume_5m_source',
  'volume_shadow_status', 'volume_shadow_retries', 'token_volume_5m_usd', 'token_volume_rank_at',
  'token_volume_mcap_pct_5m', 'pool_volume_observed_at', 'token_volume_window_end',
  ...Object.keys(emptyWindow),
]);

function value(raw) {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) return null;
  const number = Number(raw);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function percent(a, b) {
  if (value(a) == null || !(value(b) > 0)) return null;
  return value(a / b * 100);
}

export function initialVolumeShadow(pool, capturedMs, policy = legacy) {
  const timestamp = raw => {
    const ms = Date.parse(raw);
    return ms <= capturedMs && capturedMs - ms <= 10 * MINUTE ? new Date(ms).toISOString() : null;
  };
  const rankAt = policy.tokenVolumeMcap5m.mode !== 'off' ? timestamp(pool.token_volume_rank_at) : null;
  const poolAt = pool.timeframe === '30m' && needsWindow(policy) ? timestamp(pool.pool_volume_observed_at) : null;
  const five = rankAt ? value(pool.token_volume_5m_usd) : null;
  const observed = {
    volume_shadow_status: needsWindow(policy) ? (poolAt ? 'pending' : 'missing_pool_window')
      : percent(five, pool.mcap) == null ? 'partial' : 'complete',
    token_volume_5m_source: rankAt ? (pool.token_volume_5m_source === 'gmgn_info' ? 'gmgn_info' : 'gmgn_rank') : null,
    token_volume_rank_at: rankAt,
    token_volume_5m_usd: five,
    token_volume_mcap_pct_5m: percent(five, pool.mcap),
    pool_volume_observed_at: poolAt,
    token_volume_window_end: poolAt ? new Date(Math.floor(Date.parse(poolAt) / MINUTE) * MINUTE).toISOString() : null,
    ...emptyWindow,
  };
  return { ...observed, ...decisions(observed, policy) };
}

// GMGN uses milliseconds for from/to. The response can include the candle opening
// exactly at `to`; it contains future trades relative to our cutoff and is excluded.
export function measuredVolumeShadow(observed, rows, fetchedAt, policy = legacy) {
  const end = Date.parse(observed.token_volume_window_end);
  const fail = status => ({ ...emptyWindow, volume_shadow_status: status, token_volume_fetched_at: fetchedAt });
  if (!Array.isArray(rows) || !Number.isFinite(end)) return fail('invalid_response');
  const minutes = new Map();
  for (const row of rows) {
    const raw = value(row?.time);
    if (!raw) return fail('invalid_candle');
    const time = raw < 1e12 ? raw * 1000 : raw;
    if (time < end - WINDOW || time >= end) continue;
    const usd = value(row.volume);
    if (time % MINUTE !== 0 || minutes.has(time) || usd == null) return fail('invalid_candle');
    // In GMGN OpenAPI responses volume is USD and amount is token quantity.
    // Reject a unit reversal or impossible quoted price rather than guessing.
    if (usd > 0) {
      const qty = value(row.amount), low = value(row.low), high = value(row.high);
      if (!(qty > 0 && low > 0 && high >= low && usd / qty >= low * .95 && usd / qty <= high * 1.05)) {
        return fail('invalid_units');
      }
    }
    minutes.set(time, usd);
  }
  if (minutes.size !== 30) return { ...fail('incomplete_window'), token_volume_30m_candles: minutes.size };
  const volume = value([...minutes.values()].reduce((a, b) => a + b, 0));
  const turnoverOn = policy.tokenVolumeMcap30m.mode !== 'off';
  const shareOn = policy.poolTokenVolumeShare30m.mode !== 'off';
  const turnover = turnoverOn ? percent(volume, observed.market_cap) : null;
  const share = shareOn && observed.pool_volume_timeframe === '30m' ? percent(observed.pool_volume_window_usd, volume) : null;
  const status = volume === 0 ? 'zero_token_volume' : share > 100 ? 'share_above_100'
    : (turnoverOn && turnover == null) || (shareOn && share == null) ||
      (policy.tokenVolumeMcap5m.mode !== 'off' && observed.token_volume_mcap_pct_5m == null) ? 'partial' : 'complete';
  const result = {
    volume_shadow_status: status, token_volume_fetched_at: fetchedAt, token_volume_30m_candles: minutes.size,
    token_volume_30m_usd: volume, token_volume_mcap_pct_30m: turnover, pool_token_volume_share_pct_30m: share,
  };
  return { ...result, ...decisions({ ...observed, ...result }, policy) };
}

// Reuse only the exact same closed minute window, within a single deploy attempt.
export async function readVolumeWindow({ mint, observed, request, policy, now = Date.now, context = {}, cache }) {
  const end = Date.parse(observed.token_volume_window_end);
  if (!mint || !Number.isFinite(end) || end > now() || end % MINUTE !== 0) return { ...emptyWindow, volume_shadow_status:'missing_pool_window' };
  const key = `${mint}:${end}:${context.expectedEpoch ?? ''}`;
  let window = cache?.get(key);
  if (!window) {
    const response = await request('/v1/market/token_kline', {
      ...context, maxRetriesOverride: 0, deadlineAt: Math.min(now() + 5000, context.deadlineAt ?? Infinity),
      params: { chain: 'sol', address: mint, resolution: '1m', from: end - WINDOW, to: end },
    });
    const data = response?.data?.data ?? response?.data ?? response;
    window = { rows: data?.address && data.address !== mint ? null : data?.list, at:new Date(now()).toISOString() };
    cache?.set(key, window);
  }
  return measuredVolumeShadow(observed, window.rows, window.at, policy);
}

// Live checks never trust a caller-supplied ratio. Only a configured live 30m
// rule warrants a blocking kline read; 5m alone uses already-fetched evidence.
export async function checkVolumeEntry({ candidate, policy, request, context, cache, now = Date.now }) {
  const observed = { ...initialVolumeShadow(candidate, now(), policy), market_cap:candidate.mcap,
    pool_volume_timeframe:candidate.timeframe, pool_volume_window_usd:candidate.volume_window };
  const five = policy.tokenVolumeMcap5m;
  if (five.mode === 'live' && verdict('tokenVolumeMcap5m', observed, policy) !== false) {
    return { block: volumeBlock(observed, policy) };
  }
  if (needsWindow(policy, 'live')) {
    const window = await readVolumeWindow({ mint:candidate.base.mint, observed, request, policy, context, cache, now });
    Object.assign(observed, window);
  }
  return { observed, block: volumeBlock(observed, policy) };
}

function retryOffsets(retry) {
  if (retry?.enabled !== true) return [];
  const { maxRetries = 2, retryDelaysSec = [5, 15] } = retry;
  if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > 2 ||
      !Array.isArray(retryDelaysSec) || retryDelaysSec.length < maxRetries) return [];
  const offsets = retryDelaysSec.slice(0, maxRetries);
  return offsets.every((s, i) => Number.isInteger(s) && s > (offsets[i-1] ?? 0) && s <= 60) ? offsets : [];
}

const backgroundWait = ms => new Promise(resolve => setTimeout(resolve, ms).unref());

export async function collectVolumeShadow({ snapshot, position, pool, mint, attemptId, request, save, log,
  retry, isPending, wait = backgroundWait, now = Date.now }) {
  const o = { ...snapshot?.observed };
  if (snapshot?.pool !== pool || snapshot?.base_mint !== mint || !mint || !attemptId ||
      o?.volume_shadow_status !== 'pending' || o.pool_volume_timeframe !== '30m') return;
  const end = Date.parse(o.token_volume_window_end);
  const started = now();
  if (!Number.isFinite(end) || !(end <= Date.parse(snapshot.captured_at)) || end > started) return;
  const policy = snapshot.thresholds?.screening?.volumeRatioPolicy ?? legacy;
  if (!needsWindow(policy, 'shadow') || needsWindow(policy, 'live')) return;
  const identity = { position, pool, mint, attemptId, capturedAt:snapshot.captured_at };
  const offsets = retryOffsets(retry);
  let result, retries = 0;
  // No lease is held between attempts. The shared gate admits shadow only when idle.
  for (;;) {
    try {
      result = await readVolumeWindow({ mint, observed:o, request, policy, now, context:{consumer:'volume_shadow'} });
      break;
    } catch (error) {
      const busy = error?.code === 'gmgn_admission_busy';
      if (!busy || retries >= offsets.length || !isPending) {
        result = { ...emptyWindow, volume_shadow_status:busy ? 'provider_busy' : 'unavailable' };
        break;
      }
      const delay = offsets[retries];
      log('volume_shadow_retry', JSON.stringify({ position, retry:retries+1, offset_sec:delay, reason:'provider_busy' }));
      await wait(Math.max(0, started + delay * 1000 - now()));
      if (!isPending(identity)) return;
      retries++;
    }
  }
  result.volume_shadow_retries = retries;
  const saved = save(identity, result);
  log('volume_shadow', JSON.stringify({ position, pool, mint, saved, ...Object.fromEntries(
    VOLUME_SHADOW_KEYS.map(key => [key, Object.hasOwn(result, key) ? result[key] : o[key]])) }));
}
