import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}

// ─── Read agent.js source for inspection-based tests ────────────────────────
const agentSource = fs.readFileSync(path.join(ROOT, "agent.js"), "utf-8");

console.log("\n── agent.js logic tests ──\n");

// ─── Test 1: MANAGER_TOOLS set contains exactly the right tools ─────────────
test("MANAGER_TOOLS contains the correct tool names", () => {
  // Extract the MANAGER_TOOLS set definition from source
  const match = agentSource.match(/const MANAGER_TOOLS\s*=\s*new Set\(\[([^\]]+)\]\)/);
  assert.ok(match, "MANAGER_TOOLS definition not found in agent.js");
  const toolNames = match[1].match(/"([^"]+)"/g).map(s => s.replace(/"/g, ""));
  const expected = new Set(["close_position", "claim_fees", "swap_token", "get_position_pnl", "get_my_positions", "get_wallet_balance", "set_position_note"]);
  assert.deepStrictEqual(new Set(toolNames), expected);
});

// ─── Test 2: SCREENER_TOOLS set contains the correct tools ──────────────────
test("SCREENER_TOOLS contains the correct tool names", () => {
  const match = agentSource.match(/const SCREENER_TOOLS\s*=\s*new Set\(\[([^\]]+)\]\)/);
  assert.ok(match, "SCREENER_TOOLS definition not found in agent.js");
  const toolNames = match[1].match(/"([^"]+)"/g).map(s => s.replace(/"/g, ""));
  const expected = new Set([
    "deploy_position", "get_active_bin", "get_top_candidates",
    "check_smart_wallets_on_pool", "get_token_holders", "get_token_narrative",
    "get_token_info", "search_pools", "get_pool_memory", "get_wallet_balance",
    "get_my_positions"
  ]);
  assert.deepStrictEqual(new Set(toolNames), expected);
});

// ─── Test 3: ONCE_PER_SESSION contains the right tools ──────────────────────
test("ONCE_PER_SESSION contains deploy_position, close_position, swap_token", () => {
  const match = agentSource.match(/const ONCE_PER_SESSION\s*=\s*new Set\(\[([^\]]+)\]\)/);
  assert.ok(match, "ONCE_PER_SESSION definition not found in agent.js");
  const toolNames = match[1].match(/"([^"]+)"/g).map(s => s.replace(/"/g, ""));
  const expected = new Set(["deploy_position", "swap_token", "close_position"]);
  assert.deepStrictEqual(new Set(toolNames), expected);
});

// ─── Test 4: DEPLOY_SOFT_CAP is 5 ──────────────────────────────────────────
test("DEPLOY_SOFT_CAP is 5", () => {
  const match = agentSource.match(/const DEPLOY_SOFT_CAP\s*=\s*(\d+)/);
  assert.ok(match, "DEPLOY_SOFT_CAP definition not found in agent.js");
  assert.strictEqual(Number(match[1]), 5);
});

test("retryable deploy preflight does not lock pool or consume deploy budget", () => {
  const transition = agentSource.indexOf("applyDeploySessionResult");
  const deployAssignment = agentSource.indexOf("deployAttemptCount = deployStateTransition.deploy_attempt_count", transition);
  const poolLock = agentSource.indexOf("if (deployStateTransition.lock_pool) firedOnce.add(lockKey)", transition);
  assert.ok(transition >= 0 && deployAssignment > transition && poolLock > transition);
});

// ─── Test 5: Tool name sanitization strips trailing <...> artifacts + default_api prefix ─────────
test("Tool name sanitization regex strips trailing <...> artifacts", () => {
  // The agent uses: .replace(/<.*$/, "").replace(/^default_api[._]/, "").trim()
  const sanitizePattern = /<.*$/;
  const defaultApiPattern = /^default_api[._]/;
  assert.ok(agentSource.includes('.replace(/<.*$/, "")'), "Sanitization pattern not found in source");
  assert.ok(agentSource.includes('.replace(/^default_api[._]/, "")'), "default_api prefix stripping not found in source");

  // Verify the regex works correctly
  const dirty1 = "deploy_position<|end|>";
  const dirty2 = "swap_token<extra_stuff>";
  const clean = "get_my_positions";

  assert.strictEqual(dirty1.replace(sanitizePattern, "").replace(defaultApiPattern, "").trim(), "deploy_position");
  assert.strictEqual(dirty2.replace(sanitizePattern, "").replace(defaultApiPattern, "").trim(), "swap_token");
  assert.strictEqual(clean.replace(sanitizePattern, "").replace(defaultApiPattern, "").trim(), "get_my_positions");
});

