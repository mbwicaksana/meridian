import assert from "node:assert/strict";
import fs from "node:fs";
import { classifyCrossSource } from "../positive-exit-authority.js";
import { buildPnlTickSnapshot } from "../logger.js";
import {
  _getMeteoraCacheForTests,
  _resetPnlCacheForTests,
  POSITIVE_EXIT_REFRESH_COOLDOWN_MS,
  buildPosition,
  requestMeteoraPnlRefresh,
} from "../tools/pnl.js";

const incident = classifyCrossSource({
  derived_pnl_pct_raw: 3.61,
  reported_pnl_pct_raw: -8.27,
}, 5);
assert.deepEqual(incident, {
  eligible: false,
  block_code: "cross_source_not_comparable",
  reason: "cross_source_not_comparable",
  derived_pnl_pct: 3.61,
  reported_pnl_pct: -8.27,
  diff_pct_points: 11.879999999999999,
  diff: 11.879999999999999,
  sanity_max_diff_pct: 5,
  derived_positive: true,
  reported_positive: false,
  reported_available: true,
});

assert.equal(classifyCrossSource({ pnl_pct_derived: 3.61 }, 5).block_code, "reported_pnl_unavailable");
assert.equal(classifyCrossSource({ pnl_pct: 3.61, pnl_pct_derived: 3.61 }, 5).eligible, false);
assert.equal(classifyCrossSource({ pnl_pct_derived: 8, reported_pnl_pct: 3 }, 5).eligible, true);
assert.equal(classifyCrossSource({ pnl_pct_derived: 8.001, reported_pnl_pct: 3 }, 5).block_code, "cross_source_divergence");
assert.equal(classifyCrossSource({ pnl_pct_derived: 3.61, reported_pnl_pct: 3.5 }, 0).block_code, "invalid_positive_exit_config");

const provenance = {
  reported_pnl_observed_at: "2026-08-08T00:00:00.000Z",
  reported_pnl_cache_status: "cache_hit",
  reported_pnl_cache_age_ms: 247000,
  reported_pnl_cache_ttl_ms: 300000,
  reported_pnl_source: "meteora_pnl_api",
  reported_pnl_generation: 7,
};
const shaped = buildPosition({
  position: "position-1", pool: "pool-1", baseMint: null, decX: 9, decY: 9,
  xRaw: 0, yRaw: 1_036_100_000, feeXRaw: 0, feeYRaw: 0, active: 1, lower: 0, upper: 2,
}, {}, 1, {
  allTimeDeposits: { total: { usd: 1, sol: 1 } },
  allTimeWithdrawals: { total: { usd: 0, sol: 0 } },
  allTimeFees: { total: { usd: 0, sol: 0 } },
  pnlSolPctChange: -8.27,
}, true, provenance);
assert.equal(shaped.reported_pnl_cache_status, "cache_hit");
assert.equal(shaped.reported_pnl_cache_age_ms, 247000);

const missingReported = buildPosition({
  position: "position-2", pool: "pool-2", baseMint: null, decX: 9, decY: 9,
  xRaw: 0, yRaw: 1_036_100_000, feeXRaw: 0, feeYRaw: 0, active: 1, lower: 0, upper: 2,
}, {}, 1, null, true, {
  reported_pnl_observed_at: null,
  reported_pnl_cache_status: null,
  reported_pnl_cache_age_ms: null,
  reported_pnl_cache_ttl_ms: 300000,
  reported_pnl_source: "meteora_pnl_api",
  reported_pnl_generation: null,
  reported_pnl_authority_valid: false,
});
assert.equal(missingReported.reported_pnl_source, "meteora_pnl_api");
assert.equal(missingReported.reported_pnl_authority_valid, false);

const stateSource = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
assert.ok(stateSource.includes('observation?.scan_source === "portfolio"'));
assert.ok(stateSource.includes("Math.max(OBSERVATION_FRESHNESS_MS, 45_000)"));

const snapshot = buildPnlTickSnapshot(shaped, {
  peak_pnl_pct: 2.33,
  pending_peak_confirm_count: 0,
  peak_authority_version: "2.1.15",
}, "tick-1", {}, {
  stage: "peak_candidate",
  audit: incident,
  refresh_status: "requested",
  pending_state_effect: "unchanged",
});
assert.equal(snapshot.pnl_pct_derived, 3.61);
assert.equal(snapshot.reported_pnl_pct, -8.27);
assert.equal(snapshot.positive_exit_block_code, "cross_source_not_comparable");
assert.equal(snapshot.reported_pnl_cache_age_ms, 247000);
assert.equal(snapshot.positive_exit_refresh_status, "requested");

_resetPnlCacheForTests();
const originalFetch = globalThis.fetch;
let fetchCalls = 0;
let resolveFetch;
globalThis.fetch = async () => {
  fetchCalls++;
  await new Promise((resolve) => { resolveFetch = resolve; });
  return { ok: true, json: async () => ({ positions: [{ positionAddress: "position-1", pnlSolPctChange: 3.48 }] }) };
};
try {
  const first = requestMeteoraPnlRefresh({ poolAddress: "pool-1", walletAddress: "wallet-1", positionAddress: "position-1" });
  const shared = requestMeteoraPnlRefresh({ poolAddress: "pool-1", walletAddress: "wallet-1", positionAddress: "position-1" });
  assert.equal(first.status, "requested");
  assert.equal(shared.status, "in_flight");
  assert.equal(first.promise, shared.promise);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetchCalls, 1);
  resolveFetch();
  assert.equal((await first.promise).status, "succeeded");
  assert.equal(_getMeteoraCacheForTests("pool-1").fetchKind, "forced_refresh");
  const cooldown = requestMeteoraPnlRefresh({ poolAddress: "pool-1", walletAddress: "wallet-1", positionAddress: "position-1" });
  assert.equal(cooldown.status, "cooldown");
  assert.equal(POSITIVE_EXIT_REFRESH_COOLDOWN_MS, 30000);
} finally {
  globalThis.fetch = originalFetch;
  _resetPnlCacheForTests();
}

console.log("v2.1.20 positive-exit observability tests passed");
