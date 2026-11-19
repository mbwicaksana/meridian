#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OOR_SIDE,
  classifyOorSide,
  computeBelowMovePct,
  computeRangeSignature,
} from "./continuing-deterioration.js";

export const POLICY = Object.freeze({
  policy_id: "OOR_BELOW_NORMALIZED_DISTANCE_25_V1",
  threshold_pct: 25,
  comparison: "unrounded below_move_pct >= 25",
  confirmation: "2 distinct accepted observations",
  authority: "analysis_only",
});

const MODES = new Set(["historical_retrospective", "forward_accepted_shadow"]);

function fail(message) {
  throw new Error(message);
}

function text(value, field) {
  if (typeof value !== "string" || !value.trim()) fail(`${field} must be a non-empty string`);
  return value.trim();
}

function finite(value, field, optional = false) {
  if (optional && value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) fail(`${field} must be a finite number`);
  return value;
}

function integer(value, field) {
  if (!Number.isSafeInteger(value)) fail(`${field} must be a safe integer`);
  return value;
}

function iso(value, field) {
  const source = text(value, field);
  const ms = Date.parse(source);
  if (!Number.isFinite(ms)) fail(`${field} must be a valid timestamp`);
  return new Date(ms).toISOString();
}

function bool(value, field) {
  if (typeof value !== "boolean") fail(`${field} must be boolean`);
  return value;
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function readInput(file, label) {
  const resolved = path.resolve(file);
  let data;
  try {
    data = fs.readFileSync(resolved);
  } catch (error) {
    fail(`${label} cannot be read: ${error.message}`);
  }
  return { resolved, data };
}

function readJson(file, label) {
  const input = readInput(file, label);
  try {
    return { ...input, value: JSON.parse(input.data.toString("utf8")) };
  } catch (error) {
    fail(`${label} is malformed JSON: ${error.message}`);
  }
}

function readJsonl(file, label) {
  const input = readInput(file, label);
  const rows = [];
  for (const [index, source] of input.data.toString("utf8").split(/\r?\n/).entries()) {
    if (!source.trim()) continue;
    try {
      const row = JSON.parse(source);
      if (!row || typeof row !== "object" || Array.isArray(row)) fail("row must be an object");
      rows.push(row);
    } catch (error) {
      fail(`${label}:${index + 1} is malformed JSONL: ${error.message}`);
    }
  }
  return { ...input, rows };
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

export function stableStringify(value) {
  return `${JSON.stringify(stableValue(value), null, 2)}\n`;
}

function historicalFingerprint(row) {
  return sha256(JSON.stringify([
    row.position, row.source_observed_at, row.active_bin, row.lower_bin, row.upper_bin,
    row.bin_step, row.pnl_pct, row.pnl_pct_suspicious, row.price_missing, row.deposits_missing,
  ]));
}

function normalizeHistorical(row, position, index) {
  const observedAt = iso(row.source_observed_at ?? row.timestamp, `snapshots[${index}].timestamp`);
  const normalized = {
    position: text(row.position, `snapshots[${index}].position`),
    pool: text(row.pool, `snapshots[${index}].pool`),
    pair: row.pair == null ? null : text(row.pair, `snapshots[${index}].pair`),
    source_observed_at: observedAt,
    active_bin: integer(row.active_bin, `snapshots[${index}].active_bin`),
    lower_bin: integer(row.lower_bin, `snapshots[${index}].lower_bin`),
    upper_bin: integer(row.upper_bin, `snapshots[${index}].upper_bin`),
    bin_step: finite(position.bin_step, `position ${position.position}.bin_step`),
    pnl_pct: finite(row.pnl_pct, `snapshots[${index}].pnl_pct`),
    pnl_pct_suspicious: bool(row.pnl_pct_suspicious, `snapshots[${index}].pnl_pct_suspicious`),
    price_missing: bool(row.price_missing, `snapshots[${index}].price_missing`),
    deposits_missing: bool(row.deposits_missing, `snapshots[${index}].deposits_missing`),
    fast_condition: row.far_below_fast_condition === true,
    sustained_condition: row.far_below_sustained_condition === true,
    gap_before: row.gap_before === true,
  };
  if (normalized.position !== position.position) fail(`snapshot position ${normalized.position} is not manifest-scoped`);
  if (normalized.pool !== position.pool) fail(`snapshot pool mismatch for ${normalized.position}`);
  const range = computeRangeSignature(normalized);
  if (range !== position.range_signature) fail(`snapshot range mismatch for ${normalized.position}`);
  normalized.oor_side = classifyOorSide(normalized);
  normalized.below_move_pct = computeBelowMovePct(normalized.active_bin, normalized.lower_bin, normalized.bin_step);
  if (normalized.oor_side === OOR_SIDE.UNKNOWN || normalized.below_move_pct == null) {
    fail(`snapshot bins are invalid for ${normalized.position}`);
  }
  normalized.content_fingerprint = historicalFingerprint(normalized);
  normalized.source_observation_id = `hist_${normalized.content_fingerprint}`;
  normalized.identity = `${normalized.position}|${position.range_signature}`;
  normalized.reliable = !normalized.pnl_pct_suspicious && !normalized.price_missing && !normalized.deposits_missing;
  return normalized;
}

function field(row, ...names) {
  for (const name of names) if (row[name] != null) return row[name];
  return null;
}

function normalizeForward(row, index) {
  const prefix = `snapshots[${index}]`;
  const normalized = {
    position: text(field(row, "position", "position_address"), `${prefix}.position`),
    pool: text(field(row, "pool", "pool_address"), `${prefix}.pool`),
    pair: field(row, "pair", "pool_name") == null ? null : text(field(row, "pair", "pool_name"), `${prefix}.pair`),
    source_observation_id: text(field(row, "source_observation_id", "far_below_source_observation_id"), `${prefix}.source_observation_id`),
    source_observed_at: iso(field(row, "source_observed_at", "far_below_source_observed_at"), `${prefix}.source_observed_at`),
    content_fingerprint: text(field(row, "content_fingerprint", "far_below_observation_fingerprint"), `${prefix}.content_fingerprint`),
    episode_id: text(field(row, "far_below_episode_id", "episode_id"), `${prefix}.far_below_episode_id`),
    revision: text(field(row, "far_below_config_revision", "config_revision"), `${prefix}.far_below_config_revision`),
    range_signature: text(field(row, "range_signature", "far_below_range_signature"), `${prefix}.range_signature`),
    oor_side: text(row.oor_side, `${prefix}.oor_side`),
    below_move_pct: finite(row.below_move_pct, `${prefix}.below_move_pct`),
    active_bin: integer(row.active_bin, `${prefix}.active_bin`),
    lower_bin: integer(row.lower_bin, `${prefix}.lower_bin`),
    upper_bin: integer(row.upper_bin, `${prefix}.upper_bin`),
    bin_step: finite(row.bin_step, `${prefix}.bin_step`),
    pnl_pct: finite(row.pnl_pct, `${prefix}.pnl_pct`),
    pnl_pct_suspicious: bool(row.pnl_pct_suspicious, `${prefix}.pnl_pct_suspicious`),
    price_missing: bool(row.price_missing, `${prefix}.price_missing`),
    deposits_missing: bool(row.deposits_missing, `${prefix}.deposits_missing`),
    fast_condition: row.far_below_fast_condition === true,
    sustained_condition: row.far_below_sustained_condition === true,
    gap_before: row.gap_before === true,
  };
  const computedRange = computeRangeSignature(normalized);
  if (computedRange == null || computedRange !== normalized.range_signature) fail(`${prefix}.range_signature does not match bins`);
  if (![OOR_SIDE.IN_RANGE, OOR_SIDE.OOR_BELOW, OOR_SIDE.OOR_ABOVE].includes(normalized.oor_side)) {
    fail(`${prefix}.oor_side is invalid`);
  }
  const blocked = field(row, "guard_block_code", "adapter_block_code");
  normalized.reliable = blocked == null && !normalized.pnl_pct_suspicious && !normalized.price_missing && !normalized.deposits_missing;
  normalized.identity = [normalized.position, normalized.episode_id, normalized.range_signature, normalized.revision].join("|");
  return normalized;
}

function performanceRows(lessons) {
  if (lessons == null) return [];
  if (!lessons || typeof lessons !== "object" || !Array.isArray(lessons.performance)) fail("lessons.performance must be an array");
  return lessons.performance;
}

function settlementFor(position, candidateObservedAt, lessons, actions) {
  const candidateTime = Date.parse(candidateObservedAt);
  const performance = performanceRows(lessons)
    .filter((row) => row?.position === position && Date.parse(row.recorded_at) >= candidateTime)
    .sort((a, b) => String(a.recorded_at ?? "").localeCompare(String(b.recorded_at ?? "")))[0] ?? null;
  const action = actions
    .filter((row) => (field(row, "position", "position_address") === position || row?.args?.position_address === position) &&
      Date.parse(field(row, "timestamp", "created_at")) >= candidateTime)
    .sort((a, b) => String(field(a, "timestamp", "created_at") ?? "").localeCompare(String(field(b, "timestamp", "created_at") ?? "")))[0] ?? null;
  const actionResult = action?.result && typeof action.result === "object" && !Array.isArray(action.result)
    ? action.result
    : {};
  const triggerSnapshot = action?.args?.trigger_snapshot && typeof action.args.trigger_snapshot === "object"
    ? action.args.trigger_snapshot
    : {};
  const closeAtRaw = field(actionResult, "closed_at", "settled_at") ?? field(action ?? {}, "closed_at", "settled_at", "timestamp", "created_at") ?? performance?.recorded_at;
  const settled = field(actionResult, "settled_pnl_pct") ?? field(action ?? {}, "settled_pnl_pct") ?? performance?.pnl_pct ?? null;
  const provisional = field(actionResult, "provisional_pnl_pct") ?? field(action ?? {}, "provisional_pnl_pct");
  const trigger = field(actionResult, "trigger_pnl_pct") ?? field(triggerSnapshot, "trigger_pnl_pct") ?? field(action ?? {}, "trigger_pnl_pct");
  const settlementStatus = field(actionResult, "settlement_status") ?? (settled != null ? "authoritative" : provisional != null ? "provisional" : "unavailable");
  return {
    close_at: closeAtRaw == null ? null : iso(closeAtRaw, `settlement ${position}.close_at`),
    actual_close_reason: field(actionResult, "close_reason", "settled_reason") ?? action?.args?.reason ?? field(action ?? {}, "close_reason", "reason") ?? performance?.close_reason ?? null,
    actual_close_class: field(actionResult, "close_class", "action_type") ?? field(action ?? {}, "close_class", "action_type") ?? performance?.close_class ?? (performance ? "recorded_performance" : null),
    actual_trigger_pnl_pct: trigger == null ? null : finite(trigger, `settlement ${position}.trigger_pnl_pct`),
    actual_settlement_pnl_pct: settled == null ? (provisional == null ? null : finite(provisional, `settlement ${position}.provisional_pnl_pct`)) : finite(settled, `settlement ${position}.settled_pnl_pct`),
    settlement_status: settlementStatus,
    settlement_source: field(actionResult, "settlement_source") ?? null,
  };
}

function candidateRow(identityRows, first, final, lessons, actions, mode) {
  const later = identityRows.filter((row) => row.source_observed_at > final.source_observed_at);
  const reliableLater = later.filter((row) => row.reliable);
  const minimum = reliableLater.reduce((best, row) => best == null || row.pnl_pct < best.pnl_pct ? row : best, null);
  const afterMinimum = minimum == null ? [] : reliableLater.filter((row) => row.source_observed_at >= minimum.source_observed_at);
  const maximumAfterMinimum = afterMinimum.reduce((best, row) => best == null || row.pnl_pct > best.pnl_pct ? row : best, null);
  const firstBinRecovery = reliableLater.find((row) => row.active_bin >= final.active_bin + 3) ?? null;
  const firstReturn = reliableLater.find((row) => row.oor_side === OOR_SIDE.IN_RANGE) ?? null;
  const settlement = settlementFor(final.position, final.source_observed_at, lessons, actions);
  const partial = identityRows.some((row) => row.gap_before);
  const unavailable = reliableLater.length === 0;
  const censored = settlement.close_at == null;
  return {
    mode,
    position: final.position,
    pool: final.pool,
    pair: final.pair,
    policy_id: POLICY.policy_id,
    threshold_pct: POLICY.threshold_pct,
    authority: POLICY.authority,
    identity: final.identity,
    first_confirming_source_observation_id: first.source_observation_id,
    first_confirming_source_observed_at: first.source_observed_at,
    final_confirming_source_observation_id: final.source_observation_id,
    final_confirming_source_observed_at: final.source_observed_at,
    below_move_pct: final.below_move_pct,
    raw_bins_below: final.lower_bin - final.active_bin,
    bin_step: final.bin_step,
    candidate_active_bin: final.active_bin,
    pnl_pct: final.pnl_pct,
    fast_condition: final.fast_condition,
    sustained_condition: final.sustained_condition,
    maximum_later_below_move_pct: reliableLater.length ? Math.max(...reliableLater.map((row) => row.below_move_pct)) : null,
    minimum_later_pnl_pct: minimum?.pnl_pct ?? null,
    minimum_later_pnl_observed_at: minimum?.source_observed_at ?? null,
    maximum_pnl_after_minimum_pct: maximumAfterMinimum?.pnl_pct ?? null,
    maximum_pnl_after_minimum_observed_at: maximumAfterMinimum?.source_observed_at ?? null,
    pnl_rebound_difference_pct_points: minimum && maximumAfterMinimum ? maximumAfterMinimum.pnl_pct - minimum.pnl_pct : null,
    first_active_bin_plus_3_observed_at: firstBinRecovery?.source_observed_at ?? null,
    first_return_in_range_observed_at: firstReturn?.source_observed_at ?? null,
    ...settlement,
    lead_time_ms: settlement.close_at == null ? null : Date.parse(settlement.close_at) - Date.parse(final.source_observed_at),
    data_status: partial ? "partial" : unavailable ? "unavailable" : censored ? "censored" : "complete",
    complete: !partial && !unavailable && !censored,
    partial,
    unavailable,
    censored,
    hypothetical_savings_guaranteed: false,
  };
}

function confirm(rows, lessons, actions, mode) {
  const byIdentity = new Map();
  const seenIds = new Set();
  for (const row of rows.sort((a, b) => a.source_observed_at.localeCompare(b.source_observed_at) || a.source_observation_id.localeCompare(b.source_observation_id))) {
    if (seenIds.has(row.source_observation_id)) continue;
    seenIds.add(row.source_observation_id);
    if (!byIdentity.has(row.identity)) byIdentity.set(row.identity, []);
    byIdentity.get(row.identity).push(row);
  }
  const candidates = [];
  for (const [identity, identityRows] of byIdentity) {
    let pending = null;
    for (const row of identityRows) {
      if (!row.reliable) continue;
      const qualifies = row.oor_side === OOR_SIDE.OOR_BELOW && row.below_move_pct >= POLICY.threshold_pct;
      if (!qualifies) {
        pending = null;
        continue;
      }
      if (pending == null) {
        pending = row;
        continue;
      }
      if (row.source_observed_at <= pending.source_observed_at || row.content_fingerprint === pending.content_fingerprint) continue;
      candidates.push(candidateRow(identityRows, pending, row, lessons, actions, mode));
      break;
    }
  }
  return candidates.sort((a, b) => a.position.localeCompare(b.position) || a.identity.localeCompare(b.identity));
}

function validateManifest(manifest, manifestPath) {
  if (!manifest || typeof manifest !== "object" || manifest.schema_version !== 1) fail("manifest.schema_version must be 1");
  if (!Array.isArray(manifest.inputs) || manifest.inputs.length !== 7) fail("manifest.inputs must contain six snapshots and one lessons input");
  if (!Array.isArray(manifest.positions) || manifest.positions.length === 0) fail("manifest.positions must be a non-empty array");
  const base = path.dirname(manifestPath);
  const inputs = manifest.inputs.map((entry, index) => {
    const file = text(entry.file, `manifest.inputs[${index}].file`);
    const expected = text(entry.sha256, `manifest.inputs[${index}].sha256`);
    if (!/^[a-f0-9]{64}$/.test(expected)) fail(`manifest.inputs[${index}].sha256 is invalid`);
    const resolved = path.resolve(base, file);
    const actual = sha256(readInput(resolved, file).data);
    if (actual !== expected) fail(`${file} checksum mismatch`);
    return { ...entry, resolved };
  });
  const positions = new Map();
  for (const [index, raw] of manifest.positions.entries()) {
    const position = {
      position: text(raw.position, `manifest.positions[${index}].position`),
      pool: text(raw.pool, `manifest.positions[${index}].pool`),
      pair: raw.pair == null ? null : text(raw.pair, `manifest.positions[${index}].pair`),
      bin_step: finite(raw.bin_step, `manifest.positions[${index}].bin_step`),
      range_signature: text(raw.range_signature, `manifest.positions[${index}].range_signature`),
      opened_at: iso(raw.opened_at, `manifest.positions[${index}].opened_at`),
      closed_at: iso(raw.closed_at, `manifest.positions[${index}].closed_at`),
      outcome_class: text(raw.outcome_class, `manifest.positions[${index}].outcome_class`),
      settled_pnl_pct: finite(raw.settled_pnl_pct, `manifest.positions[${index}].settled_pnl_pct`),
      expected_result: text(raw.expected_result, `manifest.positions[${index}].expected_result`),
      expected_observation_count: integer(raw.expected_observation_count, `manifest.positions[${index}].expected_observation_count`),
      expected_maximum_below_move_pct: finite(raw.expected_maximum_below_move_pct, `manifest.positions[${index}].expected_maximum_below_move_pct`, true),
    };
    if (!["confirmed", "not_confirmed", "unavailable"].includes(position.expected_result)) {
      fail(`manifest.positions[${index}].expected_result is invalid`);
    }
    if (position.expected_observation_count < 0) fail(`manifest.positions[${index}].expected_observation_count must be >= 0`);
    if (position.expected_result === "unavailable" && position.expected_observation_count !== 0) {
      fail(`unavailable position ${position.position} must expect zero observations`);
    }
    if (position.expected_result !== "unavailable" && position.expected_observation_count === 0) {
      fail(`${position.expected_result} position ${position.position} must expect observation coverage`);
    }
    if (positions.has(position.position)) fail(`duplicate manifest position ${position.position}`);
    positions.set(position.position, position);
  }
  return { inputs, positions };
}

export function generateRiskCalibrationReport(options) {
  const mode = text(options?.mode, "mode");
  if (!MODES.has(mode)) fail(`mode must be one of ${[...MODES].join(", ")}`);
  let rows = [];
  let lessons = null;
  let inputFiles = [];
  let expected = null;
  if (mode === "historical_retrospective") {
    const manifestInput = readJson(text(options.manifest, "manifest"), "manifest");
    const validated = validateManifest(manifestInput.value, manifestInput.resolved);
    const snapshotInputs = validated.inputs.filter((entry) => entry.kind === "snapshots");
    const lessonsInput = validated.inputs.filter((entry) => entry.kind === "lessons");
    if (snapshotInputs.length !== 6 || lessonsInput.length !== 1) fail("manifest must identify six snapshot inputs and one lessons input");
    for (const input of snapshotInputs) {
      const parsed = readJsonl(input.resolved, input.file);
      inputFiles.push(input.file);
      for (const raw of parsed.rows) {
        const position = validated.positions.get(raw.position);
        if (!position) fail(`snapshot position ${raw.position} is absent from manifest`);
        const normalized = normalizeHistorical(raw, position, rows.length);
        if (normalized.source_observed_at < position.opened_at || normalized.source_observed_at > position.closed_at) {
          fail(`snapshot for ${position.position} is outside its manifest open/close interval`);
        }
        rows.push(normalized);
      }
    }
    lessons = readJson(lessonsInput[0].resolved, lessonsInput[0].file).value;
    inputFiles.push(lessonsInput[0].file);
    expected = { positions: validated.positions, summary: manifestInput.value.expected_summary };
  } else {
    const snapshotFiles = options.snapshots;
    if (!Array.isArray(snapshotFiles) || snapshotFiles.length === 0) fail("snapshots must contain at least one explicit input path");
    for (const file of snapshotFiles) {
      const parsed = readJsonl(file, "snapshots");
      inputFiles.push(parsed.resolved);
      rows.push(...parsed.rows.map((row) => normalizeForward(row, rows.length)));
    }
    lessons = options.lessons ? readJson(options.lessons, "lessons").value : null;
  }
  const actionFiles = options.actions ?? [];
  if (!Array.isArray(actionFiles)) fail("actions must be an array");
  const actions = actionFiles.flatMap((file) => readJsonl(file, "actions").rows);
  const candidates = confirm(rows, lessons, actions, mode);
  const positionResults = expected == null ? [] : [...expected.positions.values()].map((position) => {
    const observations = rows.filter((row) => row.position === position.position);
    const reliable = observations.filter((row) => row.reliable);
    const confirmed = candidates.some((row) => row.position === position.position);
    const maximum = reliable.length ? Math.max(...reliable.map((row) => row.below_move_pct)) : null;
    return {
      position: position.position,
      pool: position.pool,
      pair: position.pair,
      outcome_class: position.outcome_class,
      expected_result: position.expected_result,
      observation_count: observations.length,
      reliable_observation_count: reliable.length,
      maximum_observed_below_move_pct: maximum,
      confirmed,
    };
  }).sort((a, b) => a.position.localeCompare(b.position));
  const summary = {
    observations: rows.length,
    positions: positionResults.length,
    candidates: candidates.length,
    catastrophic_total: positionResults.filter((row) => row.outcome_class === "catastrophic").length,
    catastrophic_confirmed: candidates.filter((row) => {
      const item = expected?.positions.get(row.position);
      return item?.outcome_class === "catastrophic";
    }).length,
    settled_winner_total: positionResults.filter((row) => row.outcome_class === "settled_winner").length,
    settled_winner_confirmed: candidates.filter((row) => {
      const item = expected?.positions.get(row.position);
      return item?.outcome_class === "settled_winner";
    }).length,
  };
  if (expected?.summary) {
    if (summary.catastrophic_total !== expected.summary.catastrophic_total ||
        summary.catastrophic_confirmed !== expected.summary.catastrophic_confirmed ||
        summary.settled_winner_total !== expected.summary.settled_winner_total ||
        summary.settled_winner_confirmed !== expected.summary.settled_winner_confirmed) {
      fail(`historical replay expectation failed: got ${summary.catastrophic_confirmed}/${summary.catastrophic_total} catastrophic and ${summary.settled_winner_confirmed}/${summary.settled_winner_total} winner confirmations`);
    }
    for (const result of positionResults) {
      const position = expected.positions.get(result.position);
      if (result.observation_count !== position.expected_observation_count) {
        fail(`historical observation coverage failed for ${position.position}: expected ${position.expected_observation_count}, got ${result.observation_count}`);
      }
      if (position.expected_result === "unavailable") {
        if (result.observation_count !== 0 || result.confirmed) fail(`historical unavailable expectation failed for ${position.position}`);
        continue;
      }
      if (result.reliable_observation_count === 0) fail(`historical expectation for ${position.position} has no reliable observations`);
      if (result.maximum_observed_below_move_pct !== position.expected_maximum_below_move_pct) {
        fail(`historical maximum distance failed for ${position.position}`);
      }
      if (result.confirmed !== (position.expected_result === "confirmed")) fail(`historical expectation failed for ${position.position}`);
    }
  }
  return {
    schema_version: "2.1.2-risk-calibration-report-v1",
    mode,
    policy: POLICY,
    inputs: inputFiles,
    summary,
    position_results: positionResults,
    candidates,
  };
}

function parseCli(argv) {
  const options = { snapshots: [], actions: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!["--mode", "--manifest", "--snapshots", "--lessons", "--actions"].includes(key)) fail(`unknown argument ${key}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) fail(`${key} requires a value`);
    if (key === "--snapshots") options.snapshots.push(value);
    else if (key === "--actions") options.actions.push(value);
    else options[key.slice(2)] = value;
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.stdout.write(stableStringify(generateRiskCalibrationReport(parseCli(process.argv.slice(2)))));
  } catch (error) {
    process.stderr.write(`risk-calibration-report: ${error.message}\n`);
    process.exitCode = 1;
  }
}
