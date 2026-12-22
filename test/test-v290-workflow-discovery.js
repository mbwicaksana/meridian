import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as entryPolicy from "../pool-entry-policy.js";
import * as guardEvidence from '../guard-evidence.js';
import { guardSettings } from '../entry-guards.js';
import * as entryRisk from '../token-entry-risk.js';
import * as entryChecks from "../entry-tightening.js";
import * as organicScore from "../organic-score.js";
import * as volumes from '../volume-shadow.js';

const source = fs.readFileSync(new URL("../tools/screening.js", import.meta.url), "utf8");
const banned = () => Object.assign(new Error("private provider response"), {
  code: "deferred_rate_limit", gmgnRateLimited: true,
  retry_at: "2026-09-16T14:05:02.000Z", cooldown_source: "retry_after_seconds",
  coverage: { status: "incomplete", stage_counts: { ranked: 60, stage1: 40, stage2: 20 } },
});

async function fixture(discover = async () => ({ total: 0, pools: [] }), overrides = {}) {
  const config = { screening: { source: "gmgn", timeframe: "5m", minTvl: 0 },
    gmgn: { enrichLimit: 20, limit: 60, apiKey: "synthetic" }, indicators: {}, opportunity: {},
    api: { url: "https://first.invalid", publicApiKey: "synthetic-first" } };
  const state = { blocked: false, calls: [], gate: 0, epoch: 0 };
  const context = vm.createContext({ console, Date, Set, Map, Promise, Error, Number, Math, JSON,
    AbortController, AbortSignal, setTimeout: overrides.setTimeout || setTimeout, clearTimeout, structuredClone,
    fetch: overrides.fetch, process: { env: {} } });
  const mocks = {
    "../config.js": { config },
    "../pool-entry-policy.js": entryPolicy,
    '../guard-evidence.js': {...guardEvidence,...overrides.guards},
    '../token-entry-risk.js': entryRisk,
    "../volume-shadow.js": volumes,
    "../entry-tightening.js": entryChecks,
    "../organic-score.js": organicScore,
    "../token-blacklist.js": { isBlacklisted: mint => mint === "blacklisted" },
    "../dev-blocklist.js": { isDevBlocked: dev => dev === "blocked", getBlockedDevs: () => ({}) },
    "../logger.js": { log() {} },
    "../pool-memory.js": { load: () => ({}) },
    "./chart-indicators.js": { confirmIndicatorPreset: async () => ({ confirmed: true }) },
    "./gmgn.js": {
      gmgnFetch: overrides.gmgnFetch || (() => assert.fail('Unexpected GMGN read')),
      assertGmgnAvailable: async () => { state.gate++; if (state.blocked) throw banned(); await overrides.gate?.(state.gate); return { cooldown_epoch: state.epoch }; },
      discoverGmgnPools: async options => { state.calls.push(options); const epoch = state.epoch; return { ...await discover(options, state, config), cooldown_epoch: epoch }; },
    },
    "./dlmm.js": { getMyPositions: async () => ({ positions: [], wallet:overrides.wallet }) },
    "./okx.js": { getAdvancedInfo: overrides.advanced || (async () => null), getPriceInfo: async () => null,
      getClusterList: async () => [], getRiskFlags: async () => null },
    "crypto": { default: {} },
  };
  const modules = new Map();
  const link = async id => {
    if (!modules.has(id)) {
      if (id === "./okx.js" && overrides.realOkx) {
        const module = new vm.SourceTextModule(fs.readFileSync(new URL("../tools/okx.js", import.meta.url), "utf8"), { context });
        modules.set(id, module);
        await module.link(link);
        await module.evaluate();
        return module;
      }
      assert.ok(mocks[id], `unexpected import ${id}`);
      const exports = mocks[id];
      const module = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      }, { context });
      await module.link(() => {});
      await module.evaluate();
      modules.set(id, module);
    }
    return modules.get(id);
  };
  const module = new vm.SourceTextModule(source + "\nexport const retainedEnrichmentCount = () => enrichmentOperations.size;", { context, importModuleDynamically: link });
  await module.link(link);
  await module.evaluate();
  if (overrides.realOkx) await link("./okx.js");
  return { api: module.namespace, state, config, context };
}

