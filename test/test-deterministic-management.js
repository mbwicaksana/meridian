import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const INDEX_SRC = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");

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

console.log("\n📦 deterministic management");

test("index.js defines executeManagementActions", () => {
  assert.ok(INDEX_SRC.includes("async function executeManagementActions("), "index.js should define executeManagementActions");
});

test("CLOSE and CLAIM actions use executeTool directly", () => {
  const fnStart = INDEX_SRC.indexOf("async function executeManagementActions(");
  const fnBlock = INDEX_SRC.slice(fnStart, INDEX_SRC.indexOf("\n}", fnStart));
  assert.ok(fnBlock.includes('executeTool("close_position"'), "CLOSE should call executeTool(close_position)");
  assert.ok(fnBlock.includes('executeTool("claim_fees"'), "CLAIM should call executeTool(claim_fees)");
});

test("INSTRUCTION actions still invoke agentLoop", () => {
  const fnStart = INDEX_SRC.indexOf("async function executeManagementActions(");
  const fnBlock = INDEX_SRC.slice(fnStart, INDEX_SRC.indexOf("\n}", fnStart));
  assert.ok(fnBlock.includes("instructionPositions"), "helper should separate instruction positions");
  assert.ok(fnBlock.includes("agentLoop(`"), "INSTRUCTION path should still invoke agentLoop");
});

test("runManagementCycle uses executeManagementActions instead of direct management LLM block", () => {
  assert.ok(INDEX_SRC.includes("const content = await executeManagementActions(actionPositions, actionMap, { liveMessage, cur });"), "runManagementCycle should delegate execution to executeManagementActions");
});

test("management display joins exact tracked address without mutating pair", () => {
  const helperStart = INDEX_SRC.indexOf("export function displayManagementPair(");
  const helper = INDEX_SRC.slice(helperStart, helperStart + 700);
  assert.ok(helper.includes("getTrackedPosition(address)"), "display helper should join through exact position address");
  assert.ok(helper.includes('tracked?.entry_source === "opportunity_poller"'), "only exact opportunity source should be marked");
  assert.ok(helper.includes('`⚡ ${position.pair}`'), "marker should be presentation-only");
  assert.ok(!helper.includes("position.pair ="), "canonical pair must not be mutated");
});

test("management report, instruction, close, and claim surfaces use display helper", () => {
  assert.ok(INDEX_SRC.includes("display_pair: displayManagementPair(p)"), "management report should derive display pair");
  assert.ok(INDEX_SRC.includes("`POSITION: ${displayManagementPair(p)} (${p.position})`"), "instruction prompt should use display pair");
  assert.ok(INDEX_SRC.includes("formatCloseExecutionResult(displayPair"), "close status should use display pair");
  assert.ok(INDEX_SRC.includes('`${displayPair}: ${ok ? "fees claimed"'), "claim status should use display pair");
});

test("exposure repair copies staged entry provenance", () => {
  const start = INDEX_SRC.indexOf("function repairPositionFromExposure(");
  const block = INDEX_SRC.slice(start, start + 2600);
  assert.ok(block.includes("exposure.entry_provenance"), "repair should read exposure provenance");
  assert.ok(block.includes("entry_source: entryProvenance.entry_source"), "repair should project entry source");
  assert.ok(block.includes("opportunity_evidence_fingerprint"), "repair should project opportunity proof");
});

console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total`);
process.exit(failed > 0 ? 1 : 0);
