import assert from "node:assert/strict";
import { walletWriter } from '../wallet-write.js';
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadLessons } from "./test-v280-ledger-helper.js";

// Execute reviewed source bodies with synthetic dependencies, never live imports.
const source = readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
function extract(name) {
  const match = new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m").exec(source);
  assert.ok(match, name);
  const end = /^}$/m.exec(source.slice(match.index));
  return source.slice(match.index, match.index + end.index + 1).replace(/^export /, "");
}
const identity = { walletAddress: "wallet", poolAddress: "pool", positionAddress: "position" };
const tracked = { position: "position", owner_wallet: "wallet", pool: "pool", deployed_at: "2026-09-01T00:00:00.000Z", lifecycle_generation: 0 };
const row = (extra = {}) => ({ positionAddress: "position", owner: "wallet", poolAddress: "pool", isClosed: true,
  allTimeDeposits: { total: { usd: "100" } }, allTimeWithdrawals: { total: { usd: "101" } },
  allTimeFees: { total: { usd: "0" } }, pnlUsd: "1", pnlPctChange: "1", ...extra });
const jsonResponse = value => new Response(JSON.stringify(value));
function settlementHarness(rows) {
  let calls = 0;
  const names = ["strictSettlementNumber", "settlementValuesMatch", "boundedRecoveryRead", "readBoundedSettlementJson", "getAuthoritativeClosedSettlement"];
  for (const name of ["validateClosedSettlementRow", "validateSettlementLifecycle", "validateSettlementAmounts"]) {
    if (source.includes(`function ${name}(`)) names.push(name);
  }
  names.push('buildCloseSettlementTelemetry', 'buildSettledCloseReason', 'syncCloseReasonWithFinalPnl', 'isMissingNumber', 'isMissingText', 'firstPresentNumber', 'firstPresentText');
  const context = vm.createContext({ walletWriter, URL, AbortController, Buffer, TextDecoder, setTimeout, clearTimeout,
    CLOSED_SETTLEMENT_MAX_BYTES: 2 * 1024 * 1024, CLOSED_SETTLEMENT_MAX_ROWS: 100, _positionDiscovery: new Map(),
    CLOSED_SETTLEMENT_PAGE_SIZE: 50, CLOSED_SETTLEMENT_MAX_PAGES: 10,
    CLOSED_SETTLEMENT_TIMEOUT_MS: 100, CLOSED_SETTLEMENT_MAX_ATTEMPTS: 2, RECOVERY_RPC_TIMEOUT_MS: 100,
    fetch: async () => { const value = rows[Math.min(calls++, rows.length - 1)];
      return jsonResponse({ positions: [value], hasNext: false }); } });
  vm.runInContext(names.map(extract).join("\n"), context);
  return { context, run: (options = {}) => context.getAuthoritativeClosedSettlement({ ...identity, ...options }), calls: () => calls };
}

test("matching incomplete row is retried, never promoted by cache", async () => {
  const h = settlementHarness([row({ allTimeWithdrawals: null }), row()]);
  const result = await h.run();
  assert.equal(result.status, "authoritative");
  assert.equal(result.finalValueUsd, 101);
  assert.equal(result.feesUsd, 0);
  assert.equal(h.calls(), 2);
});

test("missing, boolean, blank, negative and overflowing amounts never gain authority", async () => {
  for (const value of [null, true, "", " ", -1, Infinity, "1e309"]) {
    const h = settlementHarness([row({ allTimeFees: { total: { usd: value } } })]);
    assert.notEqual((await h.run()).status, "authoritative", String(value));
    assert.ok(h.calls() <= 2);
  }
  const h = settlementHarness([row({ allTimeWithdrawals: { total: { usd: 1e308 } }, allTimeFees: { total: { usd: 1e308 } }, pnlUsd: null, pnlPctChange: null })]);
  assert.notEqual((await h.run()).status, "authoritative");
});

test("API ownership, pool, lifecycle and arithmetic conflicts fail closed", async () => {
  for (const extra of [{ owner: "other" }, { poolAddress: "other" }, { pnlUsd: "99" },
    { status: "open" }, { createdAt: 1 }, { lifecycle_generation: 2 }]) {
    assert.notEqual((await settlementHarness([row(extra)]).run({ tracked })).status, "authoritative");
  }
});

