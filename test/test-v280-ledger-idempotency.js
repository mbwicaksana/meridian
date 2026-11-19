import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadLessons, plain } from "./test-v280-ledger-helper.js";

const now = "2026-09-16T05:00:00.000Z";
const completed = {
  position: "position-a", close_attempt_id: "attempt-a", owner_wallet: "wallet-a", pool: "pool-a",
  deployed_at: "2026-09-16T04:00:00.000Z", recorded_at: now,
  settlement_status: "authoritative", settlement_source: "meteora_closed_api", cached_fallback_used: false,
  initial_value_usd: 100, final_value_usd: 101, fees_earned_usd: 0,
  pnl_usd: 1, pnl_pct: 1, settled_pnl_usd: 1, settled_pnl_pct: 1,
};
function fixture(t, data = { lessons: [], performance: [completed], performance_pending: [] }, tracked = null) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "v280-ledger-idempotency-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "lessons.json");
  fs.writeFileSync(file, JSON.stringify(data));
  let writes = 0;
  let ledgerReads = 0;
  const lessons = loadLessons(file, { getTrackedPosition: () => tracked, fs: {
    ...fs,
    readFileSync(target, ...args) {
      if (target === file) {
        ledgerReads += 1;
        assert.ok(fs.existsSync(`${file}.lock`), "completed accounting must be checked under lock");
      }
      return fs.readFileSync(target, ...args);
    },
    renameSync(from, to) {
      if (to === file) writes += 1;
      return fs.renameSync(from, to);
    },
  } });
  return { file, lessons, writes: () => writes, ledgerReads: () => ledgerReads };
}

test("completed lifecycle returns original accounting under lock, no marker or ledger write", t => {
  const h = fixture(t);
  const before = fs.readFileSync(h.file, "utf8");
  const result = h.lessons.beginPerformancePending("position-a", "attempt-b", now);
  assert.deepEqual(plain(result), { success: true, already_accounted: true, entry: completed });
  assert.equal(h.writes(), 0);
  assert.equal(h.ledgerReads(), 1);
  assert.equal(fs.readFileSync(h.file, "utf8"), before);
  assert.equal(fs.existsSync(`${h.file}.lock`), false);
});

for (const [name, change] of Object.entries({
  "missing deposits": { initial_value_usd: null },
  "zero deposits": { initial_value_usd: 0 },
  "missing withdrawals": { final_value_usd: null },
  "missing fees": { fees_earned_usd: null },
  "negative fees": { fees_earned_usd: -1 },
  "string values": { final_value_usd: "101" },
  "cached fallback": { cached_fallback_used: true },
  "unknown fallback": { cached_fallback_used: undefined },
  "provisional": { settlement_status: "provisional" },
  "wrong source": { settlement_source: "cached_pre_close_snapshot" },
  "invalid PnL": { pnl_usd: 2 },
  "subcent PnL": { pnl_usd: 1.001 },
  "invalid percent": { pnl_pct: 9 },
  "conflicting settlement": { settled_pnl_usd: 9 },
  "conflicting settlement percent": { settled_pnl_pct: 9 },
  "missing owner": { owner_wallet: undefined },
  "missing pool": { pool: null },
  "missing lifecycle": { deployed_at: undefined },
  "invalid lifecycle": { deployed_at: "2026-02-30T04:00:00.000Z" },
  "recorded before deployment": { deployed_at: "2026-09-17T04:00:00.000Z" },
  "missing attempt": { close_attempt_id: null },
  "invalid recorded timestamp": { recorded_at: "bad" },
  "overflow arithmetic": { initial_value_usd: 1, final_value_usd: 1e308, fees_earned_usd: 1e308 },
})) {
  test(`invalid completed accounting fails closed: ${name}`, t => {
    const h = fixture(t, { lessons: [], performance: [{ ...completed, ...change }], performance_pending: [] });
    const before = fs.readFileSync(h.file, "utf8");
    const result = h.lessons.beginPerformancePending("position-a", "attempt-b", now);
    assert.equal(result.success, false);
    assert.equal(result.accounting_status, "identity_conflict");
    assert.equal(h.writes(), 0);
    assert.equal(fs.readFileSync(h.file, "utf8"), before);
  });
}

