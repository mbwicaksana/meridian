// test/test-oor-accounting.js — v2.7.0 out-of-range accounting
// Contract: prds/meridian-v2.7.0-close-path-observability-prd.md
//
// The exit rules read `minutesOutOfRange`, which measures only the excursion
// that is open right now. These tests cover the new accumulator, which measures
// every excursion, and assert that the old value and its consumers are
// untouched.

import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// An isolated state file, so no test can touch the operator's real positions.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-oor-"));
process.env.MERIDIAN_STATE_PATH = path.join(stateDir, "state.json");
process.env.MERIDIAN_LESSONS_PATH = path.join(stateDir, "lessons.json");
fs.writeFileSync(process.env.MERIDIAN_STATE_PATH, JSON.stringify({ positions: {} }));

const state = await import("../state.js");
const { markOutOfRange, markInRange, minutesOutOfRange, totalMinutesOutOfRange, summariseOutOfRange } = state;

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (error) { failed++; console.error(`  ❌ ${name}\n     ${error.message}`); }
}

console.log("\n═══ v2.7.0 Out-of-range accounting ═══\n");

const POSITION = "A".repeat(44);
function freshPosition() {
  const raw = JSON.parse(fs.readFileSync(process.env.MERIDIAN_STATE_PATH, "utf8"));
  raw.positions[POSITION] = {
    position: POSITION, pool: "pool-a", pool_name: "ALPHA-SOL",
    deployed_at: new Date(Date.now() - 60 * 60_000).toISOString(),
    closed: false, out_of_range_since: null,
    out_of_range_minutes_total: 0, out_of_range_excursions: 0,
  };
  fs.writeFileSync(process.env.MERIDIAN_STATE_PATH, JSON.stringify(raw));
}
function readPosition() {
  return JSON.parse(fs.readFileSync(process.env.MERIDIAN_STATE_PATH, "utf8")).positions[POSITION];
}
/** Move the open excursion's start back in time, to simulate elapsed minutes. */
function backdateExcursion(minutes) {
  const raw = JSON.parse(fs.readFileSync(process.env.MERIDIAN_STATE_PATH, "utf8"));
  const pos = raw.positions[POSITION];
  pos.out_of_range_since = new Date(Date.now() - minutes * 60_000).toISOString();
  fs.writeFileSync(process.env.MERIDIAN_STATE_PATH, JSON.stringify(raw));
}

test("T01 a single completed excursion accumulates its duration", () => {
  freshPosition();
  markOutOfRange(POSITION);
  backdateExcursion(12);
  markInRange(POSITION);
  const pos = readPosition();
  assert.ok(Math.abs(pos.out_of_range_minutes_total - 12) < 0.2,
    `expected about 12 minutes, got ${pos.out_of_range_minutes_total}`);
  assert.equal(pos.out_of_range_excursions, 1);
  assert.equal(pos.out_of_range_since, null, "the open excursion must be cleared");
});

test("T02 three excursions accumulate to their sum with a count of three", () => {
  freshPosition();
  for (const minutes of [5, 7, 3]) {
    markOutOfRange(POSITION);
    backdateExcursion(minutes);
    markInRange(POSITION);
  }
  const pos = readPosition();
  assert.ok(Math.abs(pos.out_of_range_minutes_total - 15) < 0.3,
    `expected about 15 minutes, got ${pos.out_of_range_minutes_total}`);
  assert.equal(pos.out_of_range_excursions, 3);
  // The bug this release fixes: the old derivation would report zero here,
  // because no excursion is open at the end.
  assert.equal(minutesOutOfRange(POSITION), 0, "no excursion is open, so the live value is zero");
});

