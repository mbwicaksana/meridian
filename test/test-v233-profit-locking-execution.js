import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-v233-trailing-"));
const statePath = path.join(temp, "state.json");
process.env.MERIDIAN_STATE_PATH = statePath;

const {
  evaluateTrailingExitV215,
  updatePnlAndCheckExits,
} = await import("../state.js");

const management = {
  trailingTakeProfit: true,
  trailingTriggerPct: 1,
  trailingDropPct: 0.5,
  pnlSanityMaxDiffPct: 5,
};
const pnl = { confirmTicks: 2, maxPnlJumpPerTickPct: 2 };

function writePosition(peak, overrides = {}) {
  fs.writeFileSync(statePath, JSON.stringify({
    positions: {
      position: {
        position: "position",
        pool: "pool",
        closed: false,
        peak_pnl_pct: peak,
        peak_authority_version: "2.1.15",
        trailing_active: false,
        trailing_stop_floor_pct: null,
        close_intent_active: false,
        pending_trailing_started_at: null,
        pending_trailing_confirm_count: 0,
        pending_trailing_observation_id: null,
        ...overrides,
      },
    },
    recentEvents: [],
    lastUpdated: null,
  }));
}

function observation(id, value, overrides = {}) {
  return {
    pnl_pct: value,
    pnl_pct_derived: value,
    reported_pnl_pct: value,
    reported_pnl_authority_valid: true,
    total_value_usd: 300,
    pnl_pct_suspicious: false,
    price_missing: false,
    deposits_missing: false,
    valuation_complete: true,
    scan_complete: true,
    source_observation_id: id,
    ...overrides,
  };
}

writePosition(0.99);
assert.equal(evaluateTrailingExitV215("position", observation("below", 0.49), pnl, management), null);
assert.equal(JSON.parse(fs.readFileSync(statePath)).positions.position.trailing_active, false);

writePosition(1.2);
const first = evaluateTrailingExitV215("position", observation("one", 0.7), pnl, management);
assert.equal(first.action, "TRAILING_TP");
assert.equal(first.needs_confirmation, true);
let stored = JSON.parse(fs.readFileSync(statePath)).positions.position;
assert.equal(stored.trailing_active, true);
assert.equal(stored.trailing_stop_floor_pct, 0.7);
const second = evaluateTrailingExitV215("position", observation("two", 0.7), pnl, management);
assert.equal(second.action, "TRAILING_TP");
assert.equal(second.needs_confirmation, false);

writePosition(1.2);
const aboveFloor = evaluateTrailingExitV215("position", observation("above", 0.71), pnl, management);
assert.equal(aboveFloor, null);
assert.equal(JSON.parse(fs.readFileSync(statePath)).positions.position.trailing_stop_floor_pct, 0.7);

writePosition(1.2);
updatePnlAndCheckExits("position", {
  pnl_pct: 0.71,
  pnl_pct_suspicious: false,
  in_range: true,
}, management);
stored = JSON.parse(fs.readFileSync(statePath)).positions.position;
assert.equal(stored.trailing_active, true, "scheduled evaluator must activate the same tier");
assert.equal(stored.trailing_stop_floor_pct, 0.7, "scheduled evaluator must persist the same floor");

writePosition(5, { trailing_active: true });
evaluateTrailingExitV215("position", observation("five", 3.01), pnl, management);
assert.equal(JSON.parse(fs.readFileSync(statePath)).positions.position.trailing_stop_floor_pct, 3);

writePosition(10, { trailing_active: true });
evaluateTrailingExitV215("position", observation("ten", 7.51), pnl, management);
assert.equal(JSON.parse(fs.readFileSync(statePath)).positions.position.trailing_stop_floor_pct, 7.5);

writePosition(5, { trailing_active: true, trailing_stop_floor_pct: 4.49 });
evaluateTrailingExitV215("position", observation("dynamic-tier", 4.5), pnl, management);
stored = JSON.parse(fs.readFileSync(statePath)).positions.position;
assert.equal(stored.trailing_stop_floor_pct, 3);

writePosition(1.2);
const fabricated = observation("fabricated", -100, {
  pnl_pct_suspicious: true,
  price_missing: true,
  valuation_complete: false,
  total_value_usd: 0,
});
const blocked = evaluateTrailingExitV215("position", fabricated, pnl, management);
assert.equal(blocked.blocked, true);
assert.equal(blocked.reason, "structural_ineligible");

fs.rmSync(temp, { recursive: true, force: true });
console.log("v2.3.3 profit-locking execution tests passed");