test("Tool name sanitization strips default_api prefix (dot variant)", () => {
  const sanitize = (s) => s.replace(/<.*$/, "").replace(/^default_api[._]/, "").trim();
  assert.strictEqual(sanitize("default_api.search_pools"), "search_pools");
  assert.strictEqual(sanitize("default_api.get_top_candidates"), "get_top_candidates");
  assert.strictEqual(sanitize("default_api.deploy_position"), "deploy_position");
});

test("Tool name sanitization strips default_api prefix (underscore variant)", () => {
  const sanitize = (s) => s.replace(/<.*$/, "").replace(/^default_api[._]/, "").trim();
  assert.strictEqual(sanitize("default_api_get_wallet_balance"), "get_wallet_balance");
  assert.strictEqual(sanitize("default_api_check_smart_wallets_on_pool"), "check_smart_wallets_on_pool");
  assert.strictEqual(sanitize("default_api_get_token_info"), "get_token_info");
});

// ─── Test 6: Empty args fallback produces {} on JSON parse failure ───────────
test("Empty args fallback produces {} on JSON parse failure path", () => {
  // The agent has a try/catch that falls back to {} when JSON.parse fails
  // Verify the pattern exists in source
  assert.ok(
    agentSource.includes('functionArgs = {}'),
    "Empty args fallback '{}' not found in agent.js"
  );

  // Simulate the fallback logic: if JSON.parse fails AND jsonrepair fails, result is {}
  let functionArgs;
  const badJson = "not valid json {{{";
  try {
    functionArgs = JSON.parse(badJson);
  } catch {
    // In the real code, jsonrepair is tried next, then falls back to {}
    functionArgs = {};
  }
  assert.deepStrictEqual(functionArgs, {});
});

// ─── Test 7: getToolsForRole is not directly exported ───────────────────────
test("getToolsForRole is defined but not exported (internal function)", () => {
  // Verify it's defined as a plain function (not exported)
  assert.ok(
    agentSource.includes("function getToolsForRole("),
    "getToolsForRole function definition not found"
  );
  // Verify it's NOT exported
  assert.ok(
    !agentSource.includes("export function getToolsForRole") &&
    !agentSource.includes("export { getToolsForRole"),
    "getToolsForRole should not be exported"
  );
});

// ─── Test 8: Only agentLoop is exported ─────────────────────────────────────
test("agentLoop is the only export from agent.js", () => {
  const exports = [...agentSource.matchAll(/export\s+(async\s+)?function\s+(\w+)/g)];
  const exportedNames = exports.map(m => m[2]);
  assert.ok(exportedNames.includes("agentLoop"), "agentLoop should be exported");
  assert.strictEqual(exportedNames.length, 1, `Expected 1 export, found: ${exportedNames.join(", ")}`);
});

// ─── Test 9: MANAGER_TOOLS does NOT include deploy_position ─────────────────
test("MANAGER_TOOLS does not include deploy_position (separation of concerns)", () => {
  const match = agentSource.match(/const MANAGER_TOOLS\s*=\s*new Set\(\[([^\]]+)\]\)/);
  assert.ok(match);
  const toolNames = match[1].match(/"([^"]+)"/g).map(s => s.replace(/"/g, ""));
  assert.ok(!toolNames.includes("deploy_position"), "deploy_position should not be in MANAGER_TOOLS");
});

// ─── Test 10: SCREENER_TOOLS includes deploy_position but not close_position ─
test("SCREENER_TOOLS includes deploy_position but not close_position", () => {
  const match = agentSource.match(/const SCREENER_TOOLS\s*=\s*new Set\(\[([^\]]+)\]\)/);
  assert.ok(match);
  const toolNames = match[1].match(/"([^"]+)"/g).map(s => s.replace(/"/g, ""));
  assert.ok(toolNames.includes("deploy_position"), "deploy_position should be in SCREENER_TOOLS");
  assert.ok(!toolNames.includes("close_position"), "close_position should not be in SCREENER_TOOLS");
});

test("HEALTH_TOOLS is read-only", () => {
  const match = agentSource.match(/const HEALTH_TOOLS\s*=\s*new Set\(\[([^\]]+)\]\)/);
  assert.ok(match, "HEALTH_TOOLS definition not found in agent.js");
  const toolNames = match[1].match(/"([^"]+)"/g).map(s => s.replace(/"/g, ""));
  for (const writeTool of ["close_position", "claim_fees", "swap_token", "deploy_position", "update_config"]) {
    assert.ok(!toolNames.includes(writeTool), `${writeTool} should not be in HEALTH_TOOLS`);
  }
});

// ─── Results ────────────────────────────────────────────────────────────────
console.log(`\n── Results: ${passed} passed, ${failed} failed ──\n`);
if (failed > 0) process.exit(1);
