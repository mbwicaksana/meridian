/**
 * Tests for uncommitted changes:
 *   1. pnl.js: lookupPoolName() + pool name resolution in computePositions
 *   2. index.js: state sync (mark stale + auto-track) + Rule 4b OOR below
 *   3. state.js: trackPosition deployed_at parameter
 *
 * Source-level inspection tests — no network, no RPC.
 * Run: node test/test-state-sync-and-poolname.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const PNL_SRC = fs.readFileSync(path.join(ROOT, "tools/pnl.js"), "utf8");
const INDEX_SRC = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
const STATE_SRC = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");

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

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 pnl.js — lookupPoolName + pool name fallback");
// ═══════════════════════════════════════════════════════════════

test("lookupPoolName function exists", () => {
  assert.ok(
    /async\s+function\s+lookupPoolName\s*\(/.test(PNL_SRC),
    "lookupPoolName function should exist in pnl.js"
  );
});

test("lookupPoolName fetches from Meteora pools API", () => {
  assert.ok(
    /lookupPoolName[\s\S]*?dlmm\.datapi\.meteora\.ag\/pools\//.test(PNL_SRC),
    "lookupPoolName should fetch from dlmm.datapi.meteora.ag/pools/"
  );
});

test("lookupPoolName has 10m TTL cache", () => {
  assert.ok(
    /POOL_NAME_TTL_MS\s*=\s*10\s*\*\s*60\s*\*\s*1000/.test(PNL_SRC),
    "POOL_NAME_TTL_MS should be 10 minutes"
  );
  assert.ok(
    /_poolNameCache/.test(PNL_SRC),
    "_poolNameCache Map should exist"
  );
});

test("_resetPnlCacheForTests clears _poolNameCache", () => {
  const fnBlock = PNL_SRC.slice(
    PNL_SRC.indexOf("export function _resetPnlCacheForTests"),
    PNL_SRC.indexOf("export function _resetPnlCacheForTests") + 200
  );
  assert.ok(
    fnBlock.includes("_poolNameCache.clear()"),
    "_resetPnlCacheForTests should clear _poolNameCache"
  );
});

test("computePositions resolves pool names for untracked positions", () => {
  const resolveBlock = PNL_SRC.slice(
    PNL_SRC.indexOf("Resolve pool names"),
    PNL_SRC.indexOf("const positions = flat.map")
  );
  assert.ok(
    resolveBlock.includes("lookupPoolName"),
    "computePositions should call lookupPoolName for pool name resolution"
  );
  assert.ok(
    resolveBlock.includes("poolNameByPool"),
    "computePositions should build poolNameByPool map"
  );
  const flatMapIdx = PNL_SRC.indexOf("const positions = flat.map");
  const overrideBlock = PNL_SRC.slice(
    flatMapIdx,
    PNL_SRC.indexOf("return { wallet:", flatMapIdx)
  );
  assert.ok(
    overrideBlock.includes("!tracked?.pool_name"),
    "computePositions should only override pair when tracked pool_name is missing"
  );
});

test("lookupPoolName handles fetch failure gracefully", () => {
  const fnBlock = PNL_SRC.slice(
    PNL_SRC.indexOf("async function lookupPoolName"),
    PNL_SRC.indexOf("async function getLatestSig")
  );
  assert.ok(
    fnBlock.includes("catch"),
    "lookupPoolName should have catch block for fetch errors"
  );
  assert.ok(
    fnBlock.includes("return null"),
    "lookupPoolName should return null on error"
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 index.js — state sync authority + auto-track");
// ═══════════════════════════════════════════════════════════════

test("index.js imports getTrackedPositions from state.js", () => {
  assert.ok(
    INDEX_SRC.includes("getTrackedPositions"),
    "index.js should import getTrackedPositions"
  );
});

test("index.js imports trackPosition from state.js", () => {
  assert.ok(
    INDEX_SRC.includes("trackPosition"),
    "index.js should import trackPosition"
  );
});

test("management cycle does not duplicate missing-position close authority", () => {
  const syncBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("getMyPositions owns missing-position close reconciliation"),
    INDEX_SRC.indexOf("const positionData = positions.map")
  );
  assert.equal(syncBlock.includes("recordClose"), false, "management must not close missing positions");
  assert.equal(syncBlock.includes("onChainPositionAddrs"), false, "management must not duplicate scan reconciliation");
});

test("management cycle auto-tracks untracked on-chain positions", () => {
  const syncBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("for (const p of positions)"),
    INDEX_SRC.indexOf("const positionData = positions.map")
  );
  assert.ok(
    syncBlock.includes("getTrackedPosition(p.position)"),
    "Should check getTrackedPosition for each on-chain position"
  );
  assert.ok(
    syncBlock.includes("Auto-tracking untracked on-chain position"),
    "Should log auto-tracking message"
  );
  assert.ok(
    syncBlock.includes("trackPosition"),
    "Should call trackPosition for untracked positions"
  );
});

test("auto-track passes deployed_at from age_minutes", () => {
  const syncBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("Auto-tracking untracked"),
    INDEX_SRC.indexOf("const positionData")
  );
  assert.ok(
    syncBlock.includes("autoDeployedAt"),
    "Should compute autoDeployedAt from age_minutes"
  );
  assert.ok(
    syncBlock.includes("age_minutes"),
    "Should use age_minutes for deployed_at calculation"
  );
  assert.ok(
    syncBlock.includes("deployed_at: autoDeployedAt"),
    "Should pass deployed_at to trackPosition"
  );
});

test("auto-track guards against invalid age_minutes", () => {
  const syncBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("autoDeployedAt"),
    INDEX_SRC.indexOf("trackPosition(")
  );
  assert.ok(
    syncBlock.includes("Number.isFinite"),
    "Should guard with Number.isFinite"
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 index.js — Rule 4b OOR below");
// ═══════════════════════════════════════════════════════════════

test("Rule 4 reason changed to 'OOR above'", () => {
  const rule4Block = INDEX_SRC.slice(
    INDEX_SRC.indexOf("rule: 4"),
    INDEX_SRC.indexOf("rule: 5")
  );
  assert.ok(
    rule4Block.includes("OOR above"),
    "Rule 4 reason should be 'OOR above' (not just 'OOR')"
  );
});

test("Rule 4b exists for OOR below (token dump)", () => {
  assert.ok(
    INDEX_SRC.includes("OOR below"),
    "Should have Rule 4b with reason 'OOR below'"
  );
});

test("Rule 4b checks active_bin < lower_bin", () => {
  const rule4bBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("OOR above"),
    INDEX_SRC.indexOf("OOR below")
  );
  assert.ok(
    rule4bBlock.includes("active_bin") && rule4bBlock.includes("lower_bin"),
    "Rule 4b should compare active_bin with lower_bin"
  );
  assert.ok(
    rule4bBlock.includes("<"),
    "Rule 4b should use < comparison (active_bin < lower_bin)"
  );
});

test("Rule 4b checks outOfRangeWaitMinutes", () => {
  const rule4bBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("OOR above"),
    INDEX_SRC.indexOf("OOR below")
  );
  assert.ok(
    rule4bBlock.includes("outOfRangeWaitMinutes"),
    "Rule 4b should check outOfRangeWaitMinutes"
  );
});

test("Rule 4b cooldown bypass still works for rule 4", () => {
  const bypassBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("bypassCooldown"),
    INDEX_SRC.indexOf("bypassCooldown") + 200
  );
  assert.ok(
    bypassBlock.includes("rule === 1") && bypassBlock.includes("rule === 3"),
    "Cooldown bypass should still cover Rule 1 (SL) and Rule 3 (pumped)"
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 state.js — trackPosition deployed_at parameter");
// ═══════════════════════════════════════════════════════════════

test("trackPosition accepts deployed_at parameter", () => {
  const sigStart = STATE_SRC.indexOf("export function trackPosition(");
  const sigEnd = STATE_SRC.indexOf("}) {", sigStart);
  const sigBlock = STATE_SRC.slice(sigStart, sigEnd);
  assert.ok(
    sigBlock.includes("deployed_at"),
    "trackPosition signature should include deployed_at parameter"
  );
  assert.ok(
    /deployed_at\s*=\s*null/.test(sigBlock),
    "deployed_at should default to null"
  );
});

test("trackPosition uses deployed_at when provided", () => {
  const newBlock = STATE_SRC.slice(
    STATE_SRC.indexOf("state.positions[position] = {"),
    STATE_SRC.indexOf("out_of_range_since: null,")
  );
  assert.ok(
    newBlock.includes("deployed_at: deployed_at ||"),
    "New position should use 'deployed_at: deployed_at || new Date().toISOString()'"
  );
});

test("trackPosition falls back to now when deployed_at is null", () => {
  const newBlock = STATE_SRC.slice(
    STATE_SRC.indexOf("state.positions[position] = {"),
    STATE_SRC.indexOf("out_of_range_since: null,")
  );
  assert.ok(
    newBlock.includes("new Date().toISOString()"),
    "Should fall back to new Date().toISOString() when deployed_at is null"
  );
});

test("merge path (rebalance) still uses now for deployed_at", () => {
  const mergeBlock = STATE_SRC.slice(
    STATE_SRC.indexOf("already tracked and open"),
    STATE_SRC.indexOf("pushEvent")
  );
  assert.ok(
    mergeBlock.includes("existing.deployed_at = new Date().toISOString()"),
    "Merge path (rebalance) should reset deployed_at to now (redeploy)"
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n📦 .env — LLM provider config");
// ═══════════════════════════════════════════════════════════════

test("LLM_MODEL is not ag/gemini (location blocked)", () => {
  const envFile = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  const modelMatch = envFile.match(/^LLM_MODEL=(.+)$/m);
  assert.ok(modelMatch, "LLM_MODEL should be set in .env");
  assert.ok(
    !modelMatch[1].includes("ag/gemini"),
    "LLM_MODEL should not be ag/gemini-* (location blocked)"
  );
});

test("LLM_FALLBACK_MODEL is set", () => {
  const envFile = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  assert.ok(
    /LLM_FALLBACK_MODEL=/.test(envFile),
    "LLM_FALLBACK_MODEL should be set in .env"
  );
});

// ═══════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log(failed === 0 ? "✅ All tests passed" : "❌ Some tests failed");
process.exit(failed === 0 ? 0 : 1);
