import assert from "node:assert/strict";
import { walletWriter } from '../wallet-write.js';
import { classifyRpcReadError, isRateLimitQuotaError } from '../tools/rpc.js';
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { resolveDeploySizing, sizingConfigFrom } from "../deploy-sizing.js";

const source = readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
function extract(name, text = source) {
  const match = new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m").exec(text);
  assert.ok(match, name);
  const end = /^}$/m.exec(text.slice(match.index));
  return text.slice(match.index, match.index + end.index + 1).replace(/^export /, "");
}

test("omissions immediately block entry without waiting for unrelated protection", async () => {
  const tracked = { position: "missing", owner_wallet: "wallet", pool: "pool", deployed_at: "2026-09-01T00:00:00Z", closed: false };
  let accounting = 0;
  let finish;
  const waiting = new Promise(resolve => { finish = resolve; });
  const context = vm.createContext({
    walletWriter, POSITIONS_CACHE_TTL: 300_000, _positionSyncInflight: new Map(), _positionDiscovery: new Map(), _positionProtection: new Map(),
    getTrackedPositions: () => [tracked], getTrackedPosition: () => tracked,
    getWalletAddress: () => "wallet", log: () => {},
    verifyTrackedPosition: () => waiting,
    listPerformancePending: () => [], hasValidPerformanceForPosition: () => false,
    beginPerformancePending: () => { accounting++; return { success: true }; },
    syncOpenPositions: async (ids, options) => {
      const evidence = await options.verifyMissing?.("missing", tracked);
      if (evidence?.verified && evidence.closed) await options.prepareCloseAccounting("missing", tracked);
      return { closed: 0, incomplete: true };
    },
  });
  vm.runInContext(["isDefinitivePositionScan", "trackedPositionIdentity", "syncDefinitivePositionScan"].map(name => extract(name)).join("\n"), context);
  const position = { position: "unrelated", scan_complete: true, pnl_pct: -10 };
  const scan = { wallet: "wallet", positions: [position], total_positions: 1, source: "portfolio", complete: true,
    partial: false, scan_complete: true, source_observed_at: new Date().toISOString() };
  await Promise.race([context.syncDefinitivePositionScan(scan), new Promise((_, reject) => setTimeout(() => reject(Error("protection blocked")), 100))]);
  assert.equal(scan.complete, false);
  assert.equal(scan.scan_complete, false);
  assert.equal(position.scan_complete, true, "unrelated protection observations remain usable");
  assert.equal(accounting, 0);
  finish({ verified: false, reason: "timeout" });
  await context._positionSyncInflight.get("wallet");
});

const address = n => new PublicKey(Buffer.alloc(32, n)).toString();
const wallet = address(1), pool = address(2), id = address(3), program = address(4);
const seed = (extra = {}) => ({ position: id, pool, owner_wallet: wallet, closed: false,
  deployed_at: new Date(Date.now() - 3_600_000).toISOString(), lifecycle_generation: 1, exposure_attempt_id: "deployment",
  amount_sol: 1, initial_value_usd: 100, peak_pnl_pct: 4, trailing_active: true,
  bin_range: { min: -10, max: 20 }, notes: [], ...extra });
function account() {
  const data = Buffer.alloc(8120);
  Buffer.from([117, 176, 212, 199, 245, 180, 133, 182]).copy(data);
  new PublicKey(pool).toBuffer().copy(data, 8);
  new PublicKey(wallet).toBuffer().copy(data, 40);
  data.writeInt32LE(-10, 7912); data.writeInt32LE(20, 7916);
  return { data, owner: new PublicKey(program), executable: false, lamports: 1 };
}
function exactHarness(extra = {}) {
  let current = seed(extra.tracked);
  let reads = 0;
  const connection = { getSlot: async commitment => { assert.equal(commitment, "finalized"); return 100; },
    getAccountInfoAndContext: async (key, options) => {
      reads++; assert.equal(key.toString(), id);
      assert.deepEqual(JSON.parse(JSON.stringify(options)), { commitment: "finalized", minContextSlot: 100 });
      return { context: { slot: 101 }, value: account() };
    }, getBlockTime: async () => Math.floor(Date.now() / 1000), ...extra.connection };
  const context = vm.createContext({ Buffer, PublicKey, setTimeout, clearTimeout, _exactPositionInflight: new Map(),
    classifyRpcReadError, isRateLimitQuotaError, log: () => {}, RECOVERY_RPC_TIMEOUT_MS: 100, getDlmmProgramId: () => new PublicKey(program), getConnection: () => connection,
    getTrackedPosition: () => current });
  vm.runInContext(["boundedRecoveryRead", "trackedPositionIdentity", "verifyTrackedPosition"].map(name => extract(name)).join("\n"), context);
  return { run: (options = {}) => context.verifyTrackedPosition(id, structuredClone(current), { connection, timeoutMs: 100, ...options }),
    replace: changes => { current = { ...current, ...changes }; }, reads: () => reads, context };
}

