import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (relativePath) => JSON.parse(fs.readFileSync(path.join(root, relativePath), "utf8"));

for (const relativePath of [
  "package.json",
  "package-lock.json",
  "dashboard/package.json",
  "dashboard/package-lock.json",
  "dashboard/client/package.json",
  "dashboard/server/package.json",
]) {
  assert.equal(readJson(relativePath).version, "1.2.1", `${relativePath} must identify release 1.2.1`);
}

const rootLock = readJson("package-lock.json");
assert.equal(rootLock.packages[""].version, "1.2.1");

const dashboardLock = readJson("dashboard/package-lock.json");
assert.equal(dashboardLock.packages[""].version, "1.2.1");
assert.equal(dashboardLock.packages.client.version, "1.2.1");
assert.equal(dashboardLock.packages.server.version, "1.2.1");
for (const file of ["package.json", "dashboard/package.json", "dashboard/server/package.json"]) {
  assert.equal(readJson(file).engines.node, ">=22.13.0", "observation storage needs node:sqlite");
}
assert.equal(rootLock.packages[""].engines.node, ">=22.13.0");
assert.equal(dashboardLock.packages[""].engines.node, ">=22.13.0");
assert.equal(dashboardLock.packages.server.engines.node, ">=22.13.0");

const { VERSION } = await import(path.join(root, "version.js"));
assert.equal(VERSION, "1.2.1", "runtime version must resolve from the current package release");
const { ACTIVE_POSITION_TIER_MAX_POSITIONS, REMAINING_SLOTS_MAX_POSITIONS, REMAINING_SLOTS_MIN_POSITIONS } = await import(path.join(root, "deploy-sizing.js"));
assert.equal(ACTIVE_POSITION_TIER_MAX_POSITIONS, 8);
assert.equal(REMAINING_SLOTS_MIN_POSITIONS, 1);
assert.equal(REMAINING_SLOTS_MAX_POSITIONS, Number.MAX_SAFE_INTEGER);
const example = readJson("user-config.json");
assert.equal(example.activePositionTierSizingEnabled, false);
assert.ok(example.maxPositions > 0);
assert.ok(example.minFeeActiveTvlRatio >= 0);
assert.ok(example.minAgeBeforeYieldCheck >= 0);
assert.ok(example.trailingTriggerPct > 0);
assert.ok(example.trailingDropPct > 0);

const gmgnExample = readJson("gmgn-config.json");
assert.ok(gmgnExample.maxSniperCount >= 0);
assert.ok(["off", "live"].includes(gmgnExample.sniperCountMode));

console.log("v1.2.1 current-version tests passed");
