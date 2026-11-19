import assert from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const executorSrc = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");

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

async function loadNormalizeCloseNotificationPayload() {
  const moduleUrl = `file://${path.join(ROOT, "tools/executor.js")}?runtime-test=${Date.now()}`;
  const mod = await import(moduleUrl);
  return mod.normalizeCloseNotificationPayload;
}

async function loadNormalizeDlmmCloseSummary() {
  const moduleUrl = `file://${path.join(ROOT, "tools/dlmm.js")}?runtime-test=${Date.now()}`;
  const mod = await import(moduleUrl);
  return mod.normalizeDlmmCloseSummary;
}

console.log("\n📦 Close notify contract (runtime normalization)");

await test("executor exports the close-notification normalizer", async () => {
  const normalizeCloseNotificationPayload = await loadNormalizeCloseNotificationPayload();
  assert.strictEqual(typeof normalizeCloseNotificationPayload, "function");
});

await test("relay truncated success normalizes and recovers missing fields before notifyClose", async () => {
  const normalizeCloseNotificationPayload = await loadNormalizeCloseNotificationPayload();
  const payload = await normalizeCloseNotificationPayload(
    {
      success: true,
      pool: "POOL_A",
      pnl_usd: 10,
      fees_earned_usd: null,
      deployed_sol: null,
      strategy: null,
      minutes_held: null,
      close_reason: null,
      initial_value_usd: 100,
      final_value_usd: 98,
      cached_unclaimed_fees_true_usd: 2,
      cached_pnl_pct: 8,
    },
    { position_address: "POS_A", pool_address: "POOL_A", reason: "manual close" },
    {
      tracked: {
        pool: "POOL_A",
        pool_name: "Tracked Pair",
        amount_sol: 1.25,
        strategy: "bid_ask",
        deployed_at: new Date(Date.now() - 42 * 60000).toISOString(),
        total_fees_claimed_usd: 1.5,
      },
      poolNames: { livePoolName: null, cachedPoolName: null },
    },
  );

  assert.ok(payload, "expected normalized payload");
  assert.strictEqual(payload.pair, "Tracked Pair");
  assert.strictEqual(payload.pnlUsd, 10);
  assert.strictEqual(payload.pnlPct, 8);
  assert.strictEqual(payload.feesEarnedUsd, 3.5);
  assert.strictEqual(payload.deployedSol, 1.25);
  assert.strictEqual(payload.strategy, "bid_ask");
  assert.strictEqual(payload.minutesHeld, 42);
  assert.strictEqual(payload.reason, "manual close");
});

await test("already-closed success still normalizes using tracked and cached recovery data", async () => {
  const normalizeCloseNotificationPayload = await loadNormalizeCloseNotificationPayload();
  const payload = await normalizeCloseNotificationPayload(
    {
      success: true,
      already_closed: true,
      pool: "POOL_B",
      final_value_usd: 4,
      initial_value_usd: 5,
      cached_pnl_true_usd: -1,
      cached_pnl_pct: -20,
      cached_unclaimed_fees_usd: 0,
      close_reason: "already closed on-chain",
    },
    { position_address: "POS_B", pool_address: "POOL_B", reason: "close from manager" },
    {
      tracked: {
        pool: "POOL_B",
        pool_name: "Recovered Pair",
        amount_sol: 0.75,
        strategy: "spot",
        deployed_at: new Date(Date.now() - 7 * 60000).toISOString(),
        total_fees_claimed_usd: 0,
      },
      poolNames: { livePoolName: "Live Pair", cachedPoolName: "Cached Pair" },
    },
  );

  assert.ok(payload, "expected already-closed payload to normalize");
  assert.strictEqual(payload.pair, "Recovered Pair");
  assert.strictEqual(payload.pnlUsd, -1);
  assert.strictEqual(payload.pnlPct, -20);
  assert.strictEqual(payload.feesEarnedUsd, 0);
  assert.strictEqual(payload.deployedSol, 0.75);
  assert.strictEqual(payload.strategy, "spot");
  assert.strictEqual(payload.minutesHeld, 7);
  assert.strictEqual(payload.reason, "already closed on-chain");
});

await test("incomplete payloads skip notifyClose when required values stay unrecoverable", async () => {
  const normalizeCloseNotificationPayload = await loadNormalizeCloseNotificationPayload();
  const payload = await normalizeCloseNotificationPayload(
    {
      success: true,
      pool: "POOL_C",
      close_reason: null,
    },
    { position_address: "POS_C", pool_address: "POOL_C", reason: "" },
    {
      tracked: {
        pool: "POOL_C",
        pool_name: null,
        amount_sol: null,
        strategy: null,
        deployed_at: null,
        total_fees_claimed_usd: null,
      },
      poolNames: { livePoolName: null, cachedPoolName: null },
      suppressWarnings: true,
    },
  );

  assert.strictEqual(payload, null, "unrecoverable payload should be skipped");
});

await test("real zero and negative values survive normalization intact", async () => {
  const normalizeCloseNotificationPayload = await loadNormalizeCloseNotificationPayload();
  const payload = await normalizeCloseNotificationPayload(
    {
      success: true,
      pool: "POOL_D",
      pool_name: "Zero Pair",
      pnl_usd: 0,
      pnl_pct: -12.5,
      fees_earned_usd: 0,
      deployed_sol: 0,
      strategy: "bid_ask",
      minutes_held: 0,
      close_reason: "stop loss",
      initial_value_usd: 50,
    },
    { position_address: "POS_D", pool_address: "POOL_D", reason: "stop loss" },
    {
      tracked: {
        pool: "POOL_D",
        pool_name: "Tracked Zero Pair",
        amount_sol: 2,
        strategy: "spot",
        deployed_at: new Date().toISOString(),
        total_fees_claimed_usd: 4,
      },
      poolNames: { livePoolName: null, cachedPoolName: null },
    },
  );

  assert.ok(payload, "expected valid zero/negative payload");
  assert.strictEqual(payload.pair, "Zero Pair");
  assert.strictEqual(payload.pnlUsd, 0);
  assert.strictEqual(payload.pnlPct, -12.5);
  assert.strictEqual(payload.feesEarnedUsd, 0);
  assert.strictEqual(payload.deployedSol, 0);
  assert.strictEqual(payload.minutesHeld, 0);
  assert.strictEqual(payload.strategy, "bid_ask");
});

