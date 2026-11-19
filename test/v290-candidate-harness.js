import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, mkdtempSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { candidateFixture, EPOCH, WEIGHTS } from './v290-candidate-fixture.js';

export const BASELINE = {
  commit: '040d8a43a2d9f18d4d4a5ade65b408a60aef032d',
  gmgn_blob: 'e5bad7732e888897abd1aa9953f87ae4e780ba47',
  screening_blob: 'e8c84efa404ed4c953ce621563d793d3d99b9285',
};
export const plain = value => JSON.parse(JSON.stringify(value));
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const blobHash = source => createHash('sha1').update(`blob ${Buffer.byteLength(source)}\0${source}`).digest('hex');

function instrument(source, kind) {
  if (kind === 'gmgn') {
    for (let stage = 1; stage <= 5; stage++) {
      const list = stage === 5 ? 'pools' : `s${stage}`;
      const marker = `\n  stageCounts.s${stage} = ${list}.length;\n  `;
      assert.equal(source.split(marker).length, 2, `unreviewed completed Stage ${stage} source shape`);
      source = source.replace(marker, `${marker}\n__trace('s${stage}', ${list});`);
    }
    source += '\nsleep = __wait;\n';
  } else {
    const marker = 'const { getAdvancedInfo, getPriceInfo, getClusterList, getRiskFlags }';
    assert.equal(source.split(marker).length, 2, 'unreviewed screening enrichment source shape');
    source = source.replace(marker, `__trace('s6', eligible);\n    ${marker}`);
    source = source.replace('if (config.indicators.enabled && eligible.length > 0)',
      "__trace('s7', eligible);\n  if (config.indicators.enabled && eligible.length > 0)");
    source = source.replace('candidates: eligible,', "candidates: (__trace('s8', eligible), eligible),");
    source += '\nexport { scoreCandidate };\n';
  }
  return source;
}

