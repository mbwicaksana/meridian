import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
const managementStart = source.indexOf("export async function runManagementCycle");
const managementEnd = source.indexOf("const OPPORTUNITY_RESULT_VALUES", managementStart);
const management = source.slice(managementStart, managementEnd);
assert.doesNotMatch(management, /createLiveMessage\("🔄 Management Cycle"/);
assert.match(management, /sendMessage\(`🔄 Management Cycle/);
assert.match(management, /Final cycle notification delivered: 🔄 Management Cycle message_id=/);

const screeningStart = source.indexOf("export async function runScreeningCycle");
const screeningEnd = source.indexOf("function evaluatePnlPollPosition", screeningStart);
const screening = source.slice(screeningStart, screeningEnd);
assert.doesNotMatch(screening, /createLiveMessage\("🔍 Screening Cycle"/);
assert.match(screening, /sendMessage\(`🔍 Screening Cycle/);
assert.match(screening, /Final cycle notification delivered: 🔍 Screening Cycle message_id=/);

console.log("single cycle notification tests passed");