test("T03 an excursion still open at close is counted exactly once", () => {
  freshPosition();
  markOutOfRange(POSITION);
  backdateExcursion(10);
  markInRange(POSITION);          // 10 minutes completed
  markOutOfRange(POSITION);
  backdateExcursion(4);           // 4 minutes still open

  const summary = totalMinutesOutOfRange(POSITION);
  assert.ok(Math.abs(summary.total_minutes - 14) < 0.3,
    `expected about 14 minutes, got ${summary.total_minutes}`);
  assert.ok(Math.abs(summary.open_excursion_minutes - 4) < 0.3);
  assert.equal(summary.excursions, 2, "one completed plus one open");
  // Calling it twice must not double count.
  const again = totalMinutesOutOfRange(POSITION);
  assert.ok(Math.abs(again.total_minutes - summary.total_minutes) < 0.05);
});

test("T04 a position that never leaves range records zero", () => {
  freshPosition();
  const summary = totalMinutesOutOfRange(POSITION);
  assert.equal(summary.total_minutes, 0);
  assert.equal(summary.excursions, 0);
  assert.equal(summary.open_excursion_minutes, 0);
  assert.equal(minutesOutOfRange(POSITION), 0);
});

test("T05 markInRange on an in-range position is a no-op", () => {
  freshPosition();
  markInRange(POSITION);
  const pos = readPosition();
  assert.equal(pos.out_of_range_minutes_total, 0, "no phantom excursion is recorded");
  assert.equal(pos.out_of_range_excursions, 0);
});

test("T06 minutesOutOfRange keeps its original meaning", () => {
  freshPosition();
  markOutOfRange(POSITION);
  backdateExcursion(9);
  // The live value the exit rules read measures only the open excursion.
  assert.equal(minutesOutOfRange(POSITION), 9);
  markInRange(POSITION);
  assert.equal(minutesOutOfRange(POSITION), 0, "a closed excursion is not live time");
  // The accumulator still remembers it.
  assert.ok(totalMinutesOutOfRange(POSITION).total_minutes >= 8.9);
});

test("T07 a legacy position without the accumulator is summarised safely", () => {
  // Positions opened before this release carry neither field.
  const legacy = { out_of_range_since: null };
  const summary = summariseOutOfRange(legacy);
  assert.equal(summary.total_minutes, 0);
  assert.equal(summary.excursions, 0);

  const legacyOpen = { out_of_range_since: new Date(Date.now() - 6 * 60_000).toISOString() };
  const openSummary = summariseOutOfRange(legacyOpen);
  assert.ok(Math.abs(openSummary.total_minutes - 6) < 0.2, "an open excursion is still measured");
  assert.equal(openSummary.excursions, 1);

  // Corrupt values must not produce NaN.
  const corrupt = summariseOutOfRange({ out_of_range_minutes_total: "nonsense", out_of_range_excursions: -3 });
  assert.equal(corrupt.total_minutes, 0);
  assert.equal(corrupt.excursions, 0);
});

test("T08 the settlement helper labels legacy and accumulated records", () => {
  const source = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  assert.ok(source.includes("function outOfRangeObservability("), "the helper must exist");
  assert.ok(source.includes('"legacy_single_timestamp"'), "legacy records must be labelled");
  assert.ok(source.includes('"accumulated"'), "measured records must be labelled");
  // All three settlement paths must carry the new fields.
  const occurrences = source.split("...outOfRangeObservability(tracked)").length - 1;
  assert.equal(occurrences, 3, `expected 3 settlement paths, found ${occurrences}`);
});

test("T09 the learning path is untouched", () => {
  const lessons = fs.readFileSync(path.join(ROOT, "lessons.js"), "utf8");
  // range_efficiency must still be derived from minutes_in_range, unchanged.
  assert.ok(lessons.includes("(perf.minutes_in_range / perf.minutes_held) * 100"),
    "range_efficiency derivation must not change");
  assert.ok(!lessons.includes("out_of_range_minutes_total"),
    "lessons.js must not read the new field");
  const index = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  // Rule 4 must still read the live value, not the accumulator.
  assert.ok(index.includes("(position.minutes_out_of_range ?? 0) >= managementConfig.outOfRangeWaitMinutes"),
    "rule 4 must keep reading minutes_out_of_range");
  assert.ok(!index.includes("out_of_range_minutes_total"),
    "no exit rule may read the accumulator");
});

fs.rmSync(stateDir, { recursive: true, force: true });
console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