test("cron/manual/opportunity/force-fresh honor ban even with a warm cache", async () => {
  const { api, state } = await fixture();
  await api.getTopCandidates();
  state.blocked = true;
  for (const consumer of ["screening", "manual", "opportunity", "opportunity_revalidation"]) {
    for (const forceFresh of [false, true]) {
      await assert.rejects(api.getTopCandidates({ consumer, forceFresh }), error => {
        assert.equal(error.code, "deferred_rate_limit");
        assert.equal(error.retry_at, "2026-09-16T14:05:02.000Z");
        return true;
      });
    }
  }
  assert.equal(state.calls.length, 1, "no stale authorization or dispatch during ban");
  state.blocked = false;
  await api.getTopCandidates();
  assert.equal(state.calls.length, 2, "pre-ban cache must not reappear after recovery");
});

const reviewCandidate = { pool: "review-pool", name: "SYN", base: { mint: "review-mint" }, tvl: 10000,
  volatility: 3, bin_step: 100, gmgn_score: 10, fee_active_tvl_ratio: 1 };

test('disabled OKX skips all provider reads and stale flags but still enforces ATH and the dev blocklist',async()=>{
  const pools=[{...reviewCandidate,price_vs_ath_pct:85,is_wash:true,is_rugpull:true},
    {...reviewCandidate,pool:'high',price_vs_ath_pct:85.1}, {...reviewCandidate,pool:'missing'},
    {...reviewCandidate,pool:'banned',dev:'blocked',price_vs_ath_pct:70}];
  let calls=0;
  const {api,config}=await fixture(async()=>({total:pools.length,pools}),{realOkx:true,fetch:async()=>{calls++;throw Error('unexpected OKX request');}});
  Object.assign(config.screening,{okxFilterEnabled:false,requireOkxRiskCheck:true,blockOkxRugpull:true,athFilterPct:-15});
  const result=await api.getTopCandidates();
  assert.equal(calls,0);
  assert.deepEqual(Array.from(result.candidates,p=>p.pool),['review-pool']);
  assert.equal(result.candidates[0].risk_coverage,'disabled');
  assert.equal(result.candidates[0].is_wash,null);
  assert.equal(result.candidates[0].is_rugpull,null);
  config.screening.okxFilterEnabled=true;
  assert.throws(()=>api.assertCandidateGenerationCurrent(result,{cooldown_epoch:0}),{code:'deferred_superseded'});
});

test('a capped young mint frees the shortlist slot before truncation even at a different pool', async()=>{
  const pools=[{...reviewCandidate,gmgn_score:1000,mint_created_at_ms:Date.now()-7*3600000},
    {...reviewCandidate,pool:'other',base:{mint:'next'},mint_created_at_ms:Date.now()-8*3600000}];
  let reads=0;
  const {api,config}=await fixture(async()=>({total:2,pools}),{wallet:'active',guards:{
    createScreenExposureReader:owner=>{assert.equal(owner,'active');reads++;return ({baseMint})=>({
      migration_status:'complete',confirmed_exposure_count:baseMint==='review-mint'?10:9});}
  }});
  Object.assign(config.screening,guardSettings({youngRepeatExposureCap:{mode:'live'}}));
  const result=await api.getTopCandidates({limit:1});
  assert.equal(result.candidates[0].pool,'other');assert.equal(reads,1);
  assert.match(result.all_filtered[0].reason,/10\/10 confirmed exposures/);
  assert.equal(result.candidates[0].guard_observation.guard_cap_confirmed_before,9);
});

test('weak fee rejection frees the shortlist slot and policy edits invalidate the generation', async()=>{
  const pools=[{...reviewCandidate,timeframe:'30m',fee_active_tvl_ratio:.49,organic_score:69,gmgn_score:1000},
    {...reviewCandidate,pool:'other',timeframe:'30m',fee_active_tvl_ratio:.5,organic_score:69,base:{mint:'other-mint'}}];
  const {api,config}=await fixture(async()=>({total:2,pools}));
  Object.assign(config.screening,guardSettings({weakFeeOrganicGuard:{mode:'shadow'}}));
  const first=await api.getTopCandidates({limit:1});
  assert.equal(first.candidates[0].guard_observation.guard_weak_organic_hit,true);
  config.screening.weakFeeOrganicGuard.mode='live';
  assert.throws(()=>api.assertCandidateGenerationCurrent(first,{cooldown_epoch:0}),{code:'deferred_superseded'});
  const next=await api.getTopCandidates({limit:1});
  assert.equal(next.candidates[0].pool,'other');
  assert.match(next.all_filtered[0].reason,/Weak fee/);
});

