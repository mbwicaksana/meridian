import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-v211-state-"));
process.env.MERIDIAN_STATE_PATH = path.join(tmp, "state.json");
process.env.MERIDIAN_GUARD_EVENT_PATH = path.join(tmp, "guard-events.jsonl");

const state = await import("../state.js");
const guard = await import("../tools/continuing-deterioration.js");
const events = await import("../logger.js");

try {
  const defaults = state.FAR_BELOW_STATE_DEFAULTS;
  assert.equal(defaults.far_below_schema_version, 1);
  for (const key of ["far_below_pending_branch", "far_below_pending_branch_confirm_count", "far_below_pending_branch_started_at", "far_below_last_observed_at"]) {
    assert.ok(Object.hasOwn(defaults, key), key);
  }

  state.trackPosition({ position: "position-1", pool: "pool-1" });
  const baselineAt = new Date(Date.now() - 1_000).toISOString();
  const watch = {
    ...guard.getInitialWatchState({ episodeId: "episode-1", configRevision: "revision-1", tickId: "1", movePct: 12, pnlPct: -10, ts: baselineAt }),
    far_below_range_signature: "100:200:100",
  };
  assert.equal(state.mutateFarBelowWatch("position-1", watch).status, "persisted");
  assert.equal(state.mutateFarBelowWatch("position-1", watch).status, "unchanged");
  assert.equal(state.mutateFarBelowWatch("position-1", { unknown: true }).code, "unknown_keys");
  assert.equal(state.mutateFarBelowWatch("position-1", { far_below_recovery_confirm_count: -1 }).code, "invalid_resulting_state");
  assert.equal(state.mutateFarBelowWatch("position-1", { far_below_last_observation_id: "obs-2" }, { expectedObservationId: null }).status, "persisted");
  assert.equal(state.mutateFarBelowWatch("position-1", { far_below_recovery_confirm_count: 1 }, { expectedObservationId: null }).code, "stale_observation");

  const stored = JSON.parse(fs.readFileSync(process.env.MERIDIAN_STATE_PATH, "utf8"));
  stored.positions["position-1"].far_below_schema_version = 2;
  fs.writeFileSync(process.env.MERIDIAN_STATE_PATH, JSON.stringify(stored));
  assert.equal(state.readValidatedFarBelowWatch("position-1").status, "cleared");

  const config = guard.validateGuardConfig({ continuingDeteriorationMode: "shadow" }).config;
  const branchWatch = { ...watch, far_below_baseline_adverse_update_count: 2 };
  const position = (active, pnl) => ({
    active_bin: active, lower_bin: 100, upper_bin: 200, bin_step: 100, pnl_pct: pnl, pnl_usd: -10,
    token_price_usd: 0.001, sol_price_usd: 100, token_amount: 50000, sol_amount: 0,
    token_value_usd: 50, sol_value_usd: 0, pnl_pct_suspicious: false, deposits_missing: false, price_missing: false,
  });
  const first = guard.evaluateGuard({ position: position(75, -21), watch: branchWatch, guardConfig: config, tickId: "2", observationTs: new Date().toISOString() });
  assert.equal(first.decision, "BRANCH_PENDING");
  assert.equal(first.state_updates.far_below_pending_branch_confirm_count, 1);
  const identical = guard.evaluateGuard({ position: position(75, -21), watch: { ...branchWatch, ...first.state_updates }, guardConfig: config, tickId: "3", observationTs: new Date(Date.now() + 1).toISOString(), now: Date.now() + 2 });
  assert.equal(identical.decision, "PAUSE");
  assert.deepEqual(identical.state_updates, {});
  const second = guard.evaluateGuard({ position: position(74, -22), watch: { ...branchWatch, ...first.state_updates }, guardConfig: config, tickId: "3", observationTs: new Date(Date.now() + 1).toISOString(), now: Date.now() + 2 });
  assert.equal(second.decision, "CLOSE_CANDIDATE");
  assert.equal(second.branch, guard.DECISION_CODE.FAST);
  const noDuplicateTrigger = guard.evaluateGuard({ position: position(73, -23), watch: { ...branchWatch, ...second.state_updates, far_below_trigger_emitted_branch: second.branch, far_below_trigger_emitted_baseline_tick_id: branchWatch.far_below_baseline_tick_id }, guardConfig: config, tickId: "opaque_a", observationTs: new Date(Date.now() + 2).toISOString(), now: Date.now() + 3 });
  assert.equal(noDuplicateTrigger.decision, "MONITOR");
  const opaqueLater = guard.evaluateGuard({ position: position(72, -24), watch: { ...branchWatch, ...first.state_updates }, guardConfig: config, tickId: "opaque_a", observationTs: new Date(Date.now() + 2).toISOString(), now: Date.now() + 3 });
  assert.notEqual(opaqueLater.decision, "PAUSE");
  const staleInRange = guard.evaluateGuard({ position: position(100, -10), watch: branchWatch, guardConfig: config, tickId: "1", observationTs: new Date(Date.now() - 60_000).toISOString(), now: Date.now() });
  assert.equal(staleInRange.decision, "PAUSE");
  assert.deepEqual(staleInRange.state_updates, {});
  const adverseWatch = {
    ...branchWatch,
    far_below_last_adverse_active_bin: 75,
    far_below_last_adverse_move_pct: 20,
    far_below_last_adverse_pnl_pct: -20,
    far_below_last_observation_fingerprint: "different",
  };
  const adverseNow = Date.now();
  const adverseObservedAt = new Date(adverseNow - 1).toISOString();
  const adverseArgs = { observationId: "obs-new", tickId: "5", now: adverseNow, maxAgeMs: 15_000 };
  assert.equal(guard.isAdverseUpdate(adverseWatch, 20, "bin-only", adverseObservedAt, { ...adverseArgs, currentActiveBin: 74, currentPnlPct: -20 }), true);
  assert.equal(guard.isAdverseUpdate(adverseWatch, 20.25, "move-only", adverseObservedAt, { ...adverseArgs, currentActiveBin: 75, currentPnlPct: -20 }), true);
  assert.equal(guard.isAdverseUpdate(adverseWatch, 20, "pnl-only", adverseObservedAt, { ...adverseArgs, currentActiveBin: 75, currentPnlPct: -21 }), true);
  const ceased = guard.evaluateGuard({ position: position(86, -12), watch: { ...branchWatch, ...first.state_updates }, guardConfig: config, tickId: "4", observationTs: new Date(Date.now() + 2).toISOString(), now: Date.now() + 3 });
  assert.equal(ceased.state_updates.far_below_pending_branch, null);

  const input = { event_type: "FAR_BELOW_FAST_CLOSE_WOULD_TRIGGER", position_address: "position-1", episode_id: "episode-1", source_observation_id: "obs-2", config_revision: "revision-1" };
  assert.equal(events.buildGuardEvent(input).event_id, events.buildGuardEvent(input).event_id);
  assert.equal(events.writeGuardEvent(input).status, "persisted");
  assert.equal(JSON.parse(fs.readFileSync(process.env.MERIDIAN_GUARD_EVENT_PATH, "utf8")).event_schema_version, 1);
  console.log("v2.1.1 state/branch contract: passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
