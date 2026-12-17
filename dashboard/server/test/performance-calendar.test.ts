import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { TradeReadModel, WIB_OFFSET_MINUTES, WIB_LABEL } from "../src/read-model.js";

/**
 * The calendar groups closes by WIB local day. UTC+7 is a fixed offset, so the
 * interesting cases are the two sides of local midnight, which both sit on the
 * previous UTC date.
 */
function fixture(trades: Array<{ position: string; recorded_at: string; pnl_usd?: number; pnl_pct?: number; pair?: string;
  settled_pnl_usd?: number; settlement_source?: string; settlement_status?: string }>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "calendar-wib-"));
  fs.mkdirSync(path.join(root, "trade-history/records"), { recursive: true });
  const rows = trades.map((trade) => ({
    pair: trade.pair ?? "ALPHA-SOL", pool: "pool-a", outcome_code: "TRAILING_TP",
    json_file: `records/${trade.position}.json`, ...trade,
  }));
  fs.writeFileSync(path.join(root, "trade-history/index.json"),
    JSON.stringify({ generated_at: "2026-09-14T00:00:00Z", trades: rows }));
  for (const trade of rows) {
    fs.writeFileSync(path.join(root, "trade-history", trade.json_file),
      JSON.stringify({ position: trade.position, close: { recorded_at: trade.recorded_at } }));
  }
  return { root, model: new TradeReadModel(root, path.join(root, "read.sqlite")) };
}

test('cumulative series, month and day use unrounded authoritative settlements on the WIB day', () => {
  const fields = { settlement_status: 'authoritative', settlement_source: 'meteora_closed_api', pnl_usd: 0 };
  const { root, model } = fixture([
    { ...fields, position: 'X'.repeat(32), recorded_at: '2026-09-30T17:00:00Z', settled_pnl_usd: 0.004521 },
    { ...fields, position: 'Y'.repeat(32), recorded_at: '2026-10-01T00:30:00Z', settled_pnl_usd: 0.004521 },
  ]);
  try {
    const report = model.performance();
    assert.equal(report.series.length, 1);
    assert.equal(report.series[0].date, '2026-10-01');
    assert.equal(report.series[0].cumulative_pnl_usd, 0.009042);
    assert.equal(report.wins, 2);
    assert.equal(model.calendar('2026-10').totals.pnl_usd, report.net_pnl_usd);
    assert.equal(model.calendarDay('2026-10-01').summary.pnl_usd, report.net_pnl_usd);
  } finally { model.close(); fs.rmSync(root, {recursive:true,force:true}); }
});

