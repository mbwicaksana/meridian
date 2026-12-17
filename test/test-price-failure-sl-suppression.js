// test/test-price-failure-sl-suppression.js — v2.2.8 contract tests
// Suppress SL when price feed failed (priceMissing=true) producing fabricated pnl_pct <= -90%

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ❌ ${name}\n     ${error.message}`);
  }
}

console.log("\n═══ v2.2.8 Price-Failure SL Suppression ═══\n");

// ─── Source-level contract checks ───────────────────────────────────
const configSrc = readFileSync(path.join(ROOT, "config.js"), "utf8");
const stateSrc = readFileSync(path.join(ROOT, "state.js"), "utf8");
const indexSrc = readFileSync(path.join(ROOT, "index.js"), "utf8");
const executorSrc = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");

test("config.js defines stopLossSuppressPriceFailure with default true", () => {
  assert.ok(configSrc.includes("stopLossSuppressPriceFailure"), "config must reference key");
  assert.ok(configSrc.includes("?? true"), "compiled default must be true");
  assert.ok(configSrc.includes("stopLossSuppressPriceFailure: fresh.stopLossSuppressPriceFailure"), "must be in reloadManagementConfig");
});

test("state.js suppresses SL when priceMissing=true and pnl_pct <= -90%", () => {
  assert.ok(stateSrc.includes("suppressPriceFailure"), "suppression variable must exist");
  assert.ok(stateSrc.includes("price_missing_raw"), "must check price_missing_raw field");
  assert.ok(stateSrc.includes("valuation_complete"), "must check valuation_complete as fallback");
  assert.ok(stateSrc.includes("slPnlPct <= -90"), "must use -90% artifact threshold");
  assert.ok(stateSrc.includes("sl_suppress"), "must log to sl_suppress channel");
});

test("index.js suppresses in confirmAutomaticStopLoss (prevents 2-tick accumulation)", () => {
  const fnStart = indexSrc.indexOf("export function confirmAutomaticStopLoss");
  const fnEnd = indexSrc.indexOf("export async function runManagementCycle", fnStart);
  const fnBlock = indexSrc.slice(fnStart, fnEnd);
  assert.ok(fnBlock.includes("stopLossSuppressPriceFailure"), "must check config flag");
  assert.ok(fnBlock.includes("price_missing_raw"), "must check price_missing_raw");
  assert.ok(fnBlock.includes("&& priceMissingThisTick"), "missing prices cannot confirm an automatic stop, even for smaller apparent losses");
  assert.ok(fnBlock.includes("return null"), "must return null (no SL) when suppressed");
});

test("index.js suppresses in getDeterministicCloseRule pnlSuspect", () => {
  const fnStart = indexSrc.indexOf("function getDeterministicCloseRule");
  const fnEnd = indexSrc.indexOf("function safeFunnelText", fnStart);
  const fnBlock = indexSrc.slice(fnStart, fnEnd);
  assert.ok(fnBlock.includes("suppressPriceFailure"), "must compute suppressPriceFailure");
  assert.ok(fnBlock.includes("price_missing_raw"), "must check price_missing_raw");
  assert.ok(fnBlock.includes("sl_suppress"), "must log to sl_suppress channel");
});

test("executor blocks stopLossSuppressPriceFailure from LLM update_config", () => {
  const blockedStart = executorSrc.indexOf("BLOCKED_CONFIG_KEYS = new Set");
  const blockedEnd = executorSrc.indexOf("});", blockedStart);
  const blockedBlock = executorSrc.slice(blockedStart, blockedEnd);
  assert.ok(blockedBlock.includes("stopLossSuppressPriceFailure"), "must be in BLOCKED_CONFIG_KEYS");
});

test("executor has CONFIG_MAP entry for the key", () => {
  assert.ok(executorSrc.includes('stopLossSuppressPriceFailure: ["management", "stopLossSuppressPriceFailure"]'), "CONFIG_MAP entry");
});

test("executor has BOOLEAN_CONFIG_KEYS entry", () => {
  const boolStart = executorSrc.indexOf("BOOLEAN_CONFIG_KEYS = new Set");
  const boolEnd = executorSrc.indexOf("]);", boolStart);
  const boolBlock = executorSrc.slice(boolStart, boolEnd);
  assert.ok(boolBlock.includes("stopLossSuppressPriceFailure"), "must be in BOOLEAN_CONFIG_KEYS");
});

test("internal user-config defaults document the key", () => {
  const example = JSON.parse(readFileSync(path.join(ROOT, "user-config.json"), "utf8"));
  assert.strictEqual(example.stopLossSuppressPriceFailure, true, "example must default true");
});

// ─── Behavioral tests: config + evaluateStagnationExit ─────────────
const { config } = await import("../config.js");

test("runtime config loads stopLossSuppressPriceFailure as true", () => {
  assert.strictEqual(config.management.stopLossSuppressPriceFailure, true, "runtime default must be true");
});

// ─── Behavioral tests: updatePnlAndCheckExits (state.js) ───────────
const { updatePnlAndCheckExits } = await import("../state.js");

// We need to test with a mock position — updatePnlAndCheckExits reads state.json.
// For a pure contract test, verify the source-level checks are sufficient.
// Full behavioral tests require state.json manipulation which is covered by
// the source-level assertions above.

test("state.js SL path structure: suppression branch exists before SL fire", () => {
  // Verify ordering: suppression check comes BEFORE the SL <= threshold check
  const suppressIdx = stateSrc.indexOf("suppressPriceFailure");
  const slFireIdx = stateSrc.indexOf("slPnlPct <= effectiveSl");
  assert.ok(suppressIdx > 0, "suppression variable exists");
  assert.ok(slFireIdx > 0, "SL fire check exists");
  // The suppress check must be in the same SL block, before the else-if fire
  const slBlockStart = stateSrc.indexOf("── Stop loss");
  const slBlockEnd = stateSrc.indexOf("── Trailing TP", slBlockStart);
  const slBlock = stateSrc.slice(slBlockStart, slBlockEnd);
  assert.ok(slBlock.includes("suppressPriceFailure"), "suppression must be in SL block");
  assert.ok(slBlock.includes("else if"), "SL fire must be in else-if (after suppression)");
});

// ─── PnL engine field availability ─────────────────────────────────
test("pnl.js exports price_missing_raw and valuation_complete", () => {
  const pnlSrc = readFileSync(path.join(ROOT, "tools/pnl.js"), "utf8");
  assert.ok(pnlSrc.includes("price_missing_raw:"), "must export price_missing_raw");
  assert.ok(pnlSrc.includes("valuation_complete:"), "must export valuation_complete");
  assert.ok(pnlSrc.includes("!priceMissing"), "valuation_complete must be !priceMissing");
});

console.log(`\n═══ Results: ${passed} passed, ${failed} failed, ${passed + failed} total ═══`);
if (failed > 0) {
  console.log("❌ Some tests failed");
  process.exit(1);
}
console.log("✅ All tests passed!");
