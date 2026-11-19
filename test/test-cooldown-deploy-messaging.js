import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-cooldown-deploy-messaging-"));
const POOL_MEMORY_PATH = path.join(tempDir, "pool-memory.json");
process.env.MERIDIAN_POOL_MEMORY_PATH = POOL_MEMORY_PATH;

const {
  formatDeployCooldownError,
  getActiveBaseMintCooldownRecord,
} = await import("../tools/dlmm.js");
const { getPoolMemory } = await import("../pool-memory.js");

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

console.log("\n📦 deploy cooldown messaging");

test("pool cooldown deploy message uses persisted reason text and expiry", () => {
  const cooldownUntil = "2026-05-29T09:00:00.000Z";
  const poolAddress = "PoolDeployMsg11111111111111111111111111111";

  resetPoolMemory({
    [poolAddress]: {
      name: "Pool Msg",
      base_mint: "MintMsg111111111111111111111111111111111",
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

  const memory = getPoolMemory({ pool_address: poolAddress });
  const message = formatDeployCooldownError({
    scope: "pool",
    cooldownUntil: memory.cooldown_until,
    cooldownReason: memory.cooldown_reason,
    cooldownReasonDetails: memory.cooldown_reason_details,
  });

  assert.strictEqual(
    message,
    `Pool cooldown active until ${cooldownUntil}: Low yield cooldown after 3 consecutive closes: fee/TVL 2.2% < min 3% (age: 70m, cooldown: 6h)`,
  );
});

test("token cooldown deploy message reflects persisted LOW_YIELD reason instead of hardcoded OOR wording", () => {
  const cooldownUntil = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const baseMint = "MintLowYield111111111111111111111111111111";

  resetPoolMemory({
    PoolA111111111111111111111111111111111111: {
      name: "Pool A",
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
      base_mint_cooldown_until: cooldownUntil,
      base_mint_cooldown_reason: "Low yield cooldown after 3 consecutive closes: fee/TVL 1.9% < min 3% (age: 66m, cooldown: 6h)",
      base_mint_cooldown_reason_details: {
        classification: "LOW_YIELD",
        trigger_count: 3,
      },
    },
  });

  const tokenCooldown = getActiveBaseMintCooldownRecord(baseMint);
  const message = formatDeployCooldownError({
    scope: "token",
    cooldownUntil: tokenCooldown.cooldown_until,
    cooldownReason: tokenCooldown.cooldown_reason,
    cooldownReasonDetails: tokenCooldown.cooldown_reason_details,
  });

  assert.ok(message.startsWith(`Token cooldown active until ${cooldownUntil}: Low yield cooldown after 3 consecutive closes`));
  assert.ok(!message.includes("recently closed out-of-range too many times"));
  assert.ok(!message.includes("Try a different token."));
});

test("token cooldown lookup returns the latest active persisted reason for a base mint", () => {
  const baseMint = "MintOor1111111111111111111111111111111111";
  const olderUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const newerUntil = new Date(Date.now() + 45 * 60 * 1000).toISOString();

  resetPoolMemory({
    PoolOld1111111111111111111111111111111111: {
      name: "Pool Old",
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
      base_mint_cooldown_until: olderUntil,
      base_mint_cooldown_reason: "Out of range cooldown after 3 consecutive closes: out of range for 45m (limit: 45m, cooldown: 6h)",
      base_mint_cooldown_reason_details: { classification: "OOR" },
    },
    PoolNew1111111111111111111111111111111111: {
      name: "Pool New",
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
      base_mint_cooldown_until: newerUntil,
      base_mint_cooldown_reason: "Low yield cooldown after 3 consecutive closes: fee/TVL 2.5% < min 3% (age: 61m, cooldown: 6h)",
      base_mint_cooldown_reason_details: { classification: "LOW_YIELD" },
    },
  });

  const tokenCooldown = getActiveBaseMintCooldownRecord(baseMint);
  assert.strictEqual(tokenCooldown.cooldown_until, newerUntil);
  assert.strictEqual(tokenCooldown.cooldown_reason_details.classification, "LOW_YIELD");
});

console.log(`\n${"═".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log(`${"═".repeat(50)}`);
if (failed > 0) process.exit(1);
fs.rmSync(tempDir, { recursive: true, force: true });
