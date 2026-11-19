import assert from "assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { loadLessons, plain, runLedgerWorkers } from "./test-v280-ledger-helper.js";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-lessons-test-"));
const file = path.join(directory, "lessons.json");
fs.writeFileSync(file, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));

try {
  const lessons = loadLessons(file);
  const authority = { owner_wallet: "wallet-a", pool: "pool-a", deployed_at: "2026-07-24T00:00:00.000Z",
    settlement_status: "authoritative", settlement_source: "meteora_closed_api", cached_fallback_used: false,
    settled_pnl_usd: 6, settled_pnl_pct: 6 };

  assert.deepEqual(plain(lessons.listPerformancePending()), []);
  assert.equal(lessons.hasValidPerformanceForPosition("position-a"), false);
  const begun = lessons.beginPerformancePending("position-a", "attempt-a", "2026-07-25T00:00:00.000Z");
  assert.deepEqual(plain(begun), {
    success: true,
    created: true,
    marker: { close_attempt_id: "attempt-a", position: "position-a", created_at: "2026-07-25T00:00:00.000Z" },
  });
  const listed = lessons.listPerformancePending();
  listed[0].position = "mutated";
  assert.equal(lessons.listPerformancePending()[0].position, "position-a");
  assert.equal(lessons.beginPerformancePending("position-a", "attempt-other").marker.close_attempt_id, "attempt-a");

  const invalid = await lessons.recordPerformance({
    position: "position-a",
    close_attempt_id: "attempt-a",
    initial_value_usd: "100",
    final_value_usd: 105,
    fees_earned_usd: 1,
  });
  assert.equal(invalid.success, false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).performance_pending.length, 1);

  const recorded = await lessons.recordPerformance({
    position: "position-a",
    close_attempt_id: "attempt-a",
    ...authority,
    pool_name: "Test",
    initial_value_usd: 100,
    final_value_usd: 105,
    fees_earned_usd: 1,
    minutes_in_range: 10,
    minutes_held: 10,
    close_reason: "test",
  });
  assert.equal(recorded.success, true);
  assert.equal(recorded.recorded, true);
  assert.equal(lessons.hasValidPerformanceForPosition("position-a"), true);
  let data = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(data.performance.length, 1);
  assert.equal(data.performance_pending.length, 0);

  const duplicate = await lessons.recordPerformance({
    ...authority,
    position: "position-a",
    close_attempt_id: "attempt-a",
    initial_value_usd: 100,
    final_value_usd: 105,
    fees_earned_usd: 1,
  });
  assert.equal(duplicate.success, true);
  assert.equal(duplicate.idempotent, true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).performance.length, 1);

  // Historical stranded conflicts are fixtures, not new markers allowed by begin.
  const strand = (attempt) => {
    const ledger = JSON.parse(fs.readFileSync(file, "utf8"));
    ledger.performance_pending.push({ position: "position-a", close_attempt_id: attempt, created_at: "2026-07-25T00:00:00.000Z" });
    fs.writeFileSync(file, JSON.stringify(ledger));
  };
  strand("attempt-new");
  const mismatchedDuplicate = await lessons.recordPerformance({
    position: "position-a",
    close_attempt_id: "attempt-wrong",
    initial_value_usd: 100,
    final_value_usd: 101,
    fees_earned_usd: 0,
  });
  assert.equal(mismatchedDuplicate.success, false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).performance_pending[0].close_attempt_id, "attempt-new");
  assert.equal(lessons.resolvePerformancePendingFailure("position-a", "attempt-new").resolved, true);

  strand("attempt-second");
  const wrongExistingAttempt = await lessons.recordPerformance({
    position: "position-a",
    close_attempt_id: "attempt-second",
    initial_value_usd: 100,
    final_value_usd: 101,
    fees_earned_usd: 0,
  });
  assert.equal(wrongExistingAttempt.success, false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).performance_pending[0].close_attempt_id, "attempt-second");
  assert.equal(lessons.resolvePerformancePendingFailure("position-a", "attempt-second").resolved, true);

  lessons.beginPerformancePending("position-b", "attempt-b");
  assert.equal(lessons.resolvePerformancePendingFailure("position-b", "wrong").resolved, false);
  assert.equal(lessons.resolvePerformancePendingFailure("position-b", "attempt-b").resolved, true);

  const beforeClear = fs.readFileSync(file, "utf8");
  assert.equal(lessons.clearPerformance().rejected, true);
  assert.equal(fs.readFileSync(file, "utf8"), beforeClear);

  fs.writeFileSync(file, JSON.stringify({ lessons: [], performance: [] }));
  assert.throws(() => lessons.listPerformancePending(), /performance_pending/);
  const migrationRejected = lessons.beginPerformancePending("legacy-position", "legacy-attempt");
  assert.equal(migrationRejected.success, false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).performance_pending, undefined);
  fs.writeFileSync(file, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));

  for (const invalidPending of [
    [{ close_attempt_id: "a", position: "p", created_at: "2026-07-25T00:00:00.000Z", extra: true }],
    [{ close_attempt_id: " a ", position: "p", created_at: "2026-07-25T00:00:00.000Z" }],
    [{ close_attempt_id: "a", position: "p", created_at: "bad" }],
    [
      { close_attempt_id: "a", position: "p", created_at: "2026-07-25T00:00:00.000Z" },
      { close_attempt_id: "b", position: "p", created_at: "2026-07-25T00:00:01.000Z" },
    ],
  ]) {
    fs.writeFileSync(file, JSON.stringify({ lessons: [], performance: [], performance_pending: invalidPending }));
    const before = fs.readFileSync(file, "utf8");
    assert.throws(() => lessons.listPerformancePending());
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  fs.writeFileSync(file, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));

  await runLedgerWorkers(file);
  data = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(data.performance_pending.length, 8);
  assert.equal(new Set(data.performance_pending.map((pending) => pending.position)).size, 8);
  assert.equal(fs.readdirSync(directory).some((name) => name.includes(".tmp")), false);

  console.log("lessons pending-accounting tests passed");
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
