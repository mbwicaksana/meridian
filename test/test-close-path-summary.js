// test/test-close-path-summary.js — v2.7.0 close path shape
// Contract: prds/meridian-v2.7.0-close-path-observability-prd.md
//
// `peak_pnl_pct` and `lowest_pnl_pct` record how far a position travelled but
// not when, for how long, or whether it recovered. These tests cover the
// summary that answers those questions from ticks the agent already processes.

import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-path-"));
process.env.MERIDIAN_STATE_PATH = path.join(stateDir, "state.json");
process.env.MERIDIAN_LESSONS_PATH = path.join(stateDir, "lessons.json");
fs.writeFileSync(process.env.MERIDIAN_STATE_PATH, JSON.stringify({ positions: {} }));

const { observePathSample, buildPathSummary, PATH_SUMMARY_DEFAULTS } = await import("../state.js");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (error) { failed++; console.error(`  ❌ ${name}\n     ${error.message}`); }
}

console.log("\n═══ v2.7.0 Close path summary ═══\n");

const DEPLOY = Date.parse("2026-09-14T10:00:00Z");
const at = (minutes) => DEPLOY + minutes * 60_000;

/** A position carrying the defaults, plus the peak/low the agent tracks. */
function position() {
  return { ...PATH_SUMMARY_DEFAULTS, path_recent_samples: null,
    deployed_at: new Date(DEPLOY).toISOString(), peak_pnl_pct: 0, lowest_pnl_pct: 0 };
}

/** Feed a path, maintaining peak and low exactly as the agent does. */
function feed(pos, samples) {
  for (const [minute, pct] of samples) {
    if (pct > Number(pos.peak_pnl_pct ?? 0)) pos.peak_pnl_pct = pct;
    if (pct < Number(pos.lowest_pnl_pct ?? 0)) pos.lowest_pnl_pct = pct;
    observePathSample(pos, pct, at(minute), DEPLOY);
  }
  return pos;
}

test("T10 peak and trough minutes match the observed path", () => {
  // MIZO's shape: flat, then a fall, then a partial recovery.
  const pos = feed(position(), [
    [0, -0.1], [20, 0.4], [44, 0.43], [60, -2.2], [70, -7.8], [84, -18.5], [95, -2.5], [105, -8.4],
  ]);
  const summary = buildPathSummary(pos);
  assert.equal(summary.peak_at_minute, 44, "the peak is where the high-water mark was set");
  assert.equal(summary.trough_at_minute, 84, "the trough is where the low was set");
  assert.equal(summary.schema_version, 1);
});

test("T11 a suspicious tick is counted but never measured", () => {
  const pos = position();
  feed(pos, [[10, -1], [20, -2]]);
  // A feed failure reads as a total loss. It must not become the trough.
  pos.path_ticks_rejected_suspicious = 3;
  const summary = buildPathSummary(pos);
  assert.equal(summary.ticks_rejected_suspicious, 3, "the rejection is disclosed");
  assert.equal(summary.ticks_observed, 2, "only real readings are measured");
  assert.equal(summary.trough_at_minute, 20, "the trough comes from real readings");
  // The caller is the gate: observePathSample is never handed a suspicious tick.
  const src = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
  assert.ok(src.includes("pnl_pct_suspicious === true"), "the gate must remain in place");
});

test("T12 minutes below a threshold count only qualifying spans", () => {
  // Three minutes at -6%, then three at -12%, then back up.
  const pos = feed(position(), [
    [0, 0], [10, -6], [13, -6], [16, -12], [19, -12], [22, -1],
  ]);
  const summary = buildPathSummary(pos);
  // The span from 10 to 22 is below -5%, which is 12 minutes.
  assert.ok(summary.minutes_below_5pct >= 11 && summary.minutes_below_5pct <= 13,
    `expected about 12 minutes below -5%, got ${summary.minutes_below_5pct}`);
  // Only 16 to 22 is below -10%, which is 6 minutes.
  assert.ok(summary.minutes_below_10pct >= 5 && summary.minutes_below_10pct <= 7,
    `expected about 6 minutes below -10%, got ${summary.minutes_below_10pct}`);
  assert.ok(summary.minutes_below_10pct < summary.minutes_below_5pct,
    "a deeper threshold cannot exceed a shallower one");
});

