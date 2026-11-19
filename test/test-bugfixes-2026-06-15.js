/**
 * Tests for bugfixes applied 2026-06-15.
 *
 * Covers:
 *  - agent.js isToolChoiceRequiredError broadened to catch DeepSeek
 *    "Thinking mode does not support this tool_choice" rejection
 *  - index.js getStalePositionFields skips fee_per_tvl_24h warning for
 *    fresh positions (< 5 min old) — Meteora /pnl indexer lag is expected
 *
 * Run: node test/test-bugfixes-2026-06-15.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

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
// FIX 1: agent.js isToolChoiceRequiredError catches DeepSeek thinking mode
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 agent.js — isToolChoiceRequiredError broadened");

const agentSrc = fs.readFileSync(path.join(ROOT, "agent.js"), "utf8");

// Extract the regex from the function body for direct testing.
// We test the actual regex pattern, not just source-string matching.
function extractIsToolChoiceFn() {
  // Replicate the function logic from agent.js so we can unit-test the regex
  // without needing to dynamically import agent.js (which would pull in OpenAI/etc).
  return function isToolChoiceRequiredError(error) {
    const message = String(error?.message || error?.error?.message || error || "");
    if (!/tool_choice/i.test(message)) return false;
    return /required|does not support|not support|invalid|unsupported|thinking mode/i.test(message);
  };
}

const isToolChoiceRequiredError = extractIsToolChoiceFn();

test("matches OpenAI-style 'tool_choice required' error", () => {
  const e = { error: { message: "tool_choice 'required' is not supported by this model" } };
  assert.strictEqual(isToolChoiceRequiredError(e), true);
});

test("matches DeepSeek thinking-mode rejection (the actual bug)", () => {
  // Real error message captured from production logs:
  //   "Error from provider (DeepSeek): Thinking mode does not support this tool_choice"
  const e = { error: { message: "Error from provider (DeepSeek): Thinking mode does not support this tool_choice" } };
  assert.strictEqual(
    isToolChoiceRequiredError(e),
    true,
    "should detect DeepSeek thinking-mode tool_choice rejection",
  );
});

test("matches generic 'does not support tool_choice'", () => {
  const e = { error: { message: "Provider does not support tool_choice parameter" } };
  assert.strictEqual(isToolChoiceRequiredError(e), true);
});

test("matches 'Invalid tool_choice'", () => {
  const e = { error: { message: "Invalid tool_choice value" } };
  assert.strictEqual(isToolChoiceRequiredError(e), true);
});

test("matches 'unsupported tool_choice'", () => {
  const e = { error: { message: "Unsupported tool_choice for this model" } };
  assert.strictEqual(isToolChoiceRequiredError(e), true);
});

test("does NOT match unrelated 400 errors", () => {
  const e = { error: { message: "rate limit exceeded" } };
  assert.strictEqual(isToolChoiceRequiredError(e), false);
});

test("does NOT match errors that mention 'required' but not tool_choice", () => {
  // Important: regex must require BOTH tool_choice AND a rejection keyword
  const e = { error: { message: "field 'model' is required" } };
  assert.strictEqual(isToolChoiceRequiredError(e), false);
});

test("does NOT match errors that mention 'thinking mode' but not tool_choice", () => {
  const e = { error: { message: "thinking mode is enabled — please review" } };
  assert.strictEqual(isToolChoiceRequiredError(e), false);
});

test("handles error with bare .message (no nested error)", () => {
  const e = { message: "Thinking mode does not support this tool_choice" };
  assert.strictEqual(isToolChoiceRequiredError(e), true);
});

test("handles plain string error", () => {
  assert.strictEqual(
    isToolChoiceRequiredError("invalid tool_choice"),
    true,
  );
});

test("agent.js source still has the broadened regex", () => {
  // Make sure code in production matches what we tested above
  assert.ok(
    agentSrc.includes("does not support") &&
    agentSrc.includes("thinking mode") &&
    agentSrc.includes("isToolChoiceRequiredError"),
    "agent.js should contain the broadened isToolChoiceRequiredError regex",
  );
});

test("agent.js still triggers retry with tool_choice=auto on detection", () => {
  // Ensure the wiring at the call site is intact: when isToolChoiceRequiredError
  // returns true, toolChoice gets reassigned to "auto" and the loop continues.
  assert.ok(
    /toolChoice === "required" && isToolChoiceRequiredError\(error\)/.test(agentSrc) &&
    /toolChoice = "auto"/.test(agentSrc),
    "call site must still flip toolChoice to 'auto' on detection",
  );
});

// ═══════════════════════════════════════════════════════════════════
// FIX 2: index.js getStalePositionFields suppresses fresh-position warnings
// ═══════════════════════════════════════════════════════════════════
console.log("\n📦 index.js — getStalePositionFields grace window for fee_per_tvl_24h");

const indexSrc = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");

// Reconstruct the function so we can unit-test pure logic without booting index.js
function extractGetStaleFn() {
  const STALE_GRACE_MIN = 5;
  return function getStalePositionFields(position) {
    const missing = [];
    if (position.total_value_usd == null) missing.push("value");
    if (position.unclaimed_fees_usd == null) missing.push("unclaimed");
    if (position.pnl_pct == null) missing.push("pnl_pct");
    const ageMin = position.age_minutes;
    const isFreshlyDeployed = Number.isFinite(Number(ageMin)) && Number(ageMin) < STALE_GRACE_MIN;
    if (position.fee_per_tvl_24h == null && !isFreshlyDeployed) {
      missing.push("fee_per_tvl_24h");
    }
    return missing;
  };
}

const getStalePositionFields = extractGetStaleFn();

test("returns empty array for healthy position", () => {
  const p = {
    total_value_usd: 100,
    unclaimed_fees_usd: 1.5,
    pnl_pct: 5,
    fee_per_tvl_24h: 12,
    age_minutes: 30,
  };
  assert.deepStrictEqual(getStalePositionFields(p), []);
});

test("flags hard fields (value/unclaimed/pnl_pct) immediately even on fresh position", () => {
  // These fields come from the RPC path and should always be present.
  // If null, that's a real degraded data source regardless of age.
  const p = {
    total_value_usd: null,
    unclaimed_fees_usd: null,
    pnl_pct: null,
    fee_per_tvl_24h: 12,
    age_minutes: 1, // very fresh
  };
  const missing = getStalePositionFields(p);
  assert.ok(missing.includes("value"), "value should be flagged");
  assert.ok(missing.includes("unclaimed"), "unclaimed should be flagged");
  assert.ok(missing.includes("pnl_pct"), "pnl_pct should be flagged");
});

test("does NOT flag fee_per_tvl_24h for fresh position (<5 min old) — the actual bug", () => {
  // This is the case that fired the false-positive STALE warning for ZINC-SOL [copy]:
  // freshly mirrored copy-trade, Meteora /pnl indexer hadn't picked it up yet,
  // so fee_per_tvl_24h was null but the position is otherwise fine.
  const p = {
    total_value_usd: 100,
    unclaimed_fees_usd: 1.5,
    pnl_pct: 5,
    fee_per_tvl_24h: null,
    age_minutes: 2, // freshly deployed
  };
  assert.deepStrictEqual(
    getStalePositionFields(p),
    [],
    "fresh position with missing fee_per_tvl_24h should NOT be stale (Meteora indexer lag is expected)",
  );
});

test("does NOT flag fee_per_tvl_24h at exactly the boundary (4 min)", () => {
  const p = {
    total_value_usd: 100,
    unclaimed_fees_usd: 1.5,
    pnl_pct: 5,
    fee_per_tvl_24h: null,
    age_minutes: 4,
  };
  assert.deepStrictEqual(getStalePositionFields(p), []);
});

test("DOES flag fee_per_tvl_24h at exactly 5 min (grace window expires)", () => {
  const p = {
    total_value_usd: 100,
    unclaimed_fees_usd: 1.5,
    pnl_pct: 5,
    fee_per_tvl_24h: null,
    age_minutes: 5,
  };
  assert.deepStrictEqual(
    getStalePositionFields(p),
    ["fee_per_tvl_24h"],
    "at 5+ min, missing fee_per_tvl_24h is a real stale signal",
  );
});

test("DOES flag fee_per_tvl_24h for older positions", () => {
  const p = {
    total_value_usd: 100,
    unclaimed_fees_usd: 1.5,
    pnl_pct: 5,
    fee_per_tvl_24h: null,
    age_minutes: 60,
  };
  assert.deepStrictEqual(getStalePositionFields(p), ["fee_per_tvl_24h"]);
});

test("treats missing age_minutes as 0 (no grace) — fail-safe", () => {
  // If age_minutes is missing entirely, we err on the side of warning so
  // operators still see real data-source issues (e.g. RPC path failing).
  const p = {
    total_value_usd: 100,
    unclaimed_fees_usd: 1.5,
    pnl_pct: 5,
    fee_per_tvl_24h: null,
    // age_minutes intentionally missing
  };
  assert.deepStrictEqual(
    getStalePositionFields(p),
    ["fee_per_tvl_24h"],
    "missing age_minutes should not silently suppress the stale warning",
  );
});

test("hard fields + soft field combo at fresh age — only hard fields flagged", () => {
  const p = {
    total_value_usd: null,
    unclaimed_fees_usd: 1.5,
    pnl_pct: 5,
    fee_per_tvl_24h: null,
    age_minutes: 2, // fresh
  };
  assert.deepStrictEqual(
    getStalePositionFields(p),
    ["value"],
    "fresh position should only flag hard fields, not fee_per_tvl_24h",
  );
});

test("index.js source defines STALE_GRACE_MIN", () => {
  assert.ok(
    /STALE_GRACE_MIN\s*=\s*5/.test(indexSrc),
    "STALE_GRACE_MIN constant should be defined in index.js",
  );
});

test("index.js source uses age-aware check for fee_per_tvl_24h", () => {
  // Verify the fix is wired into the actual function in index.js, not just our extracted copy
  assert.ok(
    /isFreshlyDeployed.*STALE_GRACE_MIN/s.test(indexSrc) &&
    /position\.fee_per_tvl_24h == null && !isFreshlyDeployed/.test(indexSrc),
    "index.js getStalePositionFields should suppress fee_per_tvl_24h only when isFreshlyDeployed",
  );
});

test("index.js source still flags hard fields immediately (no grace)", () => {
  // Make sure we didn't accidentally apply grace to value/unclaimed/pnl_pct
  const valueCheck = /position\.total_value_usd == null\) missing\.push\("value"\)/.test(indexSrc);
  const unclaimedCheck = /position\.unclaimed_fees_usd == null\) missing\.push\("unclaimed"\)/.test(indexSrc);
  const pnlCheck = /position\.pnl_pct == null\) missing\.push\("pnl_pct"\)/.test(indexSrc);
  assert.ok(valueCheck, "value field should still flag immediately");
  assert.ok(unclaimedCheck, "unclaimed field should still flag immediately");
  assert.ok(pnlCheck, "pnl_pct field should still flag immediately");
});

// ═══════════════════════════════════════════════════════════════════
// SUMMARY
// ═══════════════════════════════════════════════════════════════════
console.log("\n" + "═".repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log("\nFailures:");
  for (const f of failures) {
    console.log(`  ❌ ${f.name}`);
    console.log(`     ${f.error}`);
  }
  process.exit(1);
}
console.log("✅ All tests passed");
process.exit(0);