test('unavailable live price defers just the qualifying pool, preserving the next shortlist slot',async()=>{
  const first={...reviewCandidate,timeframe:'30m',fee_pct:1,active_tvl:20000,gmgn_token_info_bundler_pct:25,gmgn_score:1000};
  const pools=[first,{...reviewCandidate,pool:'other',base:{mint:'other'}}];
  const {api,config}=await fixture(async()=>({total:2,pools}));
  Object.assign(config.screening,guardSettings({entryRiskGuard:{mode:'live'}}));
  const result=await api.getTopCandidates({limit:1});
  assert.equal(result.candidates[0].pool,'other');assert.match(result.all_filtered[0].reason,/defer/);
  first.fee_pct=1.1;
  assert.equal((await api.getTopCandidates({limit:1,forceFresh:true})).candidates[0].pool,first.pool);
});

test('only live 30m needs screening candles, and a failed priority candidate frees a shortlist slot',async()=>{
  const at = new Date().toISOString();
  const base = {...reviewCandidate,gmgn:true,mcap:100000,timeframe:'30m',pool_volume_observed_at:at,
    token_volume_5m_usd:1000,token_volume_rank_at:at,volume_window:300};
  const pools=[{...base,pool:'lowshare',volume_window:299,gmgn_score:5000},
    {...base,pool:'eligible',base:{mint:'next'}},{...base,pool:'notneeded',gmgn_score:1}];
  let requests=0;
  const {api,config}=await fixture(async()=>({total:pools.length,pools}),{gmgnFetch:async(path,{params})=>{
    requests++;assert.equal(path,'/v1/market/token_kline');assert.equal(params.resolution,'1m');
    assert.equal(params.to-params.from,1800000);
    return {data:{list:Array.from({length:30},(_,i)=>({time:params.from+i*60000,volume:100,amount:100,low:1,high:1}))}};
  }});
  const policy=mode=>volumes.volumePolicy({tokenVolumeMcap5m:{mode:'shadow',minPct:20},poolTokenVolumeShare30m:{mode,minPct:10}});
  Object.assign(config.screening,{volumeRatioShadowEnabled:true,volumeRatioPolicy:policy('shadow')});
  const initial=await api.getTopCandidates({limit:1});
  assert.equal(initial.candidates[0].pool,'lowshare');assert.equal(requests,0);
  Object.assign(config.screening,{volumeRatioLiveEnabled:true,volumeRatioPolicy:policy('live')});
  assert.throws(()=>api.assertCandidateGenerationCurrent(initial,{cooldown_epoch:0}),{code:'deferred_superseded'});
  const check=await api.getTopCandidates({limit:1});
  assert.equal(check.candidates[0].pool,'eligible');assert.equal(requests,2);
  assert.equal(check.candidates[0].volume_observation.token_volume_mcap_5m_would_reject,true);
  assert.equal(check.candidates[0].volume_observation.pool_token_volume_share_30m_would_reject,false);
});

test("R/B exclusions precede shortlist truncation; a priority pool beats a higher GMGN score", async () => {
  const sample = { ...reviewCandidate, timeframe: '30m', volume_window: 1000, active_tvl: 2000, token_age_hours: 24, fee_pct: 1 };
  const pools = [
    {...sample, pool:'risk', token_age_hours:168, gmgn_score:50000},
    {...sample, pool:'high-fee', volume_window:999, fee_pct:5, gmgn_score:40000},
    {...sample, pool:'missing', volume_window:null, volume:20000},
    {...sample, pool:'fallback', fee_active_tvl_ratio:8, gmgn_score:30000},
    {...sample, pool:'preferred', fee_active_tvl_ratio:1.01},
  ];
  const {api, config} = await fixture(async () => ({total:pools.length, pools}));
  Object.assign(config.screening, {matureTokenRiskGuardEnabled:true, highBaseFeeGuardEnabled:true,
    feeActiveTvlPriorityEnabled:true, minFeeActiveTvlRatio:0.4, maxFeeActiveTvlRatio:8});
  const first = await api.getTopCandidates({limit:1});
  assert.equal(first.candidates[0].pool, 'preferred');
  assert.deepEqual(Array.from(first.all_filtered, item => item.stage), [6,6,6]);
  assert.match(first.all_filtered[0].reason,/Filter R/);
  assert.match(first.all_filtered[1].reason,/Filter B/);
  assert.match(first.all_filtered[2].reason,/unavailable/);
  config.screening.feeActiveTvlPriorityEnabled = false;
  assert.throws(() => api.assertCandidateGenerationCurrent(first, {cooldown_epoch:0}), {code:'deferred_superseded'});
  assert.equal((await api.getTopCandidates({limit:1})).candidates[0].pool,'fallback');
});