test("completed close returns before inner close and rejects lifecycle conflicts", async () => {
  const entry = { ...tracked, close_attempt_id: "original", recorded_at: "2026-09-01T01:00:00.000Z",
    initial_value_usd: 100, final_value_usd: 101, fees_earned_usd: 0, pnl_usd: 1, pnl_pct: 1,
    settled_pnl_usd: 1, settled_pnl_pct: 1, settlement_status: "authoritative", settlement_source: "meteora_closed_api", cached_fallback_used: false };
  let inner = 0;
  const context = vm.createContext({ process: { env: {} }, normalizeMint: x => x,
    getTrackedPosition: () => tracked, getWalletAddress: () => "wallet",
    beginPerformancePending: () => ({ success: true, already_accounted: true, entry }),
    _closePositionInner: () => { inner++; throw Error("submission forbidden"); } });
  const names = ["closePosition"];
  for (const name of ["validateAccountedClose", "strictSettlementNumber", "settlementValuesMatch", "validateSettlementAmounts", "validateSettlementLifecycle"]) {
    if (source.includes(`function ${name}(`)) names.push(name);
  }
  vm.runInContext(names.map(extract).join("\n"), context);
  const result = await context.closePosition({ position_address: "position" });
  assert.equal(result.success, true);
  assert.equal(result.already_accounted, true);
  assert.equal(result.close_attempt_id, "original");
  assert.equal(result.accounting_pending, false);
  assert.equal(inner, 0);
  entry.owner_wallet = "other";
  assert.equal((await context.closePosition({ position_address: "position" })).success, false);
  assert.equal(inner, 0);
});

test("hung fetch and body reads return unavailable within their budget", async () => {
  for (const fetchImpl of [async () => new Promise(() => {}), async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }))]) {
    const h = settlementHarness([row()]);
    const result = await h.run({ timeoutMs: 10, fetchImpl });
    assert.equal(result.status, "unavailable");
  }
});

test("pagination conflicts and duplicate monetary evidence cannot gain authority", async () => {
  for (const response of [
    { positions: [row()], hasNext: false, totalCount: 2 },
    { positions: [row()], hasNext: true, totalCount: 1 },
    { positions: [row()], hasNext: "false" },
    { positions: [row(), row({ allTimeWithdrawals: { total: { usd: "102" } }, pnlUsd: "2", pnlPctChange: "2" })], hasNext: false },
  ]) {
    const result = await settlementHarness([row()]).run({ fetchImpl: async () => jsonResponse(response) });
    assert.notEqual(result.status, "authoritative");
  }
});

test("settlement enforces local row and byte limits before accepting authority", async () => {
  const oversizedRows = [row(), ...Array.from({ length: 999 }, (_, i) => ({ positionAddress: `other-${i}` }))];
  const h = settlementHarness([row()]);
  assert.notEqual((await h.run({ pageSize: 1, maxPages: 1,
    fetchImpl: async () => jsonResponse({ positions: oversizedRows, pageSize: 1000, hasNext: false }) })).status, "authoritative");
  let cancelled = false;
  let reads = 0;
  const response = () => new Response(new ReadableStream({
    pull(controller) { reads++; controller.enqueue(Buffer.alloc(64 * 1024, 32)); },
    cancel() { cancelled = true; },
  }));
  const result = await h.run({ maxAttempts: 1, timeoutMs: 100, fetchImpl: async () => response() });
  assert.equal(result.reason, "settlement_response_too_large");
  assert.equal(cancelled, true);
  assert.ok(reads <= 34, `bounded 2 MiB body, got ${reads} chunks`);
  assert.equal((await h.run({ fetchImpl: async () => jsonResponse({ positions: [row()], hasNext: false }) })).status, "authoritative");
});

test("bounded settlement reader cancels oversize, malformed and aborted streams", async () => {
  const h = settlementHarness([row()]);
  const valid = JSON.stringify({ positions: [row()], hasNext: false });
  const limit = 2 * 1024 * 1024;
  const exact = valid + " ".repeat(limit - Buffer.byteLength(valid));
  assert.equal((await h.run({ fetchImpl: async () => new Response(exact) })).status, "authoritative");
  assert.equal((await h.run({ fetchImpl: async () => new Response(exact + " ", { headers: { "content-length": "1" } }) })).reason, "settlement_response_too_large");
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  const oversized = await h.run({ fetchImpl: async () => new Response(stream, { headers: { "content-length": String(limit + 1) } }) });
  assert.equal(oversized.reason, "settlement_response_too_large");
  assert.equal(cancelled, true);
  for (const body of ["{torn", Buffer.from([0xff])]) {
    assert.notEqual((await h.run({ fetchImpl: async () => new Response(body) })).status, "authoritative");
  }
  const controller = new AbortController();
  cancelled = false;
  const aborted = await h.run({ signal: controller.signal, fetchImpl: async () => new Response(new ReadableStream({
    pull() { controller.abort(); }, cancel() { cancelled = true; },
  })) });
  assert.equal(aborted.status, "unavailable");
  assert.equal(cancelled, true);
  assert.equal((await h.run({ pageSize: 1, fetchImpl: async () => jsonResponse({ positions: [row()], pageSize: 1000, hasNext: false }) })).status, "invalid");
});

