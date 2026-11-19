// Optional integration only. Never reconstruct source evidence from the manifest.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [flag, fixtures, ...extra] = process.argv.slice(2);
assert.ok(flag === "--authorized-fixtures" && path.isAbsolute(fixtures ?? "") && extra.length === 0,
  "Optional historical integration requires --authorized-fixtures /absolute/authorized-sanitized-snapshots; no live/default source is read");

const sourceManifest = fileURLToPath(new URL("../fixtures/risk-calibration-2026-07-19_24/manifest.json", import.meta.url));
const manifest = JSON.parse(fs.readFileSync(sourceManifest, "utf8"));
for (const input of manifest.inputs) {
  assert.equal(input.file, path.basename(input.file), "historical inputs must be flat fixture filenames");
  // Retain the original SHA-256 values; only relocate explicitly authorized inputs.
  input.file = path.join(fixtures, input.file);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-risk-authorized-history-"));
try {
  const relocated = path.join(dir, "manifest.json");
  fs.writeFileSync(relocated, JSON.stringify(manifest));
  const { generateRiskCalibrationReport, stableStringify } = await import("../tools/risk-calibration-report.js");
  const options = { mode: "historical_retrospective", manifest: relocated, actions: [] };
  const first = generateRiskCalibrationReport(options);
  const second = generateRiskCalibrationReport(options);
  assert.equal(first.summary.observations, 100505);
  assert.equal(first.summary.positions, 27);
  assert.equal(first.summary.catastrophic_total, 7);
  assert.equal(first.summary.catastrophic_confirmed, 7);
  assert.equal(first.summary.settled_winner_total, 17);
  assert.equal(first.summary.settled_winner_confirmed, 0);
  assert.equal(first.candidates.length, 7);
  assert.equal(first.position_results.length, 27);
  assert.ok(first.position_results.every((row) => row.observation_count > 0));
  assert.ok(first.position_results.every((row) => row.reliable_observation_count === row.observation_count));
  const deepestWinner = first.position_results
    .filter((row) => row.outcome_class === "settled_winner")
    .sort((a, b) => b.maximum_observed_below_move_pct - a.maximum_observed_below_move_pct)[0];
  assert.equal(deepestWinner.position, "DrVBatF3vHtPy87Q8Rxfr14UQ4zZiugaWph2KFhckcGA");
  assert.equal(deepestWinner.maximum_observed_below_move_pct, 21.243387257627866);
  assert.equal(stableStringify(first), stableStringify(second));
  assert.ok(first.candidates.every((row) => row.mode === "historical_retrospective"));
  console.log("ok - authorized historical replay confirms original 100505 rows, 7/7 catastrophes and zero winners");

  const nonconfirmed = manifest.positions.find((position) => position.expected_result === "not_confirmed");
  nonconfirmed.expected_observation_count += 1;
  fs.writeFileSync(relocated, JSON.stringify(manifest));
  assert.throws(() => generateRiskCalibrationReport(options), /historical observation coverage failed/);
  console.log("ok - original historical not_confirmed cannot pass with missing fixture coverage");
  console.log("1..2");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