test("completion contract: cached generation never renews completion or raw observation times", async () => {
  let clock = Date.now();
  const { api, context } = await fixture(async () => ({ total: 1, pools: [reviewCandidate],
    requested_at: new Date(clock - 150000).toISOString(), received_at: new Date(clock).toISOString() }));
  context.Date = class extends Date { constructor(...args) { super(...(args.length ? args : [clock])); } static now() { return clock; } };
  const first = await api.getTopCandidates();
  assert.equal(first.raw_completed_at, new Date(clock).toISOString());
  assert.equal(first.completed_at, new Date(clock).toISOString());
  assert.ok(Date.parse(first.requested_at) < Date.parse(first.completed_at));
  clock += 20000;
  const cached = await api.getTopCandidates();
  assert.equal(cached.completed_at, first.completed_at);
  assert.equal(cached.raw_completed_at, first.raw_completed_at);
  assert.equal(cached.requested_at, first.requested_at);
  assert.throws(() => { cached.completed_at = new Date(clock).toISOString(); }, TypeError);
  api.assertCandidateGenerationCurrent(cached, { cooldown_epoch: 0 });
  api.invalidateDiscoveryCache();
  assert.throws(() => api.assertCandidateGenerationCurrent(cached), { code: "deferred_superseded" });
});

test("completion contract: post-enrichment completion is distinct, shared once, and raw TTL is not extended", async () => {
  let clock = Date.now(), release;
  const rawTime = clock;
  const { api, state, context } = await fixture(async () => ({ total: 1, pools: [reviewCandidate],
    requested_at: new Date(clock - 150000).toISOString(), received_at: new Date(clock).toISOString() }), {
    advanced: () => new Promise(resolve => { release = resolve; }),
  });
  context.Date = class extends Date { constructor(...args) { super(...(args.length ? args : [clock])); } static now() { return clock; } };
  const first = api.getTopCandidates(), second = api.getTopCandidates();
  for (let i = 0; !release && i < 100; i++) await delay(1);
  clock += 20000;
  release(null);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.completed_at, b.completed_at);
  assert.equal(Date.parse(a.raw_completed_at), rawTime);
  assert.equal(Date.parse(a.completed_at), rawTime + 20000);
  assert.equal(a.received_at, a.raw_completed_at);
  clock = rawTime + 60001;
  const next = api.getTopCandidates();
  await delay(5);
  release(null);
  const c = await next;
  assert.equal(state.calls.length, 2, "raw TTL ends 60s after raw completion, not full completion");
  assert.notEqual(c.coverage.generation, a.coverage.generation);
  assert.equal(a.completed_at, new Date(rawTime + 20000).toISOString());
});

test("body lifetime: real direct OKX non-2xx retains occupancy through awaited cancellation", async () => {
  const releases = [];
  let dispatched = 0;
  const { api, config, context } = await fixture(async () => ({ total: 1, pools: [reviewCandidate] }), {
    realOkx: true,
    fetch: async () => {
      dispatched++;
      return { ok: false, status: 503, body: { cancel: () => new Promise(resolve => releases.push(resolve)) } };
    },
  });
  config.api.url = "";
  const controller = new AbortController();
  const pending = api.getTopCandidates({ signal: controller.signal }).then(value => ({ value }), error => ({ error }));
  for (let i = 0; dispatched < 4 && i < 100; i++) await delay(1);
  await delay(5);
  try {
    assert.equal(releases.length, 4, "each direct error body must be cancelled and awaited");
    controller.abort();
    assert.equal((await pending).error.code, "deferred_cancelled");
    assert.equal(api.retainedEnrichmentCount(), 1);
  } finally {
    controller.abort();
    releases.forEach(resolve => resolve());
    await pending;
    await delay(5);
  }
  assert.equal(api.retainedEnrichmentCount(), 0);
});