test("exact verification coalesces and binds finalized context, owner, pool and lifecycle", async () => {
  const h = exactHarness();
  const first = h.run(), second = h.run();
  assert.equal(first, second);
  const evidence = await first;
  assert.equal(evidence.verified, true); assert.equal(evidence.closed, false);
  assert.equal(evidence.context_slot, 101); assert.equal(evidence.owner_wallet, wallet);
  assert.equal(h.reads(), 1);
  const absent = exactHarness({ connection: { getAccountInfoAndContext: async () => ({ context: { slot: 101 }, value: null }) } });
  assert.equal((await absent.run()).closed, true);
});

test("missing/stale contexts, wrong program/wallet/pool, malformed accounts never verify", async () => {
  const wrongWallet = account(); new PublicKey(address(9)).toBuffer().copy(wrongWallet.data, 40);
  const wrongPool = account(); new PublicKey(address(9)).toBuffer().copy(wrongPool.data, 8);
  const wrongType = account(); wrongType.data[0] = 0;
  for (const response of [{ value: null }, { context: { slot: 99 }, value: null }, { context: { slot: 101 } },
    ...[wrongWallet, wrongPool, wrongType, { ...account(), executable: true }, { ...account(), owner: new PublicKey(address(9)) },
      { ...account(), data: Buffer.alloc(72) }].map(value => ({ context: { slot: 101 }, value }))]) {
    assert.equal((await exactHarness({ connection: { getAccountInfoAndContext: async () => response } }).run()).verified, false);
  }
  assert.equal((await exactHarness({ connection: { getBlockTime: async () => 1 } }).run()).verified, false);
  assert.equal((await exactHarness({ tracked: { owner_wallet: "other" } }).run({ walletAddress: wallet })).verified, false);
  assert.equal((await exactHarness({ tracked: { closed: true, bin_range: { min: 0, max: 1 } } }).run()).verified, false);
});

test('transient block-time failures retry only the same finalized slot; rate limit is reported without retry',async()=>{
  const slots=[];
  const h=exactHarness({connection:{getBlockTime:async slot=>{
    slots.push(slot);if(slots.length===1)throw Error('fetch failed');return Math.floor(Date.now()/1000);
  }}});
  assert.equal((await h.run({timeoutMs:1000})).verified,true);
  assert.deepEqual(slots,[101,101]);assert.equal(h.reads(),1);
  const quota=await exactHarness({connection:{getSlot:async()=>{throw Error('429');}}}).run();
  assert.equal(quota.attempts,1);assert.equal(quota.stage,'getSlot');assert.equal(quota.code,'MAX_USAGE_REACHED');
});

test("timeouts are bounded and do not accumulate unbounded replacement RPCs", async () => {
  let reads = 0;
  const h = exactHarness({ connection: { getSlot: () => { reads++; return new Promise(() => {}); } } });
  const result = await h.run({ timeoutMs: 10 });
  assert.equal(result.verified, false);
  await h.run({ timeoutMs: 10 });
  assert.equal(reads, 1);
  let release;
  const raced = exactHarness({ connection: { getBlockTime: () => new Promise(resolve => { release = resolve; }) } });
  const pending = raced.run();
  await new Promise(resolve => setTimeout(resolve, 0));
  raced.replace({ lifecycle_generation: 2 });
  release(Math.floor(Date.now() / 1000));
  assert.equal((await pending).verified, false);
});

