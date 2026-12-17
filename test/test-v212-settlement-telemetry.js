import assert from "node:assert/strict";

const { buildPnlTickSnapshot } = await import("../logger.js");
const { buildCloseSettlementTelemetry, normalizeDlmmCloseSummary } = await import("../tools/dlmm.js");

const position = {
  position: "Position111111111111111111111111111111111",
  pool: "Pool111111111111111111111111111111111111111",
  lower_bin: 100,
  upper_bin: 120,
  active_bin: 99,
  bin_step: 80,
  pnl_pct: -12.5,
  pnl_true_usd: -25,
  total_value_true_usd: 175,
  unclaimed_fees_true_usd: 2,
  collected_fees_true_usd: 3,
  price_x_usd_raw: 0.5,
  sol_usd_raw: 150,
  pnl_inputs_raw: { x_human: 10, y_human: 1, price_x_usd: 0.5, sol_usd: 150 },
  pnl_pct_suspicious: false,
  price_missing_raw: false,
  deposits_missing_raw: false,
  source_observation_id: "obs-1",
  source_observed_at: "2026-07-24T12:00:00.000Z",
  scan_id: "scan-1",
  scan_complete: true,
  scan_error: null,
};
const tick = buildPnlTickSnapshot(position, { far_below_state: "WATCHING_FAR_BELOW" }, "tick-1");
assert.equal(tick.bin_step, 80);
assert.equal(tick.range_signature, "100:120:80");
assert.equal(tick.source_observation_id, "obs-1");
assert.equal(tick.source_observed_at, position.source_observed_at);
assert.equal(tick.scan_id, "scan-1");
assert.equal(tick.scan_complete, true);
assert.equal(tick.scan_error, null);
assert.equal(typeof tick.content_fingerprint, "string");
assert.equal(tick.far_below_state, "WATCHING_FAR_BELOW");

const triggerSnapshot = {
  trigger_id: "trigger-1",
  trigger_ts: "2026-07-24T12:00:01.000Z",
  trigger_branch: "CONTINUING_DETERIORATION_BELOW_FAST",
  trigger_pnl_pct: -12.5,
  trigger_pnl_usd: -25,
  trigger_source_observation_id: "obs-trigger",
  trigger_source_observed_at: "2026-07-24T12:00:00.000Z",
};
const authoritative = buildCloseSettlementTelemetry({
  triggerSnapshot,
  settledPnlPct: -10,
  settledPnlUsd: -20,
  closedApiSupplied: true,
});
assert.deepEqual(authoritative, {
  trigger_pnl_sol: null,
  trigger_pnl_currency: null,
  trigger_pnl_pct: -12.5,
  trigger_pnl_usd: -25,
  trigger_id: "trigger-1",
  trigger_time: "2026-07-24T12:00:01.000Z",
  trigger_observation_id: "obs-trigger",
  trigger_observed_at: "2026-07-24T12:00:00.000Z",
  settled_pnl_pct: -10,
  settled_pnl_usd: -20,
  settlement_status: "authoritative",
  settlement_source: "meteora_closed_api",
  cached_fallback_used: false,
  close_class: "CONTINUING_DETERIORATION_BELOW",
  decision_code: "CONTINUING_DETERIORATION_BELOW_FAST",
});

const provisional = normalizeDlmmCloseSummary({
  cachedCloseSnapshot: { pnl_true_usd: -22, pnl_pct: -11 },
  triggerSnapshot,
  cachedFallbackUsed: true,
});
assert.equal(provisional.pnl_pct, -11);
assert.equal(provisional.pnl_usd, -22);
assert.equal(provisional.settled_pnl_pct, -11);
assert.equal(provisional.settled_pnl_usd, -22);
assert.equal(provisional.settlement_status, "provisional");
assert.equal(provisional.settlement_source, "cached_pre_close_snapshot");
assert.equal(provisional.cached_fallback_used, true);
assert.equal(provisional.trigger_id, "trigger-1");
assert.equal(provisional.trigger_time, triggerSnapshot.trigger_ts);

const stopLoss = buildCloseSettlementTelemetry({
  triggerSnapshot: { trigger_action: "CLOSE", trigger_exit_action: "STOP_LOSS", trigger_reason: "Stop loss: PnL -30%" },
});
assert.equal(stopLoss.close_class, "STOP_LOSS");
assert.equal(stopLoss.decision_code, "STOP_LOSS");
assert.equal(buildCloseSettlementTelemetry({ triggerSnapshot: { trigger_action: "CLOSE" } }).close_class, null);

console.log("v2.1.2 settlement telemetry: passed");