test("body lifetime: rejected error-body cancellation retains occupancy until drain settles", async () => {
  const releases = [];
  const { api, config } = await fixture(async () => ({ total: 1, pools: [reviewCandidate] }), {
    realOkx: true,
    fetch: async () => ({ ok: false, status: 503,
      body: { cancel: async () => { throw new Error("cancel not confirmed"); } },
      arrayBuffer: () => new Promise(resolve => releases.push(resolve)),
    }),
  });
  config.api.url = "";
  const controller = new AbortController();
  const pending = api.getTopCandidates({ signal: controller.signal }).catch(error => error);
  for (let i = 0; releases.length < 4 && i < 100; i++) await delay(1);
  assert.equal(releases.length, 4);
  controller.abort();
  assert.equal((await pending).code, "deferred_cancelled");
  assert.equal(api.retainedEnrichmentCount(), 1);
  releases.forEach(resolve => resolve(new ArrayBuffer(0)));
  await delay(5);
  assert.equal(api.retainedEnrichmentCount(), 0);
});

test("review: chart provider URL and credential partition cache and in-flight work", async () => {
  for (const field of ["url", "publicApiKey"]) {
    const { api, config, state } = await fixture(async (_options, _state, cfg) => ({ total: 1,
      pools: cfg.api[field].includes("first") ? [reviewCandidate] : [] }));
    assert.equal((await api.getTopCandidates()).candidates.length, 1);
    config.api[field] = "second";
    assert.equal((await api.getTopCandidates()).candidates.length, 0);
    assert.equal(state.calls.length, 2);

    let release;
    const pendingFixture = await fixture(() => new Promise(resolve => { release = resolve; }));
    const pending = pendingFixture.api.getTopCandidates();
    await delay(5);
    pendingFixture.config.api[field] = "second";
    release({ total: 1, pools: [reviewCandidate] });
    await assert.rejects(pending, { code: "deferred_superseded" });
  }
});

test("review: invalidation during final availability await cannot return obsolete candidates", async () => {
  let release;
  const { api, config } = await fixture(async () => ({ total: 1, pools: [reviewCandidate] }), {
    gate: count => count === 3 ? new Promise(resolve => { release = resolve; }) : undefined,
  });
  const pending = api.getTopCandidates();
  for (let i = 0; !release && i < 100; i++) await delay(1);
  assert.ok(release);
  config.screening.minTvl = 20000;
  api.invalidateDiscoveryCache();
  release();
  await assert.rejects(pending, { code: "deferred_superseded" });
});

test("review: 32 cancelled post-enrichment subscribers cannot starve a different healthy mint", async () => {
  let release;
  let reads = 0;
  const stuck = new Promise(resolve => { release = resolve; });
  const { api, config } = await fixture(async (_options, _state, cfg) => ({ total: 1,
    pools: [{ ...reviewCandidate, base: { mint: cfg.screening.category || "stuck" } }] }), {
    advanced: async mint => { if (mint === "stuck") { reads++; return stuck; } return null; },
  });
  const controllers = Array.from({ length: 32 }, () => new AbortController());
  const pending = controllers.map(controller => assert.rejects(api.getTopCandidates({ signal: controller.signal }), { code: "deferred_cancelled" }));
  for (let i = 0; !reads && i < 100; i++) await delay(1);
  await delay(10);
  controllers.forEach(controller => controller.abort());
  await Promise.all(pending);
  config.screening.category = "healthy";
  try {
    const next = await api.getTopCandidates();
    assert.equal(next.candidates[0].base.mint, "healthy");
    assert.equal(reads, 1, "compatible abandoned readers occupy one underlying operation, not 32 slots");
  } finally { release(null); await delay(5); }
});

test("review: real OKX cancellation reaches fetch/body, shares subscribers, and never schedules fallback after abort", async () => {
  let release;
  const calls = [];
  const { api, config } = await fixture(async (_options, _state, cfg) => ({ total: 1,
    pools: [{ ...reviewCandidate, base: { mint: cfg.screening.category || "stuck" } }] }), {
    realOkx: true,
    fetch: async (url, options) => {
      calls.push({ url, signal: options.signal });
      if (url.includes("/stuck?")) return { ok: true, text: () => new Promise(resolve => { release = resolve; }) };
      return { ok: true, text: async () => JSON.stringify({ advanced: { bundle_pct: 12 }, price: { ath: 1 }, clusters: [], risk: { is_wash: false } }) };
    },
  });
  const controllers = Array.from({ length: 32 }, () => new AbortController());
  const pending = controllers.map(controller => assert.rejects(api.getTopCandidates({ signal: controller.signal }), { code: "deferred_cancelled" }));
  for (let i = 0; !release && i < 100; i++) await delay(1);
  assert.ok(release);
  await delay(5);
  controllers.forEach(controller => controller.abort());
  await Promise.all(pending);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, true);
  config.screening.category = "healthy";
  assert.equal((await api.getTopCandidates()).candidates[0].base.mint, "healthy");
  release("{}");
  await delay(10);
  assert.equal(calls.length, 2, "aborted server body must not dispatch four direct OKX fallbacks");
});

