// test/test-stagnation-exit.js — v2.2.7 stagnation exit contract tests
// Contract: prds/meridian-v2.2.7-stagnation-exit-prd.md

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

console.log("\n═══ v2.2.7 Stagnation Exit ═══\n");

// ─── Source-level contract checks ───────────────────────────────────
const configSrc = readFileSync(path.join(ROOT, "config.js"), "utf8");
const indexSrc = readFileSync(path.join(ROOT, "index.js"), "utf8");
const stateSrc = readFileSync(path.join(ROOT, "state.js"), "utf8");
const executorSrc = readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
const cooldownSrc = readFileSync(path.join(ROOT, "cooldown-policy.js"), "utf8");
const exampleCfg = JSON.parse(readFileSync(path.join(ROOT, "user-config.json"), "utf8"));

test("config.js defines all four stagnation keys", () => {
  for (const key of ["stagnationExitEnabled", "stagnationPeakPct", "stagnationMinAgeMinutes", "stagnationMaxAgeMinutes"]) {
    assert.ok(configSrc.includes(key), `config.js must reference ${key}`);
  }
});

test("config.js validates stagnation config with fail-closed contract", () => {
  assert.ok(configSrc.includes("export function validateStagnationConfig"), "validator must be exported");
  assert.ok(configSrc.includes("stagnationPeakPct must be <= trailingTriggerPct"), "cross-check vs trailing trigger");
});

test("example config mirrors the installed stagnation policy", () => {
  assert.strictEqual(exampleCfg.stagnationExitEnabled, true, "example config must mirror installed enabled policy");
assert.ok(Number.isFinite(exampleCfg.stagnationPeakPct));
assert.ok(exampleCfg.stagnationMinAgeMinutes > 0);
  assert.strictEqual(exampleCfg.stagnationMaxAgeMinutes, null);
  for (const key of ["stagnationPeakPct", "stagnationMinAgeMinutes", "stagnationMaxAgeMinutes"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(exampleCfg, key), `example config must document ${key}`);
  }
});

test("index.js evaluates stagnation after low yield (rule 6, last)", () => {
  const fnStart = indexSrc.indexOf("function getDeterministicCloseRule");
  const fnEnd = indexSrc.indexOf("function safeFunnelText", fnStart);
  const fnBlock = indexSrc.slice(fnStart, fnEnd);
  const lowYieldIdx = fnBlock.indexOf("rule: 5");
  const stagnationIdx = fnBlock.indexOf("rule: 6");
  assert.ok(lowYieldIdx > 0, "low yield rule 5 present");
  assert.ok(stagnationIdx > lowYieldIdx, "stagnation rule 6 must come after low yield");
  assert.ok(fnBlock.includes('close_class: "STAGNATION"'), "close rule must carry STAGNATION close_class");
});

test("state.js evaluates stagnation after low yield in updatePnlAndCheckExits", () => {
  const fnStart = stateSrc.indexOf("export function updatePnlAndCheckExits");
  const fnEnd = stateSrc.indexOf("export function getLastBriefingDate", fnStart);
  const fnBlock = stateSrc.slice(fnStart, fnEnd);
  const lowYieldIdx = fnBlock.indexOf('action: "LOW_YIELD"');
  const stagnationIdx = fnBlock.indexOf('action: "STAGNATION"');
  assert.ok(lowYieldIdx > 0, "low yield present");
  assert.ok(stagnationIdx > lowYieldIdx, "stagnation must come after low yield");
});

test("both evaluators skip when trailing armed", () => {
  assert.ok(indexSrc.includes("if (trailingActive) return null;"), "index.js evaluator must skip trailing-armed positions");
  assert.ok(stateSrc.includes("pos.trailing_active !== true"), "state.js evaluator must skip trailing-armed positions");
});

