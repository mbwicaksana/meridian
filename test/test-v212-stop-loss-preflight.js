import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-v212-sl-"));
const configPath = path.join(tmp, "user-config.json");
fs.writeFileSync(configPath, JSON.stringify({
  stopLossPct: -30,
  emergencyPriceDropPct: -30,
  pnlPollIntervalSec: 10,
  dryRun: true,
}));
process.env.MERIDIAN_USER_CONFIG_PATH = configPath;
process.env.MERIDIAN_GMGN_CONFIG_PATH = path.join(tmp, "gmgn-config.json");
process.env.DRY_RUN = "true";
process.chdir(tmp);

let livePositions = [];
global.fetch = async (url) => {
  if (String(url).includes("agentmeridian.xyz") && String(url).includes("position")) {
    return {
      ok: true,
      json: async () => ({ total_positions: livePositions.length, positions: livePositions }),
    };
  }
  if (String(url).includes("portfolio/open")) {
    return {
      ok: true,
      json: async () => livePositions.map((position) => ({
        pool_address: "pool",
        position_address: position.position,
        ...position,
      })),
    };
  }
  return { ok: true, json: async () => ({}), text: async () => "" };
};

const {
  CONTINUING_DETERIORATION_RELEASE_CAPABILITY,
  evaluateStopLossClosePreflight,
  executeTool,
} = await import("../tools/executor.js");
const { config } = await import("../config.js");

const NOW = Date.parse("2026-07-24T12:00:00.000Z");
const POSITION = "position-v212";
const automatic = (overrides = {}) => ({
  position_address: POSITION,
  exit_action: "STOP_LOSS",
  reason: "Stop loss: stale PnL -50% threshold -12% recovered -5%",
  trigger_snapshot: {
    trigger_pnl_pct: -50,
    trigger_pnl_usd: -99,
    settlement_status: "provisional",
  },
  ...overrides,
});
const position = (overrides = {}) => ({
  position: POSITION,
  pnl_pct: -31,
  observed_at: new Date(NOW).toISOString(),
  ...overrides,
});
const scan = (positions = [position()], overrides = {}) => ({
  positions,
  total_positions: positions.length,
  complete: true,
  partial: false,
  scan_complete: true,
  observed_at: new Date(NOW).toISOString(),
  ...overrides,
});
const evaluate = (overrides = {}) => evaluateStopLossClosePreflight({
  args: automatic(),
  scan: scan(),
  stopLossPct: -30,
  now: NOW,
  pollIntervalSec: 10,
  ...overrides,
});

assert.equal(CONTINUING_DETERIORATION_RELEASE_CAPABILITY.continuingDeteriorationClose, false);

assert.equal(evaluate().code, "pass");
assert.equal(evaluate({ scan: scan([position({ pnl_pct: -30 })]) }).code, "pass");
assert.equal(evaluate({ scan: scan([position({ pnl_pct: -31, pnl_pct_suspicious: true })]) }).code, "pass");
assert.equal(evaluate({ stopLossPct: NaN }).code, "blocked_invalid_threshold");
assert.equal(evaluate({ stopLossPct: "-30" }).code, "blocked_invalid_threshold");
assert.equal(evaluate({ scan: null }).code, "blocked_incomplete_scan");
assert.equal(evaluate({ scan: scan([], { error: "failed" }) }).code, "blocked_incomplete_scan");
assert.equal(evaluate({ scan: scan([], { complete: false }) }).code, "blocked_incomplete_scan");
assert.equal(evaluate({ scan: scan([], { partial: true }) }).code, "blocked_incomplete_scan");
assert.equal(evaluate({ scan: scan([], { _wideRangeIncomplete: true }) }).code, "blocked_incomplete_scan");
assert.equal(evaluate({ scan: scan([], { positions: "bad" }) }).code, "blocked_incomplete_scan");
assert.equal(evaluate({ scan: scan([], { total_positions: 1 }) }).code, "blocked_malformed_scan");
assert.equal(evaluate({ scan: scan([], { observed_at: new Date(NOW - 31_000).toISOString() }) }).code, "blocked_stale_scan");
assert.equal(evaluate({ scan: scan() , now: NOW - 1 }).code, "blocked_stale_scan");
assert.equal(evaluate({ scan: scan([]) }).code, "already_closed");
assert.equal(evaluate({ scan: scan([position({ pnl_pct: null })]) }).code, "blocked_missing_pnl");
assert.equal(evaluate({ scan: scan([position({ pnl_pct: "-31" })]) }).code, "blocked_missing_pnl");
assert.equal(evaluate({ scan: scan([position({ pnl_pct: -29 })]) }).code, "blocked_recovered");
assert.equal(evaluate({ scan: scan([position({ pnl_pct: -31, observed_at: new Date(NOW - 31_000).toISOString() })]) }).code, "blocked_stale_position");

for (const staleText of ["-50", "-12", "-5"]) {
  const args = { position_address: POSITION, reason: `Stop loss PnL ${staleText}%` };
  assert.equal(evaluate({ args, scan: scan([position({ pnl_pct: -40 })]) }).code, "not_applicable");
  assert.equal(evaluate({
    args: automatic({ reason: `Stop loss PnL ${staleText}%` }),
    scan: scan([position({ pnl_pct: -29 })]),
  }).code, "blocked_recovered");
}
assert.equal(evaluate({
  args: automatic({
    exit_action: undefined,
    trigger_snapshot: { trigger_action: "CLOSE", trigger_reason: "historical stop loss at -50%" },
  }),
  scan: scan([position({ pnl_pct: -29 })]),
}).code, "blocked_recovered");
assert.equal(evaluate({
  args: automatic({ exit_action: undefined, trigger_snapshot: { trigger_action: "STOP_LOSS", trigger_pnl_pct: -5 } }),
}).code, "pass");
assert.equal(evaluate({
  args: automatic({ reason: "take profit", trigger_snapshot: { trigger_action: "STOP_LOSS", trigger_pnl_pct: 99 } }),
}).code, "pass");

// Exercise the integrated failed-scan safety/audit path with isolated config
// and logs. The pure evaluator above covers authoritative empty scans.
livePositions = [];
config.pnl.source = "legacy";
config.api.lpAgentRelayEnabled = true;
const blocked = await executeTool("close_position", automatic({
  trigger_pnl_pct: -50,
  settled_pnl_pct: -44,
  settlement_status: "authoritative",
}));
assert.equal(blocked.blocked, true, JSON.stringify(blocked));
assert.equal(blocked.preflight.code, "blocked_incomplete_scan");

const actionsFile = path.join(tmp, "logs", `actions-${new Date().toISOString().slice(0, 10)}.jsonl`);
const actions = fs.readFileSync(actionsFile, "utf8").trim().split("\n").map(JSON.parse);
const audit = actions.at(-1);
assert.equal(audit.success, false);
assert.equal(audit.args.trigger_pnl_pct, -50);
assert.equal(audit.args.settled_pnl_pct, -44);
assert.equal(audit.args.settlement_status, "authoritative");
assert.equal(audit.result.preflight.code, "blocked_incomplete_scan");

fs.rmSync(tmp, { recursive: true, force: true });
console.log("v2.1.2 automatic stop-loss executor preflight: passed");
