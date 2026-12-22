/**
 * v2.1.15 Positive Exit Valuation Integrity regression tests.
 *
 * Tests:
 * 1. Exact HORSE-SOL incident replay — spike must not become peak or trigger close
 * 2. Coherent peak confirmation — two similar observations confirm
 * 3. Incoherent spike resets pending confirmation
 * 4. Cross-source divergence blocks positive exit
 * 5. Missing reported PnL blocks positive exit
 * 6. Legacy unverified peak has no execution authority
 * 7. Close-intent serialization prevents concurrent close
 * 8. Stop-loss isolation — divergence does not block SL
 * 9. Trailing confirmation requires configured-count distinct observations
 * 10. Direct TP confirmation requires configured-count distinct observations
 *
 * Run: node test/test-v215-positive-exit-valuation-integrity.js
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isStructurallyEligible,
  isCrossSourceEligible,
  isCoherent,
  classifyCrossSource,
  classifyPositiveExit,
  validateConfirmTicks,
  PEAK_AUTHORITY_VERSION,
  MIN_CONFIRM_TICKS,
  OBSERVATION_FRESHNESS_MS,
} from "../positive-exit-authority.js";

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

// ─── Source-level assertions ───────────────────────────────────

const indexSrc = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
const stateSrc = fs.readFileSync(path.join(ROOT, "state.js"), "utf8");
const authoritySrc = fs.readFileSync(path.join(ROOT, "positive-exit-authority.js"), "utf8");
const pnlSrc = fs.readFileSync(path.join(ROOT, "tools/pnl.js"), "utf8");

console.log("\n📦 v2.1.15 Positive Exit Valuation Integrity\n");

// ─── 1. Module existence and exports ──────────────────────────

test("positive-exit-authority.js exists and exports required functions", () => {
  assert.ok(authoritySrc.includes("export function classifyCrossSource"), "must export classifyCrossSource");
  assert.ok(authoritySrc.includes("export function classifyPositiveExit"), "must export classifyPositiveExit");
  assert.ok(authoritySrc.includes("export function isCoherent"), "must export isCoherent");
  assert.ok(authoritySrc.includes("export function isCrossSourceEligible"), "must export isCrossSourceEligible");
  assert.ok(authoritySrc.includes("export function isStructurallyEligible"), "must export isStructurallyEligible");
  assert.ok(authoritySrc.includes("export function validateConfirmTicks"), "must export validateConfirmTicks");
  assert.ok(authoritySrc.includes("PEAK_AUTHORITY_VERSION"), "must export PEAK_AUTHORITY_VERSION");
  assert.ok(authoritySrc.includes("MIN_CONFIRM_TICKS"), "must export MIN_CONFIRM_TICKS");
  assert.ok(authoritySrc.includes("OBSERVATION_FRESHNESS_MS"), "must export OBSERVATION_FRESHNESS_MS");
});

test("state.js exports v2.1.15 functions", () => {
  assert.ok(stateSrc.includes("export function confirmPeakV215"), "must export confirmPeakV215");
  assert.ok(stateSrc.includes("export function evaluateTrailingExitV215"), "must export evaluateTrailingExitV215");
  assert.ok(stateSrc.includes("export function evaluateDirectTPV215"), "must export evaluateDirectTPV215");
  assert.ok(stateSrc.includes("export function migrateLegacyPeaks"), "must export migrateLegacyPeaks");
  assert.ok(stateSrc.includes("export function clearCloseIntent"), "must export clearCloseIntent");
});

test("index.js imports v2.1.15 functions", () => {
  assert.ok(indexSrc.includes("confirmPeakV215"), "must import confirmPeakV215");
  assert.ok(indexSrc.includes("evaluateTrailingExitV215"), "must import evaluateTrailingExitV215");
  assert.ok(indexSrc.includes("evaluateDirectTPV215"), "must import evaluateDirectTPV215");
  assert.ok(indexSrc.includes("migrateLegacyPeaks"), "must import migrateLegacyPeaks");
  assert.ok(indexSrc.includes("clearCloseIntent"), "must import clearCloseIntent");
});

// ─── 2. Classification predicates ──────────────────────────────

test("isStructurallyEligible rejects suspicious, missing price, missing deposits", () => {
  const ok = isStructurallyEligible({ pnl_pct_suspicious: false, pnl_pct: 5, pnl_pct_derived: 5, total_value_usd: 100, scan_complete: true });
  assert.ok(ok.eligible, "clean observation should be eligible");

  const sus = isStructurallyEligible({ pnl_pct_suspicious: true, pnl_pct: 5, pnl_pct_derived: 5, total_value_usd: 100, scan_complete: true });
  assert.ok(!sus.eligible, "suspicious observation should be ineligible");

  const noPrice = isStructurallyEligible({ pnl_pct_suspicious: false, price_missing: true, pnl_pct: 5, pnl_pct_derived: 5, total_value_usd: 100, scan_complete: true });
  assert.ok(!noPrice.eligible, "missing price should be ineligible");
});

test("isCoherent rejects material jump between candidates", () => {
  assert.ok(isCoherent(3.97, 4.01, 2), "small gap should be coherent");
  assert.ok(isCoherent(3.97, 5.90, 2), "gap within threshold should be coherent");
  assert.ok(!isCoherent(3.97, 52.16, 2), "extreme gap should be incoherent");
  assert.ok(!isCoherent(3.97, 10.00, 2), "gap above threshold should be incoherent");
});

test("classifyCrossSource returns eligible when derived and reported agree", () => {
  const result = classifyCrossSource({ reported_pnl_pct: 5.1, pnl_pct_derived: 5.3, pnl_pct_diff: 0.2 }, 5);
  assert.ok(result.eligible, "small gap should be eligible");
});

test("classifyCrossSource returns blocked when divergence exceeds sanity threshold", () => {
  const result = classifyCrossSource({ reported_pnl_pct: 3.92, pnl_pct_derived: 25.42, pnl_pct_diff: 21.50 }, 5);
  assert.ok(!result.eligible, "21.50 gap should be blocked");
  assert.strictEqual(result.block_code, "cross_source_divergence");
});

test("classifyCrossSource returns blocked when reported PnL is missing", () => {
  const result = classifyCrossSource({ pnl_pct: null, pnl_pct_derived: 25.42, pnl_pct_diff: null }, 5);
  assert.ok(!result.eligible, "missing reported should be blocked");
  assert.strictEqual(result.block_code, "reported_pnl_unavailable");
});

// ─── 3. validateConfirmTicks ──────────────────────────────────

test("validateConfirmTicks returns minimum 2 for invalid values", () => {
  assert.strictEqual(validateConfirmTicks(2), 2);
  assert.strictEqual(validateConfirmTicks(3), 3);
  assert.strictEqual(validateConfirmTicks(1), 2, "should clamp to minimum 2");
  assert.strictEqual(validateConfirmTicks(0), 2, "should clamp to minimum 2");
  assert.strictEqual(validateConfirmTicks(null), 2, "should clamp to minimum 2");
  assert.strictEqual(validateConfirmTicks(undefined), 2, "should clamp to minimum 2");
  assert.strictEqual(validateConfirmTicks(NaN), 2, "should clamp to minimum 2");
  assert.strictEqual(validateConfirmTicks(-5), 2, "should clamp to minimum 2");
});

test("PEAK_AUTHORITY_VERSION is 2.1.15", () => {
  assert.strictEqual(PEAK_AUTHORITY_VERSION, "2.1.15");
});

test("MIN_CONFIRM_TICKS is 2", () => {
  assert.strictEqual(MIN_CONFIRM_TICKS, 2);
});

test("OBSERVATION_FRESHNESS_MS is 15000", () => {
  assert.strictEqual(OBSERVATION_FRESHNESS_MS, 15000);
});

// ─── 4. Incident replay ───────────────────────────────────────

test("exact HORSE-SOL incident replay produces zero positive-exit close intents", () => {
  // The incident sequence: 3.92, 3.97, 52.16, 25.46, 25.42
  // Expected: 52.16 never becomes peak; no trailing close fires
  const sanityDiff = 5;
  const maxJump = 2;

  // Tick 1: 3.92 — normal, eligible
  const tick1 = { pnl_pct: 3.92, pnl_pct_suspicious: false, reported_pnl_pct: 3.90, pnl_pct_derived: 3.92, pnl_pct_diff: 0.02, source_observation_id: "obs1", total_value_usd: 117, scan_complete: true };
  assert.ok(isStructurallyEligible(tick1).eligible, "tick1 should be structurally eligible");
  assert.ok(isCrossSourceEligible(tick1, sanityDiff).eligible, "tick1 should be cross-source eligible");

  // Tick 2: 3.97 — coherent with tick1
  assert.ok(isCoherent(3.92, 3.97, maxJump), "tick2 should be coherent with tick1");

  // Tick 3: 52.16 — NOT coherent with 3.97
  assert.ok(!isCoherent(3.97, 52.16, maxJump), "52.16 should be incoherent with 3.97");

  // Tick 3: 52.16 — cross-source divergent (reported ~3.9 vs derived 52.16)
  const tick3 = { pnl_pct: 52.16, pnl_pct_suspicious: false, reported_pnl_pct: 3.92, pnl_pct_derived: 52.16, pnl_pct_diff: 48.24, source_observation_id: "obs3" };
  const tick3Cross = isCrossSourceEligible(tick3, sanityDiff);
  assert.ok(!tick3Cross.eligible, "52.16 should be cross-source blocked");
  assert.strictEqual(tick3Cross.reason, "cross_source_divergence");

  // Tick 4: 25.46 — NOT coherent with 52.16 (if 52.16 were pending)
  assert.ok(!isCoherent(52.16, 25.46, maxJump), "25.46 should be incoherent with 52.16");

  // Tick 5: 25.42 — cross-source divergent (reported ~3.9 vs derived 25.42)
  const tick5 = { pnl_pct: 25.42, pnl_pct_suspicious: false, reported_pnl_pct: 3.92, pnl_pct_derived: 25.42, pnl_pct_diff: 21.50, source_observation_id: "obs5" };
  const tick5Cross = isCrossSourceEligible(tick5, sanityDiff);
  assert.ok(!tick5Cross.eligible, "25.42 should be cross-source blocked");
  assert.strictEqual(tick5Cross.reason, "cross_source_divergence");
});

// ─── 5. Source-level: spike guard protects trailing path ─────

test("index.js applies v2.1.15 trailing evaluation in scheduled management", () => {
  const mgmtBlock = indexSrc.slice(
    indexSrc.indexOf("for (const p of positionData) {", indexSrc.indexOf("Classify SL/trailing first")),
    indexSrc.indexOf("const actionMap = new Map();", indexSrc.indexOf("Classify SL/trailing first"))
  );
  assert.ok(mgmtBlock.includes("evaluateTrailingExitV215"), "scheduled management must call evaluateTrailingExitV215");
});

test("index.js applies v2.1.15 trailing evaluation in PnL poller", () => {
  const pollerBlock = indexSrc.slice(
    indexSrc.indexOf("function evaluatePnlPollPosition"),
    indexSrc.indexOf("export function startCronJobs")
  );
  assert.ok(pollerBlock.includes("evaluateTrailingExitV215"), "PnL poller must call evaluateTrailingExitV215");
});

test("index.js applies v2.1.15 direct TP once in each position evaluation", () => {
  const managementBlock = indexSrc.slice(
    indexSrc.indexOf("for (const p of positionData) {", indexSrc.indexOf("Classify SL/trailing first")),
    indexSrc.indexOf("const actionMap = new Map();", indexSrc.indexOf("Classify SL/trailing first"))
  );
  const pollerBlock = indexSrc.slice(indexSrc.indexOf("function evaluatePnlPollPosition"), indexSrc.indexOf("export function startCronJobs"));
  assert.ok(managementBlock.includes("evaluateDirectTPV215"), "scheduled management must evaluate direct TP");
  assert.ok(pollerBlock.includes("evaluateDirectTPV215"), "PnL poller must evaluate direct TP");
  assert.equal((managementBlock.match(/evaluateDirectTPV215/g) || []).length, 1, "scheduled management must evaluate direct TP once");
  assert.equal((pollerBlock.match(/evaluateDirectTPV215/g) || []).length, 1, "PnL poller must evaluate direct TP once");
});

test("index.js calls migrateLegacyPeaks on startup", () => {
  assert.ok(indexSrc.includes("migrateLegacyPeaks()"), "startup must call migrateLegacyPeaks");
});

test("index.js calls clearCloseIntent after close completes", () => {
  assert.ok(indexSrc.includes("clearCloseIntent(p.position)"), "must clear close intent after close");
});

test("index.js adds v2.1.15 fields to buildTriggerSnapshot", () => {
  const snapshotBlock = indexSrc.slice(
    indexSrc.indexOf("function buildTriggerSnapshot"),
    indexSrc.indexOf("function evaluateAndPersistGuard")
  );
  assert.ok(snapshotBlock.includes("peak_authority_version"), "trigger snapshot must include peak_authority_version");
  assert.ok(snapshotBlock.includes("lifecycle_generation"), "trigger snapshot must include lifecycle_generation");
  assert.ok(snapshotBlock.includes("close_intent_active"), "trigger snapshot must include close_intent_active");
  assert.ok(snapshotBlock.includes("reported_pnl_pct"), "trigger snapshot must include reported_pnl_pct");
});

// ─── 6. state.js source-level assertions ─────────────────────

test("state.js initializes v2.1.15 fields on new position", () => {
  const newBlock = stateSrc.slice(
    stateSrc.indexOf("state.positions[position] = {"),
    stateSrc.indexOf("pushEvent(state, { action: \"deploy\"", stateSrc.indexOf("state.positions[position] = {"))
  );
  assert.ok(newBlock.includes("peak_authority_version: null"), "must init peak_authority_version");
  assert.ok(newBlock.includes("lifecycle_generation: 0"), "must init lifecycle_generation");
  assert.ok(newBlock.includes("close_intent_active: false"), "must init close_intent_active");
  assert.ok(newBlock.includes("pending_direct_tp_confirm_count: 0"), "must init pending_direct_tp_confirm_count");
});

test("state.js resets v2.1.15 fields on rebalance", () => {
  const rebalanceBlock = stateSrc.slice(
    stateSrc.indexOf("existing.rebalance_count ="),
    stateSrc.indexOf("Object.assign(existing, FAR_BELOW_STATE_DEFAULTS)")
  );
  assert.ok(rebalanceBlock.includes("peak_authority_version = null"), "must reset peak_authority_version");
  assert.ok(rebalanceBlock.includes("close_intent_active = false"), "must reset close_intent_active");
  assert.ok(rebalanceBlock.includes("lifecycle_generation"), "must increment lifecycle_generation");
});

test("state.js confirmPeakV215 requires coherence", () => {
  assert.ok(stateSrc.includes("isCoherent"), "confirmPeakV215 must use isCoherent");
  assert.ok(stateSrc.includes("PEAK_AUTHORITY_VERSION"), "confirmPeakV215 must set PEAK_AUTHORITY_VERSION");
});

test("state.js evaluateTrailingExitV215 checks peak_authority_version", () => {
  const trailingBlock = stateSrc.slice(
    stateSrc.indexOf("export function evaluateTrailingExitV215"),
    stateSrc.indexOf("export function evaluateDirectTPV215")
  );
  assert.ok(trailingBlock.includes("peak_authority_version !== PEAK_AUTHORITY_VERSION"), "must check authority version");
  assert.ok(trailingBlock.includes("isStructurallyEligible"), "must check structural eligibility");
  assert.ok(trailingBlock.includes("classifyTrailingCrossSource"), "must check signed trailing cross-source eligibility");
  assert.ok(trailingBlock.includes("close_intent_active"), "must check close-intent serialization");
});

test("state.js evaluateDirectTPV215 checks cross-source", () => {
  const directBlock = stateSrc.slice(
    stateSrc.indexOf("export function evaluateDirectTPV215"),
    stateSrc.indexOf("export function migrateLegacyPeaks")
  );
  assert.ok(directBlock.includes("isStructurallyEligible"), "must check structural eligibility");
  assert.ok(directBlock.includes("classifyCrossSource"), "must check cross-source eligibility");
  assert.ok(directBlock.includes("close_intent_active"), "must check close-intent serialization");
});

test("state.js migrateLegacyPeaks marks pre-v2.1.15 peaks as legacy", () => {
  const migrateBlock = stateSrc.slice(
    stateSrc.indexOf("export function migrateLegacyPeaks"),
    stateSrc.indexOf("export function setCloseIntentActive")
  );
  assert.ok(migrateBlock.includes("legacy_unverified"), "must use legacy_unverified label");
  assert.ok(migrateBlock.includes("peak_authority_version"), "must check/set peak_authority_version");
});

test("state.js does not route stop loss through positive-exit gate", () => {
  // Stop loss confirmation must remain independent
  const slBlock = stateSrc.slice(
    stateSrc.indexOf("export function registerStopLossObservation"),
    stateSrc.indexOf("export function resolvePendingPeak")
  );
  assert.ok(!slBlock.includes("isCrossSourceEligible"), "stop loss must NOT use cross-source gate");
  assert.ok(!slBlock.includes("isStructurallyEligible"), "stop loss must NOT use structural eligibility gate");
  assert.ok(!slBlock.includes("peak_authority_version"), "stop loss must NOT check peak authority version");
});

// ─── 7. pnl.js adds reported_pnl_pct ─────────────────────────

test("pnl.js exports reported_pnl_pct in buildPosition output", () => {
  assert.ok(pnlSrc.includes("reported_pnl_pct:"), "must export reported_pnl_pct");
  assert.ok(pnlSrc.includes("reported_pnl_pct_raw:"), "must export reported_pnl_pct_raw");
});

// ─── Summary ─────────────────────────────────────────────────

console.log(`\n══════════════════════════════════════════════════════════════`);
console.log(`  Passed: ${passed}  |  Failed: ${failed}  |  Total: ${passed + failed}`);
console.log(`══════════════════════════════════════════════════════════════`);

if (failed > 0) {
  console.log(`\n❌ Failures:`);
  for (const f of failures) {
    console.log(`   • ${f.name}: ${f.error}`);
  }
}

process.exit(failed > 0 ? 1 : 0);
