import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ledgerSourceSha256, runLedgerWorkers } from "./test-v280-ledger-helper.js";

assert.equal(process.cwd(), "/work", "Run through the audit sandbox");
const summary = {
  acceptance: "AC06", lessons_sha256: ledgerSourceSha256, node_version: process.version,
  started_at: new Date().toISOString(), rounds_requested: 50, workers_per_round: 8,
  rounds_passed: 0, rounds_failed: 0, workers_joined: 0, mutations_retained: 0,
  rounds: [], success: false,
};
const started = Date.now();
try {
  for (let round = 1; round <= summary.rounds_requested; round += 1) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "v280-ledger-stress-"));
    const file = path.join(directory, "lessons.json");
    const roundStarted = Date.now();
    try {
      const seed = { lessons: [{ id: "retained-lesson" }], performance: [{ position: "retained-performance" }], performance_pending: [] };
      fs.writeFileSync(file, JSON.stringify(seed));
      summary.workers_joined += await runLedgerWorkers(file);
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.deepEqual(data.lessons, seed.lessons);
      assert.deepEqual(data.performance, seed.performance);
      assert.deepEqual(data.performance_pending.map(marker => ({ ...marker })).sort((a, b) => a.position.localeCompare(b.position)),
        Array.from({ length: 8 }, (_, index) => ({
          position: `position-${index + 10}`, close_attempt_id: `attempt-${index + 10}`, created_at: "2026-07-25T00:00:00.000Z",
        })).sort((a, b) => a.position.localeCompare(b.position)));
      assert.deepEqual(fs.readdirSync(directory), ["lessons.json"], "no leaked lock, guard, abandoned directory or temporary file");
      summary.rounds_passed += 1;
      summary.mutations_retained += data.performance_pending.length;
      summary.rounds.push({ round, success: true, mutations: data.performance_pending.length, duration_ms: Date.now() - roundStarted });
    } catch (error) {
      summary.rounds_failed += 1;
      summary.rounds.push({ round, success: false, error: error.message, duration_ms: Date.now() - roundStarted });
      throw error;
    } finally {
      // runLedgerWorkers always joins/terminates every worker before returning.
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
  summary.success = summary.rounds_passed === 50 && summary.mutations_retained === 400;
} finally {
  summary.finished_at = new Date().toISOString();
  summary.duration_ms = Date.now() - started;
  fs.writeFileSync("/results/v280-ledger-stress.json", `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify({ ...summary, rounds: undefined }));
}
