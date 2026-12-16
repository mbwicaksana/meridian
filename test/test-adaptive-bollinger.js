import assert from 'node:assert/strict';
import test from 'node:test';
import { fromClosedCandles } from '../fallback-indicators.js';
import { indicatorFailureReason } from '../indicator-evidence.js';
import { config } from '../config.js';
import { confirmIndicatorPreset, fetchChartIndicatorsForMint } from '../tools/chart-indicators.js';
import { candidateFixture, EPOCH } from './v290-candidate-fixture.js';

const end = Math.floor(EPOCH / 900000) * 900;
const options = { adaptiveBollingerEnabled: true, minIndicatorCandles: 16, bollingerPeriod: 20 };
function bars(n) {
  return Array.from({ length: n }, (_, i) => {
    const price = 100 + i;
    return [end - (n - i) * 900, price, price + 1, price - 1, price];
  });
}

test('BB16–19 divides by the observed period, then rolls over to the last 20', () => {
  for (const n of [16, 17, 18, 19, 20, 21, 298]) {
    const rows = bars(n);
    const { latest } = fromClosedCandles(rows.slice().reverse(), end, 2, options);
    const k = Math.min(n, 20);
    // Arithmetic sequence of k consecutive integers has variance (k²−1)/12.
    const mean = 100 + n - (k + 1) / 2;
    const distance = 2 * Math.sqrt((k * k - 1) / 12);
    assert.equal(latest.bollinger.period, k);
    assert.equal(latest.bollinger.middle, mean);
    assert.ok(Math.abs(latest.bollinger.upper - mean - distance) < 1e-10);
    assert.ok(Math.abs(latest.bollinger.lower - mean + distance) < 1e-10);
    assert.equal(latest.rsi.value, 100);
    assert.equal(latest.supertrend.direction, 'bullish');
    if (n >= 20) assert.deepEqual(latest, fromClosedCandles(rows, end).latest);
  }
});

test('a partial, missing, invalid, duplicate or stale bar cannot qualify a short series', () => {
  const short = rows => assert.throws(() => fromClosedCandles(rows, end, 2, options), {code: 'INDICATOR_HISTORY_SHORT'});
  short([...bars(15), [end, 500, 500, 500, 500]]);
  short(bars(42).filter(row => row[0] !== end - 16 * 900));
  short(bars(30).slice(0, -1));
  const bad = bars(16);
  bad[0][1] = true;
  assert.throws(() => fromClosedCandles(bad, end, 2, options), /invalid OHLC/);
  assert.throws(() => fromClosedCandles([...bars(16), ...bars(1)], end, 2, options), /invalid OHLC/);
  assert.throws(() => fromClosedCandles(bars(19), end, 2), /19\/20/);
  assert.throws(() => fromClosedCandles(bars(16), end, 16, options), /16\/17/);
  for (const edit of [{minIndicatorCandles: 9}, {minIndicatorCandles: 21}, {bollingerPeriod: 16.5}, {adaptiveBollingerEnabled: 'false'}]) {
    assert.throws(() => fromClosedCandles(bars(22), end, 2, {...options, ...edit}), {code: 'INDICATOR_CONFIG_INVALID'});
  }
});

function setup(t) {
  const fixture = candidateFixture(1, false, 0);
  const original = { ...config };
  Object.assign(config, fixture.config);
  Object.assign(config.indicators, options, { rsiLength: 2 });
  config.api = {url: 'https://meridian.invalid'};
  t.after(() => Object.assign(config, original));
  t.mock.method(Date, 'now', () => end * 1000 + 60000);
  const record = fixture.records[0];
  const payload = {
    mint: record.mint, interval: '15_MINUTE',
    candles: [...bars(16), [end, 2, 3, 1, 2]].map(([time,open,high,low,close]) => ({time,open,high,low,close})),
    latest: {candle: {time: end, close: 2}, bollinger: null},
  };
  return {record, payload};
}

test('Meridian computes entry signals from closed rows even with a missing latest BB; exits keep the provider path', async t => {
  const {record, payload} = setup(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json(payload));
  const result = await confirmIndicatorPreset({mint: record.mint, side: 'entry', intervals: ['15_MINUTE']});
  assert.equal(result.intervals[0].ok, true);
  assert.equal(result.intervals[0].latest.candle.time, end-900);
  assert.equal(result.intervals[0].latest.bollinger.period, 16);
  await assert.rejects(fetchChartIndicatorsForMint(record.mint), {code:'INDICATOR_FIELD_MISSING'});
  payload.meta = {fetchedAt: end * 1000 - 1};
  await assert.rejects(fetchChartIndicatorsForMint(record.mint, {closedEntry:true}), {code:'INDICATOR_RESPONSE_INVALID'});
  payload.meta.fetchedAt = end * 1000;
  payload.candles.shift();
  await assert.rejects(fetchChartIndicatorsForMint(record.mint, {closedEntry:true}), err => {
    assert.match(indicatorFailureReason(err), /15\/16/);
    return true;
  });
  await assert.rejects(fetchChartIndicatorsForMint('different', {closedEntry:true}), {code:'INDICATOR_RESPONSE_INVALID'});
});

test('Stage 4 falls through 12 Gecko candles to 18 GMGN candles, then defers on 15 and rejects a bearish setup', async t => {
  const {record, payload} = setup(t);
  const {discoverGmgnPools} = await import('../tools/gmgn.js');
  config.gmgn.limit = 1;
  config.tokens.SOL = 'So11111111111111111111111111111111111111112';
  payload.candles = [];
  let gecko = bars(12);
  let series = bars(18);
  const paths = [];
  const transport = {
    assertAvailable: async () => ({cooldown_epoch:0}), cacheScope: () => 'fixture',
    fetch: async (path, {params}) => {
      if (path === '/v1/market/rank') return [record.token];
      if (path === '/v1/token/info') return record.info;
      if (path.endsWith('/token_top_holders')) return record.holders;
      if (path.endsWith('/token_top_traders')) return record.traders;
      assert.equal(path, '/v1/market/token_kline');
      assert.equal(params.to, end * 1000);
      paths.push('gmgn');
      return series.map(([time, open, high, low, close]) => ({time: time * 1000, open, high, low, close}));
    },
  };
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.hostname === 'meridian.invalid') { paths.push('meridian'); return Response.json(payload); }
    if (url.hostname === 'dlmm.datapi.meteora.ag') return Response.json({data: [record.pools[0]]});
    if (url.hostname === 'pool-discovery-api.datapi.meteora.ag') return Response.json({data: [record.details[0]]});
    assert.equal(url.hostname, 'api.geckoterminal.com');
    paths.push('gecko');
    return Response.json({meta:{base:{address:record.mint},quote:{address:config.tokens.SOL}},data:{attributes:{ohlcv_list:gecko}}});
  });
  const discover = () => discoverGmgnPools({transport,limit:1});
  const accepted = await discover();
  assert.deepEqual(paths, ['meridian','gecko','gmgn']);
  assert.equal(accepted.stage_counts.s4, 1);
  series = bars(15);
  const deferred = await discover();
  assert.equal(deferred.pools.length, 0);
  assert.match(deferred.filtered_examples[0].reason, /15\/16/);
  series = bars(18);
  series[17] = [end-900, 80, 81, 79, 80];
  const rejected = await discover();
  assert.equal(rejected.pools.length, 0);
  assert.match(rejected.filtered_examples[0].reason, /bearish supertrend/);
  paths.length = 0;
  gecko = bars(16);
  assert.equal((await discover()).stage_counts.s4, 1);
  assert.deepEqual(paths, ['meridian','gecko']);
});
