import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-pending-recovery-"));
process.env.MERIDIAN_STATE_PATH = path.join(directory, "state.json");
process.env.MERIDIAN_LESSONS_PATH = path.join(directory, "lessons.json");
process.env.MERIDIAN_POOL_MEMORY_PATH = path.join(directory, "pool-memory.json");
process.env.MERIDIAN_TRADE_HISTORY_DIR = path.join(directory, "trade-history");
process.env.DRY_RUN = "true";

const position = "11111111111111111111111111111111";
const wallet = "Wallet1111111111111111111111111111111111111";
const pool = "Pool111111111111111111111111111111111111111";
const marker = { close_attempt_id: "attempt-1", position, created_at: "2026-08-03T23:40:11.267Z" };
const tracked = {
  position,
  owner_wallet: wallet,
  pool,
  pool_name: "TEST-SOL",
  strategy: "bid_ask",
  bin_range: { min: 1, max: 2 },
  bin_step: 80,
  volatility: 2,
  fee_tvl_ratio: 1,
  organic_score: 70,
  amount_sol: 1.35,
  deployed_at: "2026-08-03T23:05:12.485Z",
  out_of_range_since: "2026-08-03T23:37:34.986Z",
  closed_at: "2026-08-03T23:40:21.064Z",
  closed: true,
};
const scan = {
  wallet,
  source: "rpc",
  positions: [],
  total_positions: 0,
  complete: true,
  partial: false,
  scan_complete: true,
  scan_error: null,
  error: null,
  source_observed_at: new Date().toISOString(),
};
const settlement = {
  status: "authoritative",
  initialValueUsd: 99.09789879620602,
  finalValueUsd: 99.02581239182815,
  feesUsd: 4.425948238131887,
  pnlUsd: 4.35386183375401,
  pnlPct: 4.393495610545376,
};
const jsonResponse = value => new Response(JSON.stringify(value));

