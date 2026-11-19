import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), "utf8");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name}: ${error.message}`);
  }
}

console.log("\nMeridian v2.1.16 obsolete feature removal");

const indexSource = read("index.js");
const screeningSource = read("tools/screening.js");
const executorSource = read("tools/executor.js");
const definitionsSource = read("tools/definitions.js");
const agentSource = read("agent.js");
const configSource = read("config.js");
const setupSource = read("setup.js");
const dashboardAppSource = read("dashboard/server/src/app.ts");
const dashboardFilesSource = read("dashboard/server/src/files.ts");
const toolNames = (await import("../tools/definitions.js")).tools.map((tool) => tool.function.name);
const { getLaunchpadRejectReason } = await import("../tools/screening.js");

test("retired files and directories are absent", () => {
  for (const relativePath of [
    ".sisyphus",
    "discord-listener",
    "scripts/filter-effectiveness-monitor.js",
    "trade_history",
    "deployer-blacklist.json",
    "strategy-library.js",
    "strategy-library.json",
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, relativePath)), false, `${relativePath} must be absent`);
  }
});

test("Discord source, configuration, and tools are absent", () => {
  const activeSources = [screeningSource, executorSource, definitionsSource, configSource, setupSource, indexSource];
  for (const source of activeSources) {
    assert.doesNotMatch(source, /useDiscordSignals|discordSignalMode|signals\/discord\/candidates|discord_signal/);
  }
});

test("tool registry has 40 unique executor mappings", () => {
  assert.equal(toolNames.length, 40);
  assert.equal(new Set(toolNames).size, 40);
  for (const name of toolNames) {
    assert.match(executorSource, new RegExp(`\\b${name}\\s*:`), `${name} must have an executor mapping`);
  }
});

test("strategy-library tools and runtime context are absent", () => {
  const activeSources = [indexSource, executorSource, definitionsSource, agentSource, dashboardAppSource, dashboardFilesSource];
  for (const source of activeSources) {
    assert.doesNotMatch(source, /strategy-library|add_strategy|list_strategies|get_strategy|set_active_strategy|remove_strategy/);
  }
});

test("manual evolve is absent while automatic evolution remains", () => {
  assert.doesNotMatch(indexSource, /run-manual-evolve-shadow|input === "\/evolve"|Manually trigger threshold evolution/);
  const lessonsSource = read("lessons.js");
  assert.match(lessonsSource, /export const MIN_EVOLVE_POSITIONS/);
  assert.match(lessonsSource, /export function evolveThresholds/);
});

test("dashboard does not expose retired blocklist or strategy surfaces", () => {
  assert.doesNotMatch(dashboardAppSource, /deployer-blacklist|blacklists:\s*\{[^}]*legacy/);
  assert.doesNotMatch(dashboardAppSource, /\/api\/strategies/);
});

test("active trade history and actual strategy authority remain", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "trade-history.js")), true);
  assert.equal(fs.existsSync(path.join(ROOT, "scripts/backfill-trade-history.js")), true);
  assert.match(read("tools/dlmm.js"), /strategy \|\| config\.strategy\.strategy/);
  assert.match(indexSource, /strategy = \$\{config\.strategy\.strategy\}/);
});

test("ordinary launchpad protections remain", () => {
  assert.match(screeningSource, /base_token_launchpad=\[\$\{s\.allowedLaunchpads\.join\(","\)\}\]/);
  const screeningConfig = { allowedLaunchpads: ["allowed.fun"], blockedLaunchpads: ["blocked.fun"] };
  assert.equal(getLaunchpadRejectReason("allowed.fun", screeningConfig), null);
  assert.equal(getLaunchpadRejectReason("other.fun", screeningConfig), "launchpad other.fun not in allow-list");
  assert.equal(getLaunchpadRejectReason("blocked.fun", { allowedLaunchpads: [], blockedLaunchpads: ["blocked.fun"] }), "blocked launchpad (blocked.fun)");
  assert.equal(getLaunchpadRejectReason("other.fun", screeningConfig, { enforceAllowList: false }), null);
});

test("executor config writes honor isolated path overrides", () => {
  assert.match(executorSource, /process\.env\.MERIDIAN_USER_CONFIG_PATH/);
  assert.match(executorSource, /process\.env\.MERIDIAN_GMGN_CONFIG_PATH/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
