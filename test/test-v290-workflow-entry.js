import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createGmgnAdmission, parseGmgnCooldown } from "../gmgn-admission.js";
import { candidateFixture, EPOCH } from "./v290-candidate-fixture.js";
import { formatGmgnScreeningStatus, gmgnDeferredStatus, isGmgnDeferred } from "../gmgn-screening-status.js";
import { normalizeMeteoraTokenAgeEvidence, reconcileTokenAgeEvidence, recomputeFinalBaseMintAgePolicy } from "../deploy-sizing.js";
import { evaluateStopLossClosePreflight } from "../tools/executor.js";
import * as entryPolicy from "../pool-entry-policy.js";
import * as guardEvidence from '../guard-evidence.js';
import { guardsActive, guardSettings } from '../entry-guards.js';
import * as entryRisk from '../token-entry-risk.js';
import * as entryChecks from "../entry-tightening.js";
import * as organicScore from "../organic-score.js";
import * as indicatorEvidence from "../indicator-evidence.js";
import * as fallbackIndicators from "../fallback-indicators.js";
import * as volumes from '../volume-shadow.js';

const indexSource = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
const dlmmSource = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
const mint = "So11111111111111111111111111111111111111112";
const now = Date.parse("2026-09-16T14:00:00.000Z");
const ban = () => Object.assign(new Error("secret upstream https://user:password@provider.invalid"), {
  code: "deferred_rate_limit", gmgnRateLimited: true,
  retry_at: "2026-09-16T14:05:02.000Z", cooldown_source: "retry_after",
  gmgnCoverage: { stage_counts: { s1: 60, s2: 40, s3: 20 }, cohort_mints: [mint], incomplete: true },
});

test("pure formatter validates WIB timing/source, redacts payload, makes no health promise", () => {
  const error = ban();
  const report = formatGmgnScreeningStatus(error);
  assert.match(report, /Screening ditunda/);
  assert.match(report, /21:05:02 WIB \(waktu dari GMGN\)/);
  assert.match(report, /belum lengkap/);
  assert.doesNotMatch(report, /secret|password|https|aktif|aman|sehat|stop.loss/i);
  assert.deepEqual(gmgnDeferredStatus(error).coverage.stage_counts, { s1: 60, s2: 40, s3: 20 });
  assert.match(formatGmgnScreeningStatus({ ...error, cooldown_source: "local_fallback" }), /perkiraan lokal/);
  assert.match(formatGmgnScreeningStatus({ ...error, cooldown_source: "private instructions" }), /belum terverifikasi/);
  for (const retry_at of [null, "", 0, "2026-02-30T01:00:00.000Z", "2026-09-16", "private instructions", "999999-01-01T00:00:00Z"]) {
    const value = { ...error, retry_at };
    assert.equal(gmgnDeferredStatus(value).retry_at, null);
    assert.match(formatGmgnScreeningStatus(value), /Waktu percobaan berikutnya belum terverifikasi/);
  }
});

function ageFixture(fetchImpl, source = "gmgn", detail = null, gmgnFetch = () => assert.fail('unexpected kline')) {
  const start = dlmmSource.indexOf("async function resolveFreshTokenAgeEvidence");
  const end = dlmmSource.indexOf("export function classifyPreSignPolicyTransition", start);
  let options;
  const config = { screening: { source, timeframe: "5m" } };
  const resolve = vm.runInNewContext(dlmmSource.slice(start, end).replace("export ", "") + "\nresolveFreshTokenAgeEvidence", {
    config, Date, Error, formatGmgnScreeningStatus, gmgnDeferredStatus, isGmgnDeferred, ...entryPolicy, ...volumes, guardsActive, ...guardEvidence, log() {},
    AbortSignal, ...entryRisk, getRiskFlags: async(_mint,_chain,options)=>{config.riskReads=(config.riskReads??0)+1;assert.ok(options.fresh);return config.mockRisk;},
    normalizeMeteoraTokenAgeEvidence, reconcileTokenAgeEvidence, gmgnFetch,
    fetchFreshGmgnTokenAgeEvidence: async (baseMint, value) => { options = value; return fetchImpl(baseMint, value); },
    getPoolDetail: async ({timeframe}) => {
      if (detail) assert.equal(timeframe, '30m');
      return detail ?? { token_x: { address: mint, created_at: now - 24 * 3600000 } };
    },
  });
  const evidence = normalizeMeteoraTokenAgeEvidence({ token_x: { address: mint, created_at: now - 24 * 3600000 } }, {
    expectedBaseMint: mint, requestedAt: new Date().toISOString(), receivedAt: new Date().toISOString(),
  });
  return { run: () => resolve({ poolAddress: "pool", baseMint: mint, meteoraEvidence: evidence, meteoraTokenMint: mint }), options: () => options,
    resolve, config };
}

test('fresh pre-sign enforces risk even with all volume and pool guards disabled',async()=>{
  let ratio = 85;
  const f = ageFixture(async()=>({responseMint:mint,receivedAt:new Date().toISOString(),priceVsAthPct:ratio,
    evidence:normalizeMeteoraTokenAgeEvidence({token_x:{address:mint,created_at:now-24*3600000}},
      {expectedBaseMint:mint,requestedAt:new Date().toISOString(),receivedAt:new Date().toISOString()})}));
  Object.assign(f.config.screening,{requireOkxRiskCheck:true,blockOkxRugpull:true,athFilterPct:-15});
  assert.equal((await f.run()).block_code,'okx_unavailable');
  f.config.mockRisk={risk_checked:true,is_rugpull:true};
  assert.equal((await f.run()).block_code,'okx_rugpull');
  f.config.mockRisk={risk_checked:true,is_wash:false,is_rugpull:false};
  assert.equal((await f.run()).entryRisk.ratio,85);
  ratio=85.0001;assert.equal((await f.run()).block_code,'ath_exceeded');
  ratio=null;assert.equal((await f.run()).block_code,'ath_unavailable');
});

test('fresh mint cap crossing below the first-entry boundary prevents signing a previously eligible quote',async()=>{
  const created=Date.now()-7*3600000;
  let cap=225000;
  const f=ageFixture(async()=>{
    const receivedAt=new Date().toISOString();
    return {responseMint:mint,receivedAt,marketCap:cap,botDegenPct:45,evidence:normalizeMeteoraTokenAgeEvidence(
      {token_x:{address:mint,created_at:created}},{expectedBaseMint:mint,requestedAt:receivedAt,receivedAt})};
  });
  const {youngLowMarketCapGuard}=guardSettings({youngLowMarketCapGuard:{mode:'live'}});
  Object.assign(f.config.screening,{okxFilterEnabled:false,youngLowMarketCapGuard});
  const refresh=async prev=>{
    const {evidence,marketCapEvidence}=await f.resolve({poolAddress:'pool',baseMint:mint,meteoraTokenMint:mint});
    assert.equal(marketCapEvidence.botDegenPct,45);
    return recomputeFinalBaseMintAgePolicy({status:'wallet_calendar_allocation',canonical_amount_sol:10,available_limit_sol:10},
      {activeWallet:'wallet',baseMint:mint,confirmedExposureCount:0,exposureLedgerRevision:3,tokenAgeEvidence:evidence,
        authorizedAt:new Date().toISOString(),deployAmountSol:.3,marketCapEvidence,youngLowMarketCapGuard},prev).policy;
  };
  const first=await refresh();assert.equal(first.adjusted_amount_sol,5);
  cap=224999.99;assert.equal((await refresh(first)).block_code,'youngLowMarketCapGuard');
  cap=null;assert.equal((await refresh(first)).block_code,'young_entry_unavailable');
});

