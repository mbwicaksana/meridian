import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { postClose } from "../src/post-close.js";

test("history resumes after budget, retries 429, and preserves empty-page evidence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "post-close-"));
  try {
    fs.mkdirSync(path.join(root, "trade-history/records"), { recursive: true });
    fs.writeFileSync(path.join(root, ".env"), "RPC_URL=https://rpc.test");
    fs.writeFileSync(path.join(root, "trade-history/records/test.json"), JSON.stringify({
      position: "test", status: "closed", market: { pool: "pool", base_mint: "mint" },
      deploy: { deployed_at: "2026-01-01T00:00:00Z", bin_range: { min: -10, max: 0 }, bin_step: 80 },
      close: { outcome_code: "STOP_LOSS", recorded_at: "2026-01-10T00:00:00Z" },
    }));
    let calls = 0, limited = false;
    const cursors: number[] = [];
    const request = (async (url: string | URL | Request) => {
      if (String(url).includes("rpc.test")) return Response.json({ result: { value: { data: { parsed: { info: { decimals: 6 } } } } } });
      if (!limited) { limited = true; return new Response("", { status: 429 }); }
      const before = Number(new URL(String(url)).searchParams.get("before_timestamp"));
      cursors.push(before); calls++;
      return Response.json({ meta: { base: { address: "mint" }, quote: { address: "So11111111111111111111111111111111111111112" } }, data: { id: `page-${calls}`, attributes: { ohlcv_list: calls <= 6 ? [[Math.floor(before / 60) * 60 - 120, 1, 1, 1, 1, 1]] : [] } } });
    }) as typeof fetch;
    const p = postClose(root, request, async () => {});
    const first = await p.detail("test");
    assert.equal(first.diagnostics.stopReason, "request_limit_reached");
    assert.equal(first.canContinue, true);
    const second = await p.detail("test");
    assert.equal(cursors[6], first.nextBefore);
    assert.equal(second.points.length, first.points.length);
    assert.equal(second.diagnostics.stopReason, "provider_no_older_candles");
    assert.deepEqual(second.diagnostics.pages.at(-1).response.data.attributes.ohlcv_list, []);
    assert.ok(second.diagnostics.missingMinutes > 0);
    assert.equal(second.diagnostics.gaps[0].classification, "missing_candles_unverified_no_trade");
    const started = p.start();
    assert.equal(p.start().id, started.id, "duplicate start reuses running job");
    for (let i = 0; i < 100 && p.progress().status === "running"; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.progress().status, "completed");
    assert.equal(p.progress().done, 1);
    const logs = fs.readFileSync(path.join(root, "dashboard/data/post-close/requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(logs.some(row => row.httpStatus === 429));
    assert.ok(logs.every(row => !JSON.stringify(row).includes("rpc.test")), "request logs exclude endpoint credentials");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
