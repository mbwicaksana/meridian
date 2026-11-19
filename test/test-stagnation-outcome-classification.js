import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeOutcomeCode } from "../filter-snapshot.js";
import { repairStagnationOutcomes } from "../scripts/repair-stagnation-outcomes.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");

// ── A. The trigger snapshot must carry the structured classification ──────────

test("A1 buildTriggerSnapshot writes close_class and decision_code from the action", () => {
  const source = read("index.js");
  const start = source.indexOf("export function buildTriggerSnapshot(");
  assert.ok(start > 0, "buildTriggerSnapshot must exist");
  const block = source.slice(start, source.indexOf("\nfunction ", start + 10));
  assert.match(block, /close_class: action\?\.close_class \?\? null/,
    "the stagnation rule's close_class must reach the snapshot");
  assert.match(block, /decision_code: action\?\.decision_code \?\? null/,
    "a structured decision_code must reach the snapshot");
  // The settlement telemetry reads these exact unprefixed keys.
  const telemetry = read("tools/dlmm.js");
  assert.match(telemetry, /triggerSnapshot\?\.close_class/);
  assert.match(telemetry, /triggerSnapshot\?\.decision_code/);
});

test("A2 the stagnation rule still emits close_class, and no earlier rule is altered", () => {
  const source = read("index.js");
  assert.match(source, /rule: 6,\s*\n\s*reason: stagnation\.reason,\s*\n\s*close_class: "STAGNATION"/,
    "rule 6 must keep emitting STAGNATION");
  // Rules 3, 4 and 5 are deliberately untouched by this change.
  for (const rule of [3, 4, 5]) assert.ok(source.includes(`rule: ${rule},`), `rule ${rule} must still exist`);
});

// ── B. STAGNATION must be classifiable, structurally and from text ────────────

test("B1 a structured STAGNATION close_class normalizes to STAGNATION", () => {
  assert.equal(normalizeOutcomeCode({ close_class: "STAGNATION" }), "STAGNATION");
  assert.equal(normalizeOutcomeCode({ decision_code: "STAGNATION" }), "STAGNATION");
  assert.equal(normalizeOutcomeCode({ decision_code: "STAGNATION_CHECK" }), "STAGNATION");
  assert.equal(normalizeOutcomeCode({ trigger_snapshot: { trigger_exit_action: "STAGNATION" } }), "STAGNATION");
  assert.equal(normalizeOutcomeCode({ close_class: "stagnation" }), "STAGNATION", "case is normalized");
});

test("B2 the real stagnation reason text no longer falls through to UNKNOWN", () => {
  for (const text of [
    "Stagnation exit: peak 0.54% < 1% for 105m (>= 105m)",
    "Stagnation exit: peak 0.33% < 1% for 553m (>= 105m)",
  ]) {
    assert.equal(normalizeOutcomeCode({ close_reason: text }), "STAGNATION", text);
    assert.equal(normalizeOutcomeCode({ trigger_snapshot: { trigger_reason: text } }), "STAGNATION", text);
  }
});

test("B3 structured classification still outranks text, and unrelated closes are unchanged", () => {
  // A structured code must win over contradicting text.
  assert.equal(normalizeOutcomeCode({ close_class: "STOP_LOSS", close_reason: "Stagnation exit: peak 0.5%" }), "STOP_LOSS");
  // Every pre-existing mapping must be preserved exactly.
  assert.equal(normalizeOutcomeCode({ close_reason: "Stop loss: PnL -30%" }), "STOP_LOSS");
  assert.equal(normalizeOutcomeCode({ close_reason: "Trailing TP: peak 5% -> 3%" }), "TRAILING_TP");
  assert.equal(normalizeOutcomeCode({ close_reason: "low yield" }), "LOW_YIELD");
  assert.equal(normalizeOutcomeCode({ close_reason: "pumped far above range" }), "PUMPED_ABOVE_RANGE");
  assert.equal(normalizeOutcomeCode({ close_reason: "Out of range for 90m" }), "OUT_OF_RANGE");
  assert.equal(normalizeOutcomeCode({ close_class: "MANUAL" }), "MANUAL");
  // Genuinely unclassifiable closes must remain UNKNOWN, not be guessed.
  assert.equal(normalizeOutcomeCode({ close_reason: "User requested to close all positions" }), "UNKNOWN");
  assert.equal(normalizeOutcomeCode({ close_reason: "authoritative closed-position reconciliation after restart" }), "UNKNOWN");
  assert.equal(normalizeOutcomeCode({}), "UNKNOWN");
});

