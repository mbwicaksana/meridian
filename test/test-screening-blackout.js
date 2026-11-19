import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, validateScreeningBlackoutConfig } from "../config.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SCREENING_BLACKOUT_BLOCK_CODE,
  SCREENING_BLACKOUT_INVALID_CODE,
  evaluateScreeningBlackout,
  filterBlackoutEntryTools,
  toScreeningBlackoutBlock,
} from "../screening-blackout.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
config.screeningBlackout = validateScreeningBlackoutConfig({ screeningBlackoutEnabled: true });
const disabled = validateScreeningBlackoutConfig({});
assert.equal(evaluateScreeningBlackout("2026-08-07T18:30:00Z", disabled).blocked, false);
assert.equal(evaluateScreeningBlackout(NaN, disabled).blocked, false);
for (const raw of [{ screeningBlackoutEnabled: "false" }, { screeningBlackoutStart: "24:00" },
  { screeningBlackoutStart: "04:00" }, { screeningBlackoutTimezone: "invalid" }]) assert.throws(() => validateScreeningBlackoutConfig(raw));
const overnight = validateScreeningBlackoutConfig({ screeningBlackoutEnabled: true,
  screeningBlackoutTimezone: "UTC", screeningBlackoutStart: "23:30", screeningBlackoutEnd: "02:15" });
assert.equal(evaluateScreeningBlackout("2026-10-02T23:30:00Z", overnight).resumes_at, "2026-10-03T02:15:00.000Z");
assert.equal(evaluateScreeningBlackout("2026-10-03T02:15:00Z", overnight).blocked, false);
const dst = { ...overnight, timezone: "America/New_York", start: "01:00", end: "04:00" };
assert.equal(evaluateScreeningBlackout("2026-03-08T06:00:00Z", dst).resumes_at, "2026-03-08T08:00:00.000Z");
assert.match(toScreeningBlackoutBlock(evaluateScreeningBlackout("2026-10-02T23:30:00Z", overnight)).reason, /23:30 to 02:15 UTC/);
config.screeningBlackout = disabled;
assert.equal(filterBlackoutEntryTools([{ function: { name: "deploy_position" } }], new Set(["deploy_position"]), "2026-08-07T18:30:00Z").length, 1);
config.screeningBlackout = validateScreeningBlackoutConfig({ screeningBlackoutEnabled: true });
const POLICY_URL = pathToFileURL(path.join(ROOT, "screening-blackout.js")).href;
const INDEX_URL = pathToFileURL(path.join(ROOT, "index.js")).href;
const EXECUTOR_URL = pathToFileURL(path.join(ROOT, "tools/executor.js")).href;
const DLMM_URL = pathToFileURL(path.join(ROOT, "tools/dlmm.js")).href;

function fixedDatePrelude(instant) {
  return `
    const RealDate = Date;
    const fixedMs = RealDate.parse(${JSON.stringify(instant)});
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [fixedMs])); }
      static now() { return fixedMs; }
    };
  `;
}