test('pre-sign fresh fee and organic score can invalidate an otherwise passing entry',async()=>{
  const detail={pool_address:'pool',token_x:{address:mint,organic_score:68,created_at:Date.now()-100*3600000},fee_pct:2,active_tvl:3000,volume:1000,fee_active_tvl_ratio:.49};
  const f=ageFixture(async()=>({responseMint:mint,bundlerPct:25,receivedAt:new Date().toISOString(),
    evidence:normalizeMeteoraTokenAgeEvidence(detail,{expectedBaseMint:mint,requestedAt:new Date().toISOString(),receivedAt:new Date().toISOString()})}),'gmgn',detail);
  Object.assign(f.config.screening,guardSettings({weakFeeOrganicGuard:{mode:'live'}}));
  const run=()=>f.resolve({poolAddress:'pool',baseMint:mint});
  assert.equal((await run()).block_code,'weakFeeOrganicGuard');
  detail.fee_active_tvl_ratio=.5;
  assert.equal((await run()).guardEvidence.guard_weak_organic_hit,false);
});

test('OKX off skips the pre-sign request while missing or excessive GMGN ATH still blocks',async()=>{
  let ratio=85;
  const f=ageFixture(async()=>({responseMint:mint,receivedAt:new Date().toISOString(),priceVsAthPct:ratio,
    evidence:normalizeMeteoraTokenAgeEvidence({token_x:{address:mint,created_at:now-24*3600000}},
      {expectedBaseMint:mint,requestedAt:new Date().toISOString(),receivedAt:new Date().toISOString()})}));
  Object.assign(f.config.screening,{okxFilterEnabled:false,requireOkxRiskCheck:true,blockOkxRugpull:true});
  f.config.gmgn={athFilterPct:-15};
  f.config.mockRisk={risk_checked:true,is_rugpull:true,is_wash:true};
  const pass=await f.run();
  assert.equal(pass.status,'accepted');assert.equal(pass.entryRisk.risk,null);
  ratio=90;assert.equal((await f.run()).block_code,'ath_exceeded');
  ratio=null;assert.equal((await f.run()).block_code,'ath_unavailable');
  assert.equal(f.config.riskReads??0,0);
});

test('a fresh Filter A hit with no valid candles defers funding but not an already-funded continuation',async()=>{
  const detail={pool_address:'pool',token_x:{address:mint,organic_score:71,created_at:Date.now()-100*3600000},
    fee_pct:1,active_tvl:20000,volume:1000,fee_active_tvl_ratio:.6};
  const f=ageFixture(async()=>({responseMint:mint,bundlerPct:25,receivedAt:new Date().toISOString(),
    evidence:normalizeMeteoraTokenAgeEvidence(detail,{expectedBaseMint:mint,requestedAt:new Date().toISOString(),receivedAt:new Date().toISOString()})}),'gmgn',detail);
  Object.assign(f.config.screening,guardSettings({entryRiskGuard:{mode:'live'}}));
  const run=checkEntry=>f.resolve({poolAddress:'pool',baseMint:mint,checkEntry});
  const first=await run(true);
  assert.equal(first.status,'blocked');assert.equal(first.block_code,'entry_price_unavailable');
  f.config.screening.timeframe='30m';
  assert.equal((await run(false)).status,'accepted');
  detail.fee_pct=1.1;
  assert.equal((await run(true)).status,'accepted');
});

test('live pre-sign uses fresh GMGN info and exact 30m volume, defers missing or stale data', async () => {
  const detail={pool_address:'pool',token_x:{address:mint,created_at:Date.now()-20*3600000},volume:300,fee_active_tvl_ratio:1};
  let volume5m=200, delay=0, requests=0;
  const f=ageFixture(async()=>({responseMint:mint,receivedAt:new Date(Date.now()-delay).toISOString(),marketCap:10000,volume5m,
    evidence:normalizeMeteoraTokenAgeEvidence(detail,{expectedBaseMint:mint,requestedAt:new Date().toISOString(),receivedAt:new Date().toISOString()})}),
    'gmgn',detail,async(path,{params})=>{
      assert.equal(path,'/v1/market/token_kline');assert.equal(params.address,mint);requests++;
      return {data:{list:Array.from({length:30},(_,i)=>({time:params.from+i*60000,volume:100,amount:100,low:1,high:1}))}};
    });
  Object.assign(f.config.screening,{volumeRatioLiveEnabled:true,volumeRatioPolicy:volumes.volumePolicy({
    tokenVolumeMcap5m:{mode:'live',minPct:2},poolTokenVolumeShare30m:{mode:'live',minPct:10}})});
  const volumeCache = new Map();
  const run=()=>f.resolve({poolAddress:'pool',baseMint:mint,volumeCache});
  assert.equal((await run()).status,'accepted');
  detail.volume=290;
  assert.equal((await run()).block_code,'volume_ratio_rejected');
  assert.equal(requests,volumeCache.size);
  volume5m=null;
  assert.equal((await run()).block_code,'volume_ratio_unavailable');
  volume5m=500;delay=61000;
  assert.equal((await run()).block_code,'volume_ratio_unavailable');
});

test('pre-sign policy refresh uses the same pool and 30m metrics; rechecks on a new observation', async () => {
  const detail = {pool_address: 'pool', token_x: {address:mint, created_at:Date.now()-200*3600000},
    active_tvl: 2000, volume: 800, fee_pct: 2, fee_active_tvl_ratio: 1.5};
  const f = ageFixture(async () => ({evidence:normalizeMeteoraTokenAgeEvidence(detail, {
    requestedAt:new Date().toISOString(),receivedAt:new Date().toISOString(),
  })}), 'gmgn', detail);
  Object.assign(f.config.screening, {matureTokenRiskGuardEnabled:true,highBaseFeeGuardEnabled:true,
    minFeeActiveTvlRatio:0.4,maxFeeActiveTvlRatio:8});
  const run = () => f.resolve({poolAddress:'pool',baseMint:mint});
  assert.equal((await run()).status, 'accepted');
  detail.volume = 1000;
  assert.equal((await run()).block_code, 'mature_token_risk');
  detail.volume = 999; detail.fee_pct = 5;
  assert.equal((await run()).block_code, 'high_base_fee');
  detail.fee_pct = 1; detail.pool_address = 'different';
  assert.equal((await run()).block_code, 'pool_entry_preflight_invalid');
  detail.pool_address = 'pool'; detail.fee_active_tvl_ratio = 8.001;
  assert.equal((await run()).block_code, 'pool_entry_preflight_invalid');
});