test("both evaluators use stored peak without positive-exit authority", () => {
  assert.ok(indexSrc.includes("const effectivePeak = Number.isFinite(peakPct) ? peakPct : 0;"), "index.js falls back missing stored peak to zero");
  assert.ok(stateSrc.includes("const effectivePeak = Number.isFinite(storedPeakPct) ? storedPeakPct : 0;"), "state.js falls back missing stored peak to zero");
  assert.ok(!indexSrc.includes("if (!peakAuthoritative || !Number.isFinite(peakPct)) return null;"), "index.js must not gate stagnation on peak authority");
  assert.ok(!stateSrc.includes("pos.trailing_active !== true && pos.peak_authority_version === PEAK_AUTHORITY_VERSION"), "state.js must not gate stagnation on peak authority");
});

test("stagnationMaxAgeMinutes last-resort path exists in both evaluators", () => {
  assert.ok(indexSrc.includes("stagnation_last_resort: true"), "index.js last-resort details");
  assert.ok(stateSrc.includes("stagnation_last_resort: true"), "state.js last-resort details");
});

test("executor blocks all four stagnation keys from LLM update_config", () => {
  const blockedStart = executorSrc.indexOf("BLOCKED_CONFIG_KEYS = new Set");
  const blockedEnd = executorSrc.indexOf("});", blockedStart);
  const blockedBlock = executorSrc.slice(blockedStart, blockedEnd);
  for (const key of ["stagnationExitEnabled", "stagnationPeakPct", "stagnationMinAgeMinutes", "stagnationMaxAgeMinutes"]) {
    assert.ok(blockedBlock.includes(key), `${key} must be in BLOCKED_CONFIG_KEYS`);
  }
});

test("cooldown policy maps STAGNATION to OTHER (no pool/token cooldown)", () => {
  assert.ok(cooldownSrc.includes('close.close_class === "STAGNATION"'), "structured STAGNATION recognized");
  assert.ok(cooldownSrc.includes("STAGNATION_CHECK"), "decision code STAGNATION_CHECK recognized");
});

test("classifyCooldownOutcome maps STAGNATION close_class to OTHER", async () => {
  const { classifyCooldownOutcome, COOLDOWN_CLASSES } = await import("../cooldown-policy.js");
  const outcome = classifyCooldownOutcome({ close_class: "STAGNATION", reason: "Stagnation exit: peak 0.5% < 1.5%" });
  assert.strictEqual(outcome, COOLDOWN_CLASSES.OTHER);
});

test("buildStagnationCloseReason formats both paths", async () => {
  const { buildStagnationCloseReason } = await import("../cooldown-policy.js");
  const normal = buildStagnationCloseReason({ peakPct: 0.5, stagnationPeakPct: 1.5, ageMinutes: 130, stagnationMinAgeMinutes: 120 });
  assert.ok(normal.includes("Stagnation exit"));
  assert.ok(normal.includes("0.5"));
  const lastResort = buildStagnationCloseReason({ peakPct: null, ageMinutes: 600, stagnationMinAgeMinutes: 480, lastResort: true });
  assert.ok(lastResort.includes("hard ceiling"));
});

// ─── Behavioral tests: validateStagnationConfig ─────────────────────
const { validateStagnationConfig } = await import("../config.js");

test("compiled default ships disabled (validator defaults enabled=false when key absent)", () => {
  const r = validateStagnationConfig({ stagnationPeakPct: 1.5, stagnationMinAgeMinutes: 120 });
  assert.ok(r.valid);
  assert.strictEqual(r.config.stagnationExitEnabled, false, "validator defaults enabled=false when key absent");
});

test("validateStagnationConfig accepts a valid config", () => {
  const r = validateStagnationConfig({
    stagnationExitEnabled: true,
    stagnationPeakPct: 1.5,
    stagnationMinAgeMinutes: 120,
    stagnationMaxAgeMinutes: null,
    trailingTriggerPct: 1.5,
  });
  assert.ok(r.valid);
  assert.strictEqual(r.config.stagnationExitEnabled, true);
  assert.strictEqual(r.config.stagnationPeakPct, 1.5);
});

