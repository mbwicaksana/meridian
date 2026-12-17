import assert from "node:assert/strict";
import fs from "node:fs";
import { gzipSync } from 'node:zlib';
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { readTradePath } from "../src/trade-path.js";

/**
 * The path endpoint reads the agent's snapshot logs, which exist for another
 * purpose and may be large, absent, or partially written. Every test here
 * covers a guard rather than a happy path alone.
 */

const POSITION = "A".repeat(44);
const DEPLOY = Date.parse("2026-09-14T10:00:00Z");
const CLOSE = Date.parse("2026-09-14T11:45:00Z");

function fixture(options: { ticks?: number; suspicious?: number; day?: string; other?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trade-path-"));
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "trade-history/records"), { recursive: true });

  const summary = { position: POSITION, pair: "ALPHA-SOL", pool: "pool-a",
    deployed_at: new Date(DEPLOY).toISOString(), recorded_at: new Date(CLOSE).toISOString(),
    outcome_code: "STAGNATION", pnl_usd: -65.64, pnl_pct: -9.78,
    json_file: `records/${POSITION}.json` };
  fs.writeFileSync(path.join(root, "trade-history/index.json"),
    JSON.stringify({ generated_at: "now", trades: [summary] }));
  fs.writeFileSync(path.join(root, "trade-history", summary.json_file), JSON.stringify({
    position: POSITION,
    deploy: { deployed_at: summary.deployed_at },
    close: { recorded_at: summary.recorded_at, settlement: { status: "authoritative" } },
  }));
  fs.writeFileSync(path.join(root, "state.json"), JSON.stringify({ positions: {} }));

  const day = options.day ?? "2026-09-14";
  const lines: string[] = [];
  const count = options.ticks ?? 0;
  for (let i = 0; i < count; i++) {
    const at = DEPLOY + (i / Math.max(1, count - 1)) * (CLOSE - DEPLOY);
    lines.push(JSON.stringify({ type: "pnl_tick", position: POSITION,
      source_observed_at: new Date(at).toISOString(), pnl_pct: -i / 10, pnl_usd: -i }));
  }
  for (let i = 0; i < (options.suspicious ?? 0); i++) {
    lines.push(JSON.stringify({ type: "pnl_tick", position: POSITION,
      source_observed_at: new Date(DEPLOY + 60_000 * (i + 1)).toISOString(),
      pnl_pct: -100, pnl_usd: -999, pnl_pct_suspicious: true }));
  }
  if (options.other) {
    lines.push(JSON.stringify({ type: "pnl_tick", position: "B".repeat(44),
      source_observed_at: new Date(DEPLOY + 5000).toISOString(), pnl_pct: 42, pnl_usd: 42 }));
  }
  if (lines.length) fs.writeFileSync(path.join(root, `logs/snapshots-${day}.jsonl`), lines.join("\n") + "\n");
  return root;
}