const stateSource = readFileSync(new URL("../state.js", import.meta.url), "utf8");
function syncHarness(extra = {}) {
  let stored = { positions: { [id]: seed(extra.tracked) } };
  let markers = 0;
  let verifications = 0;
  const context = vm.createContext({ walletWriter, setTimeout, clearTimeout, POSITIONS_CACHE_TTL: 300_000, SYNC_GRACE_MS: 300_000,
    STOP_LOSS_CONFIRMATION_DEFAULTS: {}, _positionSyncInflight: new Map(), _positionDiscovery: new Map(), _positionProtection: new Map(),
    load: () => structuredClone(stored), save: value => { stored = structuredClone(value); }, log: () => {},
    getTrackedPositions: () => Object.values(structuredClone(stored.positions)), getTrackedPosition: key => structuredClone(stored.positions[key] ?? null),
    beginPerformancePending: () => { markers++; return extra.accounting ?? { success: true, created: true, marker: { close_attempt_id: "a" } }; },
    positionRecoveryAccountingConflict: () => extra.conflict ?? false,
    refreshOmittedPositionProtection: async () => {},
    verifyTrackedPosition: (...args) => { verifications++; return extra.verify ? extra.verify(...args) : Promise.resolve({ verified: true, closed: !extra.present }); },
  });
  vm.runInContext(["syncOpenPositions", "resetStopLossConfirmation", "clearPendingPeak", "clearPendingTrailing"].map(name => extract(name, stateSource)).join("\n"), context);
  vm.runInContext(["isDefinitivePositionScan", "trackedPositionIdentity", "syncDefinitivePositionScan", "selectPositionProtectionScan", "isCurrentProtectionObservation"].map(name => extract(name)).join("\n"), context);
  const scan = positions => ({ wallet, positions, total_positions: positions.length, complete: true, partial: false,
    scan_complete: true, source: "portfolio", scan_id: "scan", source_observed_at: new Date().toISOString() });
  return { context, scan, stored: () => structuredClone(stored), markers: () => markers, verifications: () => verifications,
    replace: changes => { Object.assign(stored.positions[id], changes); },
    run: async positions => { const result = scan(positions); await context.syncDefinitivePositionScan(result); return result; },
    settle: () => context._positionSyncInflight.get(wallet) };
}

test("empty and nonempty omissions close only after verified absence and durable accounting", async () => {
  for (const positions of [[], [{ position: "other", pool: "other" }]]) {
    const h = syncHarness();
    const result = await h.run(positions);
    assert.equal(result.complete, false);
    await h.settle();
    assert.equal(h.stored().positions[id].closed, true);
    assert.equal(h.markers(), 1);
  }
  for (const options of [{ verify: async () => ({ verified: false }) }, { present: true }, { accounting: { success: false } }]) {
    const h = syncHarness(options);
    await h.run([]); await h.settle();
    assert.equal(h.stored().positions[id].closed, false);
  }
});

test("grace and foreign owner do not trigger exact reads or free a missing wallet position", async () => {
  for (const tracked of [{ deployed_at: new Date().toISOString() }, { owner_wallet: null }, { owner_wallet: "foreign" }]) {
    const h = syncHarness({ tracked });
    const result = await h.run([]); await h.settle();
    assert.equal(h.verifications(), 0); assert.equal(h.markers(), 0);
    assert.equal(h.stored().positions[id].closed, false);
    if (tracked.owner_wallet !== "foreign") assert.equal(result.complete, false);
  }
});

