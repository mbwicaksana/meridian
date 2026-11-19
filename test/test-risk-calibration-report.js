import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeBelowMovePct } from "../tools/continuing-deterioration.js";
import { generateRiskCalibrationReport, stableStringify } from "../tools/risk-calibration-report.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORT = path.join(ROOT, "tools/risk-calibration-report.js");
const HISTORICAL_TEST = path.join(ROOT, "test/test-risk-calibration-historical.js");
const LOADER = path.join(ROOT, "test/risk-calibration-import-guard-loader.js");
let passed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

function writeJsonl(dir, name, rows) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, rows.map(JSON.stringify).join("\n") + "\n");
  return file;
}

function forward(overrides = {}) {
  return {
    position: "positionA",
    pool: "poolA",
    pair: "PAIR-SOL",
    source_observation_id: "obs-1",
    source_observed_at: "2026-07-25T00:00:00.000Z",
    content_fingerprint: "fp-1",
    far_below_episode_id: "episode-1",
    far_below_config_revision: "revision-1",
    range_signature: "100:140:100",
    oor_side: "OOR_BELOW",
    below_move_pct: 25,
    active_bin: 70,
    lower_bin: 100,
    upper_bin: 140,
    bin_step: 100,
    pnl_pct: -20,
    pnl_pct_suspicious: false,
    price_missing: false,
    deposits_missing: false,
    far_below_fast_condition: false,
    far_below_sustained_condition: false,
    guard_block_code: null,
    ...overrides,
  };
}

function runForward(rows, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-risk-report-"));
  const snapshots = writeJsonl(dir, "snapshots.jsonl", rows);
  return generateRiskCalibrationReport({ mode: "forward_accepted_shadow", snapshots: [snapshots], actions: [], ...extra });
}

function syntheticHistorical() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-risk-synthetic-history-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  // Invented inputs for the real historical parser, not reconstructed evidence.
  // Columns: identity, bin step, active bins, outcome, settlement, confirmation.
  const cases = [
    ["catastrophic", 100, [71, 72, 71, 70], "catastrophic", -40, "confirmed"],
    ["winner", 50, [60, 60], "settled_winner", 5, "not_confirmed"],
    ["single", 80, [63], "settled_non_winner", -10, "not_confirmed"],
    ["reset", 100, [71, 72, 71], "settled_non_winner", -5, "not_confirmed"],
  ];
  const snapshots = Array.from({ length: 6 }, () => []);
  const positions = cases.map(([name, binStep, bins, outcome, settlement, expected]) => {
    const position = `synthetic-${name}`;
    const pool = `synthetic-pool-${name}`;
    bins.forEach((active_bin, index) => snapshots[index].push({
      position, pool, pair: "SYNTHETIC-SOL",
      timestamp: `2026-01-01T00:00:0${index}.000Z`,
      active_bin, lower_bin: 100, upper_bin: 140,
      pnl_pct: -20, pnl_pct_suspicious: false, price_missing: false, deposits_missing: false,
      // Historical mode must derive distance from bins, not trust forward fields.
      below_move_pct: name === "winner" ? 99 : 0,
    }));
    return {
      position, pool, pair: "SYNTHETIC-SOL", bin_step: binStep,
      range_signature: `100:140:${binStep}`,
      opened_at: "2026-01-01T00:00:00.000Z", closed_at: "2026-01-01T00:01:00.000Z",
      outcome_class: outcome, settled_pnl_pct: settlement, expected_result: expected,
      expected_observation_count: bins.length + (name === "single" ? 1 : 0),
      expected_maximum_below_move_pct: Math.max(...bins.map((bin) => computeBelowMovePct(bin, 100, binStep))),
    };
  });
  // A duplicate in another input file still cannot supply a second observation.
  snapshots[4].push({ ...snapshots[0].find((row) => row.position === "synthetic-single") });
  snapshots[5].push(snapshots[3].pop());
  const inputs = snapshots.map((rows, index) => ({
    kind: "snapshots", file: path.basename(writeJsonl(dir, `synthetic-snapshots-${index}.jsonl`, rows.reverse())),
  }));
  const lessons = "synthetic-lessons.json";
  fs.writeFileSync(path.join(dir, lessons), JSON.stringify({ performance: positions.map((position) => ({
    position: position.position, pnl_pct: position.settled_pnl_pct,
    recorded_at: position.closed_at, close_reason: "synthetic-settlement",
  })) }));
  inputs.push({ kind: "lessons", file: lessons });
  for (const input of inputs) {
    input.sha256 = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, input.file))).digest("hex");
  }
  const manifest = path.join(dir, "synthetic-manifest.json");
  fs.writeFileSync(manifest, JSON.stringify({
    schema_version: 1, description: "Synthetic historical-mode algorithm fixture only", inputs, positions,
    expected_summary: { catastrophic_total: 1, catastrophic_confirmed: 1, settled_winner_total: 1, settled_winner_confirmed: 0 },
  }));
  return { mode: "historical_retrospective", manifest, actions: [] };
}

