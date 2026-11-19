import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-v232-trailing-"));
const statePath = path.join(temp, "state.json");
process.env.MERIDIAN_STATE_PATH = statePath;

const {
  classifyCrossSource,
  classifyTrailingCrossSource,
  isStructurallyEligible,
} = await import("../positive-exit-authority.js");
const {
  evaluateDirectTPV215,
  evaluateTrailingExitV215,
} = await import("../state.js");

function writePosition(overrides = {}) {
  fs.writeFileSync(statePath, JSON.stringify({
    positions: {
      pink: {
        position: "pink",
        pool: "pool",
        pool_name: "PINK-SOL",
        closed: false,
        peak_pnl_pct: 1.61,
        peak_authority_version: "2.1.15",
        trailing_active: true,
        trailing_stop_floor_pct: 0.11,
        close_intent_active: false,
        pending_trailing_current_pnl_pct: null,
        pending_trailing_peak_pnl_pct: null,
        pending_trailing_drop_pct: null,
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

function observation(id, pnl = -0.11, overrides = {}) {
  return {
    position: "pink",
    pnl_pct: pnl,
    pnl_pct_derived: pnl,
    reported_pnl_pct: pnl + 0.05,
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

const management = {
  trailingTakeProfit: true,
  trailingTriggerPct: 1,
  trailingDropPct: 0.5,
  pnlSanityMaxDiffPct: 5,
  takeProfitPct: 100,
};
const pnl = { confirmTicks: 2, maxPnlJumpPerTickPct: 2 };

assert.equal(classifyCrossSource(observation("positive", -0.11), 5).eligible, false);
assert.equal(classifyTrailingCrossSource(observation("negative", -0.11), 5).eligible, true);
assert.equal(classifyTrailingCrossSource(observation("mixed", -0.11, { reported_pnl_pct: 0.17 }), 5).eligible, true);
assert.equal(classifyTrailingCrossSource(observation("divergent", -0.11, { reported_pnl_pct: 6 }), 5).block_code, "cross_source_divergence");
assert.equal(classifyTrailingCrossSource(observation("missing", -0.11, { reported_pnl_pct: null }), 5).block_code, "reported_pnl_unavailable");
assert.equal(classifyTrailingCrossSource(observation("authority", -0.11, { reported_pnl_authority_valid: false }), 5).block_code, "reported_pnl_unavailable");
assert.equal(classifyTrailingCrossSource(observation("config", -0.11), 0).block_code, "invalid_trailing_exit_config");
assert.equal(classifyTrailingCrossSource(observation("mode", -0.11), 5).trailing_cross_source_mode, "signed");

writePosition();
const first = evaluateTrailingExitV215("pink", observation("pink-1", -0.11, { reported_pnl_pct: 0.0622 }), pnl, management);
assert.equal(first.action, "TRAILING_TP");
assert.equal(first.needs_confirmation, true);
assert.equal(first.pending_count, 1);
assert.equal(first.audit.trailing_cross_source_mode, "signed");

const duplicate = evaluateTrailingExitV215("pink", observation("pink-1", -0.11, { reported_pnl_pct: 0.0622 }), pnl, management);
assert.equal(duplicate, null);

const second = evaluateTrailingExitV215("pink", observation("pink-2", -0.11, { reported_pnl_pct: 0.1755 }), pnl, management);
assert.equal(second.action, "TRAILING_TP");
assert.equal(second.needs_confirmation, false);
assert.equal(JSON.parse(fs.readFileSync(statePath)).positions.pink.close_intent_active, true);

writePosition();
evaluateTrailingExitV215("pink", observation("drop-1", -0.11), pnl, management);
const recovery = evaluateTrailingExitV215("pink", observation("recovery", 1.2, { reported_pnl_pct: 1.2 }), pnl, management);
assert.equal(recovery, null);
assert.equal(JSON.parse(fs.readFileSync(statePath)).positions.pink.pending_trailing_confirm_count, 0);

writePosition();
const fabricated = observation("bad-price", -100, {
  pnl_pct_derived: -100,
  reported_pnl_pct: -4,
  total_value_usd: 0,
  pnl_pct_suspicious: true,
  price_missing: true,
  valuation_complete: false,
});
assert.equal(isStructurallyEligible(fabricated).eligible, false);
const blocked = evaluateTrailingExitV215("pink", fabricated, pnl, management);
assert.equal(blocked.blocked, true);
assert.equal(blocked.reason, "structural_ineligible");
assert.equal(JSON.parse(fs.readFileSync(statePath)).positions.pink.close_intent_active, false);

writePosition();
const direct = evaluateDirectTPV215("pink", observation("direct-negative", -0.11), pnl, { ...management, takeProfitPct: -1 });
assert.equal(direct?.blocked, true);
assert.equal(direct?.reason, "cross_source_not_comparable");

const stateSource = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
const peakBlock = stateSource.slice(stateSource.indexOf("export function confirmPeakV215"), stateSource.indexOf("export function evaluateTrailingExitV215"));
const trailingBlock = stateSource.slice(stateSource.indexOf("export function evaluateTrailingExitV215"), stateSource.indexOf("export function evaluateDirectTPV215"));
const directBlock = stateSource.slice(stateSource.indexOf("export function evaluateDirectTPV215"), stateSource.indexOf("export function migrateLegacyPeaks"));
assert.ok(peakBlock.includes("classifyCrossSource("));
assert.ok(!peakBlock.includes("classifyTrailingCrossSource("));
assert.ok(trailingBlock.includes("classifyTrailingCrossSource("));
assert.ok(directBlock.includes("classifyCrossSource("));
assert.ok(!directBlock.includes("classifyTrailingCrossSource("));

fs.rmSync(temp, { recursive: true, force: true });
console.log("v2.3.2 signed trailing-floor tests passed");
