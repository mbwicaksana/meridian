import assert from "assert";
import {
  COOLDOWN_CLASSES,
  classifyCooldownOutcome,
  countConsecutiveCooldownOutcomes,
  hasConsecutiveCooldownOutcomes,
  buildLowYieldCloseReason,
  buildOorCloseReason,
  buildLowYieldCooldownReason,
  buildOorCooldownReason,
  buildPersistedCooldownReason,
} from "../cooldown-policy.js";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ❌ ${name}: ${error.message}`);
  }
}

console.log("\n📦 cooldown-policy.js");

test("classifies detailed low-yield reasons as LOW_YIELD", () => {
  const outcome = classifyCooldownOutcome("Low yield: fee/TVL 2.20% < min 3% (age: 70m)");
  assert.strictEqual(outcome, COOLDOWN_CLASSES.LOW_YIELD);
});

test("classifies compact low-yield reasons as LOW_YIELD", () => {
  const outcome = classifyCooldownOutcome("low yield");
  assert.strictEqual(outcome, COOLDOWN_CLASSES.LOW_YIELD);
});

test("classifies compact OOR reasons as OOR", () => {
  const outcome = classifyCooldownOutcome("OOR");
  assert.strictEqual(outcome, COOLDOWN_CLASSES.OOR);
});

test("classifies detailed OOR reasons as OOR", () => {
  const outcome = classifyCooldownOutcome("Out of range for 45m (limit: 45m)");
  assert.strictEqual(outcome, COOLDOWN_CLASSES.OOR);
});

test("classifies unrelated reasons as OTHER", () => {
  const outcome = classifyCooldownOutcome("stop loss");
  assert.strictEqual(outcome, COOLDOWN_CLASSES.OTHER);
});

test("accepts deploy-like objects when classifying", () => {
  const outcome = classifyCooldownOutcome({ close_reason: "Low yield: fee/TVL 1.5% < min 3% (age: 80m)" });
  assert.strictEqual(outcome, COOLDOWN_CLASSES.LOW_YIELD);
});

test("buildLowYieldCloseReason matches the detailed helper-compatible shape", () => {
  const reason = buildLowYieldCloseReason({
    feePerTvl24h: 2.2,
    minFeePerTvl24h: 3,
    ageMinutes: 70,
  });

  assert.strictEqual(reason, "Low yield: fee/TVL 2.20% < min 3% (age: 70m)");
  assert.strictEqual(classifyCooldownOutcome(reason), COOLDOWN_CLASSES.LOW_YIELD);
});

test("buildOorCloseReason matches the detailed helper-compatible shape", () => {
  const reason = buildOorCloseReason({
    minutesOutOfRange: 45,
    outOfRangeWaitMinutes: 45,
  });

  assert.strictEqual(reason, "Out of range for 45m (limit: 45m)");
  assert.strictEqual(classifyCooldownOutcome(reason), COOLDOWN_CLASSES.OOR);
});

test("counts trailing consecutive LOW_YIELD closes only", () => {
  const history = [
    { close_reason: "stop loss" },
    { close_reason: "low yield" },
    { close_reason: "Low yield: fee/TVL 2.20% < min 3% (age: 70m)" },
    { close_reason: "low yield" },
  ];
  assert.strictEqual(countConsecutiveCooldownOutcomes(history, COOLDOWN_CLASSES.LOW_YIELD), 3);
  assert.strictEqual(hasConsecutiveCooldownOutcomes(history, COOLDOWN_CLASSES.LOW_YIELD, 3), true);
});

test("mixed reasons break the LOW_YIELD streak", () => {
  const history = [
    "low yield",
    "Low yield: fee/TVL 2.20% < min 3% (age: 70m)",
    "OOR",
    "low yield",
  ];
  assert.strictEqual(countConsecutiveCooldownOutcomes(history, COOLDOWN_CLASSES.LOW_YIELD), 1);
  assert.strictEqual(hasConsecutiveCooldownOutcomes(history, COOLDOWN_CLASSES.LOW_YIELD, 3), false);
});

test("mixed bad outcomes do not create an OOR streak", () => {
  const history = [
    "OOR",
    "Out of range for 50m (limit: 45m)",
    "low yield",
    "OOR",
  ];
  assert.strictEqual(countConsecutiveCooldownOutcomes(history, COOLDOWN_CLASSES.OOR), 1);
  assert.strictEqual(hasConsecutiveCooldownOutcomes(history, COOLDOWN_CLASSES.OOR, 3), false);
});

test("buildLowYieldCooldownReason includes threshold and age snapshots", () => {
  const reason = buildLowYieldCooldownReason({
    triggerCount: 3,
    cooldownHours: 6,
    feePerTvl24h: 2.2,
    minFeePerTvl24h: 3,
    ageMinutes: 70,
  });

  assert.strictEqual(
    reason,
    "Low yield cooldown after 3 consecutive closes: fee/TVL 2.2% < min 3% (age: 70m, cooldown: 6h)"
  );
});

test("buildOorCooldownReason includes timing snapshots", () => {
  const reason = buildOorCooldownReason({
    triggerCount: 3,
    cooldownHours: 6,
    minutesOutOfRange: 45,
    outOfRangeWaitMinutes: 45,
  });

  assert.strictEqual(
    reason,
    "Out of range cooldown after 3 consecutive closes: out of range for 45m (limit: 45m, cooldown: 6h)"
  );
});

test("buildPersistedCooldownReason delegates by canonical classification", () => {
  const lowYieldReason = buildPersistedCooldownReason({
    classification: COOLDOWN_CLASSES.LOW_YIELD,
    triggerCount: 3,
    cooldownHours: 6,
    feePerTvl24h: 2.2,
    minFeePerTvl24h: 3,
    ageMinutes: 70,
  });
  const oorReason = buildPersistedCooldownReason({
    classification: COOLDOWN_CLASSES.OOR,
    triggerCount: 3,
    cooldownHours: 6,
    minutesOutOfRange: 45,
    outOfRangeWaitMinutes: 45,
  });
  const fallback = buildPersistedCooldownReason({
    classification: COOLDOWN_CLASSES.OTHER,
    fallbackReason: "manual cooldown",
  });

  assert.ok(lowYieldReason.includes("fee/TVL 2.2% < min 3%"));
  assert.ok(oorReason.includes("out of range for 45m"));
  assert.strictEqual(fallback, "manual cooldown");
});

console.log(`\n${"═".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log(`${"═".repeat(50)}`);
if (failed > 0) process.exit(1);