test("synthetic historical mode is deterministic and distinguishes catastrophes from winners", () => {
  const options = syntheticHistorical();
  const first = generateRiskCalibrationReport(options);
  const second = generateRiskCalibrationReport(options);
  assert.deepEqual(first.summary, {
    observations: 11, positions: 4, candidates: 1,
    catastrophic_total: 1, catastrophic_confirmed: 1, settled_winner_total: 1, settled_winner_confirmed: 0,
  });
  assert.equal(first.position_results.length, 4);
  assert.ok(first.position_results.every((row) => row.observation_count > 0));
  assert.ok(first.position_results.every((row) => row.reliable_observation_count === row.observation_count));
  const winner = first.position_results.find((row) => row.outcome_class === "settled_winner");
  assert.equal(winner.position, "synthetic-winner");
  assert.equal(winner.confirmed, false);
  assert.ok(winner.maximum_observed_below_move_pct < 25);
  assert.equal(stableStringify(first), stableStringify(second));
  const cli = spawnSync(process.execPath, [REPORT, "--mode", options.mode, "--manifest", options.manifest], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout, stableStringify(first));
});

test("synthetic historical confirmation derives the threshold, resets, and rejects duplicates", () => {
  const result = generateRiskCalibrationReport(syntheticHistorical());
  assert.ok(computeBelowMovePct(72, 100, 100) < 25);
  assert.ok(computeBelowMovePct(71, 100, 100) >= 25);
  const candidate = result.candidates[0];
  assert.equal(candidate.position, "synthetic-catastrophic");
  assert.equal(candidate.mode, "historical_retrospective");
  assert.equal(candidate.first_confirming_source_observed_at, "2026-01-01T00:00:02.000Z");
  assert.equal(candidate.final_confirming_source_observed_at, "2026-01-01T00:00:03.000Z");
  assert.match(candidate.first_confirming_source_observation_id, /^hist_[a-f0-9]{64}$/);
  assert.notEqual(candidate.first_confirming_source_observation_id, candidate.final_confirming_source_observation_id);
  assert.equal(candidate.below_move_pct, computeBelowMovePct(70, 100, 100));
  assert.equal(candidate.raw_bins_below, 30);
  assert.equal(candidate.actual_settlement_pnl_pct, -40);
  for (const name of ["single", "reset"]) {
    const row = result.position_results.find((row) => row.position === `synthetic-${name}`);
    assert.ok(row.maximum_observed_below_move_pct >= 25);
    assert.equal(row.confirmed, false);
  }
});

test("synthetic historical not_confirmed fails on partial or wholly missing coverage", () => {
  const options = syntheticHistorical();
  const manifest = JSON.parse(fs.readFileSync(options.manifest, "utf8"));
  manifest.positions.find((position) => position.position === "synthetic-winner").expected_observation_count += 1;
  fs.writeFileSync(options.manifest, JSON.stringify(manifest));
  assert.throws(() => generateRiskCalibrationReport(options), /historical observation coverage failed for synthetic-winner: expected 3, got 2/);

  manifest.positions.find((position) => position.position === "synthetic-winner").expected_observation_count = 2;
  for (const input of manifest.inputs.filter((entry) => entry.kind === "snapshots")) {
    const file = path.join(path.dirname(options.manifest), input.file);
    const rows = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    writeJsonl(path.dirname(file), input.file, rows.filter((row) => row.position !== "synthetic-winner"));
    // Keep byte integrity valid so missing coverage, not checksums, must reject it.
    input.sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  fs.writeFileSync(options.manifest, JSON.stringify(manifest));
  assert.throws(() => generateRiskCalibrationReport(options), /historical observation coverage failed for synthetic-winner: expected 2, got 0/);
});

test("synthetic historical inputs fail closed on checksum drift", () => {
  const options = syntheticHistorical();
  const manifest = JSON.parse(fs.readFileSync(options.manifest, "utf8"));
  fs.appendFileSync(path.join(path.dirname(options.manifest), manifest.inputs[0].file), "\n");
  assert.throws(() => generateRiskCalibrationReport(options), /checksum mismatch/);
});

test("original historical integration requires explicit authorized fixtures and never skips missing inputs", () => {
  const refused = spawnSync(process.execPath, [HISTORICAL_TEST], { encoding: "utf8" });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /requires --authorized-fixtures/);
  const options = syntheticHistorical();
  const missing = spawnSync(process.execPath, [HISTORICAL_TEST, "--authorized-fixtures", path.join(path.dirname(options.manifest), "absent")], { encoding: "utf8" });
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /snapshots-2026-07-19.jsonl cannot be read/);
});

