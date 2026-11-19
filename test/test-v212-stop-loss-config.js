import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-v212-stop-loss-"));
const configPath = path.join(tmp, "user-config.json");
process.env.MERIDIAN_USER_CONFIG_PATH = configPath;
process.env.MERIDIAN_GMGN_CONFIG_PATH = path.join(tmp, "gmgn-config.json");

function writeJson(value) {
  fs.writeFileSync(configPath, JSON.stringify(value));
}

async function importFresh() {
  return import(`../config.js?v212=${Date.now()}-${Math.random()}`);
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL ${name}: ${error.message}`);
  }
}

console.log("\nMeridian v2.1.2 stop-loss config");

await test("validator accepts only a complete finite equal pair", async () => {
  writeJson({ stopLossPct: -30, emergencyPriceDropPct: -30 });
  const { validateStopLossConfig } = await importFresh();
  assert.deepEqual(validateStopLossConfig({ stopLossPct: -30, emergencyPriceDropPct: -30 }), {
    valid: true,
    config: { stopLossPct: -30, emergencyPriceDropPct: -30 },
    errors: [],
  });
  for (const candidate of [
    { stopLossPct: -30 },
    { stopLossPct: "-30", emergencyPriceDropPct: -30 },
    { stopLossPct: Infinity, emergencyPriceDropPct: Infinity },
    { stopLossPct: -30, emergencyPriceDropPct: -31 },
  ]) {
    assert.equal(validateStopLossConfig(candidate).valid, false);
  }
});

await test("startup accepts equal -30", async () => {
  writeJson({ stopLossPct: -30, emergencyPriceDropPct: -30 });
  const { config } = await importFresh();
  assert.equal(config.management.stopLossPct, -30);
});

await test("startup migrates one finite legacy key in memory", async () => {
  writeJson({ emergencyPriceDropPct: -25 });
  const { config } = await importFresh();
  assert.equal(config.management.stopLossPct, -25);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), { emergencyPriceDropPct: -25 });
});

await test("startup uses the safe product fallback for missing, malformed, nonfinite, and unequal pairs", async () => {
  const inputs = [
    {},
    { stopLossPct: "-30", emergencyPriceDropPct: "-30" },
    "{\"stopLossPct\":1e400,\"emergencyPriceDropPct\":1e400}",
    { stopLossPct: -30, emergencyPriceDropPct: -31 },
  ];
  for (const input of inputs) {
    if (typeof input === "string") fs.writeFileSync(configPath, input);
    else writeJson(input);
    const { config } = await importFresh();
    assert.equal(config.management.stopLossPct, -12);
  }
});

await test("hot reload accepts an equal pair and reports the change", async () => {
  writeJson({ stopLossPct: -12, emergencyPriceDropPct: -12 });
  const { config, reloadManagementConfig } = await importFresh();
  writeJson({ stopLossPct: -30, emergencyPriceDropPct: -30 });
  const result = reloadManagementConfig();
  assert.equal(result.accepted, true);
  assert.equal(result.changed, true);
  assert.equal(result.stopLossPct, -30);
  assert.equal(config.management.stopLossPct, -30);
});

await test("hot reload atomically preserves the last threshold for every rejected pair", async () => {
  writeJson({ stopLossPct: -30, emergencyPriceDropPct: -30 });
  const { config, reloadManagementConfig } = await importFresh();
  const rejected = [
    {},
    { stopLossPct: -20 },
    { stopLossPct: null, emergencyPriceDropPct: null },
    { stopLossPct: "bad", emergencyPriceDropPct: "bad" },
    "{\"stopLossPct\":1e400,\"emergencyPriceDropPct\":1e400}",
    { stopLossPct: -20, emergencyPriceDropPct: -21 },
    "{malformed json",
  ];
  for (const input of rejected) {
    if (typeof input === "string") fs.writeFileSync(configPath, input);
    else writeJson(input);
    const result = reloadManagementConfig();
    assert.equal(result.accepted, false);
    assert.equal(result.changed, false);
    assert.equal(result.stopLossPct, -30);
    assert.equal(config.management.stopLossPct, -30);
  }
});

await test("example mirrors the installed stop-loss policy", async () => {
  const example = JSON.parse(fs.readFileSync(new URL("../user-config.json", import.meta.url), "utf8"));
  assert.equal(example.stopLossPct, example.emergencyPriceDropPct);
  assert.ok(Number.isFinite(example.stopLossPct) && example.stopLossPct < 0);
});

await test("update_config does not advertise stop-loss authority", async () => {
  const { tools } = await import("../tools/definitions.js");
  const updateConfig = tools.find((tool) => tool.function.name === "update_config");
  assert.ok(updateConfig);
  assert.doesNotMatch(updateConfig.function.description, /Management:[^\n]*\bstopLossPct\b/);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
