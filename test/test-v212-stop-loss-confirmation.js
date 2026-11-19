import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-v212-sl-confirmation-"));
process.env.MERIDIAN_STATE_PATH = path.join(tmp, "state.json");

const state = await import("../state.js");
const threshold = -30;
const at = (seconds) => new Date(Date.UTC(2026, 6, 24, 12, 0, seconds)).toISOString();
const observation = (id, seconds, pnlPct = -31, reliable = true) => ({
  sourceObservationId: id,
  sourceObservedAt: at(seconds),
  pnlPct,
  stopLossPct: threshold,
  reliable,
});
const track = (position) => state.trackPosition({ position, pool: `pool-${position}` });

try {
  track("ordered");
  assert.deepEqual(state.registerStopLossObservation("ordered", observation("obs-1", 1)), {
    fire: false, action: null, count: 1,
  });
  assert.deepEqual(state.registerStopLossObservation("ordered", observation("obs-2", 2)), {
    fire: true, action: "STOP_LOSS", count: 2,
  });
  assert.equal(state.registerStopLossObservation("ordered", observation("obs-2", 3)).count, 0,
    "the confirming source must remain deduplicated until a later observation or lifecycle reset");
  assert.equal(state.getTrackedPosition("ordered").pending_stop_loss_count, 0);
  assert.equal(state.getTrackedPosition("ordered").pending_stop_loss_observation_id, "obs-2");
  assert.equal(state.getTrackedPosition("ordered").pending_stop_loss_observed_at, at(2));

  track("cross-caller");
  const poller = state.registerStopLossObservation;
  const management = state.registerStopLossObservation;
  assert.equal(poller("cross-caller", observation("shared", 1)).count, 1);
  assert.equal(management("cross-caller", observation("shared", 2)).count, 1);
  assert.equal(management("cross-caller", observation("next", 3)).fire, true);

  track("ordering");
  state.registerStopLossObservation("ordering", observation("first", 10));
  assert.equal(state.registerStopLossObservation("ordering", observation("first", 11, -20)).count, 1);
  assert.equal(state.registerStopLossObservation("ordering", observation("equal", 10, -20)).count, 1);
  assert.equal(state.registerStopLossObservation("ordering", observation("older", 9, -20)).count, 1);
  assert.equal(state.registerStopLossObservation("ordering", observation("unreliable-recovery", 11, -20, false)).count, 1);
  assert.equal(state.getTrackedPosition("ordering").pending_stop_loss_observation_id, "first");
  assert.equal(state.registerStopLossObservation("ordering", observation("recovered", 11, -29.99)).count, 0);

  assert.equal(state.registerStopLossObservation("ordering", observation("at-threshold", 12, -30)).count, 1);
  assert.equal(state.clearStopLossConfirmation("ordering"), true);
  assert.equal(state.clearStopLossConfirmation("ordering"), false);

  track("quality");
  for (const bad of [
    observation("unreliable", 1, -40, false),
    { ...observation("", 1), sourceObservationId: " " },
    { ...observation("no-time", 1), sourceObservedAt: "" },
    { ...observation("bad-time", 1), sourceObservedAt: "not-a-time" },
    { ...observation("bad-pnl", 1), pnlPct: NaN },
    { ...observation("missing-pnl", 1), pnlPct: null },
    { ...observation("string-pnl", 1), pnlPct: "-31" },
    { ...observation("bad-threshold", 1), stopLossPct: Infinity },
  ]) {
    assert.equal(state.registerStopLossObservation("quality", bad).count, 0);
  }
  assert.equal(state.registerStopLossObservation("quality", observation("suspicious-policy", 2)).count, 1);

  track("close-reset");
  state.registerStopLossObservation("close-reset", observation("before-close", 1));
  state.recordClose("close-reset", "test close");
  assert.equal(state.getTrackedPosition("close-reset").pending_stop_loss_count, 0);

  track("retrack-reset");
  state.registerStopLossObservation("retrack-reset", observation("before-retrack", 1));
  state.trackPosition({ position: "retrack-reset", pool: "replacement-pool" });
  assert.equal(state.getTrackedPosition("retrack-reset").pending_stop_loss_count, 0);

  track("old-identity");
  track("new-identity");
  state.registerStopLossObservation("old-identity", observation("old", 1));
  state.registerStopLossObservation("new-identity", observation("new", 1));
  state.recordRebalance("old-identity", "new-identity");
  assert.equal(state.getTrackedPosition("old-identity").pending_stop_loss_count, 0);
  assert.equal(state.getTrackedPosition("new-identity").pending_stop_loss_count, 0);

  track("non-sl");
  assert.equal(state.registerExitSignal("non-sl", "LOW_YIELD", 2).fire, false);
  assert.equal(state.registerExitSignal("non-sl", "LOW_YIELD", 2).fire, true);

  console.log("v2.1.2 shared stop-loss confirmation: passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