test("deploy-age ban/deadline/unavailable cannot authorize required GMGN via fresh Meteora", async () => {
  for (const code of ["deferred_rate_limit", "gmgn_admission_deadline", "gmgn_admission_queue_full"]) {
    const fixture = ageFixture(async () => { throw Object.assign(ban(), { code, gmgnRateLimited: code === "deferred_rate_limit" }); });
    const started = Date.now();
    await assert.rejects(fixture.run(), { code });
    const options = fixture.options();
    assert.equal(options.consumer, "deploy_age");
    assert.ok(options.deadlineAt - started <= 5100 && options.deadlineAt - started >= 4900);
    assert.ok(options.minRequestedAt >= started);
  }
  await assert.rejects(ageFixture(async () => ({ evidence: null })).run(), { code: "deferred_unavailable" });
  await assert.rejects(ageFixture(async () => { throw new Error("network"); }).run(), { code: "deferred_unavailable" });
  const fallback = await ageFixture(async () => { throw ban(); }, "meteora").run();
  assert.notEqual(fallback.status, "blocked", "existing valid Meteora-only age fallback remains usable");
});

test("typed GMGN defer releases actual deployment wrapper lease and entry busy guard", async () => {
  const start = dlmmSource.indexOf("export async function deployPosition(");
  const end = dlmmSource.indexOf("export function tokenAgeEvidenceFromPoolDetail", start);
  assert.ok(start >= 0);
  let released = 0;
  let calls = 0;
  let finishAge;
  const context = vm.createContext({
    deployPositionBusy: false,
    exposureStartupAdmission: { enabled: true }, reloadManagementConfig() {},
    getDeployBlackoutBlock: () => null,
    authorizeDailyCap: async () => ({}), toDailyCapBlockResult: () => null,
    getWalletAddress: () => "wallet",
    acquireWalletDeploymentLease: () => ({ release: () => released++ }),
    inspectOperatorAmountCapability: () => null, normalizeEntryProvenance: () => null,
    deployPositionUnlocked: async () => { calls++; await new Promise(resolve => { finishAge = resolve; }); throw ban(); },
    gmgnDeferredStatus, formatGmgnScreeningStatus,
  });
  vm.runInContext(dlmmSource.slice(start, end).replace("export ", ""), context);
  for (let i = 0; i < 2; i++) {
    const pending = context.deployPosition({ pool_address: "pool" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(context.deployPositionBusy, true);
    const protection = evaluateStopLossClosePreflight({
      args: { position_address: "independent-position", exit_action: "STOP_LOSS" },
      scan: { complete: true, observed_at: new Date().toISOString(), total_positions: 1,
        positions: [{ position: "independent-position", pnl_pct: -40, observed_at: new Date().toISOString() }] },
      stopLossPct: -30,
    });
    assert.equal(protection.pass, true, "independent valid SL remains admissible during queued GMGN age read");
    finishAge();
    const result = await pending;
    assert.equal(result.code, "deferred_rate_limit");
    assert.equal(result.blocked, true);
    assert.equal(context.deployPositionBusy, false);
  }
  assert.equal(calls, 2);
  assert.equal(released, 2);
});

function cycleFixture(candidateImpl) {
  const start = indexSource.indexOf("export async function runScreeningCycle");
  const end = indexSource.indexOf("\n}", start) + 2;
  const notifications = [];
  let entries = 0;
  const context = vm.createContext({
    console, Date, Math, Map, Set, Error, Promise, setTimeout, clearTimeout,
    _screeningBusy: false, _screeningLastTriggered: 0, _entryBusy: false, _managementBusy: false,
    config: { screening: { source: "gmgn" }, management: { deployAmountSol: 0.5, gasReserve: 0.1 },
      risk: { maxPositions: 4 }, strategy: {}, llm: { screeningModel: "mock", maxSteps: 1 } },
    process: { env: {} }, timers: {},
    checkScreeningBlackout: () => ({ block: false }), reloadManagementConfig() {},
    checkDailyCapEntry: async () => ({ block: false }),
    getExposureEntryAdmissionStatus: () => ({ enabled: true }),
    getWalletAddress: () => 'wallet', walletSnapshotTick() {},
    getMyPositions: async () => ({ wallet: 'wallet', positions: [], total_positions: 0 }),
    getWalletBalances: async () => ({ wallet: "wallet", sol: 4 }),
    reconcileExposureAdmission: async () => ({ success: true }),
    getLiveReservationSummary: () => ({}),
    applyLiveDeployReservations: (walletBalance, positionScan) => ({ walletBalance, positionScan }),
    resolveDeploySizing: () => ({ status: "equal_allocation", amount_sol: 1 }), sizingConfigFrom: () => ({}),
    getTopCandidates: candidateImpl,
    assertCandidateGenerationCurrent: () => {},
    buildOpportunityEntryProvenance: (_trigger, candidate, exact) => ({ pool: candidate.pool, mint: candidate.base.mint, exact }),
    insertDeploySizingReportDetails: text => text, enforceDeployReportOutcome: text => text, buildGmgnFunnelReport: () => "",
    deployResultState: (result, success) => success ? "deployed" : result?.blocked ? "attempt_blocked" : "failed",
    log() {}, appendDecision() {}, telegramEnabled: () => true,
    sendMessage: async message => { notifications.push(message); return { result: { message_id: notifications.length } }; },
    stripThink: text => text, VERSION: "synthetic", formatGmgnScreeningStatus, gmgnDeferredStatus,
    screeningReturn: report => report, validateOpportunityTrigger: () => true,
    buildOpportunityScreeningResult: (_trigger, overrides = {}) => ({ ...overrides, exact_candidate: overrides.exactCandidate || { result: "not_admitted" } }),
    checkSmartWalletsOnPool: async () => ({}), getTokenNarrative: async () => null,
    getTokenInfo: async () => null, recallForPool: () => null, getActiveBin: async () => ({}),
    stageFilterSnapshot() {}, buildFilterSnapshot: () => ({}), formatGmgnCandidateForPrompt: () => "mock",
    assertGmgnAvailable: async () => { throw ban(); },
    agentLoop: async (...args) => {
      const callbacks = args.at(-1);
      let result;
      try {
        await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: "pool" } });
        entries++;
        result = { success: true };
      } catch (error) { result = { success: false, error: error.message }; }
      await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: "pool" }, result, success: false });
      return { content: "must not claim normal completed screening" };
    },
  });
  vm.runInContext(indexSource.slice(start, end).replace("export ", ""), context);
  return { context, notifications, entries: () => entries };
}