test("T13 a gap in observation does not inflate a span", () => {
  // The agent restarts and the next tick arrives an hour later. That hour is
  // not evidence of anything, so it must not be credited as time underwater.
  const pos = feed(position(), [[0, -8], [90, -8]]);
  const summary = buildPathSummary(pos);
  assert.ok(summary.minutes_below_5pct <= 10,
    `a 90 minute gap must be clamped, got ${summary.minutes_below_5pct}`);
});

test("T14 the largest five-minute fall is found", () => {
  const pos = feed(position(), [
    [0, 0], [10, -1], [12, -3], [14, -9], [30, -10], [31, -10.5],
  ]);
  const summary = buildPathSummary(pos);
  // From -1 at minute 10 to -9 at minute 14 is 8pp inside five minutes.
  assert.ok(summary.max_drop_5min_pp >= 7.9 && summary.max_drop_5min_pp <= 8.1,
    `expected about 8pp, got ${summary.max_drop_5min_pp}`);
  // The slide from -9 to -10.5 spans sixteen minutes and must not count.
  assert.ok(summary.max_drop_5min_pp < 10);
});

test("T15 recovery is measured at close, not at the trough", () => {
  const pos = feed(position(), [
    [0, 0], [40, -18.5], [60, -8.4],
  ]);
  const summary = buildPathSummary(pos);
  // Closed at -8.4 having troughed at -18.5, so 10.1pp was recovered.
  assert.ok(Math.abs(summary.recovery_from_trough_pp - 10.1) < 0.2,
    `expected about 10.1pp recovered, got ${summary.recovery_from_trough_pp}`);

  // A position that never recovered reports zero, not a negative number.
  const sinking = feed(position(), [[0, 0], [20, -5], [40, -12]]);
  assert.equal(buildPathSummary(sinking).recovery_from_trough_pp, 0);
});

test("T16 an unobserved position has no summary at all", () => {
  // Absence must read as unavailable, never as a row of zeros.
  assert.equal(buildPathSummary(position()), null);
  assert.equal(buildPathSummary(null), null);
  assert.equal(buildPathSummary({}), null);
});

test("T17 a thin summary discloses its own evidence base", () => {
  const pos = feed(position(), [[0, -1], [5, -2]]);
  const summary = buildPathSummary(pos);
  assert.equal(summary.ticks_observed, 2, "two ticks is a thin basis and says so");
  assert.equal(summary.ticks_rejected_suspicious, 0);
});

test("T18 the sample ring stays bounded", () => {
  // A long-lived position must not accumulate unbounded state.
  const pos = position();
  for (let minute = 0; minute < 600; minute++) feed(pos, [[minute, -1]]);
  assert.ok(Array.isArray(pos.path_recent_samples));
  assert.ok(pos.path_recent_samples.length <= 200,
    `the ring must stay bounded, got ${pos.path_recent_samples.length}`);
  assert.equal(buildPathSummary(pos).ticks_observed, 600, "every tick is still counted");
});

test("T19 the summary reaches all three settlement paths", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  const occurrences = src.split("path_summary: buildPathSummary(tracked)").length - 1;
  assert.equal(occurrences, 3, `expected 3 settlement paths, found ${occurrences}`);
  const history = fs.readFileSync(path.join(ROOT, "trade-history.js"), "utf8");
  assert.ok(history.includes("path_summary: performance.path_summary ?? null"),
    "the record must persist the summary");
  assert.ok(history.includes('range_time_source: performance.range_time_source ?? "legacy_single_timestamp"'),
    "provenance must default to legacy for older records");
});

fs.rmSync(stateDir, { recursive: true, force: true });
console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