test("rediscovery restores only verified auto-closure without settlement, pending intent or identity loss", async () => {
  for (const conflict of [false, true]) {
    const h = syncHarness({ present: true, conflict, tracked: { closed: true, close_reason: "state_sync_verified_absence",
      pending_trailing_confirm_count: 2, confirmed_trailing_exit_reason: "unsafe" } });
    const before = h.stored().positions[id];
    await h.run([{ position: id, pool, scan_complete: true }]); await h.settle();
    const after = h.stored().positions[id];
    assert.equal(after.closed, conflict);
    assert.equal(h.markers(), 0);
    for (const key of ["deployed_at", "owner_wallet", "pool", "amount_sol", "initial_value_usd", "peak_pnl_pct", "lifecycle_generation"]) assert.equal(after[key], before[key]);
    if (!conflict) assert.equal(after.confirmed_trailing_exit_reason, null);
  }
  for (const tracked of [{ closed: true, close_reason: "manual" },
    { closed: true, close_reason: "state_sync_verified_absence", close_intent_active: true }]) {
    const h = syncHarness({ present: true, tracked });
    await h.run([{ position: id, pool }]); await h.settle();
    assert.equal(h.stored().positions[id].closed, true);
  }
});

test("a newer discovery contradicting pending absence cannot auto-close", async () => {
  let resolve;
  const h = syncHarness({ verify: () => new Promise(done => { resolve = done; }) });
  await h.run([]);
  await h.run([{ position: id, pool }]);
  resolve({ verified: true, closed: true }); await h.settle();
  assert.equal(h.stored().positions[id].closed, false); assert.equal(h.markers(), 0);
});

test("final sync commit rejects discovery arriving after accounting preparation", async () => {
  const h = syncHarness();
  const begin = h.context.beginPerformancePending;
  h.context.beginPerformancePending = () => {
    const result = begin();
    queueMicrotask(() => h.context.syncDefinitivePositionScan(h.scan([{ position: id, pool }])));
    return result;
  };
  await h.run([]); await h.settle();
  assert.equal(h.stored().positions[id].closed, false);
  assert.equal(h.markers(), 1, "do not erase the unresolved marker to hide the race");
});

test("rediscovery commit rejects an absence arriving after present verification", async () => {
  const h = syncHarness({ present: true, tracked: { closed: true, close_reason: "state_sync_verified_absence" } });
  let injected = false;
  h.context.positionRecoveryAccountingConflict = () => {
    if (!injected) {
      injected = true;
      queueMicrotask(() => h.context.syncDefinitivePositionScan(h.scan([])));
    }
    return false;
  };
  await h.run([{ position: id, pool, scan_complete: true }]); await h.settle();
  assert.equal(h.stored().positions[id].closed, true);
  assert.equal(h.markers(), 0);
});

test("protection identity is immutable and cannot follow a replacement lifecycle", async () => {
  for (const changes of [{ lifecycle_generation: 2 }, { deployed_at: new Date().toISOString() },
    { exposure_attempt_id: "replacement" }, { owner_wallet: "other" }, { bin_range: { min: 0, max: 1 } }]) {
    const h = syncHarness({ present: true });
    const position = { position: id, pool, scan_complete: true, source_observed_at: new Date().toISOString() };
    h.context._positionProtection.set(id, { identity: h.context.trackedPositionIdentity(h.stored().positions[id]), observation: position });
    const scan = await h.run([]);
    assert.equal(h.context.selectPositionProtectionScan(scan, id)?.positions.length, 1);
    h.replace(changes);
    assert.equal(h.context.selectPositionProtectionScan(scan, id), null);
    assert.throws(() => { scan.positions[0].protection_lifecycle_identity = "replacement"; }, TypeError);
    await h.settle();
  }
});

test("protection view permits fresh listed targets, not entry, missing targets or lifecycle conflicts", async () => {
  const h = syncHarness({ present: true });
  const position = { position: id, pool, source_observed_at: new Date().toISOString(), scan_complete: true };
  h.context._positionProtection.set(id, { identity: h.context.trackedPositionIdentity(h.stored().positions[id]), observation: position });
  const result = await h.run([]);
  const view = h.context.selectPositionProtectionScan(result, id);
  assert.equal(view.protection_only, true);
  assert.equal(h.context.isDefinitivePositionScan(view), false);
  assert.equal(h.context.selectPositionProtectionScan(result, "other"), null);
  result.positions[0].source_observed_at = "2000-01-01T00:00:00Z";
  assert.equal(h.context.selectPositionProtectionScan(result, id), null);
  await h.settle();
});

