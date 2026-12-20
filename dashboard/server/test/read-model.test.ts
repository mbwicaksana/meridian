import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TradeReadModel } from "../src/read-model.js";

test('the ledger keeps the recorded trailing trigger unit across currency switches and leaves legacy units unknown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-trigger-'));
  const history = path.join(root,'trade-history');
  fs.mkdirSync(history);
  const trades = ['A','B','C'].map(position => ({position,recorded_at:'2026-12-20T05:56:22Z',outcome_code:'TRAILING_TP',json_file:`${position}.json`}));
  fs.writeFileSync(path.join(history,'index.json'), JSON.stringify({trades}));
  for (const t of trades) fs.writeFileSync(path.join(history,t.json_file), JSON.stringify({position:t.position,
    close:{recorded_at:t.position==='B'?'2026-12-01T00:00:00Z':t.recorded_at,trigger_pnl_currency:t.position==='C'?undefined:'SOL'}}));
  const model = new TradeReadModel(root,path.join(root,'read.sqlite'));
  try {
    for (const currency of ['SOL','USD'] as const) {
      const rows = model.query({currency}).items as {trigger_pnl_currency?:string|null}[];
      assert.deepEqual(rows.map(r=>r.trigger_pnl_currency??null),['SOL',null,null]);
    }
  } finally {model.close();fs.rmSync(root,{recursive:true,force:true});}
});

test("trade index rebuilds, filters, sorts, and loads safe details", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-dashboard-"));
  const history = path.join(root, "trade-history");
  fs.mkdirSync(path.join(history, "records"), { recursive: true });
  const trades = [
    { position: "A".repeat(32), pair: "ALPHA-SOL", pool: "pool-a", recorded_at: "2026-01-01T00:00:00Z", outcome_code: "WIN", strategy: "spot", pnl_pct: 10, pnl_usd: 5, json_file: `records/${"A".repeat(32)}.json` },
    { position: "B".repeat(32), pair: "BETA-SOL", pool: "pool-b", recorded_at: "2026-01-02T00:00:00Z", outcome_code: "LOSS", strategy: "bid_ask", pnl_pct: -4, pnl_usd: -2, json_file: `records/${"B".repeat(32)}.json` },
  ];
  fs.writeFileSync(path.join(history, "index.json"), JSON.stringify({ generated_at: "now", trades }));
  fs.writeFileSync(path.join(history, trades[0].json_file), JSON.stringify({ position: trades[0].position, evidence: "detail" }));
  const model = new TradeReadModel(root, path.join(root, "read.sqlite"));
  try {
    assert.equal(model.count(), 2);
    assert.deepEqual(model.query({ outcome: "WIN", minPnl: 0 }).items, [trades[0]]);
    assert.deepEqual(model.query({ q: "beta", sort: "pnl_pct", order: "asc" }).items, [trades[1]]);
    assert.deepEqual(model.detail(trades[0].position), { summary: trades[0], record: { position: trades[0].position, evidence: "detail" } });
  } finally {
    model.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