test("unresolved and historically stranded markers remain blocked and untouched", t => {
  for (const performance of [[], [completed]]) {
    const marker = { position: "position-a", close_attempt_id: "stranded-attempt", created_at: now };
    const h = fixture(t, { lessons: [], performance, performance_pending: [marker] });
    const result = h.lessons.beginPerformancePending("position-a", "new-attempt", now);
    assert.deepEqual(plain(result), { success: true, created: false, marker });
    assert.equal(h.writes(), 0);
  }
});

test("duplicate performance identities and reuse of another completed attempt fail closed", t => {
  for (const performance of [[completed, completed], [completed, { ...completed, position: "position-b" }]]) {
    const h = fixture(t, { lessons: [], performance, performance_pending: [] });
    const result = h.lessons.beginPerformancePending("position-a", "attempt-b", now);
    assert.equal(result.success, false);
    assert.equal(h.writes(), 0);
  }
  const h = fixture(t);
  assert.equal(h.lessons.beginPerformancePending("position-b", "attempt-a", now).success, false);
  assert.equal(h.writes(), 0);
  const conflicting = fixture(t, { lessons: [], performance: [completed, { ...completed, position: "position-b", close_attempt_id: "attempt-b" }], performance_pending: [] });
  assert.equal(conflicting.lessons.beginPerformancePending("position-a", "attempt-b", now).success, false);
  assert.equal(conflicting.writes(), 0);
});

test("real record and reclose retain original PnL and same-attempt idempotence", async t => {
  const h = fixture(t, { lessons: [], performance: [], performance_pending: [] });
  assert.equal(h.lessons.beginPerformancePending("position-a", "attempt-a", now).created, true);
  const recorded = await h.lessons.recordPerformance(completed);
  assert.equal(recorded.recorded, true);
  const persisted = JSON.parse(fs.readFileSync(h.file, "utf8")).performance[0];
  assert.equal(persisted.owner_wallet, completed.owner_wallet);
  assert.equal(persisted.pool, completed.pool);
  assert.equal(persisted.deployed_at, completed.deployed_at);
  const writes = h.writes();
  assert.equal((await h.lessons.recordPerformance({ ...completed, final_value_usd: 999 })).success, false);
  const replay = await h.lessons.recordPerformance(completed);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.entry.pnl_usd, 1);
  const reclose = h.lessons.beginPerformancePending("position-a", "attempt-b", now);
  assert.equal(reclose.already_accounted, true);
  assert.equal(reclose.entry.pnl_usd, 1);
  assert.equal(h.writes(), writes);
  assert.equal(JSON.parse(fs.readFileSync(h.file, "utf8")).performance_pending.length, 0);
});

test("new records retain tracked owner identity without upgrading historical entries", async t => {
  const h = fixture(t, { lessons: [], performance: [], performance_pending: [] }, completed);
  h.lessons.beginPerformancePending("position-a", "attempt-a", now);
  const recorded = await h.lessons.recordPerformance({ ...completed, owner_wallet: undefined });
  assert.equal(recorded.entry.owner_wallet, "wallet-a");
  const persisted = JSON.parse(fs.readFileSync(h.file, "utf8")).performance[0];
  assert.equal(persisted.owner_wallet, "wallet-a");
  assert.equal(persisted.pool, completed.pool);
  assert.equal(persisted.deployed_at, completed.deployed_at);
  assert.equal(h.lessons.beginPerformancePending("position-a", "attempt-b", now).already_accounted, true);

  const historical = fixture(t, { lessons: [], performance: [{ ...completed, owner_wallet: undefined }], performance_pending: [] }, { owner_wallet: "wallet-a" });
  assert.equal(historical.lessons.beginPerformancePending("position-a", "attempt-b", now).success, false);
  assert.equal(historical.writes(), 0);
});

