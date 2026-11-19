// Optional integration only. Never reconstruct source evidence from the manifest.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateBaseMintAgeSizingReplay, stableStringify } from "../tools/base-mint-age-sizing-replay.js";

const [flag, lessons, hashFlag, expectedHash, ...extra] = process.argv.slice(2);
assert.ok(flag === "--authorized-lessons" && path.isAbsolute(lessons ?? "")
  && hashFlag === "--sha256" && /^[a-f0-9]{64}$/.test(expectedHash ?? "") && extra.length === 0,
"Optional historical integration requires --authorized-lessons /absolute/sanitized-snapshot.json --sha256 <independently supplied SHA-256>; no live/default source is read");
const actualHash = crypto.createHash("sha256").update(fs.readFileSync(lessons)).digest("hex");
assert.equal(actualHash, expectedHash, "authorized snapshot byte hash mismatch");
const manifest = fileURLToPath(new URL("../fixtures/base-mint-age-sizing-2026-07-29_08-08/manifest.json", import.meta.url));
const first = generateBaseMintAgeSizingReplay({ lessons, manifest });
const second = generateBaseMintAgeSizingReplay({ lessons, manifest });
assert.equal(first.aggregates.positions, 196);
assert.equal(first.aggregates.floor_clamps, 19);
assert.equal(first.aggregates.historical_net_pnl_usd, 187.0975316464965);
assert.equal(first.aggregates.simulated_net_pnl_usd, 263.4437508891649);
assert.equal(first.aggregates.simulated_capital_proxy_usd, 17425.777695972763);
assert.equal(first.aggregates.gross_winner_profit_removed_usd, 45.77711799687688);
assert.equal(first.aggregates.gross_loser_loss_avoided_usd, 122.12333723954536);
assert.equal(first.aggregates.historical_realized_drawdown_usd, 86.7789019152394);
assert.equal(first.aggregates.simulated_realized_drawdown_usd, 57.85431207361212);
assert.deepEqual(JSON.parse(fs.readFileSync(manifest, "utf8")).trades, first.trades);
assert.equal(stableStringify(first), stableStringify(second));
console.log("Historical snapshot matches the locked 196-position / 19-clamp replay.");
