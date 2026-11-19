/**
 * Tests for deploy parameter persistence in pool-memory.
 * Verifies:
 *   1. pool-memory.js recordPoolDeploy stores 8 new deploy fields
 *   2. lessons.js recordPerformance forwards 8 fields to recordPoolDeploy
 *   3. dlmm.js sends deployed_at in both recordPerformance call sites
 *
 * Source-level inspection tests — no network, no RPC.
 * Run: node test/test-deploy-params-persistence.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const POOL_MEM_SRC = fs.readFileSync(path.join(ROOT, "pool-memory.js"), "utf8");
const LESSONS_SRC = fs.readFileSync(path.join(ROOT, "lessons.js"), "utf8");
const DLMM_SRC = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ❌ ${name}`);
    console.error(`     ${e.message}`);
  }
}

const NEW_FIELDS = [
  "bin_step",
  "bin_range",
  "fee_tvl_ratio",
  "organic_score",
  "amount_sol",
  "initial_value_usd",
  "final_value_usd",
  "minutes_in_range",
];

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 pool-memory.js — recordPoolDeploy stores 8 new fields");
// ═══════════════════════════════════════════════════════════════

test("recordPoolDeploy function exists", () => {
  assert.ok(
    /export\s+function\s+recordPoolDeploy\s*\(/.test(POOL_MEM_SRC),
    "recordPoolDeploy should exist in pool-memory.js"
  );
});

for (const field of NEW_FIELDS) {
  test(`deploy entry includes ${field}`, () => {
    const deployBlock = POOL_MEM_SRC.slice(
      POOL_MEM_SRC.indexOf("const deploy = {"),
      POOL_MEM_SRC.indexOf("entry.deploys.push(deploy)")
    );
    assert.ok(
      deployBlock.includes(`${field}:`),
      `deploy entry should include '${field}' field`
    );
  });
}

test("all 8 new fields use null fallback (?? null)", () => {
  const deployBlock = POOL_MEM_SRC.slice(
    POOL_MEM_SRC.indexOf("const deploy = {"),
    POOL_MEM_SRC.indexOf("entry.deploys.push(deploy)")
  );
  for (const field of NEW_FIELDS) {
    const fieldLine = deployBlock.slice(
      deployBlock.indexOf(`${field}:`),
      deployBlock.indexOf(`${field}:`) + 60
    );
    assert.ok(
      fieldLine.includes("?? null"),
      `${field} should use ?? null fallback`
    );
  }
});

test("existing fields still present (no regression)", () => {
  const deployBlock = POOL_MEM_SRC.slice(
    POOL_MEM_SRC.indexOf("const deploy = {"),
    POOL_MEM_SRC.indexOf("entry.deploys.push(deploy)")
  );
  const existing = ["deployed_at", "closed_at", "pnl_pct", "pnl_usd",
    "fees_earned_usd", "close_reason", "strategy", "volatility_at_deploy"];
  for (const field of existing) {
    assert.ok(
      deployBlock.includes(`${field}:`),
      `existing field '${field}' should still be present`
    );
  }
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 lessons.js — recordPerformance forwards 8 fields");
// ═══════════════════════════════════════════════════════════════

test("recordPerformance function exists", () => {
  assert.ok(
    /export\s+async\s+function\s+recordPerformance\s*\(/.test(LESSONS_SRC),
    "recordPerformance should exist in lessons.js"
  );
});

test("recordPoolDeploy call exists in recordPerformance", () => {
  assert.ok(
    LESSONS_SRC.includes("recordPoolDeploy(perf.pool,"),
    "recordPerformance should call recordPoolDeploy"
  );
});

for (const field of NEW_FIELDS) {
  test(`recordPerformance forwards ${field} to recordPoolDeploy`, () => {
    const callBlock = LESSONS_SRC.slice(
      LESSONS_SRC.indexOf("recordPoolDeploy(perf.pool,"),
      LESSONS_SRC.indexOf("});", LESSONS_SRC.indexOf("recordPoolDeploy(perf.pool,") + 100)
    );
    assert.ok(
      callBlock.includes(`${field}: perf.${field}`),
      `recordPerformance should forward '${field}' as perf.${field}`
    );
  });
}

test("recordPerformance forwards deployed_at", () => {
  const callBlock = LESSONS_SRC.slice(
    LESSONS_SRC.indexOf("recordPoolDeploy(perf.pool,"),
    LESSONS_SRC.indexOf("});", LESSONS_SRC.indexOf("recordPoolDeploy(perf.pool,") + 100)
  );
  assert.ok(
    callBlock.includes("deployed_at: perf.deployed_at"),
    "recordPerformance should forward deployed_at"
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 dlmm.js — both call sites send deployed_at");
// ═══════════════════════════════════════════════════════════════

test("dlmm.js has 2 recordPerformance call sites", () => {
  const matches = DLMM_SRC.match(/await recordPerformance\(\{/g);
  assert.ok(matches, "should find recordPerformance calls");
  assert.strictEqual(matches.length, 2, "should have exactly 2 call sites");
});

test("non-relay call site (line ~2368) sends deployed_at", () => {
  const idx1 = DLMM_SRC.indexOf("await recordPerformance({");
  const block1 = DLMM_SRC.slice(idx1, DLMM_SRC.indexOf("}) :", idx1));
  assert.ok(
    block1.includes("deployed_at: tracked?.deployed_at"),
    "non-relay call site should send deployed_at from tracked"
  );
});

test("relay call site (line ~2662) sends deployed_at", () => {
  const idx1 = DLMM_SRC.indexOf("await recordPerformance({");
  const idx2 = DLMM_SRC.indexOf("await recordPerformance({", idx1 + 1);
  const block2 = DLMM_SRC.slice(idx2, DLMM_SRC.indexOf("}) :", idx2));
  assert.ok(
    block2.includes("deployed_at: tracked?.deployed_at"),
    "relay call site should send deployed_at from tracked"
  );
});

test("both call sites use null fallback for deployed_at", () => {
  const idx1 = DLMM_SRC.indexOf("await recordPerformance({");
  const block1 = DLMM_SRC.slice(idx1, DLMM_SRC.indexOf("}) :", idx1));
  const idx2 = DLMM_SRC.indexOf("await recordPerformance({", idx1 + 1);
  const block2 = DLMM_SRC.slice(idx2, DLMM_SRC.indexOf("}) :", idx2));
  assert.ok(
    block1.includes("tracked?.deployed_at || null"),
    "non-relay call site should use || null fallback"
  );
  assert.ok(
    block2.includes("tracked?.deployed_at || null"),
    "relay call site should use || null fallback"
  );
});

test("both call sites still send existing fields (no regression)", () => {
  const idx1 = DLMM_SRC.indexOf("await recordPerformance({");
  const block1 = DLMM_SRC.slice(idx1, DLMM_SRC.indexOf("}) :", idx1));
  const existing = ["bin_range", "bin_step", "volatility", "fee_tvl_ratio",
    "organic_score", "amount_sol", "close_reason", "minutes_held"];
  for (const field of existing) {
    assert.ok(block1.includes(`${field}:`), `non-relay call site should still send '${field}'`);
  }
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 Data flow integrity");
// ═══════════════════════════════════════════════════════════════

test("field names consistent across all 3 files", () => {
  // dlmm.js sends perf.bin_step → lessons.js forwards perf.bin_step → pool-memory stores deployData.bin_step
  const dlmmBlock = DLMM_SRC.slice(
    DLMM_SRC.indexOf("await recordPerformance({"),
    DLMM_SRC.indexOf("}) :", DLMM_SRC.indexOf("await recordPerformance({"))
  );
  const lessonsBlock = LESSONS_SRC.slice(
    LESSONS_SRC.indexOf("recordPoolDeploy(perf.pool,"),
    LESSONS_SRC.indexOf("recordPoolDeploy(perf.pool,") + 1200
  );
  const poolMemBlock = POOL_MEM_SRC.slice(
    POOL_MEM_SRC.indexOf("const deploy = {"),
    POOL_MEM_SRC.indexOf("entry.deploys.push(deploy)")
  );
  for (const field of NEW_FIELDS) {
    assert.ok(
      dlmmBlock.includes(`${field}:`),
      `dlmm.js should send '${field}'`
    );
    assert.ok(
      lessonsBlock.includes(`${field}: perf.${field}`),
      `lessons.js should forward '${field}'`
    );
    assert.ok(
      poolMemBlock.includes(`${field}: deployData.${field}`),
      `pool-memory.js should store '${field}' from deployData`
    );
  }
});

// ═══════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log(failed === 0 ? "✅ All tests passed" : "❌ Some tests failed");
process.exit(failed === 0 ? 0 : 1);
