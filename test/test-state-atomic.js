/**
 * Tests for state.js critical fixes (atomic writes, sync guards, merge, re-validation).
 * Structural checks and isolated behavior against the actual source functions.
 * Run: node test/test-state-atomic.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { functionSource, memory, tracked, observation, management, EPOCH } from "./test-v280-state-harness.js";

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

// ═══════════════════════════════════════════════════════════════════
// Atomic write & durability fixes
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 state.js atomic write & durability fixes");

test("state.js save() uses atomic write pattern (tmp+rename)", () => {
  const src = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
  assert.ok(src.includes("STATE_FILE_TMP"), "save() should reference STATE_FILE_TMP");
  assert.ok(src.includes("writeFileSync(STATE_FILE_TMP"), "save() should writeFileSync to tmp file");
  assert.ok(src.includes("renameSync"), "save() should renameSync tmp -> final");
});

test("state.js save() includes fsyncSync", () => {
  const src = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
  assert.ok(src.includes("fsyncSync"), "save() should call fsyncSync for durability");
});

test("state.js load() logs error on corrupt JSON", () => {
  const loadBlock = functionSource("state.js", "load");
  const catchIdx = loadBlock.indexOf("catch");
  assert.ok(catchIdx > 0, "load() should have a catch block");
  const catchBlock = loadBlock.slice(catchIdx);
  assert.ok(
    catchBlock.includes("state_error"),
    "load() catch block should log 'state_error'"
  );
});

test("state.js save() logs error on write failure", () => {
  const saveBlock = functionSource("state.js", "save");
  const catchIdx = saveBlock.indexOf("catch");
  assert.ok(catchIdx > 0, "save() should have a catch block");
  const catchBlock = saveBlock.slice(catchIdx);
  assert.ok(
    catchBlock.includes("state_error"),
    "save() catch block should log 'state_error'"
  );
});

// ═══════════════════════════════════════════════════════════════════
// syncOpenPositions guards
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 syncOpenPositions guards");

test("syncOpenPositions accepts completeness, wallet, accounting and exact verifiers", () => {
  const signature = functionSource("state.js", "syncOpenPositions").split("\n")[0];
  for (const option of ["isComplete", "walletAddress", "prepareCloseAccounting", "verifyMissing", "verifyPresent"]) {
    assert.ok(signature.includes(option), `missing option ${option}`);
  }
});

test("syncOpenPositions skips when isComplete is false", () => {
  const fnBlock = functionSource("state.js", "syncOpenPositions");
  assert.ok(fnBlock.includes("isComplete"), "syncOpenPositions should check isComplete");
  assert.ok(
    fnBlock.includes("skipped"),
    "syncOpenPositions should log 'skipped' when isComplete is false"
  );
});

test("syncOpenPositions guards missing deployed_at", () => {
  const fnBlock = functionSource("state.js", "syncOpenPositions");
  assert.ok(
    fnBlock.includes("!deployedAt ||"),
    "syncOpenPositions grace check should guard missing deployed_at with '!deployedAt ||'"
  );
});

test("syncOpenPositions guards null active_addresses", () => {
  const fnBlock = functionSource("state.js", "syncOpenPositions");
  assert.ok(
    fnBlock.includes("active_addresses ?? []"),
    "syncOpenPositions should guard null active_addresses with 'active_addresses ?? []'"
  );
});

test("syncOpenPositions does not clear pending close intent or trigger", () => {
  const fnBlock = functionSource("state.js", "syncOpenPositions");
  assert.ok(fnBlock.includes("state_sync_verified_absence"));
  assert.doesNotMatch(fnBlock, /\.(pending_close_trigger|close_intent_active)\s*=/);
});

// ═══════════════════════════════════════════════════════════════════
// updatePnlAndCheckExits re-validation
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 updatePnlAndCheckExits re-validation");

for (const [pnl, expected] of [[1.9, null], [1, "TRAILING_TP"]]) {
  test(`confirmed trailing recheck ${expected ? "emits unrecovered exit" : "skips recovered PnL"}`, () => {
    const h = memory(tracked({ confirmed_trailing_exit_until: new Date(EPOCH + 30_000).toISOString(),
      confirmed_trailing_exit_reason: "confirmed trailing" }));
    const result = h.context.updatePnlAndCheckExits("p", observation("recheck", pnl), management());
    assert.strictEqual(result?.action ?? null, expected);
    assert.strictEqual(h.snapshot().positions.p.confirmed_trailing_exit_reason, null);
  });
}

// ═══════════════════════════════════════════════════════════════════
// trackPosition merge behavior
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 trackPosition merge behavior");

test("trackPosition merges existing open position instead of overwrite", () => {
  const fnBlock = functionSource("state.js", "trackPosition");
  assert.ok(
    fnBlock.includes("already tracked") ||
    fnBlock.includes("merging") ||
    fnBlock.includes("Re-tracked open position"),
    "trackPosition should merge existing open position (look for 'already tracked', 'merging', or 'Re-tracked open position')"
  );
});

test("trackPosition preserves rebalance_count", () => {
  const src = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
  const fnStart = src.indexOf("export function trackPosition(");
  assert.ok(fnStart > 0, "trackPosition function should exist");
  // The merge path is between the existing-open check and the new-position assignment
  const mergeAnchor = src.indexOf("already tracked and open");
  assert.ok(mergeAnchor > 0, "trackPosition merge path should exist");
  const mergeBlock = src.slice(mergeAnchor, src.indexOf("return true;", mergeAnchor) + 12);
  assert.ok(
    mergeBlock.includes("rebalance_count"),
    "trackPosition merge path should preserve/increment rebalance_count"
  );
});

// ═══════════════════════════════════════════════════════════════════
// recordRebalance guards
// ═══════════════════════════════════════════════════════════════════

console.log("\n📦 recordRebalance guards");

test("recordRebalance guards notes.push with ??=", () => {
  const fnBlock = functionSource("state.js", "recordRebalance");
  assert.ok(
    fnBlock.includes("(old.notes ??="),
    "recordRebalance should guard old.notes.push with ??="
  );
  assert.ok(
    fnBlock.includes("(newPos.notes ??="),
    "recordRebalance should guard newPos.notes.push with ??="
  );
});

// ═══════════════════════════════════════════════════════════════════
// Summary
// ═══════════════════════════════════════════════════════════════════

console.log(`\n────────────────────────────────────────`);
console.log(`  Passed: ${passed}`);
console.log(`  Failed: ${failed}`);
console.log(`────────────────────────────────────────`);

if (failed > 0) {
  console.log("\n❌ Failures:");
  for (const f of failures) {
    console.log(`  • ${f.name}`);
    console.log(`    ${f.error}`);
  }
  process.exit(1);
}
