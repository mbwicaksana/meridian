/**
 * Source-level inspection tests for config.js and executor.js validation fixes.
 * Run: node test/test-config-validation.js
 *
 * Tests for config.js:
 * 1.  readJsonIfExists wraps in try/catch
 * 2.  readJsonIfExists logs warning on corrupt JSON
 * 3.  dryRun uses proper boolean check
 *
 * Tests for executor.js:
 * 4.  NUMERIC_CONFIG_KEYS set exists
 * 5.  NUMERIC_CONFIG_KEYS includes maxVolatility
 * 6.  NUMERIC_CONFIG_KEYS includes minFeeActiveTvlRatio
 * 7.  NUMERIC_CONFIG_KEYS includes deployAmountSol
 * 8.  BOOLEAN_CONFIG_KEYS set exists
 * 9.  BOOLEAN_CONFIG_KEYS includes dryRun
 * 10. validates numeric keys with Number.isFinite
 * 11. rejects non-numeric values for numeric keys
 * 12. coerces boolean string values
 */

import assert from "node:assert";
import fs from "node:fs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
  }
}

const CONFIG_SRC = readFileSync(path.join(ROOT, "config.js"), "utf8");
const EXECUTOR_SRC = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");

// ═══════════════════════════════════════════════════════════════════
// TEST 1: config.js readJsonIfExists wraps in try/catch
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 config.js: readJsonIfExists try/catch");

test("config.js readJsonIfExists wraps in try/catch", () => {
  const fnStart = CONFIG_SRC.indexOf("function readJsonIfExists(");
  const fnEnd = CONFIG_SRC.indexOf("const u = readJsonIfExists");
  const fnBlock = CONFIG_SRC.slice(fnStart, fnEnd);
  assert.ok(fnStart !== -1, "readJsonIfExists function should be defined");
  assert.ok(fnBlock.includes("try"), "readJsonIfExists should contain a try block");
  assert.ok(fnBlock.includes("catch"), "readJsonIfExists should contain a catch block");
});

// ═══════════════════════════════════════════════════════════════════
// TEST 2: config.js readJsonIfExists logs warning on corrupt JSON
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 config.js: readJsonIfExists warning on corrupt JSON");