test("recovery cannot close a lifecycle replaced during accounting or commit after newer discovery", async () => {
  for (const stage of ["settlement", "accounting"]) {
    const h = settlementHarness([row()]);
    let current = { ...tracked, closed: true, closed_at: new Date().toISOString() };
    let closes = 0;
    let commits = 0;
    Object.assign(h.context, { POSITIONS_CACHE_TTL: 300_000, _positionDiscovery: new Map(), log: () => {},
      queueProductivityClose: () => {}, outOfRangeObservability: () => ({}), buildPathSummary: () => null });
    vm.runInContext(["reconcilePendingCloseAccountingInner", "buildRecoveredPerformancePayload", "trackedPositionIdentity",
      "isDefinitivePositionScan"].map(extract).join("\n"), h.context);
    const result = await h.context.reconcilePendingCloseAccountingInner({ walletAddress: "wallet",
      listPending: () => [{ position: "position", close_attempt_id: "a", created_at: new Date().toISOString() }],
      getTracked: () => structuredClone(current), scanPositions: async () => ({ wallet: "wallet", positions: [], total_positions: 0,
        complete: true, partial: false, scan_complete: true, source: "rpc", source_observed_at: new Date().toISOString() }),
      getAccountInfo: async () => null,
      getSettlement: async () => {
        if (stage === "settlement") h.context._positionDiscovery.set("wallet", new Map([["position", { pool: "pool" }]]));
        return { status: "authoritative", initialValueUsd: 100, finalValueUsd: 101, feesUsd: 0, pnlUsd: 1, pnlPct: 1 };
      },
      recordPerformanceImpl: async () => { commits++; await Promise.resolve(); current = { ...current, lifecycle_generation: 1, closed: false }; return { success: true }; },
      recordCloseImpl: () => { closes++; },
    });
    assert.equal(closes, 0, stage);
    assert.equal(commits, stage === "settlement" ? 0 : 1);
    assert.notEqual(result.outcomes[0].outcome, "recorded");
  }
});

