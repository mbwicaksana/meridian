// Source functions run with serialized synthetic state, never live application imports.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import * as authority from "../positive-exit-authority.js";
import { effectiveTrailingTrigger, normalizeTrailingTiers, legacyTrailingTiers } from '../trailing-tiers.js';

export const source = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
export function functionSource(file, name) {
  const text = source(file);
  const matches = [...text.matchAll(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "gm"))];
  assert.equal(matches.length, 1, `${file}:${name} must be unique`);
  const start = matches[0].index;
  const closing = /^}\s*$/m.exec(text.slice(start));
  const end = closing ? start + closing.index : -1;
  assert.ok(end > start, `${name} must have a top-level closing brace`);
  return text.slice(start, end + 1).replace(/^export /, "");
}
export function install(context, file, names) {
  vm.runInContext(names.map((name) => functionSource(file, name)).join("\n"), context, { timeout: 1000 });
}
export const EPOCH = Date.parse("2026-09-01T12:00:00Z");
export const clone = (value) => JSON.parse(JSON.stringify(value));
export const tracked = (extra = {}) => ({
  position: "p", owner_wallet: "wallet", pool: "pool", deployed_at: new Date(EPOCH - 240 * 60_000).toISOString(),
  closed: false, closed_at: null, notes: [], peak_pnl_pct: 2, peak_authority_version: authority.PEAK_AUTHORITY_VERSION,
  trailing_active: true, close_intent_active: false, amount_sol: 3, initial_value_usd: 100,
  lifecycle_generation: 2, exposure_attempt_id: "deploy-1", ...extra,
});
export const management = (extra = {}) => ({
  trailingTakeProfit: true, trailingTriggerPct: 1, trailingDropPct: 0.75, solMode: false,
  pnlSanityMaxDiffPct: 5, stopLossPct: -12, outOfRangeWaitMinutes: 30,
  minFeePerTvl24h: 1, minAgeBeforeYieldCheck: 45, minClaimAmount: 10,
  stagnationExitEnabled: true, stagnationPeakPct: 1, stagnationMinAgeMinutes: 120, stagnationMaxAgeMinutes: 240,
  ...extra,
});
export const observation = (id, pnl = 1.2, extra = {}) => ({
  position: "p", source_observation_id: id, source_observed_at: new Date(EPOCH).toISOString(),
  pnl_pct: pnl, pnl_pct_derived: pnl, reported_pnl_pct: pnl, total_value_usd: 100,
  scan_complete: true, valuation_complete: true, reported_pnl_authority_valid: true,
  in_range: true, fee_per_tvl_24h: 10, age_minutes: 240, ...extra,
});
export function memory(position = tracked()) {
  let stored = { positions: { p: clone(position) }, recentEvents: [] };
  let now = EPOCH;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const context = vm.createContext({
    ...authority, effectiveTrailingTrigger, normalizeTrailingTiers, legacyTrailingTiers, Date: Clock, setTimeout, clearTimeout,
    load: () => clone(stored), save: (state) => { stored = clone(state); }, log: () => {},
    SYNC_GRACE_MS: 5 * 60_000, MAX_RECENT_EVENTS: 20,
    PATH_SAMPLE_WINDOW_MS: 5 * 60_000, PATH_SAMPLE_LIMIT: 200, _trailingTpGraceUntil: 0,
    STOP_LOSS_CONFIRMATION_DEFAULTS: { pending_stop_loss_count: 0, pending_stop_loss_observation_id: null, pending_stop_loss_observed_at: null },
  });
  install(context, "state.js", [
    "clearPendingPeak", "clearPendingTrailing", "resetStopLossConfirmation", "pushEvent", "recordClose",
    "confirmPeakV215", "evaluateTrailingExitV215", "getDynamicTrailingDrop", "getTrailingStopFloorPct",
    "updatePnlAndCheckExits", "updateLowestPnlObservation", "observePathSample", "isTrailingTpGraceActive",
    "syncOpenPositions", "getTrackedPosition", "getTrackedPositions", "setPendingCloseTrigger",
  ]);
  return { context, snapshot: () => clone(stored), replace: (state) => { stored = clone(state); }, at: (ms) => { now = EPOCH + ms; } };
}