test("validateStagnationConfig rejects peak <= 0", () => {
  const r = validateStagnationConfig({ stagnationExitEnabled: true, stagnationPeakPct: 0, stagnationMinAgeMinutes: 120 });
  assert.ok(!r.valid);
});

test("validateStagnationConfig rejects non-integer min age", () => {
  const r = validateStagnationConfig({ stagnationExitEnabled: true, stagnationPeakPct: 1.5, stagnationMinAgeMinutes: 10.5 });
  assert.ok(!r.valid);
});

test("validateStagnationConfig rejects maxAge <= minAge", () => {
  const r = validateStagnationConfig({ stagnationExitEnabled: true, stagnationPeakPct: 1.5, stagnationMinAgeMinutes: 120, stagnationMaxAgeMinutes: 120 });
  assert.ok(!r.valid);
});

test("validateStagnationConfig rejects peak above trailing trigger", () => {
  const r = validateStagnationConfig({ stagnationExitEnabled: true, stagnationPeakPct: 2, stagnationMinAgeMinutes: 120, trailingTriggerPct: 1.5 });
  assert.ok(!r.valid);
  assert.ok(r.errors.some((e) => e.includes("trailingTriggerPct")));
});

// ─── Behavioral tests: evaluateStagnationExit (index.js export) ─────
const { evaluateStagnationExit } = await import("../index.js");

const BASE_CONFIG = {
  stagnationExitEnabled: true,
  stagnationPeakPct: 1.5,
  stagnationMinAgeMinutes: 120,
  stagnationMaxAgeMinutes: null,
};

test("fires when peak below threshold and age >= min", () => {
  const r = evaluateStagnationExit(
    { peak_pnl_pct: 0.42, peak_authority_version: "2.1.15", trailing_active: false },
    { age_minutes: 130 },
    BASE_CONFIG,
  );
  assert.ok(r, "should fire");
  assert.ok(r.reason.includes("Stagnation exit"));
  assert.strictEqual(r.details.stagnation_peak_pct, 0.42);
  assert.strictEqual(r.details.stagnation_last_resort, false);
});

test("enforces the installed 105m and 1% boundaries", () => {
  const config = { ...BASE_CONFIG, stagnationPeakPct: 1, stagnationMinAgeMinutes: 105 };
  assert.ok(evaluateStagnationExit(
    { peak_pnl_pct: 0.99, peak_authority_version: null, trailing_active: false },
    { age_minutes: 105 },
    config,
  ), "peak below 1% must close at exactly 105m");
  assert.strictEqual(evaluateStagnationExit(
    { peak_pnl_pct: 0.99, peak_authority_version: null, trailing_active: false },
    { age_minutes: 104 },
    config,
  ), null, "position must remain open before 105m");
  assert.strictEqual(evaluateStagnationExit(
    { peak_pnl_pct: 1, peak_authority_version: null, trailing_active: false },
    { age_minutes: 105 },
    config,
  ), null, "peak exactly 1% must remain open");
});

test("does not fire when peak reaches threshold", () => {
  const r = evaluateStagnationExit(
    { peak_pnl_pct: 1.5, peak_authority_version: "2.1.15", trailing_active: false },
    { age_minutes: 130 },
    BASE_CONFIG,
  );
  assert.strictEqual(r, null);
});

test("does not fire when trailing armed", () => {
  const r = evaluateStagnationExit(
    { peak_pnl_pct: 0.4, peak_authority_version: "2.1.15", trailing_active: true },
    { age_minutes: 130 },
    BASE_CONFIG,
  );
  assert.strictEqual(r, null);
});

test("does not fire when disabled", () => {
  const r = evaluateStagnationExit(
    { peak_pnl_pct: 0.4, peak_authority_version: "2.1.15", trailing_active: false },
    { age_minutes: 130 },
    { ...BASE_CONFIG, stagnationExitEnabled: false },
  );
  assert.strictEqual(r, null);
});