function runNode(source, { cwd = ROOT, env = {} } = {}) {
  source = `const { config: blackoutConfig, validateScreeningBlackoutConfig: validateBlackout } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "config.js")).href)}); blackoutConfig.screeningBlackout = validateBlackout({screeningBlackoutEnabled: true});\n` + source;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

const boundaries = [
  ["2026-08-07T17:59:59.999Z", false, "00:59:59.999"],
  ["2026-08-07T18:00:00.000Z", true, "01:00:00.000"],
  ["2026-08-07T20:59:59.999Z", true, "03:59:59.999"],
  ["2026-08-07T21:00:00.000Z", false, "04:00:00.000"],
];

for (const [instant, blocked, localTime] of boundaries) {
  const decision = evaluateScreeningBlackout(instant);
  assert.equal(decision.valid, true);
  assert.equal(decision.blocked, blocked);
  assert.equal(decision.local_time, localTime);
  assert.equal(decision.timezone, "Asia/Jakarta");
  assert.equal(decision.block_code, blocked ? SCREENING_BLACKOUT_BLOCK_CODE : null);
  assert.equal(toScreeningBlackoutBlock(decision)?.blocked ?? false, blocked);
}

assert.equal(evaluateScreeningBlackout("invalid").block_code, SCREENING_BLACKOUT_INVALID_CODE);
assert.equal(evaluateScreeningBlackout("2026-08-08T01:30:00").block_code, SCREENING_BLACKOUT_INVALID_CODE);
assert.equal(toScreeningBlackoutBlock(evaluateScreeningBlackout(Number.NaN)).blocked, true);
assert.equal(evaluateScreeningBlackout("2026-08-07T18:00:00.000Z").resumes_at, "2026-08-07T21:00:00.000Z");
assert.equal(Object.isFrozen(evaluateScreeningBlackout("2026-08-07T18:00:00.000Z")), true);

for (const tz of ["UTC", "Asia/Jakarta", "America/New_York"]) {
  const output = runNode(`
    const { evaluateScreeningBlackout } = await import(${JSON.stringify(POLICY_URL)});
    process.stdout.write(JSON.stringify(evaluateScreeningBlackout("2026-08-07T18:00:00.000Z")));
  `, { env: { TZ: tz } });
  const decision = JSON.parse(output);
  assert.equal(decision.blocked, true);
  assert.equal(decision.local_time, "01:00:00.000");
  assert.equal(decision.resumes_at, "2026-08-07T21:00:00.000Z");
}

const screeningOutput = runNode(`
  ${fixedDatePrelude("2026-08-07T18:30:00.000Z")}
  globalThis.fetch = async () => { throw new Error("NETWORK_CALLED"); };
  const { runScreeningCycle } = await import(${JSON.stringify(INDEX_URL)});
  const report = await runScreeningCycle({ silent: true, caller: "test" });
  process.stdout.write("RESULT=" + JSON.stringify(report));
`, { env: { TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "" } });
assert.match(JSON.parse(screeningOutput.slice(screeningOutput.lastIndexOf("RESULT=") + 7)), /screening blackout active/);

const mixedDefinitions = ["close_position", "deploy_position", "get_top_candidates", "search_pools", "get_token_info", "get_token_holders"]
  .map((name) => ({ function: { name } }));
const mixedTools = filterBlackoutEntryTools(
  mixedDefinitions,
  new Set(["deploy_position", "get_top_candidates", "search_pools", "get_token_info", "get_token_holders"]),
  "2026-08-07T18:30:00.000Z",
).map((tool) => tool.function.name);
assert.ok(mixedTools.includes("close_position"));
for (const blockedTool of ["deploy_position", "get_top_candidates", "search_pools", "get_token_info", "get_token_holders"]) {
  assert.equal(mixedTools.includes(blockedTool), false, `${blockedTool} must be withheld during blackout`);
}
const agentSource = fs.readFileSync(path.join(ROOT, "agent.js"), "utf8");
assert.ok(agentSource.includes("return filterBlackoutEntryTools(selected, BLACKOUT_ENTRY_TOOLS)"));
assert.equal(agentSource.includes("export function getToolsForRole"), false);

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-screening-blackout-"));
try {
  const configPath = path.join(directory, "user-config.json");
  const lessonsPath = path.join(directory, "lessons.json");
  const statePath = path.join(directory, "state.json");
  const poolMemoryPath = path.join(directory, "pool-memory.json");
  fs.writeFileSync(configPath, JSON.stringify({}));
  fs.writeFileSync(lessonsPath, JSON.stringify({ lessons: [], performance: [], performance_pending: [] }));
  fs.writeFileSync(statePath, JSON.stringify({ positions: {} }));
  fs.writeFileSync(poolMemoryPath, JSON.stringify({ pools: {} }));
  const env = {
    DRY_RUN: "true",
    MERIDIAN_USER_CONFIG_PATH: configPath,
    MERIDIAN_LESSONS_PATH: lessonsPath,
    MERIDIAN_STATE_PATH: statePath,
    MERIDIAN_POOL_MEMORY_PATH: poolMemoryPath,
    WALLET_PRIVATE_KEY: "",
    RPC_URL: "",
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_CHAT_ID: "",
  };

  const directOutput = runNode(`
    ${fixedDatePrelude("2026-08-07T18:30:00.000Z")}
    globalThis.fetch = async () => { throw new Error("NETWORK_CALLED"); };
    const { deployPosition } = await import(${JSON.stringify(DLMM_URL)});
    const result = await deployPosition({ pool_address: "invalid", amount_y: 0.5, bins_below: 40, bins_above: 0 });
    process.stdout.write("RESULT=" + JSON.stringify(result));
  `, { cwd: directory, env });
  const direct = JSON.parse(directOutput.slice(directOutput.lastIndexOf("RESULT=") + 7));
  assert.equal(direct.blocked, true);
  assert.equal(direct.block_code, SCREENING_BLACKOUT_BLOCK_CODE);

  const executorOutput = runNode(`
    ${fixedDatePrelude("2026-08-07T18:30:00.000Z")}
    globalThis.fetch = async () => { throw new Error("NETWORK_CALLED"); };
    const { executeTool } = await import(${JSON.stringify(EXECUTOR_URL)});
    const deploy = await executeTool("deploy_position", { pool_address: "invalid", amount_y: 0.5, bins_below: 40, bins_above: 0 });
    const discovery = await executeTool("get_top_candidates", { limit: 5 });
    const close = await executeTool("close_position", { position_address: "position-close" });
    const claim = await executeTool("claim_fees", { position_address: "position-claim" });
    const swap = await executeTool("swap_token", { input_mint: "SOL", output_mint: "token", amount: 0.1 });
    process.stdout.write("RESULT=" + JSON.stringify({ deploy, discovery, close, claim, swap }));
  `, { cwd: directory, env });
  const results = JSON.parse(executorOutput.slice(executorOutput.lastIndexOf("RESULT=") + 7));
  assert.equal(results.deploy.block_code, SCREENING_BLACKOUT_BLOCK_CODE);
  assert.equal(results.discovery.block_code, SCREENING_BLACKOUT_BLOCK_CODE);
  assert.equal(results.close.dry_run, true);
  assert.equal(results.claim.dry_run, true);
  assert.equal(results.swap.dry_run, true);
  for (const result of [results.close, results.claim, results.swap]) {
    assert.notEqual(result.block_code, SCREENING_BLACKOUT_BLOCK_CODE);
  }
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}

const indexSource = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
const opportunityStart = indexSource.indexOf("async function runOpportunityPollerCycle()");
const opportunityEnd = indexSource.indexOf("function stopCronJobs", opportunityStart);
const opportunityBody = indexSource.slice(opportunityStart, opportunityEnd);
assert.ok(opportunityBody.indexOf('checkScreeningBlackout("opportunity")') < opportunityBody.indexOf("getTopCandidates("));

const screeningStart = indexSource.indexOf("export async function runScreeningCycle");
const screeningEnd = indexSource.indexOf("function evaluatePnlPollPosition", screeningStart);
const screeningBody = indexSource.slice(screeningStart, screeningEnd);
assert.ok(screeningBody.indexOf("checkScreeningBlackout(caller)") < screeningBody.indexOf("_screeningBusy = true"));

const managementStart = indexSource.indexOf("export async function runManagementCycle");
const managementEnd = indexSource.indexOf("export async function runScreeningCycle", managementStart);
const managementBody = indexSource.slice(managementStart, managementEnd);
assert.equal(managementBody.includes("checkScreeningBlackout("), false);
assert.ok(managementBody.includes('runScreeningCycle({ caller: "management_no_positions" })'));
assert.ok(managementBody.includes('runScreeningCycle({ caller: "management_available_slot" })'));

const dlmmSource = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
const deployStart = dlmmSource.indexOf("export async function deployPosition");
const deployEnd = dlmmSource.indexOf("export async function getPositionPnl", deployStart);
const deployBody = dlmmSource.slice(deployStart, deployEnd);
assert.ok(deployBody.includes('getDeployBlackoutBlock("deployPosition")'));
assert.ok(deployBody.includes('getDeployBlackoutBlock("deployPositionUnlocked")'));
assert.ok(deployBody.includes("assertDeployOutsideBlackout();"));
assert.ok(deployBody.indexOf("assertDeployOutsideBlackout();") < deployBody.indexOf("initializePositionAndAddLiquidityByStrategy("));
assert.ok(deployBody.indexOf("assertDeployOutsideBlackout();") < deployBody.indexOf("createExtendedEmptyPosition("));

const executorSource = fs.readFileSync(path.join(ROOT, "tools/executor.js"), "utf8");
const blackoutGuard = executorSource.indexOf("const blackoutDecision = evaluateScreeningBlackout()");
assert.ok(blackoutGuard >= 0);
assert.ok(executorSource.includes("SCREENING_BLACKOUT_DEPLOY_BLOCKED"));
assert.ok(executorSource.includes("SCREENING_DISCOVERY_TOOLS"));

console.log("screening blackout tests passed");