test("config.js readJsonIfExists logs warning on corrupt JSON", () => {
  const fnStart = CONFIG_SRC.indexOf("function readJsonIfExists(");
  const fnEnd = CONFIG_SRC.indexOf("const u = readJsonIfExists");
  const fnBlock = CONFIG_SRC.slice(fnStart, fnEnd);
  const catchIdx = fnBlock.indexOf("catch");
  const catchBlock = fnBlock.slice(catchIdx);
  assert.ok(
    catchBlock.includes("console.error") || catchBlock.includes("console.log"),
    "readJsonIfExists catch block should log a warning via console.error or console.log"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 3: config.js dryRun uses proper boolean check
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 config.js: dryRun proper boolean check");

test("config.js dryRun uses proper boolean check", () => {
  assert.ok(
    CONFIG_SRC.includes('u.dryRun === true || u.dryRun === "true"'),
    "config.js should check dryRun with 'u.dryRun === true || u.dryRun === \"true\"' (not String(u.dryRun))"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 4: executor.js NUMERIC_CONFIG_KEYS set exists
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: NUMERIC_CONFIG_KEYS set");

test("executor.js has NUMERIC_CONFIG_KEYS set", () => {
  assert.ok(
    EXECUTOR_SRC.includes("NUMERIC_CONFIG_KEYS"),
    "executor.js should define NUMERIC_CONFIG_KEYS"
  );
  assert.ok(
    /NUMERIC_CONFIG_KEYS\s*=\s*new Set\(/.test(EXECUTOR_SRC),
    "NUMERIC_CONFIG_KEYS should be a new Set(...)"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 5: executor.js NUMERIC_CONFIG_KEYS includes maxVolatility
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: NUMERIC_CONFIG_KEYS includes maxVolatility");

test("executor.js NUMERIC_CONFIG_KEYS includes maxVolatility", () => {
  const setStart = EXECUTOR_SRC.indexOf("NUMERIC_CONFIG_KEYS = new Set(");
  const booleanStart = EXECUTOR_SRC.indexOf("BOOLEAN_CONFIG_KEYS");
  const setBlock = EXECUTOR_SRC.slice(setStart, booleanStart);
  assert.ok(
    setBlock.includes("maxVolatility"),
    "NUMERIC_CONFIG_KEYS should include 'maxVolatility'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 6: executor.js NUMERIC_CONFIG_KEYS includes minFeeActiveTvlRatio
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: NUMERIC_CONFIG_KEYS includes minFeeActiveTvlRatio");

test("executor.js NUMERIC_CONFIG_KEYS includes minFeeActiveTvlRatio", () => {
  const setStart = EXECUTOR_SRC.indexOf("NUMERIC_CONFIG_KEYS = new Set(");
  const booleanStart = EXECUTOR_SRC.indexOf("BOOLEAN_CONFIG_KEYS");
  const setBlock = EXECUTOR_SRC.slice(setStart, booleanStart);
  assert.ok(
    setBlock.includes("minFeeActiveTvlRatio"),
    "NUMERIC_CONFIG_KEYS should include 'minFeeActiveTvlRatio'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 7: executor.js NUMERIC_CONFIG_KEYS includes deployAmountSol
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: NUMERIC_CONFIG_KEYS includes deployAmountSol");

test("executor.js NUMERIC_CONFIG_KEYS includes deployAmountSol", () => {
  const setStart = EXECUTOR_SRC.indexOf("NUMERIC_CONFIG_KEYS = new Set(");
  const booleanStart = EXECUTOR_SRC.indexOf("BOOLEAN_CONFIG_KEYS");
  const setBlock = EXECUTOR_SRC.slice(setStart, booleanStart);
  assert.ok(
    setBlock.includes("deployAmountSol"),
    "NUMERIC_CONFIG_KEYS should include 'deployAmountSol'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 8: executor.js BOOLEAN_CONFIG_KEYS set exists
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: BOOLEAN_CONFIG_KEYS set");

test("executor.js has BOOLEAN_CONFIG_KEYS set", () => {
  assert.ok(
    EXECUTOR_SRC.includes("BOOLEAN_CONFIG_KEYS"),
    "executor.js should define BOOLEAN_CONFIG_KEYS"
  );
  assert.ok(
    /BOOLEAN_CONFIG_KEYS\s*=\s*new Set\(/.test(EXECUTOR_SRC),
    "BOOLEAN_CONFIG_KEYS should be a new Set(...)"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 9: executor.js BOOLEAN_CONFIG_KEYS includes dryRun
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: BOOLEAN_CONFIG_KEYS includes dryRun");

test("executor.js BOOLEAN_CONFIG_KEYS includes dryRun", () => {
  const setStart = EXECUTOR_SRC.indexOf("BOOLEAN_CONFIG_KEYS = new Set(");
  const forLoopStart = EXECUTOR_SRC.indexOf("for (const [key, val] of Object.entries(changes))");
  const setBlock = EXECUTOR_SRC.slice(setStart, forLoopStart);
  assert.ok(
    setBlock.includes("dryRun"),
    "BOOLEAN_CONFIG_KEYS should include 'dryRun'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 10: executor.js validates numeric keys with Number.isFinite
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: numeric validation with Number.isFinite");

test("executor.js validates numeric keys with Number.isFinite", () => {
  const numericBranchIdx = EXECUTOR_SRC.indexOf("NUMERIC_CONFIG_KEYS.has(match[0])");
  const numericBranch = EXECUTOR_SRC.slice(numericBranchIdx, numericBranchIdx + 300);
  assert.ok(
    numericBranch.includes("Number.isFinite"),
    "numeric validation block should use Number.isFinite to check the value"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 11: executor.js rejects non-numeric values for numeric keys
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: rejects non-numeric values for numeric keys");

test("executor.js rejects non-numeric values for numeric keys", () => {
  const numericBranchIdx = EXECUTOR_SRC.indexOf("NUMERIC_CONFIG_KEYS.has(match[0])");
  const numericBranch = EXECUTOR_SRC.slice(numericBranchIdx, numericBranchIdx + 400);
  assert.ok(
    numericBranch.includes("requires a number"),
    "numeric validation block should log a message containing 'requires a number'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 12: executor.js coerces boolean string values
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: coerces boolean string values");

test("executor.js coerces boolean string values", () => {
  const booleanBranchIdx = EXECUTOR_SRC.indexOf("BOOLEAN_CONFIG_KEYS.has(match[0])");
  const booleanBranch = EXECUTOR_SRC.slice(booleanBranchIdx, booleanBranchIdx + 300);
  assert.ok(
    booleanBranch.includes('val === "true"'),
    "boolean block should coerce string values using 'val === \"true\"'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 13: executor.js CONFIG_MAP includes minVolatility
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: CONFIG_MAP includes minVolatility");

test("executor.js CONFIG_MAP includes minVolatility", () => {
  assert.ok(
    EXECUTOR_SRC.includes('minVolatility: ["screening", "minVolatility"]'),
    "CONFIG_MAP should include 'minVolatility: [\"screening\", \"minVolatility\"]'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 14: executor.js NUMERIC_CONFIG_KEYS includes minVolatility
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 executor.js: NUMERIC_CONFIG_KEYS includes minVolatility");

test("executor.js NUMERIC_CONFIG_KEYS includes minVolatility", () => {
  const setStart = EXECUTOR_SRC.indexOf("NUMERIC_CONFIG_KEYS = new Set(");
  const booleanStart = EXECUTOR_SRC.indexOf("BOOLEAN_CONFIG_KEYS");
  const setBlock = EXECUTOR_SRC.slice(setStart, booleanStart);
  assert.ok(
    setBlock.includes("minVolatility"),
    "NUMERIC_CONFIG_KEYS should include 'minVolatility'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 16: config.js defines minVolatility default
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 config.js: minVolatility default defined");

test("config.js defines minVolatility default", () => {
  const CONFIG_SRC = fs.readFileSync(path.join(ROOT, "config.js"), "utf8");
  assert.ok(
    CONFIG_SRC.includes("minVolatility:"),
    "config.js should define minVolatility in config.screening"
  );
  assert.ok(
    /u\.minVolatility\s*\?\?\s*null/.test(CONFIG_SRC),
    "config.js minVolatility default should be null (disabled)"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 17: config.js reloadScreeningThresholds includes minVolatility
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 config.js: reloadScreeningThresholds includes minVolatility");

test("config.js reloadScreeningThresholds includes minVolatility", () => {
  const CONFIG_SRC = fs.readFileSync(path.join(ROOT, "config.js"), "utf8");
  const reloadStart = CONFIG_SRC.indexOf("function reloadScreeningThresholds()");
  const reloadEnd = CONFIG_SRC.indexOf("} catch", reloadStart);
  const reloadBlock = CONFIG_SRC.slice(reloadStart, reloadEnd);
  assert.ok(
    reloadBlock.includes("minVolatility"),
    "reloadScreeningThresholds should reload minVolatility"
  );
});

// ═══════════════════════════════════════════════════════════════════
// TEST 18: definitions.js update_config schema includes minVolatility
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 definitions.js: update_config schema includes minVolatility");

test("definitions.js update_config schema includes minVolatility", () => {
  const DEFS_SRC = fs.readFileSync(path.join(ROOT, "tools", "definitions.js"), "utf8");
  const updateConfigStart = DEFS_SRC.indexOf('name: "update_config"');
  const updateConfigEnd = DEFS_SRC.indexOf("},", updateConfigStart + 500);
  const schemaBlock = DEFS_SRC.slice(updateConfigStart, updateConfigEnd);
  assert.ok(
    schemaBlock.includes("minVolatility"),
    "update_config schema should mention minVolatility as a valid key"
  );
  assert.ok(
    schemaBlock.includes("maxVolatility"),
    "update_config schema should mention maxVolatility as a valid key"
  );
});

console.log("\n📦 config.js: opportunity / retry / confirmTicks defaults");

test("config.js defines pnl confirmTicks default", () => {
  assert.ok(/confirmTicks:\s*Number\(u\.pnlConfirmTicks \?\? 2\)/.test(CONFIG_SRC), "config.js should define pnl confirmTicks default = 2");
});

test("config.js defines pnl poll interval default = 3s", () => {
  assert.ok(/pollIntervalSec:\s*Number\(u\.pnlPollIntervalSec \?\? 3\)/.test(CONFIG_SRC), "config.js should define pnl poll interval default = 3s");
});

test("config.js defines opportunity config defaults", () => {
  assert.ok(CONFIG_SRC.includes("opportunity: {"), "config.js should define config.opportunity");
  assert.ok(CONFIG_SRC.includes("pollIntervalSec: Number(u.opportunityPollIntervalSec ?? 45)"), "opportunity poll interval default should be 45s");
  assert.ok(CONFIG_SRC.includes("const minScore = source.opportunityMinScore ?? 65"), "opportunity minScore default should be 65");
  assert.ok(CONFIG_SRC.includes("targetVolumeActiveTvlPct: 200"), "opportunity shadow volume target should use explicit percentage points");
});

test("config.js defines auto swap retry defaults", () => {
  assert.ok(CONFIG_SRC.includes("autoSwapRetryAttempts: u.autoSwapRetryAttempts ?? 3"), "autoSwapRetryAttempts default should be 3");
  assert.ok(CONFIG_SRC.includes("autoSwapRetryDelayMs:  u.autoSwapRetryDelayMs  ?? 3000"), "autoSwapRetryDelayMs default should be 3000");
});

test("config.js defines loneCandidateMinDegen default", () => {
  assert.ok(CONFIG_SRC.includes("loneCandidateMinDegen: u.loneCandidateMinDegen ?? 65"), "loneCandidateMinDegen default should be 65");
});

test("definitions.js update_config schema includes opportunity and retry keys", () => {
  const defsSrc = fs.readFileSync(path.join(ROOT, "tools", "definitions.js"), "utf8");
  const updateConfigStart = defsSrc.indexOf('name: "update_config"');
  const updateConfigEnd = defsSrc.indexOf("},", updateConfigStart + 500);
  const schemaBlock = defsSrc.slice(updateConfigStart, updateConfigEnd);
  assert.ok(schemaBlock.includes("loneCandidateMinDegen"), "schema should mention loneCandidateMinDegen");
  assert.ok(schemaBlock.includes("pnlConfirmTicks"), "schema should mention pnlConfirmTicks");
  assert.ok(schemaBlock.includes("opportunityEnabled"), "schema should mention opportunityEnabled");
  assert.ok(schemaBlock.includes("autoSwapRetryAttempts"), "schema should mention autoSwapRetryAttempts");
});

// ═══════════════════════════════════════════════════════════════════
// TEST 19: config.js DRY_RUN uses ||= (env takes precedence)
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 config.js: DRY_RUN uses ||= (env precedence)");

test("config.js DRY_RUN uses ||= not unconditional assignment", () => {
  const CONFIG_SRC = fs.readFileSync(path.join(ROOT, "config.js"), "utf8");
  // The line should use ||= so .env DRY_RUN=true is not overridden by user-config dryRun:false
  assert.ok(
    /process\.env\.DRY_RUN\s*\|\|=\s*u\.dryRun/.test(CONFIG_SRC),
    "config.js should use ||= for DRY_RUN so env takes precedence over user-config"
  );
});

// ═══════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log("═".repeat(50));

if (failed > 0) {
  process.exit(1);
}
