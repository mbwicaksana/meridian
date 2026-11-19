import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generateBaseMintAgeSizingReplay, stableStringify } from "../tools/base-mint-age-sizing-replay.js";

const REPORT = fileURLToPath(new URL("../tools/base-mint-age-sizing-replay.js", import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-age-replay-synthetic-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
const lessons = path.join(dir, "synthetic-lessons.json");
const manifest = path.join(dir, "synthetic-manifest.json");
let passed = 0;

// Invented identities and amounts, not reconstructed historical evidence.
// Columns: mint, age, amount, capital, PnL, ordinal, multiplier, desired, final, simulated PnL.
const cases = [
  ["young", 6, 4, 400, 40, 1, 0.25, 1, 1, 10],
  ["young", 11, 4, 400, -40, 2, 1, 4, 4, -40],
  ["middle", 12, 4, 400, 80, 1, 0.25, 1, 1, 20],
  ["middle", 23, 2.03, 203, -40.6, 2, 0.5, 1.01, 1.01, -20.2],
  ["old", 24, 2, 200, 20, 1, 1, 2, 2, 20],
  ["old", 25, 2, 200, -10, 2, 1, 2, 2, -10],
  ["clamped", 6, 1.4, 140, -14, 1, 0.25, 0.35, 0.5, -5],
  ["clamped", 12, 0.8, 80, 8, 2, 0.5, 0.4, 0.5, 5],
  ["minimum", 6, 0.5, 50, 5, 1, 0.25, 0.12, 0.5, 5],
];
const performance = cases.map(([mint, age, amount, capital, pnl], index) => ({
  position: `synthetic-position-${index}`,
  // First two deployments tie so position ordering determines their exposure ordinals.
  deployed_at: index < 2 ? "2026-07-29T11:24:02.070Z" : `2026-07-30T00:00:0${index}.000Z`,
  recorded_at: "2026-08-08T16:18:55.681Z",
  base_mint: `synthetic-mint-${mint}`,
  filter_snapshot: { observed: { token_age_hours: age } },
  amount_sol: amount,
  initial_value_usd: capital,
  settled_pnl_usd: pnl,
  pnl_usd: 999999,
  // These are parser test values, not a claim of actual settlement provenance.
  settlement_status: "authoritative",
  settlement_source: "meteora_closed_api",
}));

function writeSource(rows = performance) {
  fs.writeFileSync(lessons, JSON.stringify({ description: "Synthetic replay algorithm fixture only", performance: rows }));
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
}

function test(name, fn) {
  try {
    writeSource([...performance].reverse());
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

test("synthetic replay locks the full age/exposure matrix, cent flooring and minimum clamps", () => {
  const report = generateBaseMintAgeSizingReplay({ lessons });
  assert.deepEqual(report.position_ids, performance.map((row) => row.position));
  assert.equal(report.trades.length, cases.length);
  report.trades.forEach((row, index) => {
    const [mint, age, amount, capital, pnl, ordinal, multiplier, desired, final, simulated] = cases[index];
    assert.deepEqual(row, {
      position: performance[index].position,
      deployed_at: performance[index].deployed_at,
      recorded_at: performance[index].recorded_at,
      base_mint: `synthetic-mint-${mint}`,
      token_age_hours: age,
      amount_sol: amount,
      initial_value_usd: capital,
      settled_pnl_usd: pnl,
      settlement_status: "authoritative",
      settlement_source: "meteora_closed_api",
      exposure_ordinal: ordinal,
      multiplier,
      original_amount_sol: amount,
      desired_amount_sol: desired,
      minimum_deploy_sol: 0.5,
      minimum_clamped: final > desired,
      final_amount_sol: final,
      pnl_scale: final / amount,
      simulated_pnl_usd: row.simulated_pnl_usd,
    });
    near(row.simulated_pnl_usd, simulated);
    assert.ok(row.final_amount_sol <= row.original_amount_sol);
  });
});

test("synthetic aggregate acceptance covers PnL, capital, drawdown, loss thresholds and all cohorts", () => {
  const { aggregates, cohorts } = generateBaseMintAgeSizingReplay({ lessons });
  const expected = {
    positions: 9,
    floor_clamps: 3,
    historical_net_pnl_usd: 48.4,
    simulated_net_pnl_usd: -15.2,
    net_pnl_improvement_usd: -63.6,
    gross_winner_profit_removed_usd: 93,
    gross_loser_loss_avoided_usd: 29.4,
    historical_capital_proxy_usd: 2073,
    simulated_capital_proxy_usd: 1251,
    capital_proxy_reduction_usd: 822,
    historical_net_over_capital_pct: 48.4 / 2073 * 100,
    simulated_net_over_capital_pct: -15.2 / 1251 * 100,
    net_over_capital_improvement_percentage_points: (-15.2 / 1251 - 48.4 / 2073) * 100,
    historical_maximum_single_loss_usd: -40.6,
    simulated_maximum_single_loss_usd: -40,
    historical_realized_drawdown_usd: 44.6,
    simulated_realized_drawdown_usd: 40.2,
    realized_drawdown_reduction_usd: 4.4,
    historical_losses_at_or_below_10_usd: 4,
    simulated_losses_at_or_below_10_usd: 3,
    historical_losses_at_or_below_20_usd: 2,
    simulated_losses_at_or_below_20_usd: 2,
    historical_losses_at_or_below_30_usd: 2,
    simulated_losses_at_or_below_30_usd: 1,
  };
  assert.deepEqual(Object.keys(aggregates).sort(), Object.keys(expected).sort());
  for (const [key, value] of Object.entries(expected)) near(aggregates[key], value);
  assert.deepEqual(cohorts, {
    "6-<12h_first": { trades: 3, historical_net_pnl_usd: 31 },
    "6-<12h_repeat": { trades: 1, historical_net_pnl_usd: -40 },
    "12-<24h_first": { trades: 1, historical_net_pnl_usd: 80 },
    "12-<24h_repeat": { trades: 2, historical_net_pnl_usd: -32.6 },
    ">=24h_first": { trades: 1, historical_net_pnl_usd: 20 },
    ">=24h_repeat": { trades: 1, historical_net_pnl_usd: -10 },
  });
});

test("reordering and rounded pnl projection cannot influence the replay or its content hash", () => {
  const first = generateBaseMintAgeSizingReplay({ lessons });
  writeSource(performance.map((row) => ({ ...row, pnl_usd: -999999 })));
  assert.equal(stableStringify(first), stableStringify(generateBaseMintAgeSizingReplay({ lessons })));
  fs.writeFileSync(manifest, stableStringify({ ...first, description: "Synthetic expected replay, not historical provenance" }));
  assert.deepEqual(generateBaseMintAgeSizingReplay({ lessons, manifest }), first);
});

test("cohort boundaries are inclusive and excluded rows cannot affect exposure counts", () => {
  const first = generateBaseMintAgeSizingReplay({ lessons });
  const excluded = [
    { deployed_at: "2026-07-29T11:24:02.069Z" },
    { recorded_at: "2026-08-08T16:18:55.682Z" },
    { settlement_status: "pending" },
    { settlement_source: "rounded_projection" },
  ].map((changes, index) => ({ ...performance[0], position: `synthetic-excluded-${index}`, ...changes }));
  writeSource([...excluded, ...performance]);
  assert.deepEqual(generateBaseMintAgeSizingReplay({ lessons, manifest }), first);
});

test("synthetic manifest rejects source and expected-output drift", () => {
  writeSource(performance.map((row, index) => index ? row : { ...row, settled_pnl_usd: row.settled_pnl_usd + 1 }));
  assert.throws(() => generateBaseMintAgeSizingReplay({ lessons, manifest }), /content hash/);
  writeSource();
  const expected = JSON.parse(fs.readFileSync(manifest, "utf8"));
  for (const [key, value, error] of [
    ["position_ids", [], /position IDs/],
    ["aggregates", {}, /aggregates/],
    ["cohorts", {}, /cohorts/],
    ["trades", [], /per-trade replay/],
  ]) {
    fs.writeFileSync(manifest, stableStringify({ ...expected, [key]: value }));
    assert.throws(() => generateBaseMintAgeSizingReplay({ lessons, manifest }), error);
  }
  fs.writeFileSync(manifest, stableStringify(expected));
});

test("missing, empty and ineligible source streams never fall back to expected manifest trades", () => {
  assert.throws(() => generateBaseMintAgeSizingReplay({ lessons: path.join(dir, "missing.json"), manifest }), /lessons cannot be read/);
  for (const rows of [[], performance.map((row) => ({ ...row, settlement_status: "pending" }))]) {
    writeSource(rows);
    assert.throws(() => generateBaseMintAgeSizingReplay({ lessons, manifest }), /no eligible source/);
  }
});

test("duplicate identities and malformed included evidence fail closed", () => {
  writeSource([...performance, performance[0]]);
  assert.throws(() => generateBaseMintAgeSizingReplay({ lessons }), /duplicate position IDs/);
  for (const [changes, error] of [
    [{ position: "" }, /position must/],
    [{ base_mint: "" }, /base_mint must/],
    [{ filter_snapshot: null }, /token_age_hours/],
    [{ filter_snapshot: { observed: { token_age_hours: 5 } } }, /token_age_hours/],
    [{ filter_snapshot: { observed: { token_age_hours: 6.5 } } }, /token_age_hours/],
    [{ amount_sol: "4" }, /amount_sol must/],
    [{ initial_value_usd: null }, /initial_value_usd must/],
    [{ settled_pnl_usd: null }, /settled_pnl_usd must/],
  ]) {
    writeSource([{ ...performance[0], ...changes }, ...performance.slice(1)]);
    assert.throws(() => generateBaseMintAgeSizingReplay({ lessons }), error);
  }
  fs.writeFileSync(lessons, JSON.stringify({ performance: {} }));
  assert.throws(() => generateBaseMintAgeSizingReplay({ lessons }), /performance must be an array/);
});

test("report CLI verifies explicit synthetic inputs and rejects drift without default live paths", () => {
  const args = [REPORT, "--lessons", lessons, "--manifest", manifest];
  const result = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), generateBaseMintAgeSizingReplay({ lessons, manifest }));
  writeSource([{ ...performance[0], settled_pnl_usd: 1 }, ...performance.slice(1)]);
  const drift = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8" });
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /content hash/);
});

test("optional historical integration refuses to read a default source without explicit authorization", () => {
  const historical = fileURLToPath(new URL("./test-base-mint-age-sizing-historical.js", import.meta.url));
  const result = spawnSync(process.execPath, [historical], { cwd: dir, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires --authorized-lessons/);
  assert.doesNotMatch(result.stderr, /ENOENT/);
});

console.log(`1..${passed}`);
console.log("Historical integration not run: authorized source snapshots are not part of this synthetic regression (see fixtures/base-mint-age-sizing-2026-07-29_08-08/README.md).");