test("actual pure formula covers bin steps 50, 80, and 100 and report uses literal >= 25", () => {
  for (const step of [50, 80, 100]) {
    const move = computeBelowMovePct(60, 100, step);
    assert.equal(typeof move, "number");
  }
  const result = runForward([
    forward({ source_observation_id: "exact-1", content_fingerprint: "exact-fp-1", below_move_pct: 25 }),
    forward({ source_observation_id: "exact-2", source_observed_at: "2026-07-25T00:00:01.000Z", content_fingerprint: "exact-fp-2", below_move_pct: 25 }),
  ]);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].raw_bins_below, 30);
});

test("one qualifying observation does not confirm", () => {
  assert.equal(runForward([forward()]).candidates.length, 0);
});

test("dedup, ordering, fingerprints, blocks, and reliable reset obey confirmation contract", () => {
  const rows = [
    forward({ source_observation_id: "first", content_fingerprint: "same" }),
    forward({ source_observation_id: "same-id", source_observed_at: "2026-07-25T00:00:00.500Z", content_fingerprint: "new", guard_block_code: "blocked" }),
    forward({ source_observation_id: "older", source_observed_at: "2026-07-24T23:59:59.000Z", content_fingerprint: "older", guard_block_code: "stale" }),
    forward({ source_observation_id: "z-equal-time", content_fingerprint: "same" }),
    forward({ source_observation_id: "same-content", source_observed_at: "2026-07-25T00:00:01.000Z", content_fingerprint: "same" }),
    forward({ source_observation_id: "reset", source_observed_at: "2026-07-25T00:00:02.000Z", content_fingerprint: "reset", below_move_pct: 24.999999999 }),
    forward({ source_observation_id: "after-reset", source_observed_at: "2026-07-25T00:00:03.000Z", content_fingerprint: "after-reset" }),
  ];
  assert.equal(runForward(rows).candidates.length, 0);
  rows.push(forward({ source_observation_id: "final", source_observed_at: "2026-07-25T00:00:04.000Z", content_fingerprint: "final" }));
  const result = runForward([...rows, rows.at(-1), forward({ source_observation_id: "final", source_observed_at: "2026-07-25T00:00:05.000Z", content_fingerprint: "different" })]);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].first_confirming_source_observation_id, "after-reset");
  assert.equal(result.candidates[0].final_confirming_source_observation_id, "final");
});

test("position, episode, range, and revision boundaries never pair", () => {
  const first = forward({ source_observation_id: "a", content_fingerprint: "a" });
  const boundaries = [
    forward({ source_observation_id: "b", source_observed_at: "2026-07-25T00:00:01.000Z", content_fingerprint: "b", position: "positionB" }),
    forward({ source_observation_id: "c", source_observed_at: "2026-07-25T00:00:02.000Z", content_fingerprint: "c", far_below_episode_id: "episode-2" }),
    forward({ source_observation_id: "d", source_observed_at: "2026-07-25T00:00:03.000Z", content_fingerprint: "d", range_signature: "101:140:100", lower_bin: 101 }),
    forward({ source_observation_id: "e", source_observed_at: "2026-07-25T00:00:04.000Z", content_fingerprint: "e", far_below_config_revision: "revision-2" }),
  ];
  assert.equal(runForward([first, ...boundaries]).candidates.length, 0);
});

test("raw bin count is diagnostic, not threshold authority", () => {
  const result = runForward([
    forward({ source_observation_id: "raw-1", content_fingerprint: "raw-fp-1", active_bin: 0, below_move_pct: 24.9 }),
    forward({ source_observation_id: "raw-2", source_observed_at: "2026-07-25T00:00:01.000Z", content_fingerprint: "raw-fp-2", active_bin: 0, below_move_pct: 24.9 }),
  ]);
  assert.equal(result.candidates.length, 0);
});

test("gaps, missing joins, and open follow-up are explicit partial/unavailable/censored", () => {
  const result = runForward([
    forward({ source_observation_id: "gap-1", content_fingerprint: "gap-fp-1" }),
    forward({ source_observation_id: "gap-2", source_observed_at: "2026-07-25T00:00:01.000Z", content_fingerprint: "gap-fp-2", gap_before: true }),
  ]);
  const row = result.candidates[0];
  assert.equal(row.data_status, "partial");
  assert.equal(row.partial, true);
  assert.equal(row.unavailable, true);
  assert.equal(row.censored, true);
  assert.equal(row.settlement_status, "unavailable");
  assert.equal(row.hypothetical_savings_guaranteed, false);
});