test("review: one subscriber abort cannot cancel surviving OKX evidence and completed cache retains its TTL", async () => {
  let release;
  let upstreamSignal;
  let calls = 0;
  const { api } = await fixture(async () => ({ total: 1, pools: [reviewCandidate] }), {
    realOkx: true,
    fetch: async (_url, options) => {
      calls++;
      upstreamSignal = options.signal;
      return { ok: true, text: () => new Promise(resolve => { release = resolve; }) };
    },
  });
  const controller = new AbortController();
  const rejected = assert.rejects(api.getTopCandidates({ signal: controller.signal }), { code: "deferred_cancelled" });
  const survivor = api.getTopCandidates();
  for (let i = 0; !release && i < 100; i++) await delay(1);
  await delay(5);
  controller.abort();
  await rejected;
  assert.equal(upstreamSignal.aborted, false);
  release(JSON.stringify({ advanced: { bundle_pct: 7 }, price: { ath: 1 }, clusters: [], risk: { is_wash: false } }));
  assert.equal((await survivor).candidates[0].bundle_pct, 7);
  assert.equal((await api.getTopCandidates()).candidates[0].bundle_pct, 7);
  assert.equal(calls, 1, "successful 30s server cache must not be discarded with the workflow signal");
});

test("review: stalled optional enrichment hits bounded deadline, defers instead of passing unavailable risk", async () => {
  const timeouts = [];
  let release;
  const { api } = await fixture(async () => ({ total: 1, pools: [reviewCandidate] }), {
    setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); if (ms === 30000) timeouts.push(fn); return id; },
    advanced: () => new Promise(resolve => { release = resolve; }),
  });
  const rejected = assert.rejects(api.getTopCandidates(), { code: "deferred_deadline" });
  for (let i = 0; !release && i < 100; i++) await delay(1);
  assert.ok(release);
  timeouts.at(-1)();
  await rejected;
  release(null);
  await delay(5);
});

test("review: orphan occupancy is bounded separately and releases only on actual settlement", async () => {
  const releases = [];
  const { api, config } = await fixture(async (_options, _state, cfg) => ({ total: 1,
    pools: [{ ...reviewCandidate, base: { mint: cfg.screening.category } }] }), {
    advanced: async () => new Promise(resolve => releases.push(resolve)),
  });
  let saturated = false;
  try {
    for (let i = 0; i < 140; i++) {
      config.screening.category = `orphan-${i}`;
      const controller = new AbortController();
      let result;
      const pending = api.getTopCandidates({ signal: controller.signal }).then(() => { result = "success"; }, error => { result = error.code; });
      const before = releases.length;
      for (let tick = 0; releases.length === before && !result && tick < 100; tick++) await delay(1);
      if (result === "deferred_queue_full") { saturated = true; await pending; break; }
      assert.equal(releases.length, before + 1);
      controller.abort();
      await pending;
      assert.equal(result, "deferred_cancelled");
    }
    assert.equal(saturated, true);
    assert.ok(releases.length > 32 && releases.length <= 128);
    const count = releases.length;
    await assert.rejects(api.getTopCandidates(), { code: "deferred_queue_full" });
    assert.equal(releases.length, count, "saturation cannot dispatch unlimited orphaned operations");
  } finally { releases.forEach(resolve => resolve(null)); await delay(10); }
  config.screening.category = "recovered";
  const pending = api.getTopCandidates();
  await delay(10);
  releases.at(-1)(null);
  assert.equal((await pending).candidates[0].base.mint, "recovered");
});

test("compatible subscribers share; cancelling one leaves the other scan intact", async () => {
  let complete;
  const { api, state } = await fixture(() => new Promise(resolve => { complete = resolve; }));
  const controller = new AbortController();
  const first = api.getTopCandidates({ signal: controller.signal });
  const rejected = assert.rejects(first, { code: "deferred_cancelled" });
  const second = api.getTopCandidates();
  await delay(5);
  assert.equal(state.calls.length, 1);
  controller.abort();
  await rejected;
  assert.equal(state.calls[0].signal.aborted, false);
  complete({ total: 0, pools: [] });
  assert.equal((await second).coverage.status, "complete");
});

