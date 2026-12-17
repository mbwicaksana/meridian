import assert from "node:assert/strict";
import { walletWriter } from '../wallet-write.js';
import { test } from "node:test";
import { memory, tracked, install, EPOCH } from "./test-v280-state-harness.js";

function adapter(position = tracked(), { evidence, settled = false, pending = [] } = {}) {
  const h = memory(position);
  const calls = { exact: 0, accounting: 0, protection: 0 };
  Object.assign(h.context, {
    walletWriter, POSITIONS_CACHE_TTL: 300_000, _positionSyncInflight: new Map(), _positionsCacheAt: 0,
    _positionDiscovery: new Map(), _positionProtection: new Map(),
    verifyTrackedPosition: async () => { calls.exact++; return evidence; },
    refreshOmittedPositionProtection: async () => { calls.protection++; },
    LESSONS_FILE: "synthetic-ledger", readFileSync: () => JSON.stringify({
      performance: settled ? [{ position: "p" }] : [], performance_pending: pending,
    }),
    beginPerformancePending: () => { calls.accounting++; return { success: true }; },
  });
  install(h.context, "tools/dlmm.js", ["isDefinitivePositionScan", "syncDefinitivePositionScan", "positionRecoveryAccountingConflict", "trackedPositionIdentity"]);
  const scan = (positions) => ({ wallet: "wallet", positions, total_positions: positions.length,
    source: "portfolio", complete: true, partial: false, scan_complete: true,
    source_observed_at: new Date(EPOCH).toISOString() });
  const sync = async (positions) => {
    const result = scan(positions);
    await h.context.syncDefinitivePositionScan(result);
    await h.context._positionSyncInflight.get("wallet");
    return result;
  };
  return { ...h, calls, sync };
}

test("state + discovery adapter: omitted open or uncertain account cannot free capacity", async () => {
  for (const evidence of [{ verified: true, closed: false }, { verified: false, reason: "timeout" }]) {
    const h = adapter(tracked(), { evidence });
    const scan = await h.sync([{ position: "unrelated", pool: "other", scan_complete: true }]);
    assert.equal(scan.complete, false);
    assert.equal(scan.positions[0].scan_complete, true);
    assert.equal(h.snapshot().positions.p.closed, false);
    assert.equal(h.calls.exact, 1);
    assert.equal(h.calls.accounting, 0);
    assert.equal(h.calls.protection, evidence.verified ? 1 : 0);
  }
});

test("state + discovery adapter: finalized absence reaches accounting then state closure", async () => {
  const h = adapter(tracked(), { evidence: { verified: true, closed: true, commitment: "finalized" } });
  await h.sync([]);
  assert.equal(h.calls.accounting, 1);
  assert.equal(h.snapshot().positions.p.closed, true);
  assert.equal(h.snapshot().positions.p.close_reason, "state_sync_verified_absence");
});

test("state + discovery adapter: rediscovery honors accounting conflicts and tracked callback identity", async () => {
  for (const conflict of ["none", "durable", "pending", "pool"]) {
    const h = adapter(tracked({ closed: true, close_reason: "state_sync_verified_absence" }), {
      evidence: { verified: true, closed: false }, settled: conflict === "durable",
      pending: conflict === "pending" ? [{ position: "p", close_attempt_id: "submitted" }] : [],
    });
    const scan = await h.sync([{ position: "p", pool: conflict === "pool" ? "wrong" : "pool", scan_complete: true }]);
    assert.equal(h.snapshot().positions.p.closed, conflict !== "none", conflict);
    assert.equal(scan.complete, false, "reconciliation scan never authorizes entry prematurely");
    assert.equal(h.snapshot().positions.p.peak_pnl_pct, 2);
    assert.equal(h.calls.accounting, 0);
  }
});
