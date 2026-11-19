import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CONFIG_PATH = path.join(ROOT, "user-config.json");
const originalConfig = fs.readFileSync(CONFIG_PATH, "utf8");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ❌ ${name}`);
    console.log(`     ${error.message}`);
  }
}

function importFreshConfig() {
  const fileUrl = pathToFileURL(path.join(ROOT, "config.js"));
  fileUrl.search = `ts=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return import(fileUrl.href);
}

console.log("\n📦 cooldown config compatibility");

try {
  const parsed = JSON.parse(originalConfig);
  parsed.repeatDeployCooldownEnabled = false;
  parsed.repeatDeployCooldownTriggerCount = 7;
  parsed.repeatDeployCooldownHours = 99;
  parsed.repeatDeployCooldownScope = "both";
  parsed.repeatDeployCooldownMinFeeEarnedPct = 12.5;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(parsed, null, 2));

  const { config } = await importFreshConfig();

  test("legacy repeat deploy cooldown keys still load from user-config.json", () => {
    assert.strictEqual(config.management.repeatDeployCooldownEnabled, false);
    assert.strictEqual(config.management.repeatDeployCooldownTriggerCount, 7);
    assert.strictEqual(config.management.repeatDeployCooldownHours, 99);
    assert.strictEqual(config.management.repeatDeployCooldownScope, "both");
    assert.strictEqual(config.management.repeatDeployCooldownMinFeeEarnedPct, 12.5);
  });

  test("legacy repeat deploy cooldown keys are marked as compatibility-only state", () => {
    assert.ok(Object.hasOwn(config.management, "repeatDeployCooldownEnabled"));
    assert.ok(Object.hasOwn(config.management, "repeatDeployCooldownTriggerCount"));
    assert.ok(Object.hasOwn(config.management, "repeatDeployCooldownHours"));
    assert.ok(Object.hasOwn(config.management, "repeatDeployCooldownScope"));
    assert.ok(Object.hasOwn(config.management, "repeatDeployCooldownMinFeeEarnedPct"));
  });
} finally {
  fs.writeFileSync(CONFIG_PATH, originalConfig);
}

if (failed > 0) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}

console.log(`\n${passed} test(s) passed`);