test("larger envelope never inherits smaller scan; FIFO generations preserve limits", async () => {
  const releases = [];
  const { api, state } = await fixture(() => new Promise(resolve => releases.push(resolve)));
  const small = api.getTopCandidates({ limit: 10 });
  const large = api.getTopCandidates({ limit: 60 });
  await delay(5);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].limit, 20);
  releases.shift()({ total: 0, pools: [] });
  await small;
  await delay(5);
  assert.equal(state.calls[1].limit, 60);
  releases.shift()({ total: 0, pools: [] });
  await large;
});

test("config changes supersede in-flight results; every filter setting keys identity", async () => {
  for (const [section, key, value] of [["screening", "minHolders", 999], ["gmgn", "maxBundlerRate", 0.01],
    ["indicators", "enabled", true], ["gmgn", "apiKey", "rotated-synthetic"], ["opportunity", "minScore", 99]]) {
    const releases = [];
    const { api, config, state } = await fixture(() => new Promise(resolve => releases.push(resolve)));
    const first = api.getTopCandidates();
    const rejection = assert.rejects(first, { code: "deferred_superseded" });
    await delay(2);
    config[section][key] = value;
    const next = api.getTopCandidates();
    releases.shift()({ total: 0, pools: [] });
    await rejection;
    await delay(2);
    assert.equal(state.calls.length, 2);
    releases.shift()({ total: 0, pools: [] });
    assert.ok((await next).coverage.supersedes);
  }
});

test("force-fresh cannot relabel older in-flight work or cached observation", async () => {
  const releases = [];
  const { api, state } = await fixture(() => new Promise(resolve => releases.push(resolve)));
  const first = api.getTopCandidates();
  await delay(10);
  const minimum = Date.now();
  const fresh = api.getTopCandidates({ forceFresh: true, minRequestedAt: minimum });
  releases.shift()({ total: 0, pools: [] });
  const old = await first;
  await delay(5);
  assert.equal(state.calls.length, 2);
  assert.ok(state.calls[1].minRequestedAt >= minimum);
  releases.shift()({ total: 0, pools: [] });
  const current = await fresh;
  assert.ok(Date.parse(current.requested_at) >= minimum);
  assert.ok(Date.parse(old.requested_at) < minimum);
  assert.equal((await api.getTopCandidates()).requested_at, current.requested_at);
});

test("even same-tick force-fresh cannot join a scan that allowed cached risk", async () => {
  const releases = [];
  const { api, state } = await fixture(() => new Promise(resolve => releases.push(resolve)));
  const first = api.getTopCandidates();
  await delay(2);
  const fresh = api.getTopCandidates({ forceFresh: true, minRequestedAt: state.calls[0].minRequestedAt + 1 });
  releases.shift()({ total: 0, pools: [] });
  await first;
  await delay(2);
  assert.equal(state.calls.length, 2);
  releases.shift()({ total: 0, pools: [] });
  await fresh;
});

test("explicit invalidation cannot be overwritten by an obsolete running generation", async () => {
  const releases = [];
  const { api } = await fixture(() => new Promise(resolve => releases.push(resolve)));
  const first = assert.rejects(api.getTopCandidates(), { code: "deferred_superseded" });
  await delay(2);
  api.invalidateDiscoveryCache();
  const next = api.getTopCandidates();
  releases.shift()({ total: 0, pools: [] });
  await first;
  await delay(2);
  releases.shift()({ total: 0, pools: [] });
  assert.equal((await next).coverage.supersedes, 1);
});

test("queue capacity/deadline cancellation do not leak queued work or reduce limits", async () => {
  const releases = [];
  const { api, state } = await fixture(() => new Promise(resolve => releases.push(resolve)));
  const active = api.getTopCandidates();
  await delay(2);
  const queued = Array.from({ length: 7 }, (_, i) =>
    assert.rejects(api.getTopCandidates({ limit: 30 + i, deadlineAt: Date.now() + 20 }), { code: "deferred_deadline" }));
  await assert.rejects(api.getTopCandidates({ limit: 60 }), { code: "deferred_queue_full" });
  await Promise.all(queued);
  assert.equal(state.calls.length, 1);
  releases.shift()({ total: 0, pools: [] });
  await active;
  const next = api.getTopCandidates({ limit: 60 });
  await delay(2);
  assert.equal(state.calls[1].limit, 60);
  releases.shift()({ total: 0, pools: [] });
  await next;
});