test("post-candidate recovery and authoritative settlement fields remain distinct", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-risk-outcomes-"));
  const snapshots = writeJsonl(dir, "snapshots.jsonl", [
    forward({ source_observation_id: "outcome-1", content_fingerprint: "outcome-fp-1" }),
    forward({ source_observation_id: "outcome-2", source_observed_at: "2026-07-25T00:00:01.000Z", content_fingerprint: "outcome-fp-2", active_bin: 68, pnl_pct: -25 }),
    forward({ source_observation_id: "outcome-3", source_observed_at: "2026-07-25T00:00:02.000Z", content_fingerprint: "outcome-fp-3", active_bin: 65, below_move_pct: 30, pnl_pct: -35 }),
    forward({ source_observation_id: "outcome-4", source_observed_at: "2026-07-25T00:00:03.000Z", content_fingerprint: "outcome-fp-4", active_bin: 71, below_move_pct: 20, pnl_pct: -5 }),
    forward({ source_observation_id: "outcome-5", source_observed_at: "2026-07-25T00:00:04.000Z", content_fingerprint: "outcome-fp-5", active_bin: 105, below_move_pct: 0, pnl_pct: 1, oor_side: "IN_RANGE" }),
  ]);
  const lessons = path.join(dir, "lessons.json");
  fs.writeFileSync(lessons, JSON.stringify({ performance: [{ position: "positionA", pnl_pct: -12, close_reason: "manual", recorded_at: "2026-07-25T00:00:05.000Z" }] }));
  const result = generateRiskCalibrationReport({ mode: "forward_accepted_shadow", snapshots: [snapshots], lessons, actions: [] });
  const row = result.candidates[0];
  assert.equal(row.minimum_later_pnl_pct, -35);
  assert.equal(row.maximum_pnl_after_minimum_pct, 1);
  assert.equal(row.pnl_rebound_difference_pct_points, 36);
  assert.equal(row.first_active_bin_plus_3_observed_at, "2026-07-25T00:00:03.000Z");
  assert.equal(row.first_return_in_range_observed_at, "2026-07-25T00:00:04.000Z");
  assert.equal(row.actual_trigger_pnl_pct, null);
  assert.equal(row.actual_settlement_pnl_pct, -12);
  assert.equal(row.settlement_status, "authoritative");
});

test("settlement joins select the first position record after the candidate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-risk-time-join-"));
  const snapshots = writeJsonl(dir, "snapshots.jsonl", [
    forward({ source_observation_id: "time-1", content_fingerprint: "time-fp-1" }),
    forward({ source_observation_id: "time-2", source_observed_at: "2026-07-25T00:00:01.000Z", content_fingerprint: "time-fp-2" }),
  ]);
  const lessons = path.join(dir, "lessons.json");
  fs.writeFileSync(lessons, JSON.stringify({ performance: [
    { position: "positionA", pnl_pct: 99, close_reason: "earlier", recorded_at: "2026-07-24T23:59:59.000Z" },
    { position: "positionA", pnl_pct: -12, close_reason: "later", recorded_at: "2026-07-25T00:00:05.000Z" },
  ] }));
  const result = generateRiskCalibrationReport({ mode: "forward_accepted_shadow", snapshots: [snapshots], lessons, actions: [] });
  assert.equal(result.candidates[0].actual_close_reason, "later");
  assert.equal(result.candidates[0].actual_settlement_pnl_pct, -12);
});

test("malformed required input and schema violations return nonzero CLI status", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-risk-malformed-"));
  const malformed = path.join(dir, "bad.jsonl");
  fs.writeFileSync(malformed, "{bad\n");
  const result = spawnSync(process.execPath, [REPORT, "--mode", "forward_accepted_shadow", "--snapshots", malformed], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /malformed JSONL/);
  const missing = spawnSync(process.execPath, [REPORT, "--mode", "historical_retrospective"], { encoding: "utf8" });
  assert.notEqual(missing.status, 0);
});

test("runtime import guard proves no executor, dlmm, relay, wallet, or index path", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-risk-import-"));
  const expression = `import(${JSON.stringify(pathToFileURL(REPORT).href)}).then(() => process.stdout.write("imported"))`;
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", LOADER, "--input-type=module", "-e", expression], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "imported");
  // The formula module imports state.js and logger.js (plus transitive storage
  // modules). Logger initialization may create only this empty directory.
  assert.deepEqual(fs.readdirSync(cwd), ["logs"]);
  assert.deepEqual(fs.readdirSync(path.join(cwd, "logs")), []);
});

console.log(`1..${passed}`);