test('screening checks funds only for a shortlist and waits for the pending flat capture',async()=>{
  let candidates=[];
  const {context}=cycleFixture(async()=>({candidates}));
  const events=[];
  let release;
  context.config.screening.fixedSlotAllocation={enabled:true};
  context.getWalletBalances=async()=>{events.push('balance');return {wallet:'wallet',sol:30}};
  context.resolveDeploySizing=()=>{events.push('size');return {status:'blocked',block_code:'max_positions_reached'}};
  await context.runScreeningCycle({silent:true});
  assert.deepEqual(events,[]);
  candidates=[{pool:'pool',name:'TEST',gmgn:true,base:{mint}}];
  context.walletSnapshotTick=()=>({status:'retry_pending'});
  assert.match(await context.runScreeningCycle({silent:true}),/waiting for a verified/);
  assert.deepEqual(events,[]);
  context.walletSnapshotTick=()=>new Promise(resolve=>{events.push('check');release=resolve});
  const pending=context.runScreeningCycle({silent:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(events,['check']);
  release({status:'captured'});await pending;
  assert.deepEqual(events,['check','balance','size']);
});

test("cron/manual cycles each send exactly one honest defer and release workflow guards", async () => {
  const fixture = cycleFixture(async () => { throw ban(); });
  for (const caller of ["screening_cron", "cli_screen", "manual"]) {
    const result = await fixture.context.runScreeningCycle({ caller });
    assert.equal(result.code, "deferred_rate_limit");
    assert.equal(result.retry_at, "2026-09-16T14:05:02.000Z");
    assert.equal(fixture.context._screeningBusy, false);
    assert.equal(fixture.context._entryBusy, false);
    assert.equal(fixture.context._managementBusy, false);
  }
  assert.equal(fixture.notifications.length, 3);
  for (const message of fixture.notifications) {
    assert.equal(message.match(/Screening ditunda/g).length, 1);
    assert.doesNotMatch(message, /secret|password|https|protection|aktif/);
  }
});

test("completion contract: old rank in a newly completed full scan admits exact candidate", async () => {
  let scans = 0;
  const fixture = cycleFixture(async () => {
    scans++;
    return { candidates: [{ pool: "pool", name: "TEST", gmgn: true, base: { mint }, volatility: 3 }],
      source: "gmgn", requested_at: new Date(Date.now() - 150000).toISOString(),
      received_at: new Date().toISOString(), completed_at: new Date().toISOString(), coverage: { status: "complete", stage_counts: { s1: 20, s2: 20 } } };
  });
  fixture.context.assertGmgnAvailable = async () => {};
  const result = await fixture.context.runScreeningCycle({ opportunityTrigger: { candidate_pool: "pool", candidate_base_mint: mint } });
  assert.equal(result.code, undefined);
  assert.equal(scans, 1, "old rank alone does not trigger a full rescan");
  assert.equal(fixture.entries(), 1);
  assert.equal(fixture.context._entryBusy, false);
});

test("ban appearing at entry stops the agent even if tool-context errors are message-only", async () => {
  const fixture = cycleFixture(async () => ({ candidates: [{ pool: "pool", name: "TEST", gmgn: true,
    base: { mint }, volatility: 3 }], source: "gmgn", requested_at: new Date().toISOString() }));
  const result = await fixture.context.runScreeningCycle();
  assert.equal(result.code, "deferred_rate_limit");
  assert.equal(fixture.entries(), 0);
  assert.equal(fixture.context._entryBusy, false);
  assert.equal(fixture.context._managementBusy, false);
  assert.equal(fixture.notifications.length, 1);
});

test("opportunity fallback stays outside entry; independent SL remains ungated", () => {
  const start = indexSource.indexOf("toolExecutionContext: async", indexSource.indexOf("export async function runScreeningCycle"));
  const block = indexSource.slice(start, indexSource.indexOf("onToolStart:", start));
  assert.doesNotMatch(block, /5_000/);
  assert.ok(block.indexOf("await getTopCandidates") < block.indexOf("_entryBusy = true"));
  assert.match(indexSource, /full_discovery_fallback/);
  assert.doesNotMatch(block, /catch\(\(\) => null\)/);
  const management = indexSource.slice(indexSource.indexOf("export async function runManagementCycle"), indexSource.indexOf("const OPPORTUNITY_RESULT_VALUES"));
  assert.doesNotMatch(management, /assertGmgnAvailable|await runScreeningCycle/);
  assert.match(indexSource, /if \(_pnlPollBusy \|\| shutdownStarted \|\| generation !== _cronGeneration\) return;/);
});

test("completion contract: expired exact generation gets one full unlocked refresh, original fallbacks survive", async () => {
  let scans = 0;
  let clock = Date.now();
  const candidate = { pool: "pool", name: "TEST", gmgn: true, base: { mint } };
  const fallback = { ...candidate, pool: "old-fallback" };
  const fixture = cycleFixture(async options => {
    scans++;
    assert.equal(fixture.context._entryBusy, false);
    assert.equal(fixture.context._managementBusy, false);
    if (scans === 2) {
      assert.equal(options.forceFresh, true);
      assert.equal(options.limit, 10);
      assert.equal(options.deadlineAt, undefined, "full refresh uses normal workflow budget, not 5 seconds");
      clock += 150000;
    }
    return { candidates: [candidate, scans === 1 ? fallback : { ...fallback, pool: "new-fallback" }],
      source: "gmgn", requested_at: new Date(clock - 150000).toISOString(), completed_at: new Date(clock).toISOString() };
  });
  fixture.context.Date = class extends Date { static now() { return clock; } };
  fixture.context.assertGmgnAvailable = async () => {};
  fixture.context.agentLoop = async (...args) => {
    assert.equal(fixture.context._entryBusy, false, "LLM deliberation is outside entry critical section");
    clock += 61000;
    const callbacks = args.at(-1);
    const exact = await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: "pool" } });
    assert.equal(exact.entryProvenance.exact, true);
    await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: "pool" }, result: { blocked: true }, success: false });
    clock += 120000;
    const next = await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: "old-fallback" } });
    assert.equal(next.entryProvenance.pool, "old-fallback");
    assert.equal(next.entryProvenance.exact, false);
    await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: "old-fallback" }, result: { blocked: true }, success: false });
    return { content: "Completed without deploy" };
  };
  const result = await fixture.context.runScreeningCycle({ opportunityTrigger: { candidate_pool: "pool", candidate_base_mint: mint } });
  assert.equal(result.code, undefined);
  assert.equal(scans, 2);
  assert.equal(fixture.context._entryBusy, false);
});