test("full discovery routes return before exact verification and preserve honest entry gating", async () => {
  for (const route of ["portfolio", "relay", "rpc"]) {
    let release;
    const h = syncHarness({ verify: () => new Promise(resolve => { release = resolve; }) });
    Object.assign(h.context, { _positionsCache: null, _positionsCacheAt: 0, _positionsInflight: null,
      config: { pnl: { source: route }, hiveMind: {}, management: {} },
      getWallet: () => ({ publicKey: { toString: () => wallet } }),
      shouldUseLpAgentRelay: () => route === "relay",
      fetchOpenPositionsFromMeridian: async () => h.scan([]),
      computePositions: async () => h.scan([]),
      fetch: async () => ({ ok: true, json: async () => ({ pools: [] }) }), AbortSignal,
      fetchLpAgentOpenPositions: async () => ({}),
    });
    vm.runInContext(["getMyPositions", "markCompletePositionScan", "markFailedPositionScan", "hasValidRawPositionScan"].map(name => extract(name)).join("\n"), h.context);
    const result = await h.context.getMyPositions({ force: true });
    assert.equal(result.complete, false, route); assert.equal(h.markers(), 0);
    assert.equal(h.stored().positions[id].closed, false);
    release({ verified: true, closed: false }); await h.settle();
    assert.equal(h.stored().positions[id].closed, false);
  }
});

test('post-balance position verification never borrows an earlier in-flight scan',async()=>{
  let release,calls=0;
  const h=syncHarness({present:true});
  Object.assign(h.context,{_positionsCache:null,_positionsCacheAt:0,_positionsInflight:new Promise(resolve=>{release=resolve}),
    config:{pnl:{source:'rpc'}},getWallet:()=>({publicKey:{toString:()=>wallet}}),
    computePositions:async()=>{calls++;return h.scan([])},syncDefinitivePositionScan:async()=>{}});
  vm.runInContext(['getMyPositions','markCompletePositionScan','markFailedPositionScan','hasValidRawPositionScan'].map(name=>extract(name)).join('\n'),h.context);
  const p=h.context.getMyPositions({force:true,silent:true,afterInflight:true});
  assert.equal(calls,0);
  h.context._positionsInflight=null;release({old:true});
  const result=await p;
  assert.equal(calls,1);assert.equal(result.complete,true);assert.equal(result.old,undefined);
});

test("fresh exact-target SDK valuation is returned for omitted position protection without cached PnL", async () => {
  const h = syncHarness({ present: true });
  const tracked = h.stored().positions[id];
  const raw = { lowerBinId: -10, upperBinId: 20, totalXAmount: "5", totalYAmount: "1", feeX: 0, feeY: 0 };
  const row = { positionAddress: id, owner: wallet, poolAddress: pool, pnlPctChange: -10,
    allTimeDeposits: { total: { usd: 100 } }, allTimeWithdrawals: { total: { usd: 0 } }, allTimeFees: { total: { usd: 0 } } };
  Object.assign(h.context, { Buffer, PublicKey, AbortSignal, _positionProtectionInflight: new Map(), crypto: { randomUUID: () => "fresh" },
    config: { tokens: { SOL: "SOL" }, management: {} }, RECOVERY_RPC_TIMEOUT_MS: 100,
    getConnection: () => ({}), getDLMM: async () => ({ DLMM: { create: async () => ({
      lbPair: { tokenXMint: { toString: () => "base" }, tokenYMint: { toString: () => "SOL" }, activeId: 0, binStep: 80 },
      tokenX: { mint: { decimals: 0 } }, tokenY: { mint: { decimals: 0 } }, getPosition: async () => ({ positionData: raw }),
    }) } }), fetchDlmmPnlForPool: async () => ({ [id]: row }),
    fetch: async () => ({ ok: true, json: async () => [{ id: "base", usdPrice: 1 }, { id: "SOL", usdPrice: 100 }] }),
    buildTrailingStatus: () => ({}), buildPosition: (flat, prices, solUsd, history, solMode, provenance) => {
      assert.equal(flat.xRaw, "5"); assert.equal(history, row); assert.equal(prices.base, 1);
      assert.equal(provenance.reported_pnl_cache_status, "fresh_fetch");
      return { position: flat.position, pool: flat.pool, pnl_pct: -10 };
    },
  });
  vm.runInContext(["refreshOmittedPositionProtection", "boundedRecoveryRead", "strictSettlementNumber", "validateSettlementLifecycle", "validateSettlementAmounts"].map(name => extract(name)).join("\n"), h.context);
  await h.context.refreshOmittedPositionProtection(tracked, { context_slot: 100, verified: true, closed: false });
  const result = await h.run([]);
  assert.equal(result.complete, false);
  assert.equal(result.positions[0].position, id);
  assert.equal(result.positions[0].source_observation_id, "exact_fresh");
  assert.equal(result.positions[0].pnl_pct, -10);
  await h.settle();
});