test("a close at 23:59 WIB and one at 00:15 WIB land on their own local days", () => {
  // 2026-09-05T16:59Z is 2026-09-05 23:59 WIB.
  // 2026-09-04T17:15Z is 2026-09-05 00:15 WIB.
  // Both read as 2026-09-04 in UTC, which is exactly the bug this avoids.
  const { root, model } = fixture([
    { position: "A".repeat(32), recorded_at: "2026-09-05T16:59:00.000Z", pnl_usd: 10, pnl_pct: 2 },
    { position: "B".repeat(32), recorded_at: "2026-09-04T17:15:00.000Z", pnl_usd: 5, pnl_pct: 1 },
  ]);
  try {
    const calendar = model.calendar("2026-09");
    assert.equal(calendar.timezone, WIB_LABEL);
    assert.equal(calendar.offset_minutes, WIB_OFFSET_MINUTES);
    assert.deepEqual(calendar.days.map((day) => day.date), ["2026-09-05"],
      "both closes belong to 2026-09-05 in WIB, not 2026-09-04");
    assert.equal(calendar.days[0].pnl_usd, 15);
    assert.equal(calendar.days[0].trades, 2);
    assert.equal(model.calendarDay("2026-09-04").total, 0, "no close belongs to the previous local day");
    assert.equal(model.calendarDay("2026-09-05").total, 2);
  } finally { model.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("local midnight is an exact boundary in both directions", () => {
  const { root, model } = fixture([
    // 2026-09-04T16:59:59.999Z = 2026-09-04 23:59:59.999 WIB
    { position: "C".repeat(32), recorded_at: "2026-09-04T16:59:59.999Z", pnl_usd: 1 },
    // 2026-09-04T17:00:00.000Z = 2026-09-05 00:00:00.000 WIB
    { position: "D".repeat(32), recorded_at: "2026-09-04T17:00:00.000Z", pnl_usd: 2 },
  ]);
  try {
    const days = Object.fromEntries(model.calendar("2026-09").days.map((day) => [day.date, day]));
    assert.equal(days["2026-09-04"].pnl_usd, 1, "the last millisecond of the local day stays on it");
    assert.equal(days["2026-09-05"].pnl_usd, 2, "local midnight starts the next day");
    assert.equal(days["2026-09-04"].trades, 1);
    assert.equal(days["2026-09-05"].trades, 1);
  } finally { model.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a month boundary follows the local day, not the UTC day", () => {
  const { root, model } = fixture([
    // 2026-08-31T17:30:00Z = 2026-09-01 00:30 WIB, so it belongs to September.
    { position: "E".repeat(32), recorded_at: "2026-08-31T17:30:00.000Z", pnl_usd: 7 },
    // 2026-08-31T16:30:00Z = 2026-08-31 23:30 WIB, so it stays in August.
    { position: "F".repeat(32), recorded_at: "2026-08-31T16:30:00.000Z", pnl_usd: 3 },
  ]);
  try {
    const september = model.calendar("2026-09");
    assert.deepEqual(september.days.map((day) => day.date), ["2026-09-01"]);
    assert.equal(september.days[0].pnl_usd, 7);
    const august = model.calendar("2026-08");
    assert.deepEqual(august.days.map((day) => day.date), ["2026-08-31"]);
    assert.equal(august.days[0].pnl_usd, 3);
  } finally { model.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("day aggregates and month totals agree, and count USD outcomes", () => {
  const { root, model } = fixture([
    { position: "G".repeat(32), recorded_at: "2026-09-10T05:00:00.000Z", pnl_usd: 10, pnl_pct: 4 },
    { position: "H".repeat(32), recorded_at: "2026-09-10T06:00:00.000Z", pnl_usd: -4, pnl_pct: -2 },
    { position: "I".repeat(32), recorded_at: "2026-09-10T07:00:00.000Z", pnl_usd: 0, pnl_pct: 0 },
    { position: "J".repeat(32), recorded_at: "2026-09-11T05:00:00.000Z", pnl_usd: 2, pnl_pct: 1 },
  ]);
  try {
    const calendar = model.calendar("2026-09");
    const tenth = calendar.days.find((day) => day.date === "2026-09-10")!;
    assert.equal(tenth.trades, 3);
    assert.equal(tenth.pnl_usd, 6);
    assert.equal(tenth.wins, 1, "a zero-P&L close is neither a win nor a loss");
    assert.equal(tenth.losses, 1);
    assert.equal(tenth.pnl_pct_avg, 0.6667);
    assert.equal(calendar.totals.trades, 4);
    assert.equal(calendar.totals.pnl_usd, 8);
    assert.equal(calendar.totals.active_days, 2);

    // The day panel must agree with the month grid for the same date.
    const day = model.calendarDay("2026-09-10");
    assert.equal(day.total, 3);
    assert.equal(day.summary.pnl_usd, tenth.pnl_usd);
    assert.equal(day.summary.trades, tenth.trades);
    assert.equal(day.summary.wins, tenth.wins);
    assert.equal(day.summary.losses, tenth.losses);
    assert.equal(day.summary.pnl_pct_avg, tenth.pnl_pct_avg);
    // Newest close first, so the panel reads like the ledger.
    assert.equal((day.items[0] as { position: string }).position, "I".repeat(32));
  } finally { model.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("an empty month and an empty day are legitimate, not errors", () => {
  const { root, model } = fixture([{ position: "K".repeat(32), recorded_at: "2026-09-10T05:00:00.000Z", pnl_usd: 1 }]);
  try {
    const empty = model.calendar("2026-07");
    assert.deepEqual(empty.days, []);
    assert.deepEqual(empty.totals, { pnl_usd: 0, trades: 0, wins: 0, losses: 0, active_days: 0 });
    const day = model.calendarDay("2026-07-04");
    assert.equal(day.total, 0);
    assert.equal(day.summary.pnl_usd, 0);
    assert.equal(day.summary.pnl_pct_avg, null, "an average over no closes is unavailable, not zero");
  } finally { model.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("the calendar endpoints validate their inputs and default to the current WIB month", async () => {
  const { root, model } = fixture([{ position: "L".repeat(32), recorded_at: "2026-09-10T05:00:00.000Z", pnl_usd: 1 }]);
  fs.writeFileSync(path.join(root, "state.json"), JSON.stringify({ positions: {} }));
  const app = buildApp({ config: { host: "127.0.0.1", port: 0, meridianRoot: root,
    databasePath: path.join(root, "app.sqlite"), lifecycleEnabled: false, pm2Bin: "/nonexistent/pm2",
    clientDistPath: path.join(root, "absent") } });
  try {
    for (const url of ["/api/performance/calendar?month=2026-13", "/api/performance/calendar?month=26-09",
      "/api/performance/calendar?month=2026-9", "/api/performance/calendar?month=",
      "/api/performance/calendar/2026-09-32", "/api/performance/calendar/2026-13-01",
      "/api/performance/calendar/not-a-date"]) {
      assert.equal((await app.inject({ method: "GET", url })).statusCode, 400, url);
    }
    const valid = await app.inject({ method: "GET", url: "/api/performance/calendar?month=2026-09" });
    assert.equal(valid.statusCode, 200);
    assert.equal(valid.json().days[0].date, "2026-09-10");
    // With no month supplied, the default is derived in WIB, never in UTC.
    const current = await app.inject({ method: "GET", url: "/api/performance/calendar" });
    assert.equal(current.statusCode, 200);
    assert.equal(current.json().month, new Date(Date.now() + WIB_OFFSET_MINUTES * 60_000).toISOString().slice(0, 7));
    const day = await app.inject({ method: "GET", url: "/api/performance/calendar/2026-09-10" });
    assert.equal(day.statusCode, 200);
    assert.equal(day.json().total, 1);
    assert.equal(day.json().timezone, WIB_LABEL);
  } finally { await app.close(); model.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
