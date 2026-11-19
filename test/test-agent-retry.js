/**
 * Source-level inspection tests for agent.js fixes.
 * Verifies:
 *   - MAX_429_RETRIES constant & cap check (prevents infinite 429 retry loop)
 *   - retry429Count counter and increment in 429 path
 *   - executeTool wrapped in try/catch so a thrown tool does NOT kill the agent loop
 * Run: node test/test-agent-retry.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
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

// ─── Read agent.js source for inspection-based tests ────────────────────────
const agentSource = fs.readFileSync(path.join(ROOT, "agent.js"), "utf-8");

console.log("\n── agent.js retry & tool-error tests ──\n");

// ─── Test 1: MAX_429_RETRIES constant exists ─────────────────────────────────
test("agent.js has MAX_429_RETRIES constant", () => {
  assert.ok(
    agentSource.includes("MAX_429_RETRIES"),
    "agent.js should define MAX_429_RETRIES"
  );
});

// ─── Test 2: MAX_429_RETRIES is set to 5 ────────────────────────────────────
test("agent.js MAX_429_RETRIES is 5", () => {
  const idx = agentSource.indexOf("MAX_429_RETRIES");
  assert.ok(idx >= 0, "MAX_429_RETRIES not found");
  const window = agentSource.slice(idx, idx + 80);
  assert.ok(
    /=\s*5\b/.test(window),
    `MAX_429_RETRIES should be assigned 5 near its declaration; saw: ${window}`
  );
});

// ─── Test 3: retry429Count counter exists ───────────────────────────────────
test("agent.js has retry429Count counter", () => {
  assert.ok(
    agentSource.includes("retry429Count"),
    "agent.js should declare retry429Count"
  );
});

// ─── Test 4: 429 path increments retry429Count ──────────────────────────────
test("agent.js 429 path increments retry429Count", () => {
  assert.ok(
    agentSource.includes("retry429Count++"),
    "agent.js should increment retry429Count (retry429Count++) in the 429 path"
  );
});

// ─── Test 5: 429 path checks cap before retry ───────────────────────────────
test("agent.js 429 path checks cap before retry", () => {
  assert.ok(
    agentSource.includes("retry429Count > MAX_429_RETRIES"),
    "agent.js should check 'retry429Count > MAX_429_RETRIES' before retrying"
  );
});

// ─── Test 6: throws when cap exceeded ───────────────────────────────────────
test("agent.js throws when cap exceeded", () => {
  assert.ok(
    agentSource.includes("Rate limit retry cap"),
    "agent.js should throw an Error whose message contains 'Rate limit retry cap'"
  );
});

// ─── Test 7: executeTool wrapped in try/catch ───────────────────────────────
test("agent.js executeTool wrapped in try/catch", () => {
  const execIdx = agentSource.indexOf("await executeTool(");
  assert.ok(execIdx >= 0, "executeTool call not found");
  // Find the nearest 'try {' before executeTool
  const before = agentSource.slice(0, execIdx);
  const lastTry = before.lastIndexOf("try {");
  assert.ok(
    lastTry >= 0 && execIdx - lastTry < 400,
    "executeTool should be preceded by a 'try {' block"
  );
  // Find 'catch (toolErr)' after executeTool
  const after = agentSource.slice(execIdx);
  const catchIdx = after.indexOf("catch (toolErr)");
  assert.ok(
    catchIdx >= 0 && catchIdx < 500,
    "executeTool should be followed by 'catch (toolErr)' within the same block"
  );
});

// ─── Test 8: tool error returns success:false ───────────────────────────────
test("agent.js tool error returns success:false", () => {
  assert.ok(
    agentSource.includes("{ success: false, error: toolErr.message }"),
    "agent.js should assign result = { success: false, error: toolErr.message } in the toolErr catch"
  );
});

// ─── Test 9: tool error does NOT kill agent loop (no re-throw) ──────────────
test("agent.js tool error does not kill agent loop", () => {
  // Locate the catch (toolErr) block and verify it does not re-throw
  const catchIdx = agentSource.indexOf("catch (toolErr)");
  assert.ok(catchIdx >= 0, "catch (toolErr) not found");
  const block = agentSource.slice(catchIdx, catchIdx + 400);
  assert.ok(
    !block.includes("throw toolErr"),
    "catch (toolErr) must NOT re-throw — agent loop must continue"
  );
});

// ─── Summary ──────────────────────────────────────────────────
console.log(`\n── Results: ${passed} passed, ${failed} failed, ${passed + failed} total ──`);
if (failed > 0) {
  console.log("\nFailures:");
  for (const f of failures) console.log(`  - ${f.name}: ${f.error}`);
  process.exit(1);
}
console.log("✅ All agent.js tests passed");
process.exit(0);