test("recovery through the real ledger preserves conflicting historical pending accounting", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "v280-recovery-conflict-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "ledger.json");
  const marker = { position: "position", close_attempt_id: "a", created_at: new Date().toISOString() };
  const current = { ...tracked, closed: true, closed_at: new Date().toISOString() };
  const historical = { ...tracked, owner_wallet: "wrong-wallet", close_attempt_id: "a", recorded_at: current.closed_at,
    initial_value_usd: 100, final_value_usd: 105, fees_earned_usd: 5, pnl_usd: 10, pnl_pct: 10,
    settled_pnl_usd: 10, settled_pnl_pct: 10, settlement_status: "authoritative", settlement_source: "meteora_closed_api", cached_fallback_used: true };
  fs.writeFileSync(file, JSON.stringify({ lessons: [], performance: [historical], performance_pending: [marker] }));
  const before = fs.readFileSync(file, "utf8");
  const ledger = loadLessons(file, { getTrackedPosition: () => current });
  const h = settlementHarness([row()]);
  Object.assign(h.context, { POSITIONS_CACHE_TTL: 300_000, log: () => {}, queueProductivityClose: () => {},
    outOfRangeObservability: () => ({}), buildPathSummary: () => null });
  vm.runInContext(["reconcilePendingCloseAccountingInner", "buildRecoveredPerformancePayload", "trackedPositionIdentity",
    "isDefinitivePositionScan"].map(extract).join("\n"), h.context);
  const result = await h.context.reconcilePendingCloseAccountingInner({ walletAddress: "wallet", listPending: ledger.listPerformancePending,
    getTracked: () => current, scanPositions: async () => ({ wallet: "wallet", positions: [], total_positions: 0,
      complete: true, partial: false, scan_complete: true, source: "rpc", source_observed_at: new Date().toISOString() }),
    getAccountInfo: async () => null, getSettlement: async () => ({ status: "authoritative", initialValueUsd: 100, finalValueUsd: 101, feesUsd: 0, pnlUsd: 1, pnlPct: 1 }),
    recordPerformanceImpl: ledger.recordPerformance, recordCloseImpl: () => assert.fail("conflict must not close state"),
  });
  assert.equal(result.outcomes[0].outcome, "accounting_rejected");
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("both actual local and relay accounting blocks retain pending for incomplete rows and commit API zero fees", async () => {
  const starts = [...source.matchAll(/const \{ pnlUsd, pnlPct, finalValueUsd, initialUsd, feesUsd, closedApiSupplied, cachedFallbackUsed \} = await readCloseSettlement\(/g)];
  assert.equal(starts.length, 2, "both execution routes share the strict reader");
  for (const start of starts) {
    for (const complete of [false, true]) {
      const h = settlementHarness([row({ allTimeWithdrawals: complete ? { total: { usd: "101" } } : null })]);
      const payloads = [];
      let pending = true;
      Object.assign(h.context, {
        tracked, position_address: "position", poolAddress: "pool", wallet: { publicKey: { toString: () => "wallet" } },
        cachedCloseSnapshot: { pnl_true_usd: 10, pnl_pct: 10, total_value_true_usd: 105, unclaimed_fees_true_usd: 5 },
        trigger_snapshot: { trigger_collected_fees_usd: 50, trigger_unclaimed_fees_usd: 50 },
        reason: "test", closeAttemptId: "attempt", minutesHeld: 60, minutesOOR: 0,
        poolMeta: { name: "TEST-SOL" }, pool: { lbPair: { tokenXMint: { toString: () => "mint" } } }, livePosition: { base_mint: "mint" },
        getTrackedPosition: () => tracked, sleep: async () => {}, outOfRangeObservability: () => ({}), buildPathSummary: () => null,
        recordPerformance: async payload => { payloads.push(payload); pending = false; return { success: true }; },
      });
      const helpers = ["readCloseSettlement", "trackedPositionIdentity", "isMissingNumber", "isMissingText", "firstPresentNumber",
        "firstPresentText", "buildSettledCloseReason", "syncCloseReasonWithFinalPnl", "buildCloseSettlementTelemetry"];
      vm.runInContext(helpers.map(extract).join("\n"), h.context);
      const end = source.indexOf("recordClose(position_address", start.index);
      const block = source.slice(start.index, end);
      const result = await vm.runInContext(`(async () => { ${block}\nreturn {accountingResult, machine}; })()`, h.context);
      assert.equal(payloads.length, complete ? 1 : 0);
      assert.equal(pending, !complete);
      assert.equal(result.machine.settlement_status, complete ? "authoritative" : "provisional");
      assert.ok(h.calls() <= 12, "bounded 6 x 2 retries");
      if (complete) {
        assert.equal(payloads[0].fees_earned_usd, 0);
        assert.equal(payloads[0].final_value_usd, 101);
        assert.equal(payloads[0].settled_pnl_usd, 1);
        assert.equal(payloads[0].owner_wallet, "wallet");
        assert.equal(payloads[0].cached_fallback_used, false);
      }
    }
  }
});

test("unresolved duplicate never enters submission or clears its marker", async () => {
  let inner = 0;
  const context = vm.createContext({ process: { env: {} }, normalizeMint: x => x,
    getTrackedPosition: () => tracked,
    beginPerformancePending: () => ({ success: true, created: false, marker: { close_attempt_id: "unresolved" } }),
    _closePositionInner: () => { inner++; }, resolvePerformancePendingFailure: () => assert.fail("marker cleared") });
  vm.runInContext(extract("closePosition"), context);
  const result = await context.closePosition({ position_address: "position" });
  assert.equal(result.retry_blocked, true); assert.equal(result.close_attempt_id, "unresolved"); assert.equal(inner, 0);
});

test("settlement summaries never repair authority with cached amounts or trigger fees", () => {
  const h = settlementHarness([row()]);
  vm.runInContext(["normalizeDlmmCloseSummary", "buildCloseSettlementTelemetry", "isMissingNumber", "isMissingText", "firstPresentNumber", "firstPresentText"].map(extract).join("\n"), h.context);
  const result = h.context.normalizeDlmmCloseSummary({ closedApiSupplied: true, pnlUsd: 1, pnlPct: 1,
    initialValueUsd: 100, feesUsd: 0, cachedCloseSnapshot: { total_value_true_usd: 101 }, triggerSnapshot: { trigger_unclaimed_fees_usd: 9 } });
  assert.notEqual(result.settlement_status, "authoritative"); assert.equal(result.final_value_usd, null); assert.equal(result.fees_earned_usd, 0);
});

test("real ledger + close wrapper completed replay makes no marker, mutation or submission", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "v280-reclose-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "ledger.json");
  fs.writeFileSync(file, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));
  const ledger = loadLessons(file);
  const entry = { ...tracked, close_attempt_id: "original", initial_value_usd: 100, final_value_usd: 101,
    fees_earned_usd: 0, settlement_status: "authoritative", settlement_source: "meteora_closed_api", cached_fallback_used: false,
    settled_pnl_usd: 1, settled_pnl_pct: 1, minutes_held: 1, minutes_in_range: 1 };
  assert.equal(ledger.beginPerformancePending("position", "original").created, true);
  assert.equal((await ledger.recordPerformance(entry)).recorded, true);
  const before = fs.readFileSync(file, "utf8");
  const context = vm.createContext({ Date, process: { env: {} }, normalizeMint: x => x,
    getTrackedPosition: () => tracked, getWalletAddress: () => "wallet", beginPerformancePending: ledger.beginPerformancePending,
    _closePositionInner: () => assert.fail("unexpected submission"), queueProductivityClose: () => assert.fail("unexpected side effect") });
  vm.runInContext(["closePosition", "validateAccountedClose", "strictSettlementNumber", "settlementValuesMatch",
    "validateSettlementAmounts", "validateSettlementLifecycle"].map(extract).join("\n"), context);
  const replay = await context.closePosition({ position_address: "position" });
  assert.equal(replay.already_accounted, true);
  assert.equal(replay.close_attempt_id, "original");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  for (const change of [{ owner_wallet: "other" }, { pool: "other" }, { deployed_at: "2026-09-02T00:00:00Z" }]) {
    context.getTrackedPosition = () => ({ ...tracked, ...change });
    assert.equal((await context.closePosition({ position_address: "position" })).success, false);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
});

test("recovery validates amounts and lifecycle again before any commit", async () => {
  const h = settlementHarness([row()]);
  let commits = 0;
  const record = { ...tracked, closed: true, closed_at: new Date().toISOString() };
  Object.assign(h.context, { POSITIONS_CACHE_TTL: 300_000, log: () => {}, queueProductivityClose: () => {},
    outOfRangeObservability: () => ({}), buildPathSummary: () => null });
  vm.runInContext(["reconcilePendingCloseAccountingInner", "buildRecoveredPerformancePayload", "trackedPositionIdentity",
    "isDefinitivePositionScan"].map(extract).join("\n"), h.context);
  const dependencies = { walletAddress: "wallet", listPending: () => [{ position: "position", close_attempt_id: "a", created_at: new Date().toISOString() }],
    getTracked: () => record, scanPositions: async () => ({ wallet: "wallet", positions: [], total_positions: 0, complete: true,
      partial: false, scan_complete: true, source: "rpc", source_observed_at: new Date().toISOString() }),
    getAccountInfo: async () => null, recordCloseImpl: () => {},
    recordPerformanceImpl: async () => { commits++; return { success: true }; } };
  for (const settlement of [{ status: "invalid", reason: "incomplete_settlement" },
    { status: "authoritative", initialValueUsd: 100, finalValueUsd: 101, feesUsd: null }]) {
    const result = await h.context.reconcilePendingCloseAccountingInner({ ...dependencies, getSettlement: async () => settlement });
    assert.equal(commits, 0);
    if (settlement.status === "invalid") assert.equal(result.outcomes[0].retryable, true);
  }
  const result = await h.context.reconcilePendingCloseAccountingInner({ ...dependencies,
    getSettlement: async () => ({ status: "authoritative", initialValueUsd: 100, finalValueUsd: 101, feesUsd: 0, pnlUsd: 1, pnlPct: 1 }) });
  assert.equal(result.outcomes[0].outcome, "recorded"); assert.equal(commits, 1);
});

test("ambiguous submission cannot infer closure from an empty scan without exact absence", async () => {
  const context = vm.createContext({ setTimeout, clearTimeout, RECOVERY_RPC_TIMEOUT_MS: 100,
    POSITIONS_CACHE_TTL: 300_000, verifyExactPositionClosed: async () => ({ outcome: "unverifiable" }) });
  vm.runInContext(["reconcileAmbiguousCloseSubmission", "boundedRecoveryRead", "evaluateCloseRetryReconciliation", "isDefinitivePositionScan"].map(extract).join("\n"), context);
  const dependencies = { positionAddress: "position", getSignatureStatus: async () => null,
    scanPositions: async () => ({ wallet: "wallet", positions: [], total_positions: 0, complete: true,
      partial: false, scan_complete: true, source: "rpc", source_observed_at: new Date().toISOString() }) };
  assert.equal((await context.reconcileAmbiguousCloseSubmission(dependencies)).outcome, "reconciliation_pending");
  assert.equal((await context.reconcileAmbiguousCloseSubmission({ ...dependencies,
    verifyClosed: async () => ({ outcome: "already_closed" }) })).outcome, "already_closed");
});