test("both index management paths use protection view; unrelated SL confirmation remains available", async () => {
  const index = readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const management = extract("runManagementCycle", index);
  const cron = extract("startCronJobs", index);
  assert.match(management, /selectPositionProtectionScan\(livePositions\)/);
  assert.match(management, /scanMetadata: protectionScan/);
  assert.match(cron, /selectPositionProtectionScan\(result\)/);
  assert.match(cron, /evaluatePnlPollPosition\(p, protectionScan,/);
  assert.doesNotMatch(cron, /if \(!openPositions\.has\(position\)\) _closeReconciliationPending.delete/);
  const h = syncHarness({ present: true });
  const position = { position: id, pool, pnl_pct: -10, source_observed_at: new Date().toISOString(),
    source_observation_id: "fresh", scan_id: "s", scan_complete: true };
  h.context._positionProtection.set(id, { identity: h.context.trackedPositionIdentity(h.stored().positions[id]), observation: position });
  const scan = await h.run([]);
  Object.assign(h.context, { config: { management: { stopLossPct: -5 } },
    registerStopLossObservation: (address, observation) => ({ fire: observation.reliable }) });
  vm.runInContext(extract("confirmAutomaticStopLoss", index), h.context);
  const observe = metadata => h.context.confirmAutomaticStopLoss({ productionPosition: scan.positions[0], scanMetadata: metadata });
  assert.equal(observe(scan), null);
  assert.equal(observe(h.context.selectPositionProtectionScan(scan)).exit_action, "STOP_LOSS");
  await h.settle();
});

test("rediscovery refuses any durable row, pending marker or unreadable accounting", () => {
  const context = vm.createContext({ LESSONS_FILE: "synthetic", readFileSync: () => "{}" });
  vm.runInContext(extract("positionRecoveryAccountingConflict"), context);
  for (const ledger of [{ performance: [{ position: id }], performance_pending: [] },
    { performance: [], performance_pending: [{ position: id, close_attempt_id: "submitted" }] }, {}, null]) {
    context.readFileSync = () => JSON.stringify(ledger);
    assert.equal(context.positionRecoveryAccountingConflict(id), true);
  }
  context.readFileSync = () => { throw Error("unreadable"); };
  assert.equal(context.positionRecoveryAccountingConflict(id), true);
  context.readFileSync = () => JSON.stringify({ performance: [], performance_pending: [] });
  assert.equal(context.positionRecoveryAccountingConflict(id), false);
});

test("executor stop-loss wrapper admits only the fresh protected target and keeps discovery incomplete", async () => {
  const executor = readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  const h = syncHarness({ present: true });
  const position = { position: id, pool, base_mint: "base", pnl_pct: -10, source_observed_at: new Date().toISOString(), scan_complete: true };
  h.context._positionProtection.set(id, { identity: h.context.trackedPositionIdentity(h.stored().positions[id]), observation: position });
  const scan = await h.run([]);
  let currentScan = scan;
  let reload = { accepted: true, stopLossPct: -5 };
  let reads = 0;
  let submissions = 0;
  const selections = [];
  const select = h.context.selectPositionProtectionScan;
  Object.assign(h.context, {
    config: { pnl: { pollIntervalSec: 3 }, risk: { maxPositions: 4, maxDeployAmount: 50, activePositionTierSizingEnabled: false },
      management: { deployAmountSol: 0.5, gasReserve: 0.2 }, screening: {}, strategy: { minBinsBelow: 35 },
      continuingDeterioration: { continuingDeteriorationMode: "live" } },
    getMyPositions: async options => { assert.equal(options.force, true); reads++; return currentScan; },
    reloadManagementConfig: () => reload,
    reloadGuardConfig: () => {},
    selectPositionProtectionScan: (value, target) => { selections.push(target); return select(value, target); },
    WRITE_TOOLS: new Set(['close_position','deploy_position']), PROTECTED_TOOLS: new Set(["close_position", "deploy_position"]), SCREENING_DISCOVERY_TOOLS: new Set(),
    GUARD_BRANCH_CODES: new Set(["CONTINUING_DETERIORATION_BELOW_FAST"]),
    CONTINUING_DETERIORATION_RELEASE_CAPABILITY: { continuingDeteriorationClose: false, blockCode: "blocked_release_shadow_only" },
    toolMap: { close_position: async () => { submissions++; return { success: true }; },
      get_my_positions: async () => currentScan, deploy_position: () => assert.fail("entry submitted") },
    logAction: () => {}, auditAction: () => {}, summarizeResult: value => value, normalizeCloseNotificationPayload: async () => null,
    gmgnDeferredStatus: () => null,
    invalidateDiscoveryCache: () => {}, MIN_SAFE_BINS_BELOW: 35,
    freezeDeployRangeSource: () => "explicit_bins", validateDeployPoolThresholds: async () => ({ pass: true }),
    getWalletBalances: async () => ({ wallet, sol: 10 }), inspectOperatorAmountCapability: () => null,
    resolveDeploySizing, sizingConfigFrom,
  });
  vm.runInContext(["executeTool", "executeWithContext", "executeToolUnlocked", "runSafetyChecks", "stopLossClosePreflight", "evaluateStopLossClosePreflight",
    "isStructuredStopLossClose", "stopLossPreflightOutcome", "getObservationTime", "getStructuredGuardBranches",
    "isCanonicalGuardCloseRequest", "isCompleteFreshScan", "guardPreflightOutcome", "evaluateGuardClosePreflight",
    "guardClosePreflight", "finiteNumber"].map(name => extract(name, executor)).join("\n"), h.context);
  const args = { position_address: id, trigger_snapshot: { trigger_exit_action: "STOP_LOSS" } };
  assert.equal(h.context.evaluateStopLossClosePreflight({ args, scan, stopLossPct: -5 }).code, "blocked_incomplete_scan");
  const view = h.context.selectPositionProtectionScan(scan, id);
  assert.equal((await h.context.stopLossClosePreflight(args)).code, "pass");
  assert.equal((await h.context.executeTool("close_position", args)).success, true);
  assert.equal(submissions, 1);
  assert.ok(selections.every(target => target === id), "selector must be target-bound in the actual wrapper");
  assert.equal(scan.complete, false);
  assert.equal(scan.scan_complete, false);
  assert.equal((await h.context.executeTool("get_my_positions")).complete, false, "general wallet tool retains the original discovery result");

  const missing = { ...args, position_address: "missing" };
  const blocked = await h.context.executeTool("close_position", missing);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.preflight.code, "blocked_incomplete_scan");
  assert.notEqual(blocked.already_closed, true);
  assert.equal(submissions, 1);
  assert.equal(selections.at(-1), "missing");
  assert.equal(h.context.evaluateStopLossClosePreflight({ args: missing, scan: view, stopLossPct: -5 }).code, "blocked_incomplete_scan",
    "even direct evaluator calls must not interpret subset omissions as closure");

  for (const [field, value] of [["pnl_pct", -1], ["source_observed_at", "2000-01-01T00:00:00Z"], ["pool", "wrong"], ["scan_complete", false]]) {
    const old = scan.positions[0][field];
    scan.positions[0][field] = value;
    assert.equal((await h.context.executeTool("close_position", args)).blocked, true, field);
    assert.equal(submissions, 1);
    scan.positions[0][field] = old;
  }
  reload = { accepted: false, stopLossPct: -5 };
  const readsBefore = reads;
  assert.equal((await h.context.stopLossClosePreflight(args)).code, "blocked_invalid_threshold");
  assert.equal(reads, readsBefore);
  reload = { accepted: true, stopLossPct: -5 };
  currentScan = view;
  assert.equal((await h.context.stopLossClosePreflight(args)).code, "blocked_incomplete_scan", "orphan protection subsets cannot be reauthorized");
  currentScan = { ...scan, protection_scan: { ...view, wallet: "other" } };
  assert.equal((await h.context.stopLossClosePreflight(args)).code, "blocked_incomplete_scan");
  currentScan = { ...scan, protection_scan: undefined };
  assert.equal((await h.context.stopLossClosePreflight(args)).code, "blocked_incomplete_scan");

  const guardArgs = { position_address: id, trigger_snapshot: { trigger_branch: "CONTINUING_DETERIORATION_BELOW_FAST",
    trigger_episode_id: "episode", trigger_range_signature: "range", trigger_config_revision: "revision", trigger_id: "trigger" } };
  assert.equal(h.context.evaluateGuardClosePreflight({ args: guardArgs, scan: view,
    guardConfig: { continuingDeteriorationMode: "live" } }).code, "blocked_stale_or_unreliable");
  assert.equal((await h.context.executeTool("close_position", guardArgs)).block_code, "blocked_release_shadow_only");
  assert.equal(submissions, 1);
  scan.positions[0].bin_step = 80;
  for (const candidate of [scan, view]) {
    currentScan = candidate;
    const selectionCount = selections.length;
    assert.equal((await h.context.guardClosePreflight(guardArgs)).code, "blocked_stale_or_unreliable");
    assert.equal(selections.length, selectionCount, "guard preflight must not borrow stop-loss subset authority");
  }

  const deployArgs = { pool_address: "new-pool", bins_below: 40, bins_above: 0 };
  for (const candidate of [scan, view]) {
    currentScan = candidate;
    const selectionCount = selections.length;
    for (const capability of [null, { lamports: 1_000_000_000 }]) {
      h.context.inspectOperatorAmountCapability = () => capability;
      const entry = await h.context.runSafetyChecks("deploy_position", { ...deployArgs });
      assert.equal(entry.pass, false);
      assert.match(entry.reason, /position_scan_incomplete/);
    }
    assert.equal(selections.length, selectionCount, "entry must not select a protection subset");
  }
  currentScan = scan;
  const originalChecks = h.context.runSafetyChecks;
  h.context.runSafetyChecks = async (...args) => {
    const result = await originalChecks(...args);
    h.replace({ lifecycle_generation: 2 });
    return result;
  };
  const staleDispatch = await h.context.executeTool("close_position", args);
  assert.equal(staleDispatch.blocked, true, "revalidate after awaited preflight, before invoking the close tool");
  assert.equal(submissions, 1);
  await h.settle();
});

test("index dispatch rejects a protection lifecycle replaced during tool-start await", async () => {
  const h = syncHarness({ present: true });
  const p = { position: id, pool, scan_complete: true, source_observed_at: new Date().toISOString() };
  h.context._positionProtection.set(id, { identity: h.context.trackedPositionIdentity(h.stored().positions[id]), observation: p });
  const scan = await h.run([]);
  const position = scan.positions[0];
  Object.assign(h.context, { displayManagementPair: () => "TEST", buildTriggerSnapshot: () => ({}),
    _closeInFlightPositions: new Set(), _closeReconciliationPending: new Map(),
    executeTool: () => assert.fail("replacement must not be submitted"), clearCloseIntent: () => assert.fail("replacement intent must not be cleared") });
  vm.runInContext(extract("executeManagementActions", readFileSync(new URL("../index.js", import.meta.url), "utf8")), h.context);
  const report = await h.context.executeManagementActions([position], new Map([[id, { action: "CLOSE", reason: "test" }]]), {
    liveMessage: { toolStart: async () => { h.replace({ lifecycle_generation: 2, close_intent_active: true }); } },
  });
  assert.match(report, /BLOCKED/);
  await h.settle();
});
