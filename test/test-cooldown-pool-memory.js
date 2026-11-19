import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-cooldown-pool-memory-"));
const POOL_MEMORY_PATH = path.join(tempDir, "pool-memory.json");
process.env.MERIDIAN_POOL_MEMORY_PATH = POOL_MEMORY_PATH;

const {
  recordPoolDeploy,
  getPoolMemory,
  isPoolOnCooldown,
  isBaseMintOnCooldown,
} = await import("../pool-memory.js");
const { config } = await import("../config.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    resetPoolMemory();
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ❌ ${name}: ${error.message}`);
  } finally {
    resetPoolMemory();
  }
}

function resetPoolMemory(seed = {}) {
  fs.writeFileSync(POOL_MEMORY_PATH, JSON.stringify(seed, null, 2));
}

function readPoolMemoryFile() {
  return JSON.parse(fs.readFileSync(POOL_MEMORY_PATH, "utf8"));
}

function hoursUntil(isoString, referenceTime) {
  return (new Date(isoString).getTime() - referenceTime.getTime()) / (60 * 60 * 1000);
}

function assertAboutSixHours(isoString, startTime, endTime) {
  const lowerBound = hoursUntil(isoString, endTime);
  const upperBound = hoursUntil(isoString, startTime);
  assert.ok(lowerBound <= 6.01 && lowerBound >= 5.99, `expected cooldown to be ~6h after trigger end, got ${lowerBound}`);
  assert.ok(upperBound <= 6.01 && upperBound >= 5.99, `expected cooldown to be ~6h after trigger start, got ${upperBound}`);
}

function buildDeploy(overrides = {}) {
  return {
    pool_name: "Test Pool",
    base_mint: "BaseMint11111111111111111111111111111111",
    deployed_at: "2026-05-29T00:00:00.000Z",
    closed_at: "2026-05-29T01:00:00.000Z",
    pnl_pct: -1,
    pnl_usd: -2,
    range_efficiency: 40,
    minutes_held: 70,
    fees_earned_usd: 0.5,
    fees_earned_sol: 0,
    fee_earned_pct: 0.5,
    close_reason: "stop loss",
    strategy: "spot",
    volatility: 3,
    ...overrides,
  };
}

console.log("\n📦 cooldown pool-memory persistence");

test("three consecutive LOW_YIELD closes trigger 6h pool and token cooldown", () => {
  const poolAddress = "PoolLowYield111111111111111111111111111111";

  recordPoolDeploy(poolAddress, buildDeploy({ closed_at: "2026-05-29T01:00:00.000Z", close_reason: "Low yield: fee/TVL 2.20% < min 3% (age: 70m)", close_trigger: "LOW_YIELD_CHECK" }));
  recordPoolDeploy(poolAddress, buildDeploy({ closed_at: "2026-05-29T02:00:00.000Z", close_reason: "low yield", close_trigger: "LOW_YIELD_CHECK" }));
  const triggerStart = new Date();
  recordPoolDeploy(poolAddress, buildDeploy({ closed_at: "2026-05-29T03:00:00.000Z", close_reason: "Low yield: fee/TVL 2.20% < min 3% (age: 70m)", close_trigger: "LOW_YIELD_CHECK" }));
  const triggerEnd = new Date();

  const memory = getPoolMemory({ pool_address: poolAddress });
  assert.ok(memory.base_mint_cooldown_until, "expected token cooldown_until");
  assert.strictEqual(memory.cooldown_until, null);
  assert.strictEqual(memory.base_mint_cooldown_reason, "repeated low-yield closes (3x)");
  assert.ok(isBaseMintOnCooldown("BaseMint11111111111111111111111111111111"));
  assertAboutSixHours(memory.base_mint_cooldown_until, triggerStart, triggerEnd);
});

test("three consecutive OOR closes trigger 6h pool and token cooldown", () => {
  const poolAddress = "PoolOor1111111111111111111111111111111111";

  recordPoolDeploy(poolAddress, buildDeploy({ closed_at: "2026-05-29T01:00:00.000Z", close_reason: "OOR" }));
  recordPoolDeploy(poolAddress, buildDeploy({ closed_at: "2026-05-29T02:00:00.000Z", close_reason: "Out of range for 50m (limit: 45m)" }));
  recordPoolDeploy(poolAddress, buildDeploy({ closed_at: "2026-05-29T03:00:00.000Z", close_reason: "Out of range for 45m (limit: 45m)" }));

  const memory = getPoolMemory({ pool_address: poolAddress });
  assert.ok(memory.cooldown_until, "expected pool cooldown_until");
  assert.ok(memory.base_mint_cooldown_until, "expected token cooldown_until");
  assert.strictEqual(memory.cooldown_reason, "repeated OOR closes (3x)");
  assert.strictEqual(memory.base_mint_cooldown_reason, "repeated OOR closes (3x)");
});

test("mixed LOW_YIELD and OOR closes do not trigger either streak cooldown", () => {
  const poolAddress = "PoolMixed11111111111111111111111111111111";

  recordPoolDeploy(poolAddress, buildDeploy({ close_reason: "low yield" }));
  recordPoolDeploy(poolAddress, buildDeploy({ close_reason: "Out of range for 45m (limit: 45m)" }));
  recordPoolDeploy(poolAddress, buildDeploy({ close_reason: "low yield" }));

  const memory = getPoolMemory({ pool_address: poolAddress });
  assert.strictEqual(memory.cooldown_until, null);
  assert.strictEqual(memory.base_mint_cooldown_until, null);
});

test("repeat fee-generating deploys no longer write cooldowns or legacy repeat reason", () => {
  const poolAddress = "PoolFees111111111111111111111111111111111";
  const feeEarnedPct = Math.max(5, Number(config.management.repeatDeployCooldownMinFeeEarnedPct ?? 0));

  recordPoolDeploy(poolAddress, buildDeploy({ pnl_pct: 3, fees_earned_usd: 10, fee_earned_pct: feeEarnedPct, close_reason: "take profit" }));
  recordPoolDeploy(poolAddress, buildDeploy({ pnl_pct: 2, fees_earned_usd: 8, fee_earned_pct: feeEarnedPct, close_reason: "take profit" }));
  recordPoolDeploy(poolAddress, buildDeploy({ pnl_pct: 1, fees_earned_usd: 6, fee_earned_pct: feeEarnedPct, close_reason: "take profit" }));

  const memory = getPoolMemory({ pool_address: poolAddress });
  const raw = readPoolMemoryFile();
  assert.strictEqual(memory.cooldown_until, null);
  assert.strictEqual(memory.base_mint_cooldown_until, null);
  assert.ok(!JSON.stringify(raw).includes("repeat fee-generating deploys"));
});

test("legacy cooldown entries remain readable while active", () => {
  const activeUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  resetPoolMemory({
    PoolLegacy111111111111111111111111111111: {
      name: "Legacy Pool",
      base_mint: "LegacyMint111111111111111111111111111111",
      deploys: [],
      total_deploys: 0,
      avg_pnl_pct: 0,
      win_rate: 0,
      adjusted_win_rate: 0,
      adjusted_win_rate_sample_count: 0,
      last_deployed_at: null,
      last_outcome: null,
      notes: [],
      cooldown_until: activeUntil,
      cooldown_reason: "repeat fee-generating deploys (3x)",
      base_mint_cooldown_until: activeUntil,
      base_mint_cooldown_reason: "repeat fee-generating deploys (3x)",
    },
  });

  const memory = getPoolMemory({ pool_address: "PoolLegacy111111111111111111111111111111" });
  assert.strictEqual(memory.cooldown_reason, "repeat fee-generating deploys (3x)");
  assert.strictEqual(memory.base_mint_cooldown_reason, "repeat fee-generating deploys (3x)");
  assert.ok(isPoolOnCooldown("PoolLegacy111111111111111111111111111111"));
  assert.ok(isBaseMintOnCooldown("LegacyMint111111111111111111111111111111"));
});

console.log(`\n${"═".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log(`${"═".repeat(50)}`);
if (failed > 0) process.exit(1);
fs.rmSync(tempDir, { recursive: true, force: true });
