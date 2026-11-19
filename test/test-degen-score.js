import assert from "node:assert";
import { condensePool, degenScore, DEGEN_REFERENCE_MINUTES } from "../tools/screening.js";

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

function makePool(overrides = {}) {
  return {
    timeframe: "5m",
    active_tvl: 20000,
    volume_window: 15000,
    fee_active_tvl_ratio: 0.15,
    unique_lps: 10,
    positions_created: 20,
    ...overrides,
  };
}

console.log("\n📦 degenScore");

test("DEGEN_REFERENCE_MINUTES is 30", () => {
  assert.strictEqual(DEGEN_REFERENCE_MINUTES, 30);
});

test("degenScore returns number in 0..100", () => {
  const score = degenScore(makePool());
  assert.ok(Number.isFinite(score), `score should be finite, got ${score}`);
  assert.ok(score >= 0 && score <= 100, `score should be between 0 and 100, got ${score}`);
});

test("degenScore handles missing values safely", () => {
  const score = degenScore({ timeframe: "5m" });
  assert.ok(Number.isFinite(score), `score should be finite, got ${score}`);
  assert.ok(score >= 0 && score <= 100, `score should be between 0 and 100, got ${score}`);
});

test("better pool scores higher than weak pool", () => {
  const weak = degenScore(makePool({ active_tvl: 5000, volume_window: 200, fee_active_tvl_ratio: 0.01, unique_lps: 1, positions_created: 1 }));
  const strong = degenScore(makePool({ active_tvl: 40000, volume_window: 40000, fee_active_tvl_ratio: 0.25, unique_lps: 20, positions_created: 30 }));
  assert.ok(strong > weak, `expected strong (${strong}) > weak (${weak})`);
});

test("GMGN pool activity fields prevent a false zero score", () => {
  const score = degenScore({ timeframe: "30m", active_tvl: 16925, volume_window: 12290, fee_active_tvl_ratio: 2.0198, unique_lps: 95, positions_created: 190, active_positions: 51 });
  assert.ok(score > 0, `expected GMGN candidate score above zero, got ${score}`);
});


test("Meteora mapper preserves opportunity score fields", () => {
  const candidate = condensePool({ pool_address: "pool", active_tvl: 10000, volume: 5000, fee_active_tvl_ratio: 0.3, unique_lps: "7", positions_created: "11", active_positions: "5" }, "30m");
  assert.strictEqual(candidate.timeframe, "30m");
  assert.strictEqual(candidate.unique_lps, 7);
  assert.strictEqual(candidate.positions_created, 11);
  assert.strictEqual(candidate.active_positions, 5);
  const malformed = condensePool({ unique_lps: false, positions_created: "", active_positions: "  " }, "30m");
  assert.strictEqual(malformed.unique_lps, null);
  assert.strictEqual(malformed.positions_created, null);
  assert.strictEqual(malformed.active_positions, null);
});

test("timeframe normalization keeps equivalent activity comparable", () => {
  const fiveMinute = degenScore(makePool({ timeframe: "5m", active_tvl: 20000, volume_window: 5000, fee_active_tvl_ratio: 0.05, unique_lps: 6, positions_created: 6 }));
  const thirtyMinute = degenScore(makePool({ timeframe: "30m", active_tvl: 20000, volume_window: 30000, fee_active_tvl_ratio: 0.30, unique_lps: 36, positions_created: 36 }));
  assert.ok(Math.abs(fiveMinute - thirtyMinute) <= 5, `normalized scores should stay close, got ${fiveMinute} vs ${thirtyMinute}`);
});

console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
process.exit(failed > 0 ? 1 : 0);