test("fresh deploy callback owns only its short entry guard and releases before next deliberation", async () => {
  const fixture = cycleFixture(async () => ({ candidates: [{ pool: "pool", name: "TEST", gmgn: true, base: { mint } }],
    source: "gmgn", requested_at: new Date().toISOString() }));
  fixture.context.assertGmgnAvailable = async () => { assert.equal(fixture.context._entryBusy, false); };
  fixture.context.insertDeploySizingReportDetails = text => text;
  fixture.context.buildGmgnFunnelReport = () => "";
  fixture.context.agentLoop = async (...args) => {
    const callbacks = args.at(-1);
    for (let i = 0; i < 2; i++) {
      assert.equal(fixture.context._entryBusy, false);
      await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: "pool" } });
      assert.equal(fixture.context._entryBusy, true);
      await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: "pool" },
        result: { blocked: true, block_code: "synthetic-block" }, success: false });
      assert.equal(fixture.context._entryBusy, false);
    }
    return { content: "No successful deploy" };
  };
  assert.equal(await fixture.context.runScreeningCycle({ silent: true }), "No successful deploy");
  assert.equal(fixture.context._entryBusy, false);
});

async function realWorkflow(t, count, delay = 2500, guardOverrides={}) {
  const data = candidateFixture(count, false, delay);
  const records = new Map(data.records.map(record => [record.mint, record]));
  const details = new Map(data.records.flatMap(record => record.details.map(detail => [detail.pool_address, detail])));
  const rootDir = fs.mkdtempSync("/tmp/v290-workflow-completion-");
  let elapsed = 0;
  const timers = new Map(), gates = [], calls = [];
  const now = () => EPOCH + elapsed;
  const advance = ms => {
    elapsed += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= now() && timers.delete(id)) timer.fn();
  };
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now()])); } static now() { return now(); } }
  const context = vm.createContext({ Date: Clock, URL, Response, Headers, AbortController, AbortSignal, TextDecoder, structuredClone,
    setTimeout: (fn, ms) => { const id = {}; timers.set(id, { at: now() + ms, fn }); return id; },
    clearTimeout: id => timers.delete(id), fetch: async input => {
      const url = new URL(input), mint = url.searchParams.get("address");
      calls.push({ path: url.pathname, at: now() });
      let payload;
      if (url.pathname.endsWith("/rank")) payload = { data: { rank: data.ranked } };
      else if (url.pathname.endsWith("/info")) payload = { data: records.get(mint).info };
      else if (url.pathname.endsWith("token_top_holders")) payload = { data: { list: records.get(mint).holders } };
      else if (url.pathname.endsWith("token_top_traders")) payload = { data: { list: records.get(mint).traders } };
      else if (url.hostname === "dlmm.datapi.meteora.ag") payload = { data: records.get(url.searchParams.get("query")).pools };
      else if (url.hostname === "pool-discovery-api.datapi.meteora.ag") payload = { data: [details.get(url.searchParams.get("filter_by").replace("pool_address=", ""))] };
      else if (url.hostname === "datapi.jup.ag") payload = [];
      else assert.fail("unexpected provider");
      return new Response(JSON.stringify(payload));
    } });
  const dependencies = {
    crypto: { createHash, randomUUID }, "node:url": { fileURLToPath }, dns: { setDefaultResultOrder() {} },
    "../pool-entry-policy.js": entryPolicy, "../entry-tightening.js": entryChecks,
    '../guard-evidence.js': {...guardEvidence,...guardOverrides},
    '../token-entry-risk.js': entryRisk,
    "../volume-shadow.js": volumes,
    "../organic-score.js": organicScore, "../indicator-evidence.js": indicatorEvidence,
    "../fallback-indicators.js": fallbackIndicators,
    "../config.js": { config: data.config }, "../logger.js": { log() {} },
    "../gmgn-admission.js": { parseGmgnCooldown, createGmgnAdmission: options => {
      const gate = createGmgnAdmission({ ...options, rootDir, pollMs: 1000,
        clock: { now, monotonic: () => elapsed, bootId: "completion-test", sleep: async ms => advance(ms) } });
      gates.push(gate); return gate;
    } },
    "../deploy-sizing.js": { normalizeGmgnTokenAgeEvidence() { return null; } },
    "../token-blacklist.js": { isBlacklisted: () => false }, "../dev-blocklist.js": { isDevBlocked: () => false, getBlockedDevs: () => ({}) },
    "../pool-memory.js": { load: () => ({}) }, "./dlmm.js": { getMyPositions: async () => ({ positions: [] }) },
    "./chart-indicators.js": { fetchChartIndicatorsForMint: async mint => records.get(mint).chart,
      confirmIndicatorPreset: async ({ mint }) => records.get(mint).confirmation },
    "./okx.js": { getAdvancedInfo: async () => null, getPriceInfo: async () => null, getClusterList: async () => [], getRiskFlags: async () => null },
  };
  const modules = new Map();
  const link = async id => {
    if (modules.has(id)) return modules.get(id);
    assert.ok(dependencies[id], id);
    const module = new vm.SyntheticModule(Object.keys(dependencies[id]), function () {
      for (const [key, value] of Object.entries(dependencies[id])) this.setExport(key, value);
    }, { context });
    modules.set(id, module); await module.link(link); await module.evaluate(); return module;
  };
  for (const name of ["gmgn", "screening"]) {
    const module = new vm.SourceTextModule(fs.readFileSync(`/work/tools/${name}.js`, "utf8"), {
      context, initializeImportMeta: meta => { meta.url = `file:///work/tools/${name}.js`; }, importModuleDynamically: link,
    });
    modules.set(`./${name}.js`, module); await module.link(link); await module.evaluate();
  }
  t.after(async () => { for (const gate of gates) await gate.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  return { context, gates, rootDir, elapsed: () => elapsed, api: modules.get("./screening.js").namespace, gmgn: modules.get("./gmgn.js").namespace, Clock, now, advance, calls, config: data.config, records };
}

test('non-5m GMGN rank never becomes 5m evidence or changes the rank interval', async t => {
  const h=await realWorkflow(t,2,0);
  h.config.screening.volumeRatioShadowEnabled=true;
  h.config.gmgn.interval='1h';
  for (const r of h.records.values()) r.info.price={price:0.5,volume_5m:'1234'};
  const result=await h.gmgn.discoverGmgnPools({limit:2});
  assert.equal(result.pools.length,2);
  assert.equal(result.pools[0].token_volume_5m_usd,1234);
  assert.equal(result.pools[0].token_volume_5m_source,'gmgn_info');
  assert.notEqual(result.pools[0].volume,1234);
  assert.equal(h.config.gmgn.interval,'1h');
  assert.equal(h.calls.some(c=>c.path.endsWith('token_kline')),false);
});

test('same-mint discovery selects preferred and eligible pools before the shortlist limit', async t => {
  const h = await realWorkflow(t, 4, 0);
  Object.assign(h.config.screening, {matureTokenRiskGuardEnabled: true, highBaseFeeGuardEnabled: true,
    feeActiveTvlPriorityEnabled: true, minFeeActiveTvlRatio: 0.4, maxFeeActiveTvlRatio: 8, volumeRatioShadowEnabled: true});
  h.config.gmgn.indicatorFilter = false;
  const [young, old, expensive, rejected] = [...h.records.values()];
  for (const record of h.records.values()) {
    for (const detail of record.details) detail.token_x.address = record.token.address;
    Object.assign(record.details[0], {fee_active_tvl_ratio: 7, active_tvl: 20000, volume: 9000});
    Object.assign(record.details[1], {fee_active_tvl_ratio: 1.99999, active_tvl: 20000, volume: 10000});
  }
  old.token.creation_timestamp = EPOCH / 1000 - 168 * 3600;
  for (const record of [expensive, rejected]) {
    record.details[1].volume = 9999.99;
    record.pools[1].pool_config.base_fee_pct = 5;
  }
  rejected.pools[0].pool_config.base_fee_pct = 5;
  const result = await h.api.getTopCandidates({limit: 4, forceFresh: true});
  assert.equal(result.candidates.length, 3);
  assert.equal(result.candidates[0].pool, young.pools[1].address);
  assert.equal(result.candidates[0].fee_active_tvl_ratio, 1.99999);
  assert.equal(result.candidates[0].token_volume_5m_usd, young.token.volume);
  assert.ok(Number.isFinite(Date.parse(result.candidates[0].pool_volume_observed_at)));
  assert.ok(Number.isFinite(Date.parse(result.candidates[0].token_volume_rank_at)));
  for (const record of [old, expensive]) assert.ok(result.candidates.some(c => c.pool === record.pools[0].address));
  assert.ok(result.all_filtered.some(r => r.stage === 6 && /Filter B/.test(r.reason)));
});

test('pool selection skips ineligible candles, tries another pool on defer and never re-admits the deferred pool',async t=>{
  const reads=[];
  const h=await realWorkflow(t,4,0,{checkGuards:(candidate,s,options)=>guardEvidence.checkGuards(candidate,s,{
    ...options,history:()=>null,now:EPOCH,readBars:async(pool,mint,now)=>{
      reads.push([pool,options.stage]);return {pool,mint,end:Math.floor(now/60000)*60000,status:'timeout'};
    }})});
  Object.assign(h.config.screening,guardSettings({entryRiskGuard:{mode:'live'},weakFeeOrganicGuard:{mode:'live'}}),
    {minFeeActiveTvlRatio:.4,matureTokenRiskGuardEnabled:true});
  h.config.gmgn.indicatorFilter=false;
  const [cheap,alternate,both,mature]=h.records.values();
  for (const record of h.records.values()) {
    record.info.stat.top_bundler_trader_percentage=.25;
    for (const d of record.details) Object.assign(d.token_x,{address:record.mint,organic_score:75});
  }
  cheap.details[0].fee_active_tvl_ratio=.03;
  cheap.details[1].fee_active_tvl_ratio=.49;cheap.details[1].token_x.organic_score=69;
  alternate.pools[0].pool_config.base_fee_pct=2;
  mature.token.creation_timestamp=EPOCH/1000-200*3600;
  mature.details[0].volume=20000;mature.details[1].volatility=20;
  const result=await h.api.getTopCandidates({limit:4,forceFresh:true});
  assert.deepEqual(Array.from(result.candidates,p=>p.pool),[alternate.pools[0].address]);
  assert.equal(reads.length,3);
  assert.deepEqual(reads.map(([pool])=>pool).sort(),[alternate.pools[1].address,both.pools[0].address,both.pools[1].address].sort());
  assert.ok(reads.every(([,stage])=>stage==='pool_selection'));
  assert.ok(result.all_filtered.some(r=>r.stage===5 && /defer/.test(r.reason)));
});

test("missing GMGN risk evidence cannot enter workflow candidate authority", { timeout: 120000 }, async t => {
  const h = await realWorkflow(t, 20, 0);
  const denied = h.records.keys().next().value;
  delete h.records.get(denied).info.stat.top_10_holder_rate;

  const discovery = await h.api.getTopCandidates({ limit: 20, forceFresh: true });
  assert.equal(discovery.candidates.some(candidate => candidate.base.mint === denied), false);
  assert.equal(discovery.stage_counts.s1, 20);
  assert.equal(discovery.stage_counts.s2, 19);
  const rejected = discovery.filtered_examples.find(entry => entry.name === h.records.get(denied).symbol);
  assert.equal(rejected?.stage, 2);
  assert.match(rejected?.reason || "", /top_10_holder_rate.*unavailable/);
});

test("cooldown epoch: direct ban and ordinary recovery reject old cache and actual entry authority", { timeout: 120000 }, async t => {
  const h = await realWorkflow(t, 20);
  const original = await h.api.getTopCandidates({ limit: 10, forceFresh: true });
  const originalFetch = h.context.fetch;
  h.context.fetch = async () => new Response('{}', { status: 429, headers: { 'Retry-After': '2' } });
  await assert.rejects(h.gmgn.gmgnFetch('/v1/market/rank', { consumer: 'manual' }), { code: 'deferred_rate_limit' });
  h.advance(4000); h.context.fetch = originalFetch;
  await h.gmgn.gmgnFetch('/v1/market/rank', { consumer: 'manual' });

  const stale = cycleFixture(async () => original);
  stale.context.Date = h.Clock;
  stale.context.config = { ...stale.context.config, screening: h.config.screening };
  stale.context.assertCandidateGenerationCurrent = h.api.assertCandidateGenerationCurrent;
  stale.context.assertGmgnAvailable = h.gmgn.assertGmgnAvailable;
  stale.context.agentLoop = async (...args) => {
    await args.at(-1).toolExecutionContext({ name: 'deploy_position', args: { pool_address: original.candidates[0].pool } });
    assert.fail('pre-ban candidate admitted after unrelated recovery');
  };
  const rejected = await stale.context.runScreeningCycle({ opportunityTrigger: {
    candidate_pool: original.candidates[0].pool, candidate_base_mint: original.candidates[0].base.mint,
  } });
  assert.equal(rejected.code, 'deferred_superseded');
  assert.equal(stale.context._entryBusy, false);

  const gmgnCalls = () => h.calls.filter(call => ['/v1/market/rank', '/v1/token/info', '/v1/market/token_top_holders', '/v1/market/token_top_traders'].includes(call.path)).length;
  const before = gmgnCalls();
  const fresh = await h.api.getTopCandidates({ limit: 10 });
  assert.notEqual(fresh.coverage.generation, original.coverage.generation);
  assert.equal(gmgnCalls() - before, 61);
  assert.ok(fresh.cooldown_epoch > original.cooldown_epoch);
  assert.throws(() => { fresh.cooldown_epoch = original.cooldown_epoch; }, TypeError);
  h.api.assertCandidateGenerationCurrent(fresh, await h.gmgn.assertGmgnAvailable());
  const valid = cycleFixture(async () => fresh);
  valid.context.Date = h.Clock;
  valid.context.config = { ...valid.context.config, screening: h.config.screening };
  valid.context.assertCandidateGenerationCurrent = h.api.assertCandidateGenerationCurrent;
  valid.context.assertGmgnAvailable = h.gmgn.assertGmgnAvailable;
  let admitted = false;
  valid.context.agentLoop = async (...args) => {
    await args.at(-1).toolExecutionContext({ name: 'deploy_position', args: { pool_address: fresh.candidates[0].pool } });
    admitted = true;
    return { content: 'No transaction' };
  };
  await valid.context.runScreeningCycle({ opportunityTrigger: {
    candidate_pool: fresh.candidates[0].pool, candidate_base_mint: fresh.candidates[0].base.mint,
  } });
  assert.equal(admitted, true);

  const raced = cycleFixture(async () => fresh);
  raced.context.Date = h.Clock;
  raced.context.config = { ...raced.context.config, screening: h.config.screening };
  raced.context.assertCandidateGenerationCurrent = h.api.assertCandidateGenerationCurrent;
  raced.context.assertGmgnAvailable = async () => {
    h.context.fetch = async () => new Response('{}', { status: 429, headers: { 'Retry-After': '2' } });
    await assert.rejects(h.gmgn.fetchFreshGmgnTokenAgeEvidence(fresh.candidates[0].base.mint), { code: 'deferred_rate_limit' });
    h.advance(4000); h.context.fetch = originalFetch;
    await h.gmgn.gmgnFetch('/v1/market/rank');
    return h.gmgn.assertGmgnAvailable();
  };
  raced.context.agentLoop = async (...args) => {
    await args.at(-1).toolExecutionContext({ name: 'deploy_position', args: { pool_address: fresh.candidates[0].pool } });
    assert.fail('ban during final availability admitted stale generation');
  };
  assert.equal((await raced.context.runScreeningCycle()).code, 'deferred_superseded');
  assert.equal(raced.context._entryBusy, false);
});

test('cooldown epoch: another process token-age ban/recovery survives restart and invalidates warm info and candidates', { timeout: 120000 }, async t => {
  const h = await realWorkflow(t, 20, 0);
  const old = await h.api.getTopCandidates({ limit: 10 });
  const runChild = async mode => {
    const child = fork(new URL('./v290-epoch-worker.js', import.meta.url), [h.rootDir, String(h.now()), String(h.elapsed()), mode],
      { env: {}, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const message = once(child, 'message');
    const exit = once(child, 'exit');
    const [result] = await message;
    const [code] = await exit;
    assert.equal(code, 0); assert.equal(result.error, undefined);
    h.advance(result.now - h.now());
    return result;
  };
  const recovered = await runChild('ban');
  assert.ok(recovered.epoch > old.cooldown_epoch);
  assert.equal((await runChild('status')).epoch, recovered.epoch);
  assert.throws(() => h.api.assertCandidateGenerationCurrent(old, recovered.status), { code: 'deferred_superseded' });
  const before = h.calls.filter(call => call.path === '/v1/token/info').length;
  const fresh = await h.api.getTopCandidates({ limit: 10 });
  assert.equal(fresh.cooldown_epoch, recovered.epoch);
  assert.notEqual(fresh.coverage.generation, old.coverage.generation);
  assert.equal(h.calls.filter(call => call.path === '/v1/token/info').length - before, 20, 'other-process ban must invalidate still-warm info evidence too');
});

for (const point of ['info', 'pool', 'post']) test(`cooldown epoch: ban/recovery during ${point} rejects mixed-generation results`, { timeout: 120000 }, async t => {
  const h = await realWorkflow(t, 20, 0);
  const originalFetch = h.context.fetch;
  let injected = false;
  const banRecover = async () => {
    await h.gates[0].defer({ retry_at: h.now() + 1000, source: 'retry_after' }); h.advance(1000);
    await (await h.gates[0].acquire({ weight: 1, minDelayMs: 0 })).release({ type: 'success' });
  };
  h.context.fetch = async input => {
    const url = new URL(input);
    if (!injected && ((point === 'info' && url.pathname === '/v1/token/info') ||
      (point === 'pool' && url.hostname === 'pool-discovery-api.datapi.meteora.ag') ||
      (point === 'post' && url.hostname === 'datapi.jup.ag'))) {
      injected = true;
      if (point === 'info') {
        // A separate path records the ban while this admitted response is in flight.
        await h.gates[0].defer({ retry_at: h.now() + 1000, source: 'retry_after' }); h.advance(1000);
      } else await banRecover();
    }
    return originalFetch(input);
  };
  await assert.rejects(h.api.getTopCandidates({ limit: 10 }), error => ['deferred_superseded', 'gmgn_admission_superseded'].includes(error.code));
  assert.equal(injected, true);
  h.context.fetch = originalFetch;
  const fresh = await h.api.getTopCandidates({ limit: 10, forceFresh: true });
  assert.equal(fresh.cooldown_epoch, (await h.gmgn.assertGmgnAvailable()).cooldown_epoch);
});

for (const count of [20, 40, 60]) test(`completion contract: real ${count} cohort admits after compliant full scan, not rank-age rejection`, { timeout: 120000 }, async t => {
  const h = await realWorkflow(t, count);
  let discovery;
  const trigger = {};
  const fixture = cycleFixture(async options => {
    assert.equal(fixture.context._entryBusy, false);
    assert.equal(fixture.context._managementBusy, false);
    discovery = await h.api.getTopCandidates(options);
    trigger.candidate_pool = discovery.candidates[1].pool;
    trigger.candidate_base_mint = discovery.candidates[1].base.mint;
    return discovery;
  });
  fixture.context.Date = h.Clock;
  fixture.context.assertCandidateGenerationCurrent = h.api.assertCandidateGenerationCurrent;
  fixture.context.assertGmgnAvailable = h.gmgn.assertGmgnAvailable;
  let admitted = false;
  fixture.context.agentLoop = async (...args) => {
    assert.equal(discovery.stage_counts.s1, count);
    assert.equal(discovery.stage_counts.s3, count);
    assert.ok(h.now() - Date.parse(discovery.requested_at) > 60000);
    assert.equal(discovery.completed_at, new h.Clock().toISOString());
    const actual = discovery.candidates.find(candidate => candidate.pool === trigger.candidate_pool);
    assert.ok(actual, "exact candidate must survive the actual final shortlist");
    const ordered = [actual, ...discovery.candidates.filter(candidate => candidate !== actual)];
    const prompt = args[0];
    for (let i = 1; i < ordered.length; i++) assert.ok(prompt.indexOf(`POOL: ${ordered[i - 1].name}`) < prompt.indexOf(`POOL: ${ordered[i].name}`));
    const callbacks = args.at(-1);
    const result = await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: actual.pool } });
    assert.equal(result.entryProvenance.exact, true);
    admitted = true;
    await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: actual.pool }, result: { blocked: true }, success: false });
    return { content: "Synthetic admission verified, no transaction" };
  };
  const result = await fixture.context.runScreeningCycle({ opportunityTrigger: trigger });
  assert.equal(result.code, undefined);
  assert.equal(admitted, true);
  assert.equal(h.calls.filter(call => ["/v1/market/rank", "/v1/token/info", "/v1/market/token_top_holders", "/v1/market/token_top_traders"].includes(call.path)).length, 1 + 3 * count);
  assert.equal(fixture.context._entryBusy, false);
});

