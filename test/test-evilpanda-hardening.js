import assert from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const gmgn = await import(`file://${path.join(ROOT, "tools/gmgn.js")}?test=${Date.now()}`);
const dlmm = await import(`file://${path.join(ROOT, "tools/dlmm.js")}?test=${Date.now()}`);
const logger = await import(`file://${path.join(ROOT, "logger.js")}?test=${Date.now()}`);

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed++;
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.message}`);
  }
}

console.log("\n📦 Evil Panda hardening");

await test("GMGN rejects unknown token age when age gates are active", () => {
  const result = gmgn.passBasicRankFilter({
    symbol: "UNKNOWN",
    creation_timestamp: null,
    market_cap: 200000,
    bundler_rate: 0,
    volume: 10000,
  });
  assert.strictEqual(result.pass, false);
  assert.ok(result.reasons.includes("age unavailable while age filter is required"));
});

await test("GMGN sniper-holder analysis is an actual failing risk result", () => {
  const holders = Array.from({ length: 10 }, (_, index) => ({
    tags: index < 4 ? ["sniper"] : [],
  }));
  const result = gmgn.analyzeHoldersAndTraders(holders, []);
  assert.strictEqual(result.passed, false);
  assert.ok(result.reasons.some((reason) => reason.includes("sniper top-holder rate")));

  const source = readFileSync(path.join(ROOT, "tools/gmgn.js"), "utf8");
  assert.ok(source.includes("if (!holdersCheck.passed)"), "Stage 3 must enforce the risk result");
});

await test("close fee fallback counts trigger fees exactly once", () => {
  const result = dlmm.reconcileCloseFees({
    finalValueUsd: 45,
    initialUsd: 50,
    feesUsd: 0,
    triggerSnapshot: {
      trigger_unclaimed_fees_usd: 4,
      trigger_collected_fees_usd: 1,
    },
  });
  assert.strictEqual(result.finalValueUsd, 45);
  assert.strictEqual(result.feesUsd, 5);
  assert.strictEqual(result.pnlUsd, 0);
  assert.strictEqual(result.pnlPct, 0);
  assert.strictEqual(result.usedTriggerFees, true);
});

await test("closed API fees take precedence over trigger estimates", () => {
  const result = dlmm.reconcileCloseFees({
    finalValueUsd: 45,
    initialUsd: 50,
    feesUsd: 3,
    triggerSnapshot: { trigger_unclaimed_fees_usd: 8 },
  });
  assert.strictEqual(result.feesUsd, 3);
  assert.strictEqual(result.pnlUsd, -2);
  assert.strictEqual(result.pnlPct, -4);
  assert.strictEqual(result.usedTriggerFees, false);
});

await test("PnL tick snapshot preserves forensic position state", () => {
  const snapshot = logger.buildPnlTickSnapshot({
    position: "POS",
    pool: "POOL",
    pair: "TOKEN-SOL",
    pnl_pct: -4.65,
    pnl_true_usd: -2.43,
    total_value_true_usd: 45.54,
    unclaimed_fees_true_usd: 4.33,
    price_x_usd_raw: 0.001,
    sol_usd_raw: 75,
    lower_bin: -616,
    upper_bin: -576,
    active_bin: -617,
    in_range: false,
    pnl_pct_suspicious: false,
    pnl_inputs_raw: { x_human: 282896, y_human: 0 },
  }, {
    peak_pnl_pct: 3.6,
    trailing_active: true,
    pending_exit_action: "TRAILING_TP",
    pending_exit_count: 1,
  }, "tick-123");
  assert.deepStrictEqual({
    type: snapshot.type,
    pnl_pct: snapshot.pnl_pct,
    active_bin: snapshot.active_bin,
    peak_pnl_pct: snapshot.peak_pnl_pct,
    pending_exit_action: snapshot.pending_exit_action,
    token_amount: snapshot.token_amount,
    tick_id: snapshot.tick_id,
  }, {
    type: "pnl_tick",
    pnl_pct: -4.65,
    active_bin: -617,
    peak_pnl_pct: 3.6,
    pending_exit_action: "TRAILING_TP",
    token_amount: 282896,
    tick_id: "tick-123",
  });
});

await test("fast poller durably logs every protection-eligible position before exit checks", () => {
  const source = readFileSync(path.join(ROOT, "index.js"), "utf8");
  const loop = source.slice(source.indexOf("for (const p of protectionScan.positions)"), source.indexOf("const fire =", source.indexOf("for (const p of protectionScan.positions)")));
  assert.ok(loop.includes("p.pnl_tick_id = pollTickId"));
  assert.ok(loop.includes("recordPositionSnapshot(p.pool, p)"));
  assert.ok(loop.includes("logSnapshot(buildPnlTickSnapshot(p, getTrackedPosition(p.position), pollTickId, {}, positiveExit))"));
  assert.ok(loop.indexOf("logSnapshot(") < loop.indexOf("if (inClaimCooldown) continue"));
});

await test("close trigger snapshot retains the originating PnL tick id", () => {
  const source = readFileSync(path.join(ROOT, "index.js"), "utf8");
  assert.ok(source.includes("trigger_tick_id: position.pnl_tick_id ?? null"));
});

if (failed > 0) {
  console.log(`\n${failed} test(s) failed, ${passed} passed.`);
  process.exit(1);
}

console.log(`\n${passed} test(s) passed.`);
