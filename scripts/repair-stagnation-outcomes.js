#!/usr/bin/env node

/**
 * v2.6.1: repair stagnation closes that were persisted as `UNKNOWN`.
 *
 * Background. The deterministic stagnation rule returns `close_class:
 * "STAGNATION"`, but `buildTriggerSnapshot` never carried that field, so the
 * settlement telemetry persisted `close_class: null` and `decision_code: null`.
 * `normalizeOutcomeCode` then had no stagnation branch and fell through to
 * `UNKNOWN`. Both defects are fixed forward; this repairs the records already
 * written.
 *
 * Evidence standard. A record is repaired only when BOTH hold:
 *   1. `close.trigger_snapshot.trigger_rule === 6`, the stagnation rule's own
 *      identifier, which no other rule uses, and
 *   2. `close.close_reason` matches the stagnation reason shape.
 * Anything weaker is left as `UNKNOWN`. Closes with no trigger snapshot at all
 * (crash reconciliation, chat-requested closes) are never touched: their
 * classification was never captured and cannot be recovered.
 *
 * This rewrites immutable trade records, so it is dry-run by default, writes
 * only the three classification fields, refuses to overwrite an existing
 * non-null classification, and takes a timestamped backup before any write.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const STAGNATION_RULE = 6;
const STAGNATION_REASON = /^\s*stagnation exit\b/i;
const TARGET_OUTCOME = "UNKNOWN";
const REPAIRED_OUTCOME = "STAGNATION";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Records are nested by year and month, so the scan must recurse. */
function recordFiles(directory, output = []) {
  if (!fs.existsSync(directory)) return output;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) recordFiles(target, output);
    else if (entry.isFile() && entry.name.endsWith(".json")) output.push(target);
  }
  return output;
}

function classify(record) {
  const close = record?.close;
  if (!close || typeof close !== "object") return { repair: false, reason: "no_close_block" };
  if (close.outcome_code !== TARGET_OUTCOME) return { repair: false, reason: "not_unknown" };
  if (close.close_class != null || close.decision_code != null) {
    return { repair: false, reason: "already_classified" };
  }
  const rule = close.trigger_snapshot?.trigger_rule;
  if (rule !== STAGNATION_RULE) return { repair: false, reason: "no_stagnation_rule_evidence" };
  if (!STAGNATION_REASON.test(String(close.close_reason ?? ""))) {
    return { repair: false, reason: "reason_text_mismatch" };
  }
  return { repair: true, reason: "stagnation_rule_and_reason_agree" };
}

export async function repairStagnationOutcomes({ write = false, historyPathOverride, log = console } = {}) {
  const historyPath = historyPathOverride ?? process.env.MERIDIAN_TRADE_HISTORY_PATH ?? path.join(root, "trade-history");
  const recordsPath = path.join(historyPath, "records");
  if (!fs.existsSync(recordsPath)) throw new Error(`No trade-history records directory at ${recordsPath}`);

  const files = recordFiles(recordsPath).sort();
  const repaired = [];
  const skipped = {};
  for (const file of files) {
    const name = path.relative(recordsPath, file).replace(/[\\/]/g, "__");
    let record;
    try { record = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { skipped.unreadable = (skipped.unreadable ?? 0) + 1; continue; }
    const verdict = classify(record);
    if (!verdict.repair) {
      if (record?.close?.outcome_code === TARGET_OUTCOME) {
        skipped[verdict.reason] = (skipped[verdict.reason] ?? 0) + 1;
      }
      continue;
    }
    repaired.push({ file, name, position: record.position, recorded_at: record.close.recorded_at ?? null,
      close_reason: String(record.close.close_reason ?? "").slice(0, 80) });
  }

  if (!write) {
    return { mode: "dry_run", history_path: historyPath, examined: files.length,
      would_repair: repaired.length, left_unknown: skipped, sample: repaired.slice(0, 5) };
  }
  if (!repaired.length) {
    return { mode: "write", history_path: historyPath, examined: files.length, repaired: 0, left_unknown: skipped };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = path.join(historyPath, `.backup-stagnation-repair-${stamp}`);
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  for (const entry of repaired) fs.copyFileSync(entry.file, path.join(backup, entry.name));

  for (const entry of repaired) {
    const record = JSON.parse(fs.readFileSync(entry.file, "utf8"));
    // Only the three classification fields change. Settlement, P&L, evidence
    // snapshots and every other field are written back byte-identical.
    record.close.outcome_code = REPAIRED_OUTCOME;
    record.close.close_class = REPAIRED_OUTCOME;
    record.close.decision_code = REPAIRED_OUTCOME;
    record.close.outcome_repair = { schema_version: 1, repaired_at: new Date().toISOString(),
      from: TARGET_OUTCOME, to: REPAIRED_OUTCOME, basis: "trigger_rule_6_and_stagnation_reason",
      authority: "classification_only_no_accounting_change" };
    const temporary = `${entry.file}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, entry.file);
  }

  const { rebuildTradeHistoryViews } = await import(pathToFileURL(path.join(root, "trade-history.js")).href);
  const views = rebuildTradeHistoryViews();
  log.error?.(`Backup written to ${backup}`);
  return { mode: "write", history_path: historyPath, examined: files.length,
    repaired: repaired.length, left_unknown: skipped, backup, views };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const write = process.argv.includes("--write");
  try {
    console.log(JSON.stringify(await repairStagnationOutcomes({ write }), null, 2));
  } catch (error) {
    console.error(`Stagnation outcome repair failed: ${error.message}`);
    process.exitCode = 1;
  }
}