export async function runWorkload(sources, { count, mixed, delay, actualGate = false, externalLimit = false }) {
  const fixture = candidateFixture(count, mixed, delay);
  const { config, records, ranked } = fixture;
  const byMint = new Map(records.map(r => [r.mint, r]));
  const byPool = new Map(records.flatMap(r => r.details.filter(d => d.pool_address).map(d => [d.pool_address, d])));
  const clock = { elapsed: 0 };
  const now = () => EPOCH + clock.elapsed;
  const timers = new Map();
  let timerId = 0;
  const setTimer = (fn, ms) => { const id = ++timerId; timers.set(id, { at: clock.elapsed + ms, fn }); return id; };
  const clearTimer = id => timers.delete(id);
  const wait = async ms => {
    assert.ok(Number.isFinite(ms) && ms >= 0);
    clock.elapsed += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= clock.elapsed) { timers.delete(id); timer.fn(); }
  };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now()])); }
    static now() { return now(); }
  }
  let phase;
  let trace = {};
  const events = [];
  const observations = new Map();
  let gate;
  let discoveryFailure;
  let transport;
  let gmgn;
  let screening;
  let active = 0;
  let maxActive = 0;
  let providerTokens = 5;
  let providerAt = 0;
  let provider429 = 0;
  const externalCaller = [];
  const queued = [];
  const queueWaits = [];
  const unexpected = [];
  const assertAdmission = () => {
    let tokens = 0;
    let at = 0;
    let previous = null;
    for (const event of events.filter(e => e.weight)) {
      tokens = Math.min(5, tokens + (event.requested_ms - at) * 4 / 1000);
      assert.ok(tokens + 1e-8 >= event.weight, 'actual dispatch violates initially empty 4-unit/s budget');
      if (previous !== null) assert.ok(event.requested_ms - previous >= delay, 'minimum spacing changed');
      tokens -= event.weight;
      at = event.requested_ms;
      previous = at;
    }
    assert.equal(queued.length, events.filter(e => e.weight).length, 'every dispatch reserves actual gate');
    assert.equal(maxActive, 1);
  };
  const record = (endpoint, mint = null, params = null) => {
    const event = { phase, endpoint, mint, params: plain(params), requested_ms: clock.elapsed,
      received_ms: clock.elapsed, weight: WEIGHTS[endpoint] || 0, status: 200 };
    events.push(event);
    observations.set(`${endpoint}:${mint}`, event);
    return event;
  };
  const fetchImpl = async input => {
    const url = new URL(input);
    const params = Object.fromEntries([...new Set(url.searchParams.keys())].map(key => [key,
      url.searchParams.getAll(key).length > 1 ? url.searchParams.getAll(key) : url.searchParams.get(key)]));
    delete params.timestamp;
    delete params.client_id;
    const mint = params.address;
    let payload;
    if (url.origin === 'https://gmgn.invalid') {
      const event = record(url.pathname, mint ?? null, params);
      assert.ok(event.weight, 'unknown GMGN endpoint');
      active++;
      maxActive = Math.max(maxActive, active);
      if (actualGate) {
        providerTokens = Math.min(5, providerTokens + (clock.elapsed - providerAt) * 5 / 1000);
        providerAt = clock.elapsed;
        // A separate legal provider consumer spends the IP bucket just before this heavy call.
        if (externalLimit && url.pathname.endsWith('token_top_traders') && provider429 === 0) {
          assert.ok(providerTokens >= 5, 'external consumer requires a full provider bucket');
          externalCaller.push({ caller: 'uncoordinated_synthetic_ip_peer', requested_ms: clock.elapsed,
            weight: 5, provider_balance_before: providerTokens, provider_balance_after: providerTokens - 5 });
          providerTokens -= 5;
        }
        if (providerTokens + 1e-8 < event.weight) {
          provider429++;
          event.status = 429;
          active--;
          return new Response(JSON.stringify({ code: 'RATE_LIMIT_EXCEEDED', message: 'synthetic IP quota' }),
            { status: 429, headers: { 'retry-after': '60' } });
        }
        providerTokens -= event.weight;
      }
      if (url.pathname === '/v1/market/rank') payload = { data: { rank: ranked } };
      else {
        const r = byMint.get(mint);
        assert.ok(r, `unknown synthetic mint ${mint}`);
        if (url.pathname === '/v1/token/info') payload = { data: r.info };
        if (url.pathname.endsWith('token_top_holders')) payload = { data: { list: r.holders } };
        if (url.pathname.endsWith('token_top_traders')) payload = { data: { list: r.traders } };
      }
      active--;
    } else if (url.hostname === 'dlmm.datapi.meteora.ag') {
      record('meteora_search', params.query, params);
      payload = { data: byMint.get(params.query)?.pools ?? [] };
    } else if (url.hostname === 'pool-discovery-api.datapi.meteora.ag') {
      const pool = params.filter_by.replace('pool_address=', '');
      record('meteora_detail', pool, params);
      payload = { data: byPool.has(pool) ? [byPool.get(pool)] : [] };
    } else if (url.hostname === 'datapi.jup.ag') {
      record('jupiter_symbol', params.query, params);
      payload = []; // Explicitly no synthetic PVP rivals, not a failed provider response.
    } else {
      unexpected.push(url.pathname);
      throw Error('unmocked provider');
    }
    assert.notEqual(payload, undefined);
    return new Response(JSON.stringify(payload));
  };
  const dependencies = {
    'crypto': { randomUUID, createHash }, 'node:crypto': { randomUUID, createHash },
    'node:url': { fileURLToPath },
    'dns': { setDefaultResultOrder() {} },
    '../config.js': { config }, '../logger.js': { log() {} },
    '../deploy-sizing.js': { normalizeGmgnTokenAgeEvidence() { throw Error('unexpected deploy-age path'); } },
    '../token-blacklist.js': { isBlacklisted: mint => byMint.get(mint)?.role === 8 },
    '../dev-blocklist.js': { isDevBlocked: dev => dev === 'synthetic-blocked-dev', getBlockedDevs: () => ({}) },
    '../pool-memory.js': { load: () => Object.fromEntries(records.filter(r => r.role === 13).map(r => [
      r.pools[1].address, { cooldown_until: new Date(EPOCH + 86400000).toISOString(), cooldown_reason: 'synthetic cooldown' },
    ])) },
    './dlmm.js': { getMyPositions: async () => ({ positions: records.filter(r => r.role === 7)
      .map(r => ({ pool: 'synthetic-other-pool', base_mint: r.mint })) }) },
    './chart-indicators.js': {
      fetchChartIndicatorsForMint: async mint => { record('chart', mint); return plain(byMint.get(mint).chart); },
      confirmIndicatorPreset: async ({ mint }) => { record('confirmation', mint); return plain(byMint.get(mint).confirmation); },
    },
    './okx.js': Object.fromEntries(['getAdvancedInfo', 'getPriceInfo', 'getClusterList', 'getRiskFlags'].map(name => [name, async mint => {
      record(name, mint);
      const r = byMint.get(mint);
      if (name === 'getAdvancedInfo') return { risk_level: 'low', bundle_pct: 10, sniper_pct: 5,
        suspicious_pct: 0, smart_money_buy: 1, dev_sold_all: true, dex_boost: false, dex_screener_paid: false };
      if (name === 'getPriceInfo') return { price_vs_ath_pct: r.role === 10 ? 95 : 50, ath: 1 };
      if (name === 'getClusterList') return [{ has_kol: true, trend: 'buy', holding_pct: 3 }];
      return { is_rugpull: false, is_wash: r.role === 9 };
    }])),
  };
  const context = vm.createContext({
    Date: FakeDate, URL, Response, Headers, AbortController, AbortSignal, structuredClone, TextDecoder,
    setTimeout: setTimer, clearTimeout: clearTimer, __wait: wait,
    console: { log() {}, warn() {}, error() {} }, fetch: fetchImpl,
    __trace: (stage, list) => { trace[stage] = plain(list.map(p => {
      if (p.base) return { mint: p.base.mint, pool: p.pool, score: p.gmgn_score,
        selection_score: p.gmgn_score + p.fee_active_tvl_ratio * 500 };
      return { mint: p.token?.address ?? p.address };
    })); },
  });
  const cache = new Map();
  const synthetic = (id, values) => {
    if (!cache.has(id)) cache.set(id, new vm.SyntheticModule(Object.keys(values), function() {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context, identifier: id }));
    return cache.get(id);
  };
  const linker = async id => {
    if (id === './gmgn.js') return synthetic(id, {
      discoverGmgnPools: async options => {
        try { return await gmgn.namespace.discoverGmgnPools({ ...options, ...(transport ? { transport } : {}) }); }
        catch (error) { discoveryFailure = error; throw error; }
      },
      assertGmgnAvailable: options => gmgn.namespace.assertGmgnAvailable({ ...options, transport }),
      getGmgnAvailability: options => gmgn.namespace.getGmgnAvailability({ ...options, transport }),
    });
    assert.ok(dependencies[id], `unreviewed import blocked: ${id}`);
    return synthetic(id, dependencies[id]);
  };
  const load = async (source, kind) => {
    const mod = new vm.SourceTextModule(instrument(source, kind), {
      context, identifier: `${kind}-extracted`,
      initializeImportMeta: meta => { meta.url = `file:///work/tools/${kind}.js`; },
      importModuleDynamically: async id => {
        const dep = await linker(id);
        if (dep.status === 'unlinked') await dep.link(linker);
        if (dep.status === 'linked') await dep.evaluate();
        return dep;
      },
    });
    await mod.link(linker);
    await mod.evaluate();
    return mod;
  };
  try {
    if (actualGate) {
      const admission = await import('../gmgn-admission.js');
      dependencies['../gmgn-admission.js'] = admission;
      gate = admission.createGmgnAdmission({ rootDir: mkdtempSync('/tmp/v290-candidate-gate-'),
        partition: 'a'.repeat(64), random: () => 0,
        clock: { now, monotonic: () => clock.elapsed, bootId: 'synthetic-candidate-boot', sleep: wait } });
      const acquire = gate.acquire.bind(gate);
      gate.acquire = async options => {
        const requested = clock.elapsed;
        const lease = await acquire(options);
        queueWaits.push({ phase, wait_ms: clock.elapsed - requested });
        queued.push({ phase, weight: options.weight, queued_ms: requested, dispatched_ms: clock.elapsed });
        return lease;
      };
    }
    gmgn = await load(sources.gmgn, 'gmgn');
    if (actualGate) {
      assert.equal(typeof gmgn.namespace.createGmgnTransport, 'function', 'actual transport injection not implemented');
      transport = gmgn.namespace.createGmgnTransport({ admission: gate, fetchImpl, now, wait,
        setTimer, clearTimer, getSettings: () => config.gmgn, getKey: () => config.gmgn.apiKey });
    }
    screening = await load(sources.screening, 'screening');
    const results = [];
    for (phase of ['cold', 'warm']) {
      trace = {};
      const started = clock.elapsed;
      screening.namespace.invalidateDiscoveryCache();
      let result;
      try {
        result = await screening.namespace.getTopCandidates({ limit: count, consumer: 'screening' });
      } catch (error) {
        if (!externalLimit) throw error;
        assert.equal(error.code, 'deferred_rate_limit');
        const dispatched = events.filter(e => e.weight).length;
        await assert.rejects(() => gmgn.namespace.gmgnFetch('/v1/token/info', {
          params: { chain: 'sol', address: records[0].mint }, transport,
        }), error => error.code === 'deferred_rate_limit');
        assert.equal(events.filter(e => e.weight).length, dispatched, 'no dispatch while IP cooldown active');
        assert.equal(provider429, 1);
        assert.equal(error.gmgnCoverage?.incomplete, true);
        assert.equal(error.gmgnCoverage?.cohort_count, count);
        assert.equal(error.gmgnCoverage?.pending_count, count);
        assertAdmission();
        return { external_limit: true, code: error.code, provider_429: provider429,
          local_budget_legal: true, retry_at: error.retry_at,
          coverage: plain(error.gmgnCoverage), external_caller: externalCaller, events, queued };
      }
      assert.equal(externalLimit, false, 'external-IP 429 must defer, never complete a partial scan');
      assert.deepEqual(unexpected, []);
      for (const stage of ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']) assert.ok(trace[stage], `missing ${stage} observation`);
      const snapshot = {
        stage_counts: plain(result.stage_counts), stages: trace,
        total_screened: result.total_screened, total_eligible: result.total_eligible,
        exclusions: plain(result.all_filtered), candidates: plain(result.candidates),
        scores: plain(result.candidates.map(p => ({ mint: p.base.mint, gmgn: p.gmgn_score,
          selection: screening.namespace.scoreCandidate(p), opportunity: screening.namespace.scoreOpportunity(p) }))),
      };
      const calls = events.filter(e => e.phase === phase);
      const gmgnCalls = calls.filter(e => e.weight);
      const waits = queueWaits.filter(e => e.phase === phase).map(e => e.wait_ms).sort((a, b) => a - b);
      const age = [...observations.values()].filter(e => e.weight).map(e => clock.elapsed - e.received_ms).sort((a, b) => a - b);
      const counters = Object.fromEntries(Object.keys(WEIGHTS).map(endpoint => [endpoint, gmgnCalls.filter(e => e.endpoint === endpoint).length]));
      const infoCacheHits = trace.s1.length - counters['/v1/token/info'];
      results.push({ phase, snapshot, snapshot_sha256: digest(snapshot), counters,
        logical_requests: 1 + trace.s1.length + 2 * trace.s2.length,
        dispatched_requests: gmgnCalls.length, weighted_units: gmgnCalls.reduce((sum, e) => sum + e.weight, 0),
        info_cache_hits: infoCacheHits, duplicate_work_avoided: infoCacheHits,
        inflight_coalesced_requests: 0, scan_time_ms: clock.elapsed - started,
        queue_wait_ms: actualGate ? { p95: waits[Math.ceil(waits.length * 0.95) - 1] ?? 0, max: waits.at(-1) ?? 0 } : null,
        evidence_age_ms: { definition: 'scan completion minus last actual response; cached info retains original observation',
          p95: age[Math.ceil(age.length * 0.95) - 1], max: age.at(-1),
          by_observation: [...observations.values()].filter(e => e.weight).map(e => ({ endpoint: e.endpoint,
            mint: e.mint, requested_ms: e.requested_ms, received_ms: e.received_ms, age_ms: clock.elapsed - e.received_ms })) },
        events: calls,
      });
      assert.equal(counters['/v1/market/rank'], 1);
      assert.equal(counters['/v1/market/token_top_holders'], trace.s2.length);
      assert.equal(counters['/v1/market/token_top_traders'], trace.s2.length);
      for (const event of gmgnCalls) {
        assert.equal(event.params.chain, 'sol');
        if (event.endpoint.endsWith('/rank')) {
          assert.equal(event.params.limit, '100');
          assert.equal(event.params.interval, config.gmgn.interval);
          assert.equal(event.params.order_by, config.gmgn.orderBy);
          assert.equal(event.params.direction, config.gmgn.direction);
          assert.deepEqual([...event.params.filters].sort(), [...config.gmgn.filters].sort());
          assert.deepEqual([...event.params.platforms].sort(), [...config.gmgn.platforms].sort());
        }
        if (event.weight === 5) {
          assert.equal(event.params.limit, '100');
          assert.equal(event.params.order_by, event.endpoint.endsWith('holders') ? 'amount_percentage' : 'profit');
          assert.equal(event.params.direction, 'desc');
        }
      }
      if (!mixed) for (const stage of Object.values(trace)) assert.equal(stage.length, count, 'unchanged full cohort');
      if (!mixed) assert.equal(counters['/v1/token/info'], phase === 'warm' && (delay === 0 || count === 20) ? 0 : count);
    }
    if (actualGate) {
      assert.equal(provider429, 0);
      assertAdmission();
    }
    return { count, mixed, delay, actual_gate: actualGate, initial_balance: actualGate ? 0 : null,
      config_sha256: digest(config), provider_429: provider429, results, queued };
  } catch (error) {
    // Subscriber rejection can precede transport cancellation cleanup. Let it settle,
    // preserving the actual pending cohort instead of replacing it with a close error.
    for (let i = 0; gate && i < 200; i++) {
      const status = await gate.status();
      if (!status.active && status.queued === 0) break;
      await new Promise(resolve => setImmediate(resolve));
    }
    error.workloadEvidence = { count, mixed, delay, phase, events, queued, stages: trace,
      coverage: plain(discoveryFailure?.gmgnCoverage ?? error.gmgnCoverage ?? error.coverage ?? null),
      provider_429: provider429, elapsed_ms: clock.elapsed };
    throw error;
  } finally {
    if (gate) await gate.close();
  }
}

export function currentSources() {
  return { gmgn: readFileSync('/work/tools/gmgn.js', 'utf8'), screening: readFileSync('/work/tools/screening.js', 'utf8') };
}
