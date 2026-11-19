import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-cooldown-screening-"));
const POOL_MEMORY_PATH = path.join(tempDir, "pool-memory.json");
process.env.MERIDIAN_POOL_MEMORY_PATH = POOL_MEMORY_PATH;

const {
  formatScreeningCooldownReason,
  getActiveBaseMintCooldownRecord,
  getActivePoolCooldownRecord,
} = await import("../tools/screening.js");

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

function futureIso(minutesFromNow) {
  return new Date(Date.now() + minutesFromNow * 60 * 1000).toISOString();
}

console.log("\n📦 screening cooldown messaging");

test("screening shows persisted low-yield pool cooldown reason and expiry", () => {
  const cooldownUntil = futureIso(30);
  const poolAddress = "PoolScreening1111111111111111111111111111";

  resetPoolMemory({
    [poolAddress]: {
      name: "Pool Screen",
      base_mint: "MintScreen111111111111111111111111111111",
      deploys: [],
      total_deploys: 0,
      avg_pnl_pct: 0,
      win_rate: 0,
      adjusted_win_rate: 0,
      adjusted_win_rate_sample_count: 0,
      last_deployed_at: null,
      last_outcome: null,
      notes: [],
      cooldown_until: cooldownUntil,
      cooldown_reason: "Low yield cooldown after 3 consecutive closes: fee/TVL 2.2% < min 3% (age: 70m, cooldown: 6h)",
      cooldown_reason_details: {
        classification: "LOW_YIELD",
        trigger_count: 3,
      },
    },
  });

  const poolCooldown = getActivePoolCooldownRecord(poolAddress);
  const message = formatScreeningCooldownReason({ poolCooldown });

  assert.strictEqual(
    message,
    `pool blocked until ${cooldownUntil}: Low yield cooldown after 3 consecutive closes: fee/TVL 2.2% < min 3% (age: 70m, cooldown: 6h)`,
  );
  assert.ok(!message.includes("pool cooldown active"));
});

test("screening shows both pool and token cooldown reasons when they differ", () => {
  const poolAddress = "PoolDual111111111111111111111111111111111";
  const baseMint = "MintDual111111111111111111111111111111111";
  const poolUntil = futureIso(30);
  const tokenUntil = futureIso(90);

  resetPoolMemory({
    [poolAddress]: {
      name: "Pool Dual",
      base_mint: baseMint,
      deploys: [],
      total_deploys: 0,
      avg_pnl_pct: 0,
      win_rate: 0,
      adjusted_win_rate: 0,
      adjusted_win_rate_sample_count: 0,
      last_deployed_at: null,
      last_outcome: null,
      notes: [],
      cooldown_until: poolUntil,
      cooldown_reason: "Out of range cooldown after 3 consecutive closes: out of range for 49m (limit: 45m, cooldown: 6h)",
      cooldown_reason_details: {
        classification: "OOR",
      },
      base_mint_cooldown_until: tokenUntil,
      base_mint_cooldown_reason: "Low yield cooldown after 3 consecutive closes: fee/TVL 1.8% < min 3% (age: 62m, cooldown: 6h)",
      base_mint_cooldown_reason_details: {
        classification: "LOW_YIELD",
      },
    },
  });

  const poolCooldown = getActivePoolCooldownRecord(poolAddress);
  const tokenCooldown = getActiveBaseMintCooldownRecord(baseMint);
  const message = formatScreeningCooldownReason({ poolCooldown, tokenCooldown });

  assert.strictEqual(
    message,
    `pool blocked until ${poolUntil}: Out of range cooldown after 3 consecutive closes: out of range for 49m (limit: 45m, cooldown: 6h); token blocked until ${tokenUntil}: Low yield cooldown after 3 consecutive closes: fee/TVL 1.8% < min 3% (age: 62m, cooldown: 6h)`,
  );
  assert.ok(!message.includes("token cooldown active"));
});

test("screening uses one concise message when pool and token cooldown share same reason and expiry", () => {
  const poolAddress = "PoolSame111111111111111111111111111111111";
  const baseMint = "MintSame111111111111111111111111111111111";
  const cooldownUntil = futureIso(120);
  const sharedReason = "Low yield cooldown after 3 consecutive closes: fee/TVL 2.4% < min 3% (age: 64m, cooldown: 6h)";

  resetPoolMemory({
    [poolAddress]: {
      name: "Pool Same",
      base_mint: baseMint,
      deploys: [],
      total_deploys: 0,
      avg_pnl_pct: 0,
      win_rate: 0,
      adjusted_win_rate: 0,
      adjusted_win_rate_sample_count: 0,
      last_deployed_at: null,
      last_outcome: null,
      notes: [],
      cooldown_until: cooldownUntil,
      cooldown_reason: sharedReason,
      cooldown_reason_details: {
        classification: "LOW_YIELD",
      },
      base_mint_cooldown_until: cooldownUntil,
      base_mint_cooldown_reason: sharedReason,
      base_mint_cooldown_reason_details: {
        classification: "LOW_YIELD",
      },
    },
  });

  const message = formatScreeningCooldownReason({
    poolCooldown: getActivePoolCooldownRecord(poolAddress),
    tokenCooldown: getActiveBaseMintCooldownRecord(baseMint),
  });

  assert.strictEqual(
    message,
    `pool + token blocked until ${cooldownUntil}: ${sharedReason}`,
  );
});

console.log(`\n${"═".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log(`${"═".repeat(50)}`);
if (failed > 0) process.exit(1);
fs.rmSync(tempDir, { recursive: true, force: true });