test('archived snapshots retain the live path and never double count during rotation', async () => {
  const root = fixture({ticks:20, other:true, suspicious:2});
  try {
    const file = path.join(root,'logs/snapshots-2026-09-14.jsonl');
    const current = await readTradePath(root,POSITION,DEPLOY,CLOSE);
    fs.writeFileSync(file+'.gz',gzipSync(fs.readFileSync(file)));
    assert.deepEqual(await readTradePath(root,POSITION,DEPLOY,CLOSE),current);
    fs.unlinkSync(file);
    assert.deepEqual(await readTradePath(root,POSITION,DEPLOY,CLOSE),{...current,scanned_files:['snapshots-2026-09-14.jsonl.gz']});
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test("a real tick stream becomes a bounded, ordered series", async () => {
  const root = fixture({ ticks: 500 });
  try {
    const series = await readTradePath(root, POSITION, new Date(DEPLOY).toISOString(), new Date(CLOSE).toISOString());
    assert.equal(series.status, "available");
    assert.equal(series.total_ticks, 500);
    assert.equal(series.points.length, 200, "the series is capped at 200 points");
    assert.equal(series.downsampled, true);
    // Both ends must survive downsampling, and order must hold.
    const times = series.points.map((p) => Date.parse(p.at));
    assert.deepEqual(times, [...times].sort((a, b) => a - b), "points must be chronological");
    assert.equal(times[0], DEPLOY);
    assert.ok(Math.abs(times[times.length - 1] - CLOSE) < 1000);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("suspicious ticks are excluded and disclosed", async () => {
  const root = fixture({ ticks: 10, suspicious: 4 });
  try {
    const series = await readTradePath(root, POSITION, new Date(DEPLOY).toISOString(), new Date(CLOSE).toISOString());
    assert.equal(series.total_ticks, 10, "a feed failure is never a data point");
    assert.equal(series.rejected_suspicious, 4, "the exclusion is stated, not hidden");
    assert.equal(series.points.some((p) => p.pct <= -99), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("another position's ticks never leak into the series", async () => {
  const root = fixture({ ticks: 5, other: true });
  try {
    const series = await readTradePath(root, POSITION, new Date(DEPLOY).toISOString(), new Date(CLOSE).toISOString());
    assert.equal(series.total_ticks, 5);
    assert.equal(series.points.some((p) => p.pct === 42), false, "a foreign tick must not appear");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a missing log is an unavailable state, not a fabricated series", async () => {
  const root = fixture({ ticks: 0 });
  try {
    const series = await readTradePath(root, POSITION, new Date(DEPLOY).toISOString(), new Date(CLOSE).toISOString());
    assert.equal(series.status, "unavailable");
    assert.equal(series.reason, "snapshot_logs_unavailable");
    assert.deepEqual(series.points, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an unusable trade window is refused rather than guessed", async () => {
  const root = fixture({ ticks: 10 });
  try {
    for (const [from, to, reason] of [
      [null, new Date(CLOSE).toISOString(), "trade_window_unavailable"],
      [new Date(DEPLOY).toISOString(), null, "trade_window_unavailable"],
      [new Date(CLOSE).toISOString(), new Date(DEPLOY).toISOString(), "trade_window_unavailable"],
      ["not-a-date", "also-not", "trade_window_unavailable"],
      [new Date(DEPLOY).toISOString(), new Date(DEPLOY + 40 * 3600_000).toISOString(), "trade_window_too_long"],
    ] as [unknown, unknown, string][]) {
      const series = await readTradePath(root, POSITION, from, to);
      assert.equal(series.status, "unavailable");
      assert.equal(series.reason, reason);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the route validates its input and reports the scanned files", async () => {
  const root = fixture({ ticks: 20 });
  const app = buildApp({ config: { host: "127.0.0.1", port: 0, meridianRoot: root,
    databasePath: path.join(root, "read.sqlite"), lifecycleEnabled: false, pm2Bin: "/nonexistent/pm2",
    clientDistPath: path.join(root, "absent") } });
  try {
    const ok = await app.inject({ method: "GET", url: `/api/trades/${POSITION}/path` });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().status, "available");
    assert.equal(ok.json().total_ticks, 20);
    assert.deepEqual(ok.json().scanned_files, ["snapshots-2026-09-14.jsonl"]);

    assert.equal((await app.inject({ method: "GET", url: "/api/trades/short/path" })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: `/api/trades/${"C".repeat(44)}/path` })).statusCode, 404);
    // Traversal in the position segment must never reach the filesystem.
    assert.equal((await app.inject({ method: "GET", url: "/api/trades/%2e%2e%2fetc/path" })).statusCode, 400);
  } finally { await app.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a symlinked snapshot file is refused", async () => {
  const root = fixture({ ticks: 0 });
  try {
    const outside = path.join(root, "outside.jsonl");
    fs.writeFileSync(outside, JSON.stringify({ type: "pnl_tick", position: POSITION,
      source_observed_at: new Date(DEPLOY + 1000).toISOString(), pnl_pct: 1, pnl_usd: 1 }) + "\n");
    fs.symlinkSync(outside, path.join(root, "logs/snapshots-2026-09-14.jsonl"));
    const series = await readTradePath(root, POSITION, new Date(DEPLOY).toISOString(), new Date(CLOSE).toISOString());
    assert.equal(series.status, "unavailable", "a symlinked log must not be followed");
    assert.equal(series.points.length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