test("completion contract: expired refreshed generation rejects without a second refresh", async () => {
  let clock = Date.now(), scans = 0;
  const fixture = cycleFixture(async () => {
    scans++;
    assert.equal(fixture.context._entryBusy, false);
    return { candidates: [{ pool: "pool", name: "TEST", gmgn: true, base: { mint } }],
      completed_at: new Date(clock).toISOString() };
  });
  fixture.context.Date = class extends Date { static now() { return clock; } };
  fixture.context.assertGmgnAvailable = async () => {};
  fixture.context.agentLoop = async (...args) => {
    const callbacks = args.at(-1);
    clock += 61000;
    await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: "pool" } });
    await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: "pool" }, result: { blocked: true }, success: false });
    clock += 61000;
    await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: "pool" } });
    assert.fail("expired refreshed generation admitted");
  };
  const result = await fixture.context.runScreeningCycle({ opportunityTrigger: { candidate_pool: "pool", candidate_base_mint: mint } });
  assert.equal(result.code, "deferred_generation_expired");
  assert.equal(scans, 2);
  assert.equal(fixture.context._entryBusy, false);
});

for (const mode of ["absent", "wrong_mint", "deadline", "ban"]) test(`completion contract: refreshed exact ${mode} never authorizes entry`, async () => {
  let scans = 0, clock = Date.now();
  const candidate = { pool: "pool", name: "TEST", gmgn: true, base: { mint } };
  const fallback = { ...candidate, pool: "fallback" };
  const fixture = cycleFixture(async () => {
    scans++;
    assert.equal(fixture.context._entryBusy, false);
    if (scans === 2 && mode === "deadline") throw Object.assign(new Error("deadline"), { code: "deferred_deadline" });
    if (scans === 2 && mode === "ban") throw ban();
    return { candidates: scans === 1 ? [candidate, fallback] : mode === "absent" ? [fallback] : [{ ...candidate, base: { mint: "wrong" } }],
      completed_at: new Date(clock).toISOString() };
  });
  fixture.context.Date = class extends Date { static now() { return clock; } };
  fixture.context.assertGmgnAvailable = async () => {};
  fixture.context.agentLoop = async (...args) => {
    const callbacks = args.at(-1);
    clock += 61000;
    const context = await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: "pool" } });
    assert.deepEqual(Object.keys(context.entryProvenance), []);
    assert.equal(fixture.context._entryBusy, false);
    await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: "pool" }, result: { blocked: true }, success: false });
    const next = await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: "fallback" } });
    assert.equal(next.entryProvenance.pool, "fallback");
    await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: "fallback" }, result: { blocked: true }, success: false });
    return { content: "No deployment in test" };
  };
  const result = await fixture.context.runScreeningCycle({ opportunityTrigger: { candidate_pool: "pool", candidate_base_mint: mint } });
  assert.equal(scans, 2);
  if (["deadline", "ban"].includes(mode)) assert.equal(result.code, mode === "ban" ? "deferred_rate_limit" : "deferred_deadline");
  else {
    assert.equal(result.exact_candidate.result, "unavailable");
    assert.equal(result.exact_candidate.block_code, mode === "absent" ? "stale_candidate_evidence" : "base_mint_identity_mismatch");
  }
  assert.equal(fixture.context._entryBusy, false);
});

