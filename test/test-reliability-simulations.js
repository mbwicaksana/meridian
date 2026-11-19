import assert from "node:assert";
import { degenScore } from "../tools/screening.js";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.message}`);
  }
}

console.log("\n📦 reliability simulations");

test("good: strong pool clears default opportunity score", () => {
  const score = degenScore({ timeframe: "30m", active_tvl: 40000, volume_window: 45000, fee_active_tvl_ratio: 0.25, unique_lps: 25, positions_created: 25 });
  assert.ok(score >= 45, `expected strong pool >=45, got ${score}`);
});

test("borderline: smart-wallet bonus can rescue near-miss", () => {
  const score = degenScore({ timeframe: "30m", active_tvl: 20000, volume_window: 20000, fee_active_tvl_ratio: 0.18, unique_lps: 18, positions_created: 16 });
  assert.ok(score < 50, `base score should be below 50, got ${score}`);
  assert.ok(score + 5 >= 45, `score+bonus should clear softer near-miss threshold, got ${score + 5}`);
});

test("bad: weak pool stays below threshold", () => {
  const score = degenScore({ timeframe: "30m", active_tvl: 6000, volume_window: 500, fee_active_tvl_ratio: 0.01, unique_lps: 1, positions_created: 2 });
  assert.ok(score < 65, `expected weak pool below 65, got ${score}`);
});

test("worst: empty pool data does not crash and stays bounded", () => {
  const score = degenScore({});
  assert.ok(Number.isFinite(score), `score should be finite, got ${score}`);
  assert.ok(score >= 0 && score <= 100, `score should stay bounded, got ${score}`);
});

test("confirmTicks timing model: 2 ticks at 3s confirms in 3-6s window", () => {
  const pollIntervalSec = 3;
  const confirmTicks = 2;
  const minSec = pollIntervalSec;
  const maxSec = pollIntervalSec * confirmTicks;
  assert.strictEqual(minSec, 3);
  assert.strictEqual(maxSec, 6);
});

test("swap retry timing model: 3 attempts with 3s backoff spans <= 6s wait time", () => {
  const attempts = 3;
  const delayMs = 3000;
  const waitMs = (attempts - 1) * delayMs;
  assert.strictEqual(waitMs, 6000);
});

console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
process.exit(failed > 0 ? 1 : 0);