// ── C. An operator or LLM close must be able to state its classification ──────

test("C1 close_position accepts close_class and promotes it into the snapshot", () => {
  const source = read("tools/dlmm.js");
  assert.match(source, /export async function closePosition\(\{ position_address, reason, close_class = null/,
    "close_position must accept a structured close_class");
  assert.match(source, /const suppliedCloseClass = typeof close_class === "string"/);
  // It must reach the snapshot the telemetry reads, without overwriting a machine snapshot.
  assert.match(source, /close_class: trigger_snapshot\.close_class \?\? suppliedCloseClass/,
    "an existing machine classification must win over a supplied one");
  assert.match(source, /close_class: productivity_close_class \?\? suppliedCloseClass/,
    "the productivity job must also receive the classification");
});

test("C2 the tool schema exposes a bounded close_class enum", async () => {
  const { tools } = await import("../tools/definitions.js");
  const close = tools.find((tool) => tool.function?.name === "close_position");
  assert.ok(close, "close_position tool must exist");
  const property = close.function.parameters.properties.close_class;
  assert.ok(property, "close_class must be exposed to the model");
  assert.deepEqual(property.enum,
    ["MANUAL", "LOW_YIELD", "OUT_OF_RANGE", "PUMPED_ABOVE_RANGE", "STOP_LOSS", "TAKE_PROFIT", "STAGNATION"]);
  // Every enum member must be understood by the normalizer; no dead values.
  for (const value of property.enum) {
    assert.notEqual(normalizeOutcomeCode({ close_class: value }), "UNKNOWN", `${value} must be classifiable`);
  }
  assert.deepEqual(close.function.parameters.required, ["position_address"],
    "close_class stays optional so existing callers are unaffected");
});

// ── D. The repair must be evidence-bound, reversible and narrow ───────────────

function historyFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "stagnation-repair-"));
  const records = path.join(base, "records", "2026", "08");
  fs.mkdirSync(records, { recursive: true });
  const write = (name, close) => fs.writeFileSync(path.join(records, `${name}.json`),
    JSON.stringify({ schema_version: 1, position: name, market: {}, deploy: {}, close }, null, 2));
  write("stagnation-a", { outcome_code: "UNKNOWN", close_class: null, decision_code: null,
    close_reason: "Stagnation exit: peak 0.54% < 1% for 105m (>= 105m)", recorded_at: "2026-08-20T00:00:00Z",
    trigger_snapshot: { trigger_rule: 6 }, settlement: { pnl_usd: -1.25, status: "authoritative" } });
  write("stagnation-b", { outcome_code: "UNKNOWN", close_class: null, decision_code: null,
    close_reason: "Stagnation exit: peak 0.33% < 1% for 553m (>= 105m)", recorded_at: "2026-08-21T00:00:00Z",
    trigger_snapshot: { trigger_rule: 6 }, settlement: { pnl_usd: 0.5, status: "authoritative" } });
  // No snapshot: the crash-reconciliation shape. Unrecoverable by design.
  write("reconciled", { outcome_code: "UNKNOWN", close_class: null, decision_code: null,
    close_reason: "authoritative closed-position reconciliation after restart", recorded_at: "2026-08-22T00:00:00Z",
    trigger_snapshot: null, settlement: { pnl_usd: 2, status: "authoritative" } });
  // Chat-requested close: reason text alone must never be promoted.
  write("chat-close", { outcome_code: "UNKNOWN", close_class: null, decision_code: null,
    close_reason: "User requested to close all positions", recorded_at: "2026-08-23T00:00:00Z",
    trigger_snapshot: null, settlement: { pnl_usd: 3, status: "authoritative" } });
  // Rule 6 but a contradicting reason: evidence disagrees, so it is left alone.
  write("rule6-other-reason", { outcome_code: "UNKNOWN", close_class: null, decision_code: null,
    close_reason: "something else entirely", recorded_at: "2026-08-24T00:00:00Z",
    trigger_snapshot: { trigger_rule: 6 }, settlement: { pnl_usd: 1, status: "authoritative" } });
  // Stagnation text but a different rule: also left alone.
  write("wrong-rule", { outcome_code: "UNKNOWN", close_class: null, decision_code: null,
    close_reason: "Stagnation exit: peak 0.2% < 1% for 105m (>= 105m)", recorded_at: "2026-08-25T00:00:00Z",
    trigger_snapshot: { trigger_rule: 5 }, settlement: { pnl_usd: 1, status: "authoritative" } });
  // Already classified: never touched.
  write("already-trailing", { outcome_code: "TRAILING_TP", close_class: "TRAILING_TP", decision_code: "TRAILING_TP",
    close_reason: "Trailing TP", recorded_at: "2026-08-26T00:00:00Z",
    trigger_snapshot: { trigger_rule: "exit" }, settlement: { pnl_usd: 4, status: "authoritative" } });
  return { base, records };
}