test("completion contract: actual refresh preserves parent fallback and final invalidation blocks admission", { timeout: 120000 }, async t => {
  const h = await realWorkflow(t, 20);
  let scans = 0, original, refreshed;
  const trigger = {};
  const fixture = cycleFixture(async options => {
    scans++;
    assert.equal(fixture.context._entryBusy, false);
    assert.equal(fixture.context._managementBusy, false);
    const result = await h.api.getTopCandidates(options);
    if (!original) {
      original = result;
      trigger.candidate_pool = result.candidates[1].pool;
      trigger.candidate_base_mint = result.candidates[1].base.mint;
    } else refreshed = result;
    return result;
  });
  fixture.context.Date = h.Clock;
  fixture.context.assertCandidateGenerationCurrent = h.api.assertCandidateGenerationCurrent;
  fixture.context.assertGmgnAvailable = h.gmgn.assertGmgnAvailable;
  fixture.context.agentLoop = async (...args) => {
    const callbacks = args.at(-1), originalCompletion = original.completed_at;
    h.advance(61000);
    const context = await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: trigger.candidate_pool } });
    assert.equal(context.entryProvenance.exact, true);
    assert.equal(original.completed_at, originalCompletion);
    assert.ok(Date.parse(refreshed.completed_at) > Date.parse(original.completed_at));
    assert.ok(h.now() - Date.parse(refreshed.requested_at) > 60000);
    await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: trigger.candidate_pool }, result: { blocked: true }, success: false });
    h.advance(120000);
    const fallback = original.candidates[0];
    const fallbackContext = await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: fallback.pool } });
    assert.equal(fallbackContext.entryProvenance.pool, fallback.pool);
    await callbacks.onToolFinish({ name: "deploy_position", args: { pool_address: fallback.pool }, result: { blocked: true }, success: false });
    fixture.context.assertGmgnAvailable = async () => { await h.gmgn.assertGmgnAvailable(); h.api.invalidateDiscoveryCache(); };
    await callbacks.toolExecutionContext({ name: "deploy_position", args: { pool_address: fallback.pool } });
    assert.fail("generation invalidated during final await admitted");
  };
  const result = await fixture.context.runScreeningCycle({ opportunityTrigger: trigger });
  assert.equal(result.code, "deferred_superseded");
  assert.equal(scans, 2);
  assert.equal(fixture.context._entryBusy, false);
});