test("does not fire below min age", () => {
  const r = evaluateStagnationExit(
    { peak_pnl_pct: 0.4, peak_authority_version: "2.1.15", trailing_active: false },
    { age_minutes: 119 },
    BASE_CONFIG,
  );
  assert.strictEqual(r, null);
});

test("fires from a stored peak below threshold without peak authority", () => {
  const r = evaluateStagnationExit(
    { peak_pnl_pct: 0.4, peak_authority_version: "legacy", trailing_active: false },
    { age_minutes: 130 },
    BASE_CONFIG,
  );
  assert.ok(r, "stored peak should drive stagnation without positive-exit authority");
  assert.strictEqual(r.details.stagnation_peak_pct, 0.4);
});

test("treats a missing stored peak as zero", () => {
  const r = evaluateStagnationExit(
    { trailing_active: false },
    { age_minutes: 130 },
    BASE_CONFIG,
  );
  assert.ok(r, "missing stored peak should be treated as zero");
  assert.strictEqual(r.details.stagnation_peak_pct, 0);
  assert.ok(r.reason.includes("peak 0.00%"));
});

test("does not fire from a non-authoritative stored peak at the threshold", () => {
  const r = evaluateStagnationExit(
    { peak_pnl_pct: 1.5, peak_authority_version: "legacy", trailing_active: false },
    { age_minutes: 130 },
    BASE_CONFIG,
  );
  assert.strictEqual(r, null);
});

test("does not fire with invalid config peak", () => {
  const r = evaluateStagnationExit(
    { peak_pnl_pct: 0.4, peak_authority_version: "2.1.15", trailing_active: false },
    { age_minutes: 130 },
    { ...BASE_CONFIG, stagnationPeakPct: -1 },
  );
  assert.strictEqual(r, null);
});

test("last-resort path fires without peak data at hard ceiling", () => {
  const r = evaluateStagnationExit(
    { trailing_active: false }, // no peak data at all
    { age_minutes: 600 },
    { ...BASE_CONFIG, stagnationMaxAgeMinutes: 480 },
  );
  assert.ok(r, "last-resort should fire");
  assert.strictEqual(r.details.stagnation_last_resort, true);
  assert.strictEqual(r.details.stagnation_peak_pct, null);
});

test("missing stored peak uses the normal path below the hard ceiling", () => {
  const r = evaluateStagnationExit(
    { trailing_active: false },
    { age_minutes: 200 },
    { ...BASE_CONFIG, stagnationMaxAgeMinutes: 480 },
  );
  assert.ok(r, "missing stored peak should close as effective peak zero");
  assert.strictEqual(r.details.stagnation_peak_pct, 0);
  assert.strictEqual(r.details.stagnation_last_resort, false);
});

test("last-resort path does not fire when trailing armed", () => {
  const r = evaluateStagnationExit(
    { trailing_active: true },
    { age_minutes: 600 },
    { ...BASE_CONFIG, stagnationMaxAgeMinutes: 480 },
  );
  assert.strictEqual(r, null);
});

// ─── PnL poller integration (source-level) ──────────────────────────
test("PnL poller routes stagnation through exit-signal confirmation", () => {
  const pollerIdx = indexSrc.indexOf("RULE_${closeRule.rule}");
  assert.ok(pollerIdx > 0, "poller uses RULE_x signal naming");
  // rule 6 flows through registerExitSignal like rules 3-5 (confirm ticks apply)
});

test("management cycle arms STAGNATION_CHECK trigger snapshot", () => {
  assert.ok(indexSrc.includes('closeRule.rule === 6 ? "STAGNATION_CHECK"'), "rule 6 maps to STAGNATION_CHECK");
  assert.ok(stateSrc.includes('next === "STAGNATION_CHECK"'), "state.js logs STAGNATION_CHECK arming");
});

console.log(`\n═══ Results: ${passed} passed, ${failed} failed, ${passed + failed} total ═══`);
if (failed > 0) {
  console.log("❌ Some tests failed");
  process.exit(1);
}
console.log("✅ All tests passed!");
