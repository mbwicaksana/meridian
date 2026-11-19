import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-v212-sl-callers-"));
process.env.MERIDIAN_STATE_PATH = path.join(tmp, "state.json");
process.env.DRY_RUN = "true";

const { buildTriggerSnapshot, confirmAutomaticStopLoss } = await import("../index.js");
const state = await import("../state.js");
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "index.js"), "utf8");
const threshold = -30;
const at = (seconds) => new Date(Date.UTC(2026, 6, 24, 12, 0, seconds)).toISOString();
const scan = (positions, overrides = {}) => ({
  positions,
  total_positions: positions.length,
  complete: true,
  partial: false,
  scan_complete: true,
  scan_error: null,
  scan_id: positions[0]?.scan_id ?? "scan-empty",
  ...overrides,
});
const position = (address, id, seconds, pnlPct = -31, overrides = {}) => ({
  position: address,
  pair: "TEST-SOL",
  pnl_pct: pnlPct,
  source_observation_id: id,
  source_observed_at: at(seconds),
  observed_at: at(seconds + 20),
  scan_id: `scan-${id}`,
  scan_complete: true,
  ...overrides,
});
const observe = (p, caller, envelope = scan([p]), exit = null) => confirmAutomaticStopLoss({
  productionPosition: p,
  scanMetadata: envelope,
  caller,
  exit,
  stopLossPct: threshold,
});
const track = (address) => state.trackPosition({ position: address, pool: `pool-${address}` });

try {
  track("scheduled-first");
  const first = position("scheduled-first", "obs-1", 1);
  assert.equal(observe(first, "scheduled_management"), null, "first observation must not be executable");
  assert.equal(state.getTrackedPosition(first.position).pending_stop_loss_count, 1);
  assert.equal(observe(first, "pnl_poller"), null, "same observation across callers must deduplicate");
  assert.equal(state.getTrackedPosition(first.position).pending_stop_loss_count, 1);
  const confirmed = observe(position(first.position, "obs-2", 2), "pnl_poller");
  assert.deepEqual({
    action: confirmed.action,
    exit_action: confirmed.exit_action,
    source_observation_id: confirmed.source_observation_id,
    source_observed_at: confirmed.source_observed_at,
    scan_id: confirmed.scan_id,
    caller: confirmed.caller,
  }, {
    action: "CLOSE",
    exit_action: "STOP_LOSS",
    source_observation_id: "obs-2",
    source_observed_at: at(2),
    scan_id: "scan-obs-2",
    caller: "pnl_poller",
  });
  assert.equal(observe(position(first.position, "obs-2", 3), "scheduled_management"), null,
    "confirming observation must not become a new first observation in the other caller");

  track("poller-first");
  assert.equal(observe(position("poller-first", "poll-1", 1), "pnl_poller"), null);
  assert.equal(observe(position("poller-first", "poll-2", 2), "scheduled_management")?.caller, "scheduled_management");

  track("recovery");
  assert.equal(observe(position("recovery", "loss", 1), "scheduled_management"), null);
  assert.equal(observe(position("recovery", "recovered", 2, -29), "pnl_poller", undefined, null), null);
  assert.equal(state.getTrackedPosition("recovery").pending_stop_loss_count, 0, "reliable recovery must clear pending SL");
  assert.equal(observe(position("recovery", "loss-again", 3), "pnl_poller"), null, "recovery requires a fresh pair");

  track("quality");
  for (const [name, p, envelope] of [
    ["missing id", position("quality", "", 1), null],
    ["missing time", position("quality", "bad-time", 2, -31, { source_observed_at: "", observed_at: "" }), null],
    ["non-finite pnl", position("quality", "bad-pnl", 3, NaN), null],
    ["incomplete scan", position("quality", "partial", 4), { complete: false }],
    ["malformed scan count", position("quality", "bad-count", 5), { total_positions: 2 }],
  ]) {
    const fullScan = envelope ? scan([p], envelope) : scan([p]);
    assert.equal(observe(p, "scheduled_management", fullScan), null, name);
  }
  assert.equal(state.getTrackedPosition("quality").pending_stop_loss_count, 0);

  track("suspicious");
  assert.equal(observe(position("suspicious", "sus-1", 1, -31, { pnl_pct_suspicious: true }), "pnl_poller"), null);
  assert.equal(observe(position("suspicious", "sus-2", 2, -31, { pnl_pct_suspicious: true }), "scheduled_management")?.exit_action, "STOP_LOSS");

  track("fallbacks");
  const fallback = position("fallbacks", "fallback-1", 1, -31, { source_observed_at: undefined });
  assert.equal(observe(fallback, "scheduled_management"), null);
  assert.equal(state.getTrackedPosition("fallbacks").pending_stop_loss_observed_at, fallback.observed_at);
  const snapshot = buildTriggerSnapshot({
    ...fallback,
    source_observation_id: "position-source",
    source_observed_at: at(5),
    scan_id: "position-scan",
  });
  assert.equal(snapshot.trigger_source_observation_id, "position-source");
  assert.equal(snapshot.trigger_source_observed_at, at(5));
  assert.equal(snapshot.trigger_scan_id, "position-scan");
  const structured = buildTriggerSnapshot(fallback, { action: "CLOSE", exit_action: "STOP_LOSS" });
  assert.equal(structured.trigger_exit_action, "STOP_LOSS");
  assert.equal(snapshot.trigger_observation_id, "position-source");
  assert.equal(snapshot.trigger_observed_at, at(5));

  const helperCalls = (source.match(/confirmAutomaticStopLoss\(\{/g) || []).length - 1;
  assert.equal(helperCalls, 2, "scheduled management and poller must share the confirmer");
  assert.ok(!source.includes('return { action: "CLOSE", rule: 1, reason: "stop loss" }'));

  console.log("v2.1.2 automatic stop-loss callers: passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