const readRecord = (records, name) => JSON.parse(fs.readFileSync(path.join(records, `${name}.json`), "utf8"));

test("D1 a dry run reports the repair set and writes nothing", async () => {
  const { base, records } = historyFixture();
  try {
    const before = fs.readFileSync(path.join(records, "stagnation-a.json"), "utf8");
    const result = await repairStagnationOutcomes({ historyPathOverride: base });
    assert.equal(result.mode, "dry_run");
    assert.equal(result.examined, 7);
    assert.equal(result.would_repair, 2, "only the two evidence-backed stagnation closes");
    assert.equal(result.left_unknown.no_stagnation_rule_evidence, 3, "no snapshot, wrong rule");
    assert.equal(result.left_unknown.reason_text_mismatch, 1);
    assert.equal(fs.readFileSync(path.join(records, "stagnation-a.json"), "utf8"), before, "dry run must not write");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("D2 a write repairs only the classification and backs up first", async () => {
  const { base, records } = historyFixture();
  try {
    const before = readRecord(records, "stagnation-a");
    const result = await repairStagnationOutcomes({ historyPathOverride: base, write: true, log: { error() {} } });
    assert.equal(result.mode, "write");
    assert.equal(result.repaired, 2);
    assert.ok(fs.existsSync(result.backup), "a backup directory must exist");
    assert.equal(fs.readdirSync(result.backup).length, 2, "every rewritten record is backed up");

    const after = readRecord(records, "stagnation-a");
    assert.equal(after.close.outcome_code, "STAGNATION");
    assert.equal(after.close.close_class, "STAGNATION");
    assert.equal(after.close.decision_code, "STAGNATION");
    assert.equal(after.close.outcome_repair.from, "UNKNOWN");
    assert.equal(after.close.outcome_repair.authority, "classification_only_no_accounting_change");
    // Accounting and evidence must be byte-identical.
    assert.deepEqual(after.close.settlement, before.close.settlement, "settlement must not change");
    assert.equal(after.close.close_reason, before.close.close_reason);
    assert.equal(after.close.recorded_at, before.close.recorded_at);
    assert.deepEqual(after.close.trigger_snapshot, before.close.trigger_snapshot);
    assert.equal(after.position, before.position);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("D3 unrecoverable and already-classified records are never rewritten", async () => {
  const { base, records } = historyFixture();
  try {
    const untouched = ["reconciled", "chat-close", "rule6-other-reason", "wrong-rule", "already-trailing"]
      .map((name) => [name, fs.readFileSync(path.join(records, `${name}.json`), "utf8")]);
    await repairStagnationOutcomes({ historyPathOverride: base, write: true, log: { error() {} } });
    for (const [name, before] of untouched) {
      assert.equal(fs.readFileSync(path.join(records, `${name}.json`), "utf8"), before, `${name} must be untouched`);
    }
    assert.equal(readRecord(records, "reconciled").close.outcome_code, "UNKNOWN");
    assert.equal(readRecord(records, "chat-close").close.outcome_code, "UNKNOWN");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("D4 the repair is idempotent", async () => {
  const { base, records } = historyFixture();
  try {
    await repairStagnationOutcomes({ historyPathOverride: base, write: true, log: { error() {} } });
    const afterFirst = fs.readFileSync(path.join(records, "stagnation-a.json"), "utf8");
    const second = await repairStagnationOutcomes({ historyPathOverride: base, write: true, log: { error() {} } });
    assert.equal(second.repaired, 0, "a second pass must find nothing to repair");
    assert.equal(fs.readFileSync(path.join(records, "stagnation-a.json"), "utf8"), afterFirst);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

console.log("stagnation outcome classification tests passed");