test("fractional settlement amounts and genuine zero withdrawals remain valid", t => {
  for (const values of [
    { initial_value_usd: 99.09789879620602, final_value_usd: 99.02581239182815, fees_earned_usd: 4.425948238131887 },
    { initial_value_usd: 100, final_value_usd: 0, fees_earned_usd: 0 },
  ]) {
    const pnl = values.final_value_usd + values.fees_earned_usd - values.initial_value_usd;
    const pct = pnl / values.initial_value_usd * 100;
    const entry = { ...completed, ...values, pnl_usd: Math.round(pnl * 100) / 100, pnl_pct: Math.round(pct * 100) / 100,
      settled_pnl_usd: pnl, settled_pnl_pct: pct };
    const h = fixture(t, { lessons: [], performance: [entry], performance_pending: [] });
    assert.equal(h.lessons.beginPerformancePending("position-a", "attempt-b", now).already_accounted, true);
    assert.equal(h.writes(), 0);
  }
});

test("same-attempt historical conflicts never clear pending or gain idempotent authority", async t => {
  const marker = { position: completed.position, close_attempt_id: completed.close_attempt_id, created_at: now };
  for (const change of [{ owner_wallet: "other" }, { pool: "other" }, { deployed_at: "2026-09-15T04:00:00.000Z" },
    { lifecycle_generation: 1 }, { exposure_attempt_id: "other" }, { cached_fallback_used: true },
    { settlement_status: "provisional" }, { settled_pnl_usd: 10 }, { owner_wallet: undefined }]) {
    const h = fixture(t, { lessons: [], performance: [{ ...completed, ...change }], performance_pending: [marker] }, completed);
    const before = fs.readFileSync(h.file, "utf8");
    const result = await h.lessons.recordPerformance(completed);
    assert.equal(result.success, false, JSON.stringify(change));
    assert.equal(fs.readFileSync(h.file, "utf8"), before);
    assert.equal(h.writes(), 0);
  }
});

test("replay rejects duplicate durable identities and missing current lifecycle metadata", async t => {
  const marker = { position: completed.position, close_attempt_id: completed.close_attempt_id, created_at: now };
  for (const performance of [[completed, completed], [completed, { ...completed, position: "other" }]]) {
    const h = fixture(t, { lessons: [], performance, performance_pending: [marker] }, completed);
    const before = fs.readFileSync(h.file, "utf8");
    assert.equal((await h.lessons.recordPerformance(completed)).success, false);
    assert.equal(fs.readFileSync(h.file, "utf8"), before);
  }
  for (const lifecycle of [{ lifecycle_generation: 1 }, { exposure_attempt_id: "confirmed-deploy" }]) {
    const current = { ...completed, ...lifecycle };
    const h = fixture(t, { lessons: [], performance: [completed], performance_pending: [marker] }, current);
    const before = fs.readFileSync(h.file, "utf8");
    assert.equal((await h.lessons.recordPerformance(current)).success, false);
    assert.equal(fs.readFileSync(h.file, "utf8"), before);
  }
});

test("matching authoritative legacy identity replays without rewriting history", async t => {
  const marker = { position: completed.position, close_attempt_id: completed.close_attempt_id, created_at: now };
  const h = fixture(t, { lessons: [], performance: [completed], performance_pending: [marker] }, completed);
  const first = await h.lessons.recordPerformance(completed);
  assert.equal(first.idempotent, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.file, "utf8")).performance, [completed]);
  const before = fs.readFileSync(h.file, "utf8");
  assert.equal((await h.lessons.recordPerformance(completed)).idempotent, true);
  assert.equal(fs.readFileSync(h.file, "utf8"), before);
});

test("replay rechecks tracked identity and evidence inside the ledger lock", async t => {
  const h = fixture(t);
  let reads = 0;
  const lessons = loadLessons(h.file, { getTrackedPosition: () => {
    reads++;
    if (fs.existsSync(`${h.file}.lock`)) return { ...completed, lifecycle_generation: 99 };
    return completed;
  } });
  const before = fs.readFileSync(h.file, "utf8");
  assert.equal((await lessons.recordPerformance(completed)).success, false);
  assert.ok(reads >= 2);
  assert.equal(fs.readFileSync(h.file, "utf8"), before);
  assert.equal((await h.lessons.recordPerformance(completed, { validateCurrent: () => {
    assert.ok(fs.existsSync(`${h.file}.lock`));
    return false;
  } })).success, false);
  assert.equal(fs.readFileSync(h.file, "utf8"), before);
});