test("manual CLI candidates and screen preserve typed defer rather than claiming done", async () => {
  const source = fs.readFileSync(new URL("../cli.js", import.meta.url), "utf8");
  const outputs = [];
  const context = vm.createContext({
    flags: { limit: "60" }, gmgnDeferredStatus, formatGmgnScreeningStatus,
    getTopCandidates: async options => {
      assert.equal(options.consumer, "manual");
      assert.equal(options.limit, 60);
      throw ban();
    },
    out: value => outputs.push(value),
  });
  const start = source.indexOf('    const limit = parseInt(flags.limit || "5");');
  const end = source.indexOf("    const pools = raw.candidates", start);
  assert.ok(start >= 0 && end > start);
  await vm.runInContext(`(async () => { switch (1) { case 1: { ${source.slice(start, end)} } } })()`, context);
  assert.equal(outputs[0].code, "deferred_rate_limit");
  assert.equal(outputs[0].retry_at, "2026-09-16T14:05:02.000Z");
  assert.equal(outputs[0].done, undefined);
  assert.match(outputs[0].report, /21:05:02 WIB/);
  const outputLine = source.slice(source.indexOf('case "screen":'), source.indexOf('case "manage":'));
  assert.match(outputLine, /out\(report\?\.status === "deferred" \? report :/);
});