try {
  fs.writeFileSync(process.env.MERIDIAN_STATE_PATH, JSON.stringify({ positions: { [position]: tracked }, recentEvents: [] }));
  fs.writeFileSync(process.env.MERIDIAN_LESSONS_PATH, JSON.stringify({ lessons: [], performance: [], performance_pending: [marker] }));
  fs.writeFileSync(process.env.MERIDIAN_POOL_MEMORY_PATH, JSON.stringify({ pools: {} }));

  const dlmm = await import(`../tools/dlmm.js?pending-recovery=${Date.now()}`);
  const state = await import(`../state.js?pending-recovery=${Date.now()}`);

  const payload = dlmm.buildRecoveredPerformancePayload({ marker, tracked, settlement });
  assert.equal(payload.minutes_held, 35);
  assert.equal(payload.minutes_in_range, 33);
  assert.equal(payload.initial_value_usd, settlement.initialValueUsd);
  assert.equal(payload.settlement_status, "authoritative");
  assert.equal(payload.trigger_snapshot, null);
  const evidence = { position, pool, owner_wallet: wallet, deployed_at: tracked.deployed_at,
    reason: "Trailing TP: peak 4.66% → current 3.63%",
    trigger_snapshot: { trigger_exit_action: "TRAILING_TP", trigger_pnl_pct: 3.63,
      trigger_ts: marker.created_at } };
  const recovered = dlmm.buildRecoveredPerformancePayload({ marker: { ...marker, close_evidence: evidence }, tracked, settlement });
  assert.equal(recovered.close_class, "TRAILING_TP");
  assert.equal(recovered.trigger_pnl_pct, 3.63);
  assert.match(recovered.close_reason, /Trailing TP/);
  assert.equal(recovered.settled_pnl_usd, settlement.pnlUsd);
  const mismatched = dlmm.buildRecoveredPerformancePayload({ marker: { ...marker,
    close_evidence: { ...evidence, deployed_at: "2020-01-01T00:00:00Z" } }, tracked, settlement });
  assert.equal(mismatched.trigger_snapshot, null);
  const lessons = await import("../lessons.js");
  const pendingWithEvidence = lessons.beginPerformancePending("durable-evidence-position", "durable-evidence-attempt",
    new Date(), { ...evidence, position: "durable-evidence-position" });
  assert.equal(pendingWithEvidence.success, true);
  assert.equal(lessons.listPerformancePending().find(row => row.position === "durable-evidence-position")
    .close_evidence.trigger_snapshot.trigger_exit_action, "TRAILING_TP");
  // Restore the original fixture before exercising recovery scenarios.
  fs.writeFileSync(process.env.MERIDIAN_LESSONS_PATH, JSON.stringify({ lessons: [], performance: [], performance_pending: [marker] }));

  const pages = [];
  const fetched = await dlmm.getAuthoritativeClosedSettlement({
    walletAddress: wallet,
    poolAddress: pool,
    positionAddress: position,
    fetchImpl: async (url) => {
      pages.push(Number(url.searchParams.get("page")));
      const page = pages.length;
      return jsonResponse(page === 1
            ? { positions: Array.from({ length: 2 }, (_, index) => ({ positionAddress: `other-${index}` })), hasNext: true }
            : {
                positions: [{
                  positionAddress: position,
                  isClosed: true,
                  pnlUsd: String(settlement.pnlUsd),
                  pnlPctChange: String(settlement.pnlPct),
                  allTimeDeposits: { total: { usd: String(settlement.initialValueUsd) } },
                  allTimeWithdrawals: { total: { usd: String(settlement.finalValueUsd) } },
                  allTimeFees: { total: { usd: String(settlement.feesUsd) } },
                }],
                hasNext: false,
              });
    },
    pageSize: 2,
  });
  assert.deepEqual(pages, [1, 2]);
  assert.equal(fetched.status, "authoritative");

  const bounded = await dlmm.getAuthoritativeClosedSettlement({
    walletAddress: wallet,
    poolAddress: pool,
    positionAddress: position,
    maxPages: 1,
    pageSize: 1,
    fetchImpl: async () => jsonResponse({ positions: [{ positionAddress: "other" }], hasNext: true }),
  });
  assert.deepEqual(bounded, { status: "unavailable", reason: "search_bound_exhausted" });

  for (const responseData of [
    { positions: [{}], page: 1, pageSize: 1, totalCount: 1, hasNext: false },
    { positions: [{ positionAddress: "other" }, { positionAddress: "extra" }], page: 1, pageSize: 1, totalCount: 2, hasNext: false },
  ]) {
    const malformed = await dlmm.getAuthoritativeClosedSettlement({
      walletAddress: wallet,
      poolAddress: pool,
      positionAddress: position,
      fetchImpl: async () => jsonResponse(responseData),
    });
    assert.equal(malformed.status, "invalid");
  }

  let duplicatePage = 0;
  const duplicateNonTarget = await dlmm.getAuthoritativeClosedSettlement({
    walletAddress: wallet,
    poolAddress: pool,
    positionAddress: position,
    pageSize: 1,
    fetchImpl: async () => jsonResponse({ positions: [{ positionAddress: "other" }], page: ++duplicatePage, pageSize: 1, totalCount: 2, hasNext: duplicatePage === 1 }),
  });
  assert.deepEqual(duplicateNonTarget, { status: "invalid", reason: "duplicate_position" });

  let changedPage = 0;
  const changedPagination = await dlmm.getAuthoritativeClosedSettlement({
    walletAddress: wallet,
    poolAddress: pool,
    positionAddress: position,
    fetchImpl: async () => jsonResponse({ positions: [{ positionAddress: `other-${changedPage}` }], page: ++changedPage, pageSize: changedPage, totalCount: 3, hasNext: true }),
  });
  assert.equal(changedPagination.reason, "pagination_conflict");

  let cancelledBody = false;
  let httpAttempts = 0;
  const retriedHttp = await dlmm.getAuthoritativeClosedSettlement({
    walletAddress: wallet,
    poolAddress: pool,
    positionAddress: position,
    fetchImpl: async () => {
      httpAttempts += 1;
      if (httpAttempts === 1) return { ok: false, status: 503, body: { cancel: async () => { cancelledBody = true; } } };
      return jsonResponse({ positions: [], page: 1, pageSize: 20, totalCount: 0, hasNext: false });
    },
  });
  assert.equal(retriedHttp.status, "not_settled");
  assert.equal(cancelledBody, true);

  const conflicting = await dlmm.getAuthoritativeClosedSettlement({
    walletAddress: wallet,
    poolAddress: pool,
    positionAddress: position,
    fetchImpl: async () => jsonResponse({
        positions: [{
          positionAddress: position,
          isClosed: true,
          pnlUsd: "99",
          allTimeDeposits: { total: { usd: "100" } },
          allTimeWithdrawals: { total: { usd: "100" } },
          allTimeFees: { total: { usd: "1" } },
        }],
        hasNext: false,
    }),
  });
  assert.deepEqual(conflicting, { status: "conflict", reason: "pnl_usd_conflict" });

  let recordedPayload = null;
  let closeNormalized = false;
  const dependencies = {
    listPending: () => [marker],
    getTracked: () => tracked,
    scanPositions: async () => scan,
    getAccountInfo: async () => null,
    getSettlement: async () => settlement,
    recordPerformanceImpl: async (value) => {
      recordedPayload = value;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { success: true, recorded: true };
    },
    recordCloseImpl: () => { closeNormalized = true; },
    walletAddress: wallet,
  };
  const delayed = await dlmm.reconcilePendingCloseAccounting({ ...dependencies,
    getSettlement: async () => ({ status: "unavailable", reason: "settlement_timeout" }),
    recordPerformanceImpl: async () => { assert.fail("pending settlement must not fabricate PnL"); },
  });
  assert.equal(delayed.outcomes[0].outcome, "evidence_unavailable");
  assert.equal(delayed.outcomes[0].retryable, true);
  const first = dlmm.reconcilePendingCloseAccounting(dependencies);
  const second = dlmm.reconcilePendingCloseAccounting(dependencies);
  assert.equal(first, second);
  const result = await first;
  assert.equal(result.outcomes[0].outcome, "recorded");
  assert.equal(recordedPayload.close_attempt_id, marker.close_attempt_id);
  assert.equal(closeNormalized, true);

  const stillOpen = await dlmm.reconcilePendingCloseAccounting({
    ...dependencies,
    scanPositions: async () => ({ ...scan, positions: [{ position }], total_positions: 1, source_observed_at: new Date().toISOString() }),
  });
  assert.equal(stillOpen.outcomes[0].outcome, "still_open");

  const wrongWalletScan = await dlmm.reconcilePendingCloseAccounting({
    ...dependencies,
    scanPositions: async () => ({ ...scan, wallet: "another-wallet", source_observed_at: new Date().toISOString() }),
  });
  assert.equal(wrongWalletScan.outcomes[0].outcome, "evidence_unavailable");

  const accountPresent = await dlmm.reconcilePendingCloseAccounting({ ...dependencies, getAccountInfo: async () => ({ owner: "other" }) });
  assert.equal(accountPresent.outcomes[0].outcome, "evidence_conflict");

  for (const conflictingPosition of [
    { owner: "wrong" },
    { poolAddress: "wrong" },
    { status: "open" },
  ]) {
    const conflictResult = await dlmm.getAuthoritativeClosedSettlement({
      walletAddress: wallet,
      poolAddress: pool,
      positionAddress: position,
      fetchImpl: async () => jsonResponse({
          positions: [{
            positionAddress: position,
            ...conflictingPosition,
            allTimeDeposits: { total: { usd: "100" } },
            allTimeWithdrawals: { total: { usd: "100" } },
            allTimeFees: { total: { usd: "1" } },
          }],
          hasNext: false,
      }),
    });
    assert.equal(conflictResult.status, "conflict");
  }

  let committedAfterAbort = false;
  const abortController = new AbortController();
  const cancelled = dlmm.reconcilePendingCloseAccounting({
    ...dependencies,
    signal: abortController.signal,
    getSettlement: async () => {
      abortController.abort();
      return settlement;
    },
    recordPerformanceImpl: async () => { committedAfterAbort = true; return { success: true }; },
  });
  await cancelled;
  assert.equal(committedAfterAbort, false);

  const persistenceFailure = await dlmm.reconcilePendingCloseAccounting({
    ...dependencies,
    recordPerformanceImpl: async () => ({ success: false, retryable: true, reason: "lock busy" }),
  });
  assert.equal(persistenceFailure.outcomes[0].retryable, true);

  assert.equal(dlmm.buildRecoveredPerformancePayload({
    marker,
    tracked: { ...tracked, out_of_range_since: "invalid" },
    settlement,
  }), null);

  const normalizationWarning = await dlmm.reconcilePendingCloseAccounting({
    ...dependencies,
    recordCloseImpl: () => { throw new Error("state projection failed"); },
  });
  assert.equal(normalizationWarning.outcomes[0].outcome, "recorded");
  assert.equal(normalizationWarning.outcomes[0].warnings.length, 1);

  const booleanSettlement = await dlmm.getAuthoritativeClosedSettlement({
    walletAddress: wallet,
    poolAddress: pool,
    positionAddress: position,
    fetchImpl: async () => jsonResponse({
        positions: [{
          positionAddress: position,
          allTimeDeposits: { total: { usd: true } },
          allTimeWithdrawals: { total: { usd: "1" } },
          allTimeFees: { total: { usd: "0" } },
        }],
        hasNext: false,
    }),
  });
  assert.equal(booleanSettlement.status, "invalid");

  const old = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
  fs.writeFileSync(process.env.MERIDIAN_STATE_PATH, JSON.stringify({
    positions: {
      retained: { closed: true, closed_at: old },
      removed: { closed: true, closed_at: old },
    },
    recentEvents: [],
  }));
  assert.equal(state.pruneClosedPositions({ retainPositions: ["retained"] }), 1);
  const afterPrune = JSON.parse(fs.readFileSync(process.env.MERIDIAN_STATE_PATH, "utf8"));
  assert.ok(afterPrune.positions.retained);
  assert.equal(afterPrune.positions.removed, undefined);

  console.log("pending close reconciliation tests passed");
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
