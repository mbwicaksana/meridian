import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const INDEX_SRC = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
const CONFIG_SRC = fs.readFileSync(path.join(ROOT, "config.js"), "utf8");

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

console.log("\n📦 opportunity poller");

test("config defaults opportunity poller to disabled", () => {
  assert.ok(CONFIG_SRC.includes("enabled: u.opportunityEnabled ?? false"), "opportunity poller should default disabled");
  assert.ok(CONFIG_SRC.includes("pollIntervalSec: Number(u.opportunityPollIntervalSec ?? 45)"), "opportunity poller should default to 45s");
});

test("index.js defines runOpportunityPollerCycle", () => {
  assert.ok(INDEX_SRC.includes("async function runOpportunityPollerCycle()"), "index.js should define runOpportunityPollerCycle");
  assert.ok(INDEX_SRC.includes("config.opportunity?.enabled !== true"), "poller should early-return when disabled");
});

test("opportunity poller reuses candidates and structured score", () => {
  const fnStart = INDEX_SRC.indexOf("async function runOpportunityPollerCycle()");
  const fnBlock = INDEX_SRC.slice(fnStart, fnStart + 5000);
  assert.ok(fnBlock.includes("getTopCandidates({ limit, consumer"), "poller should reuse getTopCandidates");
  assert.ok(fnBlock.includes("scoreOpportunity(pool)"), "poller should compute structured opportunity score");
  assert.ok(fnBlock.includes('score.status !== "available"'), "unavailable scores should fail closed");
  assert.ok(fnBlock.includes("checkSmartWalletsOnPool"), "poller should inspect smart wallets for bonus");
});

test("opportunity poller triggers screening, not direct deploy", () => {
  const fnStart = INDEX_SRC.indexOf("async function runOpportunityPollerCycle()");
  const fnBlock = INDEX_SRC.slice(fnStart, INDEX_SRC.indexOf("function stopCronJobs", fnStart));
  assert.ok(fnBlock.includes('await runScreeningCycle({ caller: "opportunity", opportunityTrigger, structured: true })'), "poller should await the guarded structured screening cycle with operator notifications enabled");
  assert.equal(fnBlock.includes('runScreeningCycle({ silent: true, caller: "opportunity"'), false);
  assert.ok(fnBlock.indexOf('checkScreeningBlackout("opportunity")') < fnBlock.indexOf("getTopCandidates("), "blackout should precede opportunity discovery");
  assert.ok(fnBlock.includes("decideOpportunityTrigger"), "trigger decision should be mode-aware");
  assert.ok(!fnBlock.includes('executeTool("deploy_position"'), "poller should not deploy directly");
});

test("busy polls skip before trigger creation", () => {
  const fnStart = INDEX_SRC.indexOf("async function runOpportunityPollerCycle()");
  const fnBlock = INDEX_SRC.slice(fnStart, fnStart + 9500);
  const triggerBuild = fnBlock.indexOf("buildOpportunityTrigger(");
  for (const reason of ["opportunity_busy", "management_busy", "screening_busy", "entry_busy"]) {
    assert.ok(fnBlock.includes(`opportunityPollSkip("${reason}")`), `busy reason ${reason} should be emitted`);
    assert.ok(fnBlock.indexOf(`opportunityPollSkip("${reason}")`) < triggerBuild, `${reason} should precede trigger creation`);
  }
});

test("trigger handoff is bounded, immutable, hashed, and replay keyed", () => {
  assert.ok(INDEX_SRC.includes("validateOpportunityTrigger(trigger)"), "trigger schema should be validated");
  assert.ok(INDEX_SRC.includes("return deepFreeze(trigger)"), "trigger should be deeply immutable");
  assert.ok(INDEX_SRC.includes('createHash("sha256")'), "evidence and config revisions should use SHA-256");
  assert.ok(INDEX_SRC.includes("trigger.candidate_pool, trigger.candidate_base_mint, trigger.evidence_fingerprint, trigger.config_revision"), "replay key should use exact PRD tuple");
  assert.ok(INDEX_SRC.includes("Date.now() + OPPORTUNITY_RETRY_MS"), "transient replay should use the shared five-minute cooldown");
});

test("screening force-refreshes and prioritizes the exact candidate", () => {
  const start = INDEX_SRC.indexOf("export async function runScreeningCycle");
  const block = INDEX_SRC.slice(start, INDEX_SRC.indexOf("function evaluatePnlPollPosition", start));
  assert.ok(block.includes("forceFresh: Boolean(opportunityTrigger)"), "opportunity screening should force fresh discovery");
  assert.ok(block.includes("candidates = [exact, ...candidates.slice(0, exactIndex), ...candidates.slice(exactIndex + 1)]"), "exact candidate should be first without reordering fallbacks");
  assert.ok(block.includes("Date.parse(exactGeneration.completed_at)") && block.includes("if (exact)") && block.includes("age > 60_000"), "exact-only refresh must use the original 60 second completed-evaluation clock, not rank age");
  assert.ok(block.includes("toolExecutionContext"), "deploy should receive trusted execution context");
  assert.ok(block.includes("buildOpportunityEntryProvenance("), "trusted helper should assign complete exact/fallback provenance");
  assert.ok(block.includes("structuredResult.exact_candidate.block_class"), "fallback provenance should persist the exact candidate block class");
});

test("structured result is derived from deploy tool callbacks", () => {
  assert.ok(INDEX_SRC.includes("function buildOpportunityScreeningResult("), "structured result builder should exist");
  assert.ok(INDEX_SRC.includes("deployAttempts.push(attempt)"), "actual deploy results should populate attempts");
  assert.ok(INDEX_SRC.includes("wantsStructured ? structuredResult"), "legacy callers should retain string reports while structured callers opt in");
});

test("startCronJobs stores and stopCronJobs clears opportunity interval", () => {
  assert.ok(INDEX_SRC.includes("_cronTasks._opportunityPollInterval = opportunityPollInterval"), "startCronJobs should store opportunity interval");
  assert.ok(INDEX_SRC.includes("if (_cronTasks._opportunityPollInterval) clearInterval(_cronTasks._opportunityPollInterval);"), "stopCronJobs should clear opportunity interval");
});

console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
process.exit(failed > 0 ? 1 : 0);