test("last cancellation retains active occupancy until dependency settles, independent work runs", async () => {
  let release;
  const { api, state } = await fixture(() => new Promise(resolve => { release = resolve; }));
  const controller = new AbortController();
  const cancelled = assert.rejects(api.getTopCandidates({ signal: controller.signal }), { code: "deferred_cancelled" });
  await delay(2);
  controller.abort();
  await cancelled;
  assert.equal(state.calls[0].signal.aborted, true);
  let protectionRan = false;
  await Promise.resolve().then(() => { protectionRan = true; });
  const next = assert.rejects(api.getTopCandidates({ limit: 60, deadlineAt: Date.now() + 20 }), { code: "deferred_deadline" });
  await next;
  assert.equal(protectionRan, true);
  assert.equal(state.calls.length, 1, "ignoring dependency must not overlap a new scan");
  release({ total: 0, pools: [] });
  await delay(2);
});

test("interrupted coverage is preserved; next generation explicitly supersedes, no partial success", async () => {
  let interrupted = true;
  const { api } = await fixture(async () => {
    if (interrupted) throw banned();
    return { total: 60, pools: [] };
  });
  await assert.rejects(api.getTopCandidates(), error => {
    assert.equal(error.coverage.stage_counts.ranked, 60);
    assert.equal(error.coverage.status, "incomplete");
    assert.ok(error.coverage.generation);
    return true;
  });
  interrupted = false;
  const result = await api.getTopCandidates();
  assert.equal(result.coverage.supersedes, 1);
  assert.equal(result.coverage.status, "complete");
});

test("subscriber deadline returns latest cohort accounting even when dependency ignores abort", async () => {
  let release;
  const { api } = await fixture(options => {
    options.onCoverage({ stage: 3, stage_counts: { s1: 60, s2: 40 }, cohort_count: 60,
      pending_count: 40, cohort_mints: ["mint-a", "mint-b"], pending_mints: ["mint-b"] });
    return new Promise(resolve => { release = resolve; });
  });
  await assert.rejects(api.getTopCandidates({ deadlineAt: Date.now() + 30 }), error => {
    assert.equal(error.code, "deferred_deadline");
    assert.equal(error.coverage.status, "incomplete");
    assert.equal(error.coverage.stage_counts.s1, 60);
    assert.equal(error.coverage.pending_count, 40);
    assert.deepEqual(error.coverage.pending_mints, ["mint-b"]);
    return true;
  });
  release({ total: 60, pools: [] });
  await delay(2);
});

test("20/40/60 fixtures retain selection, scores, exclusions and post-limit filter ordering", async () => {
  for (const count of [20, 40, 60]) {
    const pools = Array.from({ length: count }, (_, i) => ({ pool: `pool-${i}`, name: `TOKEN-${i}`,
      base: { mint: i === 3 ? "blacklisted" : `mint-${i}` }, volatility: i === 5 ? 0 : 3,
      tvl: 10000, bin_step: 100, fee_active_tvl_ratio: (i % 3) / 10, gmgn_score: i,
      dev: i === 7 ? "blocked" : null }));
    const { api, state, config } = await fixture(async () => ({ total: count, pools, stage_counts: { stage1: count, stage2: count } }));
    config.gmgn.enrichLimit = count;
    const result = await api.getTopCandidates({ limit: 10 });
    const expected = pools.filter((_, i) => ![3, 5, 7].includes(i))
      .sort((a, b) => (b.gmgn_score + b.fee_active_tvl_ratio * 500) - (a.gmgn_score + a.fee_active_tvl_ratio * 500)).slice(0, 10);
    assert.deepEqual(Array.from(result.candidates, p => p.pool), expected.map(p => p.pool));
    assert.deepEqual(Array.from(result.candidates, p => p.gmgn_score), expected.map(p => p.gmgn_score));
    assert.equal(result.total_screened, count);
    assert.equal(result.stage_counts.stage1, count);
    assert.equal(result.stage_counts.stage2, count);
    assert.equal(state.calls[0].limit, count);
    assert.equal(result.all_filtered.length, 3);
  }
});