await test("dlmm helper recovers already-closed summary without fabricating zeros", async () => {
  const normalizeDlmmCloseSummary = await loadNormalizeDlmmCloseSummary();
  const summary = normalizeDlmmCloseSummary({
    tracked: {
      pool_name: "Tracked Pair",
      amount_sol: 0.75,
      strategy: "spot",
      deployed_at: new Date(Date.now() - 17 * 60000).toISOString(),
      total_fees_claimed_usd: 1.5,
    },
    cachedCloseSnapshot: {
      pair: "Cached Pair",
      base_mint: "BASE_A",
      pnl_true_usd: -1,
      pnl_pct: -20,
      unclaimed_fees_true_usd: 2,
      total_value_true_usd: 4,
    },
    reason: "already closed on-chain",
    pnlUsd: null,
    pnlPct: null,
    feesUsd: null,
    minutesHeld: null,
    deployedSol: null,
    strategy: null,
    initialValueUsd: 5,
    finalValueUsd: null,
  });

  assert.strictEqual(summary.pool_name, "Tracked Pair");
  assert.strictEqual(summary.pnl_usd, -1);
  assert.strictEqual(summary.pnl_pct, -20);
  assert.strictEqual(summary.fees_earned_usd, 3.5);
  assert.strictEqual(summary.minutes_held, 17);
  assert.strictEqual(summary.close_reason, "already closed on-chain");
});

await test("dlmm helper uses cached fallback metrics when closed API lags", async () => {
  const normalizeDlmmCloseSummary = await loadNormalizeDlmmCloseSummary();
  const summary = normalizeDlmmCloseSummary({
    tracked: {
      pool_name: "Lagged Pair",
      amount_sol: 1.25,
      strategy: "bid_ask",
      deployed_at: new Date(Date.now() - 42 * 60000).toISOString(),
      total_fees_claimed_usd: 4,
    },
    cachedCloseSnapshot: {
      pair: "Lagged Pair Cached",
      base_mint: "BASE_B",
      pnl_true_usd: 12,
      pnl_pct: 7.5,
      unclaimed_fees_usd: 2,
      total_value_usd: 99,
    },
    reason: "manual close",
    pnlUsd: null,
    pnlPct: null,
    feesUsd: null,
    minutesHeld: null,
    deployedSol: null,
    strategy: null,
    initialValueUsd: 89,
    finalValueUsd: null,
  });

  assert.strictEqual(summary.pool_name, "Lagged Pair");
  assert.strictEqual(summary.pnl_usd, 12);
  assert.strictEqual(summary.pnl_pct, 7.5);
  assert.strictEqual(summary.fees_earned_usd, 6);
  assert.strictEqual(summary.deployed_sol, 1.25);
  assert.strictEqual(summary.minutes_held, 42);
});

await test("dlmm helper preserves real zero and negative values", async () => {
  const normalizeDlmmCloseSummary = await loadNormalizeDlmmCloseSummary();
  const summary = normalizeDlmmCloseSummary({
    tracked: {
      pool_name: "Tracked Zero Pair",
      amount_sol: 2,
      strategy: "spot",
      deployed_at: new Date().toISOString(),
      total_fees_claimed_usd: 4,
    },
    cachedCloseSnapshot: {
      pair: "Cached Zero Pair",
      base_mint: "BASE_C",
      pnl_true_usd: -9,
      pnl_pct: -12.5,
      unclaimed_fees_true_usd: 0,
      total_value_true_usd: 50,
    },
    reason: "stop loss",
    poolName: "Zero Pair",
    pnlUsd: 0,
    pnlPct: -12.5,
    feesUsd: 0,
    minutesHeld: 0,
    deployedSol: 0,
    strategy: "bid_ask",
    initialValueUsd: 50,
    finalValueUsd: 0,
  });

  assert.strictEqual(summary.pool_name, "Zero Pair");
  assert.strictEqual(summary.pnl_usd, 0);
  assert.strictEqual(summary.pnl_pct, -12.5);
  assert.strictEqual(summary.fees_earned_usd, 0);
  assert.strictEqual(summary.deployed_sol, 0);
  assert.strictEqual(summary.minutes_held, 0);
  assert.strictEqual(summary.strategy, "bid_ask");
});

await test("close-position handler only notifies after normalization succeeds", () => {
  const closeBlockStart = executorSrc.indexOf('} else if (name === "close_position")');
  assert.ok(closeBlockStart >= 0, "missing close_position handler");
  const closeBlock = executorSrc.slice(closeBlockStart, closeBlockStart + 900);
  assert.ok(closeBlock.includes("const normalizedClosePayload = await normalizeCloseNotificationPayload(result, args);"));
  assert.ok(closeBlock.includes("if (normalizedClosePayload) {"));
  assert.ok(closeBlock.includes("notifyClose(normalizedClosePayload)"));
});

if (failed > 0) {
  console.log(`\n${failed} test(s) failed, ${passed} passed.`);
  process.exit(1);
}

console.log(`\n${passed} test(s) passed.`);
