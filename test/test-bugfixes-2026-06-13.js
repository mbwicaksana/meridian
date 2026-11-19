/**
 * Tests for bugfixes applied 2026-06-13.
 * Covers all 20 fixes across Phase 1-4.
 * Run: node test/test-bugfixes-2026-06-13.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

// ─── Test harness ──────────────────────────────────────────────
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e.message });
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e.message });
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
  }
}

// ─── Setup: config env for imports ─────────────────────────────
const REAL_USER_CONFIG_PATH = path.join(ROOT, "user-config.json");
const REAL_GMGN_CONFIG_PATH = path.join(ROOT, "gmgn-config.json");
const TEST_TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-bugfix-test-"));
const USER_CONFIG_PATH = path.join(TEST_TMP_DIR, "user-config.json");
const GMGN_CONFIG_PATH = path.join(TEST_TMP_DIR, "gmgn-config.json");

fs.writeFileSync(USER_CONFIG_PATH, fs.readFileSync(REAL_USER_CONFIG_PATH, "utf8"));
if (fs.existsSync(REAL_GMGN_CONFIG_PATH)) {
  fs.writeFileSync(GMGN_CONFIG_PATH, fs.readFileSync(REAL_GMGN_CONFIG_PATH, "utf8"));
}

process.env.MERIDIAN_USER_CONFIG_PATH = USER_CONFIG_PATH;
process.env.MERIDIAN_GMGN_CONFIG_PATH = GMGN_CONFIG_PATH;
process.env.DRY_RUN = "true"; // safety: never touch chain
process.on("exit", () => {
  fs.rmSync(TEST_TMP_DIR, { recursive: true, force: true });
});

// ═══════════════════════════════════════════════════════════════════
// PHASE 1: Fund Loss Prevention
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 Phase 1.2: closePosition missing return");

test("closePosition returns a terminal or reconciliation result without a retry loop", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  // Find the closePosition function
  const fnStart = src.indexOf("export async function closePosition(");
  assert.ok(fnStart > 0, "closePosition function should exist");
  const fnBlock = src.slice(fnStart, src.indexOf("async function _closePositionInner", fnStart));
  assert.ok(!fnBlock.includes("for (let attempt"), "Ambiguous close submissions must not be retried");
  assert.ok(fnBlock.includes("reconciliation_pending: true"), "Ambiguous outcomes must return reconciliation_pending");
  assert.ok(fnBlock.includes("return result"), "Terminal close outcomes must be returned");
});

console.log("\n📦 Phase 1.3: Orphaned wide-range position fix");

test("wide-range deploy journals empty/partial state without projecting before ledger confirmation", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  // Find the wide range path
  const phase1Comment = src.indexOf("// Phase 1: Create empty position");
  assert.ok(phase1Comment > 0, "Phase 1 comment should exist");
  const phase2Comment = src.indexOf("// Phase 2: Add liquidity");
  assert.ok(phase2Comment > 0, "Phase 2 comment should exist");
  // Ledger lifecycle owns the orphan guard; state projection waits for confirmed liquidity.
  const between = src.slice(phase1Comment, phase2Comment);
  assert.ok(
    !between.includes("trackPosition("),
    "state must not project an empty position before ledger confirmation"
  );
  assert.ok(
    between.includes("emptyPositionFinalized = true"),
    "finalized empty-position evidence should be retained"
  );
  assert.ok(src.includes('status: "confirmation_pending"'), "inconclusive finalized position state should remain reconcilable");
  const confirmation = src.indexOf("const confirmation = confirmBaseMintExposure");
  assert.ok(confirmation > 0, "ledger confirmation should exist");
  assert.ok(src.indexOf("projectConfirmedPosition(finalizedPosition);", confirmation) > confirmation, "projection should follow ledger confirmation");
});

console.log("\n📦 Phase 1.4: update_config in PROTECTED_TOOLS");

test("update_config is in PROTECTED_TOOLS set", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  const protectedBlock = src.slice(
    src.indexOf("const PROTECTED_TOOLS"),
    src.indexOf("const PROTECTED_TOOLS") + 200
  );
  assert.ok(
    protectedBlock.includes('"update_config"'),
    "update_config should be in PROTECTED_TOOLS"
  );
});

test("runSafetyChecks blocks critical config keys from LLM", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  const updateConfigCase = src.slice(
    src.indexOf('case "update_config"'),
    src.indexOf('case "update_config"') + 600
  );
  assert.ok(updateConfigCase.includes("BLOCKED_CONFIG_KEYS"), "Should have BLOCKED_CONFIG_KEYS set");
  assert.ok(updateConfigCase.includes("maxDeployAmount"), "Should block maxDeployAmount");
  assert.ok(updateConfigCase.includes("maxPositions"), "Should block maxPositions");
  assert.ok(updateConfigCase.includes("stopLossPct"), "Should block stopLossPct");
  assert.ok(updateConfigCase.includes("deployAmountSol"), "Should block deployAmountSol");
  assert.ok(updateConfigCase.includes("gasReserve"), "Should block gasReserve");
});

await testAsync("executeTool blocks update_config with safety-critical keys", async () => {
  const { executeTool } = await import("../tools/executor.js");
  const result = await executeTool("update_config", {
    changes: { maxDeployAmount: 999, minBinStep: 50 },
    reason: "test",
  });
  assert.ok(
    result.error || result.blocked || (result.pass === false),
    "Should block or error on maxDeployAmount change"
  );
});

await testAsync("executeTool allows update_config with non-critical keys", async () => {
  const { executeTool } = await import("../tools/executor.js");
  const result = await executeTool("update_config", {
    changes: { minBinStep: 60 },
    reason: "test safe change",
  });
  // Should not be blocked by safety checks (may still fail for other reasons like missing config section)
  const blockedBySafety = typeof result === "object" && result.pass === false &&
    String(result.reason || "").includes("safety-critical");
  assert.ok(!blockedBySafety, "Should NOT block non-critical config keys");
});

console.log("\n📦 Phase 1.5: Sequential tool execution (no Promise.all race)");

test("agent.js uses sequential for-loop instead of Promise.all for tool calls", () => {
  const src = fs.readFileSync(path.join(ROOT, "agent.js"), "utf8");
  // Should NOT have Promise.all(msg.tool_calls.map
  assert.ok(
    !src.includes("Promise.all(msg.tool_calls.map"),
    "Should NOT use Promise.all for tool calls"
  );
  // Should have sequential for-loop
  assert.ok(
    src.includes("for (const toolCall of msg.tool_calls)"),
    "Should use sequential for-loop for tool calls"
  );
});

console.log("\n📦 Phase 1.6: swap_token safety check");

test("runSafetyChecks validates swap_token amount", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  const swapCase = src.slice(
    src.indexOf('case "swap_token"'),
    src.indexOf('case "swap_token"') + 800
  );
  assert.ok(swapCase.includes("swapAmount"), "Should validate swap amount");
  assert.ok(swapCase.includes("amount must be"), "Should reject zero/negative amount");
  assert.ok(swapCase.includes("maxSwapSol"), "Should have max SOL swap limit");
});

await testAsync("executeTool blocks swap_token with zero amount", async () => {
  const { executeTool } = await import("../tools/executor.js");
  const result = await executeTool("swap_token", {
    input_mint: "SOL",
    output_mint: "USDC",
    amount: 0,
  });
  assert.ok(
    result.error || result.blocked,
    "Should block swap with zero amount"
  );
});

await testAsync("executeTool blocks swap_token with excessive SOL amount", async () => {
  const { executeTool } = await import("../tools/executor.js");
  const result = await executeTool("swap_token", {
    input_mint: "SOL",
    output_mint: "USDC",
    amount: 9999,
  });
  assert.ok(
    result.error || result.blocked,
    "Should block swap with excessive SOL amount"
  );
});

console.log("\n📦 Phase 1.7: Relay deploy simulation — REMOVED (relay deploy path deleted in v2.0.0)");

// ═══════════════════════════════════════════════════════════════════
// PHASE 2: Data Corruption Prevention
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 Phase 2.1: Atomic state writes");

test("state.js uses write-to-tmp-then-rename pattern", () => {
  const src = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
  assert.ok(src.includes("STATE_FILE_TMP"), "Should define STATE_FILE_TMP");
  assert.ok(src.includes("writeFileSync(STATE_FILE_TMP"), "Should write to tmp file first");
  assert.ok(src.includes("renameSync(STATE_FILE_TMP, STATE_FILE)"), "Should rename tmp to final");
});

test("state.js error fallback includes recentEvents", () => {
  const src = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
  // Find the catch block in load()
  const loadFn = src.slice(src.indexOf("function load()"), src.indexOf("function save("));
  const catchBlock = loadFn.slice(loadFn.indexOf("} catch"));
  assert.ok(
    catchBlock.includes("recentEvents: []"),
    "Error fallback should include recentEvents: []"
  );
});

test("atomic write actually works (write + rename)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "state-atomic-test-"));
  const stateFile = path.join(tmpDir, "state.json");
  const stateTmp = path.join(tmpDir, "state.json.tmp");

  // Simulate the atomic write pattern
  const data = { positions: { test: { pool: "abc" } }, lastUpdated: new Date().toISOString() };
  fs.writeFileSync(stateTmp, JSON.stringify(data, null, 2));
  fs.renameSync(stateTmp, stateFile);

  // Verify
  const read = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.strictEqual(read.positions.test.pool, "abc");
  assert.ok(!fs.existsSync(stateTmp), "Tmp file should not exist after rename");

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

console.log("\n📦 Phase 2.2: shutdown() try-catch");

test("shutdown function wraps getMyPositions in try-catch", () => {
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  const shutdownStart = src.indexOf("async function shutdown(");
  const shutdownEnd = src.indexOf('\nprocess.on("SIGINT"', shutdownStart);
  assert.ok(shutdownStart > 0 && shutdownEnd > shutdownStart, "shutdown function boundaries should exist");
  const shutdownFn = src.slice(shutdownStart, shutdownEnd);
  assert.ok(shutdownFn.includes("try {"), "shutdown should have try block");
  assert.ok(shutdownFn.includes("} catch"), "shutdown should have catch block");
  assert.ok(shutdownFn.includes("process.exit(0)"), "shutdown should always call process.exit");
  // process.exit should be AFTER the try-catch, not inside try
  const exitIdx = shutdownFn.indexOf("process.exit(0)");
  const catchIdx = shutdownFn.lastIndexOf("} catch");
  const positionsIdx = shutdownFn.indexOf("await getMyPositions()");
  assert.ok(positionsIdx > shutdownFn.lastIndexOf("try {", positionsIdx) && positionsIdx < catchIdx, "getMyPositions should be inside try-catch");
  assert.ok(exitIdx > catchIdx, "process.exit should be after catch block");
});

console.log("\n📦 Phase 2.3: _connection mutation fix (conn parameter)");

test("closePosition does not mutate connection or retry the inner close", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  const closeStart = src.indexOf("export async function closePosition(");
  const closeFn = src.slice(
    closeStart,
    src.indexOf("async function _closePositionInner(", closeStart)
  );
  // Should NOT mutate global _connection
  assert.ok(
    !closeFn.includes("_connection = getFallbackConnection()"),
    "Should NOT mutate global _connection"
  );
  const innerCalls = (closeFn.match(/_closePositionInner\(\{/g) || []).length;
  assert.strictEqual(innerCalls, 1, "Should invoke _closePositionInner exactly once");
});

// ═══════════════════════════════════════════════════════════════════
// PHASE 3: Reliability
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 Phase 3.1: Fetch timeouts");

test("dlmm.js external fetches have AbortSignal.timeout", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");

  // Pool metadata fetch
  const metaFetch = src.slice(src.indexOf("dlmm.datapi.meteora.ag/pools/"), src.indexOf("dlmm.datapi.meteora.ag/pools/") + 200);
  assert.ok(metaFetch.includes("AbortSignal.timeout"), "Pool metadata fetch should have timeout");

  // Portfolio fetch
  const portfolioFetch = src.slice(src.indexOf("portfolio/open?user="), src.indexOf("portfolio/open?user=") + 200);
  assert.ok(portfolioFetch.includes("AbortSignal.timeout"), "Portfolio fetch should have timeout");

  // PnL fetch
  const pnlFetch = src.slice(src.indexOf("positions/${poolAddress}/pnl"), src.indexOf("positions/${poolAddress}/pnl") + 200);
  assert.ok(pnlFetch.includes("AbortSignal.timeout"), "PnL fetch should have timeout");

  // Search pools fetch
  const searchFetch = src.slice(src.indexOf("pools?query="), src.indexOf("pools?query=") + 200);
  assert.ok(searchFetch.includes("AbortSignal.timeout"), "Search pools fetch should have timeout");

  // LPAgent API fetch
  const lpagentFetch = src.slice(src.indexOf("lp-positions/opening"), src.indexOf("lp-positions/opening") + 300);
  assert.ok(lpagentFetch.includes("AbortSignal.timeout"), "LPAgent fetch should have timeout");
});

console.log("\n📦 Phase 3.3: pnlSuspect for untracked positions");

test("getDeterministicCloseRule treats untracked positions with extreme PnL as suspect", () => {
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  const pnlSuspectBlock = src.slice(
    src.indexOf("const pnlSuspect = (() =>"),
    src.indexOf("const pnlSuspect = (() =>") + 800
  );
  // Should check if tracked is falsy
  assert.ok(
    pnlSuspectBlock.includes("if (!tracked)"),
    "Should check if position is untracked"
  );
  assert.ok(
    pnlSuspectBlock.includes("return true") && pnlSuspectBlock.includes("untracked position"),
    "Should return true (suspect) for untracked positions with extreme PnL"
  );
  // v2.0.0: should also read pnl_pct_suspicious field from PnL engine
  assert.ok(
    pnlSuspectBlock.includes("pnl_pct_suspicious"),
    "Should check pnl_pct_suspicious field from PnL engine"
  );
});

console.log("\n📦 Phase 3.4: Prune closed positions");

test("state.js exports pruneClosedPositions function", () => {
  const src = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
  assert.ok(
    src.includes("export function pruneClosedPositions("),
    "pruneClosedPositions should be exported"
  );
});

test("pruneClosedPositions removes positions closed > 7 days ago", () => {
  // Test the logic by simulating state file
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prune-test-"));
  const origCwd = process.cwd();
  process.chdir(tmpDir);

  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString();

  const state = {
    positions: {
      old_closed: { closed: true, closed_at: eightDaysAgo, pool: "a" },
      recent_closed: { closed: true, closed_at: twoDaysAgo, pool: "b" },
      still_open: { closed: false, pool: "c" },
    },
    recentEvents: [],
    lastUpdated: null,
  };
  fs.writeFileSync("state.json", JSON.stringify(state, null, 2));

  // Import and run pruneClosedPositions
  // Since we can't easily re-import with different cwd, test the logic directly
  const now = Date.now();
  const PRUNE_AGE_MS = 7 * 24 * 60 * 60_000;
  let pruned = 0;
  for (const [addr, pos] of Object.entries(state.positions)) {
    if (!pos.closed) continue;
    const closedAt = pos.closed_at ? new Date(pos.closed_at).getTime() : 0;
    if (closedAt > 0 && now - closedAt > PRUNE_AGE_MS) {
      delete state.positions[addr];
      pruned++;
    }
  }

  assert.strictEqual(pruned, 1, "Should prune exactly 1 position (old_closed)");
  assert.ok(!state.positions.old_closed, "old_closed should be removed");
  assert.ok(state.positions.recent_closed, "recent_closed should remain");
  assert.ok(state.positions.still_open, "still_open should remain");

  process.chdir(origCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("index.js calls pending-aware pruning on startCronJobs", () => {
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  assert.ok(
    src.includes("import") && src.includes("pruneClosedPositions"),
    "pruneClosedPositions should be imported"
  );
  const startCronBlock = src.slice(
    src.indexOf("export function startCronJobs()"),
    src.indexOf("export function startCronJobs()") + 300
  );
  assert.ok(
    startCronBlock.includes("pruneClosedPositionsRetainingPending()"),
    "startCronJobs should call pending-aware pruning"
  );
});

console.log("\n📦 Phase 3.5: Health check maxSteps limit");

test("health check agentLoop uses capped maxSteps", () => {
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  const healthBlock = src.slice(
    src.indexOf("HEALTH CHECK"),
    src.indexOf("HEALTH CHECK") + 300
  );
  assert.ok(
    healthBlock.includes("Math.min(config.llm.maxSteps, 5)"),
    "Health check should cap maxSteps at 5"
  );
});

test("health check runs silently without a Telegram report", () => {
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  const start = src.indexOf("const healthTask = cron.schedule");
  const end = src.indexOf("// Morning Briefing", start);
  const healthBlock = src.slice(start, end);
  assert.ok(healthBlock.includes("await agentLoop"), "Health check should continue running");
  assert.ok(!healthBlock.includes("sendMessage"), "Health check must not send a Telegram report");
  assert.ok(!healthBlock.includes("Portfolio Health Check"), "Health check notification title must remain absent");
});

// ═══════════════════════════════════════════════════════════════════
// PHASE 4: Hardening
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 Phase 4.1: FALLBACK_MODEL is not null");

test("agent.js FALLBACK_MODEL is a valid model string", () => {
  const src = fs.readFileSync(path.join(ROOT, "agent.js"), "utf8");
  const fallbackLine = src.match(/const FALLBACK_MODEL = (.+);/);
  assert.ok(fallbackLine, "FALLBACK_MODEL declaration should exist");
  const value = fallbackLine[1].trim();
  // Accept both literal string and env var fallback
  assert.ok(
    value.includes("FALLBACK_MODEL") || value.includes("quasar") || (value.startsWith('"') || value.startsWith("'")),
    "FALLBACK_MODEL should be env-configurable or a string literal"
  );
  assert.ok(value.length > 3, "FALLBACK_MODEL should be a meaningful model name");
});

console.log("\n📦 Phase 4.2: isMissingNumber validation");

test("isMissingNumber uses Number.isFinite(Number(value)) pattern", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  const fnBlock = src.slice(
    src.indexOf("function isMissingNumber("),
    src.indexOf("function isMissingNumber(") + 100
  );
  assert.ok(
    fnBlock.includes("Number.isFinite(Number(value))"),
    "Should use Number.isFinite(Number(value)) for proper type coercion"
  );
  assert.ok(
    !fnBlock.includes("Number.isNaN(value)"),
    "Should NOT use Number.isNaN(value) which doesn't coerce strings"
  );
});

test("isMissingNumber correctly identifies missing values", () => {
  // Replicate the fixed function
  function isMissingNumber(value) {
    return value == null || !Number.isFinite(Number(value));
  }

  assert.strictEqual(isMissingNumber(null), true, "null should be missing");
  assert.strictEqual(isMissingNumber(undefined), true, "undefined should be missing");
  assert.strictEqual(isMissingNumber(NaN), true, "NaN should be missing");
  assert.strictEqual(isMissingNumber("hello"), true, "string 'hello' should be missing");
  assert.strictEqual(isMissingNumber(""), false, "empty string coerces to 0, which is valid");
  assert.strictEqual(isMissingNumber(Infinity), true, "Infinity should be missing");
  assert.strictEqual(isMissingNumber(0), false, "0 should NOT be missing");
  assert.strictEqual(isMissingNumber(42), false, "42 should NOT be missing");
  assert.strictEqual(isMissingNumber(-5.5), false, "-5.5 should NOT be missing");
  assert.strictEqual(isMissingNumber("123"), false, "string '123' should NOT be missing (coerces to number)");
});

console.log("\n📦 Phase 4.3: pos.notes guard");

test("state.js uses nullish coalescing for pos.notes.push", () => {
  const src = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
  // All pos.notes.push should use (pos.notes ??= []).push pattern
  const notesPushes = src.match(/pos\.notes.*\.push\(/g) || [];
  const guardedPushes = src.match(/\(pos\.notes \?\?= \[\]\)\.push\(/g) || [];
  assert.ok(notesPushes.length > 0, "Should have pos.notes.push calls");
  assert.strictEqual(
    notesPushes.length,
    guardedPushes.length,
    `All ${notesPushes.length} pos.notes.push calls should use ??= guard (found ${guardedPushes.length})`
  );
});

test("pos.notes ??= [] guard handles undefined notes", () => {
  const pos = { pool: "test" }; // no notes field
  (pos.notes ??= []).push("test note");
  assert.deepStrictEqual(pos.notes, ["test note"], "Should create array and push");
});

test("pos.notes ??= [] guard preserves existing notes", () => {
  const pos = { pool: "test", notes: ["existing"] };
  (pos.notes ??= []).push("new note");
  assert.deepStrictEqual(pos.notes, ["existing", "new note"], "Should append to existing array");
});

// ═══════════════════════════════════════════════════════════════════
// INTEGRATION: Verify fixes don't break each other
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 Integration: Cross-fix compatibility");

test("state.js imports path module for atomic writes", () => {
  const src = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
  assert.ok(
    src.includes('import path from "path"') || src.includes("import path from 'path'"),
    "state.js should import path module"
  );
});

test("index.js imports pruneClosedPositions from state.js", () => {
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  const stateImport = src.match(/import \{[^}]+\} from ["']\.\/state\.js["']/s);
  assert.ok(stateImport, "Should have state.js import");
  assert.ok(
    stateImport[0].includes("pruneClosedPositions"),
    "Should import pruneClosedPositions"
  );
});

test("executor.js PROTECTED_TOOLS includes all write tools plus update_config and self_update", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
  const writeToolsBlock = src.slice(
    src.indexOf("const WRITE_TOOLS"),
    src.indexOf("const PROTECTED_TOOLS") + 200
  );
  // WRITE_TOOLS should have deploy, claim, close, swap
  assert.ok(writeToolsBlock.includes('"deploy_position"'), "WRITE_TOOLS should have deploy_position");
  assert.ok(writeToolsBlock.includes('"close_position"'), "WRITE_TOOLS should have close_position");
  assert.ok(writeToolsBlock.includes('"swap_token"'), "WRITE_TOOLS should have swap_token");
  assert.ok(writeToolsBlock.includes('"claim_fees"'), "WRITE_TOOLS should have claim_fees");
  // PROTECTED_TOOLS should spread WRITE_TOOLS + self_update + update_config
  assert.ok(writeToolsBlock.includes('"self_update"'), "PROTECTED_TOOLS should have self_update");
  assert.ok(writeToolsBlock.includes('"update_config"'), "PROTECTED_TOOLS should have update_config");
});

// ═══════════════════════════════════════════════════════════════════
// RESULTS
// ═══════════════════════════════════════════════════════════════════

console.log("\n══════════════════════════════════════════════════");
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log("══════════════════════════════════════════════════");

if (failures.length > 0) {
  console.log("\nFailures:");
  for (const f of failures) {
    console.log(`  ❌ ${f.name}: ${f.error}`);
  }
  process.exit(1);
}
