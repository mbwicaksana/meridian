import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HistoricalExtrema } from "../src/historical-extrema.js";

test("historical extrema reloads generated evidence and tolerates missing files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-extrema-"));
  const file = path.join(root, "historical-extrema.json");
  const extrema = new HistoricalExtrema(file);
  assert.deepEqual(extrema.get("position-a"), {});
  fs.writeFileSync(file, JSON.stringify({ positions: { "position-a": { peak_pnl_pct: 5, lowest_pnl_pct: -2 } } }));
  assert.deepEqual(extrema.get("position-a"), { peak_pnl_pct: 5, lowest_pnl_pct: -2 });
  fs.rmSync(root, { recursive: true, force: true });
});
