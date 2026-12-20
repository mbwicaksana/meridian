import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWalletSnapshots } from "../wallet-snapshots.js";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wallet-snapshot-test-"));
const file = path.join(dir, "snapshots.json");
let clock = Date.parse("2026-11-04T21:59:59+07:00"), calls = 0;
let result = { status: "open_positions" };
const options = { file, now: () => clock, observe: async () => { calls++; return result; } };
try {
  let tick = createWalletSnapshots(options);
  await tick(); assert.equal(calls, 0);
  clock += 1000; await tick(); assert.equal(calls, 1);
  tick = createWalletSnapshots(options); await tick(); assert.equal(calls, 1);
  clock += 600000; result = { status: "ready", wallet: "a", lamports: 1000000000 }; await tick();
  let rows = JSON.parse(fs.readFileSync(file)).days;
  assert.equal(rows[0].delta_lamports, null); assert.equal(rows[0].status, "captured");
  await tick(); assert.equal(calls, 2);
  clock = Date.parse("2026-11-05T00:30:00+07:00");
  await tick(); assert.equal(calls, 2, 'the old morning schedule is no longer active');
  clock = Date.parse("2026-11-05T22:00:00+07:00");
  result.lamports = 1200000000; await tick();
  rows = JSON.parse(fs.readFileSync(file)).days;
  assert.equal(rows[1].delta_lamports, 200000000); assert.equal(rows[1].delta_pct, 20);
  clock = Date.parse("2026-11-07T22:00:00+07:00"); result.wallet = "b"; await tick();
  rows = JSON.parse(fs.readFileSync(file)).days;
  assert.equal(rows.length, 3); assert.equal(rows[2].delta_lamports, null);
  clock = Date.parse("2026-11-08T22:00:00+07:00"); result = { status: "ready", wallet: "b", lamports: NaN }; await tick();
  assert.equal(JSON.parse(fs.readFileSync(file)).days[3].status, "unavailable");
  // A legacy capture today reports yesterday. Preserve it as the baseline for
  // tonight, then link tomorrow to the evening capture, not the morning one.
  const morning = { date: '2026-12-18', status: 'captured', wallet: 'a', lamports: 1000000000,
    captured_at: '2026-12-17T19:00:30.000Z', previous_date: null };
  fs.writeFileSync(file, JSON.stringify({ version: 1, days: [morning] }));
  clock = Date.parse('2026-12-18T14:59:59Z');
  result = { status: 'ready', wallet: 'a', lamports: 1300000000 };
  await tick(); assert.deepEqual(JSON.parse(fs.readFileSync(file)).days, [morning]);
  clock += 1000; await tick();
  tick = createWalletSnapshots(options); await tick();
  clock += 86400000; result.lamports = 1500000000; await tick();
  rows = JSON.parse(fs.readFileSync(file)).days;
  assert.equal(rows.length, 3); assert.deepEqual(rows[0], morning);
  assert.equal(rows[1].report_date, '2026-12-18'); assert.equal(rows[1].previous_captured_at, morning.captured_at);
  assert.equal(rows[1].delta_lamports, 300000000); assert.equal(rows[2].delta_lamports, 200000000);
  assert.equal(rows[2].previous_captured_at, rows[1].captured_at);
  clock = Date.parse('2026-12-20T23:59:59+07:00');
  await createWalletSnapshots({ ...options, observe: async () => { clock += 2000; return result; } })();
  await tick(); rows = JSON.parse(fs.readFileSync(file)).days;
  assert.equal(rows.length, 4); assert.equal(rows.at(-1).status, 'missed');
  console.log("Wallet snapshots: schedule, retry persistence, baseline, delta, gaps, wallet identity and invalid balance passed");
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
