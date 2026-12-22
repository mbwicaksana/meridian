import fs from "fs";
import path from "path";
import crypto from "crypto";
import { computeObservationFingerprint, computeRangeSignature } from "./tools/observation-identity.js";

const LOG_DIR = "./logs";
const LOG_LEVEL = process.env.LOG_LEVEL || "info";

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLevel = LEVELS[LOG_LEVEL] || 1;

// Ensure log directory exists
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

/**
 * General log function.
 */
export function log(category, message) {
  const level = category.includes("error") ? "error"
    : category.includes("warn") ? "warn"
    : "info";

  if (LEVELS[level] < currentLevel) return;

  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] [${category.toUpperCase()}] ${message}`;

  // Console output
  console.log(line);

  // File output (daily rotation) — wrapped in try/catch to prevent crash on disk full
  try {
    const dateStr = timestamp.split("T")[0];
    const logFile = path.join(LOG_DIR, `agent-${dateStr}.log`);
    fs.appendFileSync(logFile, line + "\n");
  } catch { /* best-effort — don't crash on disk I/O failure */ }
}

/**
 * Log a tool action with full details (for audit trail).
 */
function actionHint(action) {
  const a = action.args || {};
  const r = action.result || {};
  switch (action.tool) {
    case "deploy_position":   return ` ${a.pool_name || a.pool_address?.slice(0,8)} ${a.amount_sol} SOL`;
    case "close_position":    return ` ${a.position_address?.slice(0,8)}${r.pnl_usd != null ? ` | PnL $${r.pnl_usd >= 0 ? "+" : ""}${r.pnl_usd} (${r.pnl_pct}%)` : ""}`;
    case "claim_fees":        return ` ${a.position_address?.slice(0,8)}`;
    case "get_active_bin":    return ` bin ${r.binId ?? ""}`;
    case "get_pool_detail":   return ` ${r.name || a.pool_address?.slice(0,8) || ""}`;
    case "get_my_positions":  return ` ${r.total_positions ?? ""} positions`;
    case "get_wallet_balance":return ` ${r.sol ?? ""} SOL`;
    case "get_top_candidates":return ` ${r?.candidates?.length ?? ""} pools`;
    case "swap_token":        return ` ${a.amount} ${a.input_mint?.slice(0,6)}→SOL`;
    case "update_config":     return ` ${Object.keys(r.applied || {}).join(", ")}`;
    case "add_lesson":        return ` saved`;
    case "clear_lessons":     return ` cleared ${r.cleared ?? ""}`;
    default:                  return "";
  }
}

export function logAction(action) {
  const timestamp = new Date().toISOString();

  const entry = { timestamp, ...action };

  // Console: single clean line, no raw JSON
  const status = action.success ? "✓" : "✗";
  const dur = action.duration_ms != null ? ` (${action.duration_ms}ms)` : "";
  const hint = actionHint(action);
  console.log(`[${action.tool}] ${status}${hint}${dur}`);

  // File: full JSON for audit trail
  try {
    const dateStr = timestamp.split("T")[0];
    const actionsFile = path.join(LOG_DIR, `actions-${dateStr}.jsonl`);
    fs.appendFileSync(actionsFile, JSON.stringify(entry) + "\n");
  } catch { /* best-effort */ }
}

/**
 * Log a portfolio snapshot (for tracking performance over time).
 */
export function logSnapshot(snapshot) {
  const timestamp = new Date().toISOString();

  const entry = {
    timestamp,
    ...snapshot,
  };

  try {
    const dateStr = timestamp.split("T")[0];
    const snapshotFile = path.join(LOG_DIR, `snapshots-${dateStr}.jsonl`);
    fs.appendFileSync(snapshotFile, JSON.stringify(entry) + "\n");
  } catch { /* best-effort — telemetry must not interrupt position management */ }
}

const GUARD_EVENT_FIELDS = [
  "position_address", "pool_address", "episode_id", "range_signature", "config_revision",
  "source_observation_id", "source_observed_at", "caller", "shadow_only", "state_before",
  "state_after", "metrics", "block_code", "trigger_id", "trigger_snapshot",
];

function stableGuardEventId(event) {
  const identity = [
    event.event_type,
    event.position_address,
    event.episode_id,
    event.source_observation_id,
    event.trigger_id,
    event.config_revision,
  ];
  return `guard_${crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24)}`;
}

/** Build the durable guard event envelope without writing it. */
export function buildGuardEvent(event = {}) {
  const envelope = {
    event_schema_version: 1,
    event_id: null,
    event_type: typeof event.event_type === "string" && event.event_type ? event.event_type : "FAR_BELOW_OBSERVATION_BLOCKED",
    event_ts: event.event_ts && Number.isFinite(new Date(event.event_ts).getTime()) ? new Date(event.event_ts).toISOString() : new Date().toISOString(),
  };
  for (const field of GUARD_EVENT_FIELDS) envelope[field] = event[field] ?? null;
  envelope.shadow_only = event.shadow_only ?? true;
  envelope.metrics = event.metrics && typeof event.metrics === "object" ? { ...event.metrics } : {};
  envelope.event_id = event.event_id || stableGuardEventId(envelope);
  return envelope;
}

/** Append one replayable structured event and fsync it before reporting success. */
export function writeGuardEvent(event) {
  const envelope = buildGuardEvent(event);
  try {
    const eventFile = process.env.MERIDIAN_GUARD_EVENT_PATH || path.join(LOG_DIR, "guard-events.jsonl");
    const fd = fs.openSync(eventFile, "a");
    try {
      fs.writeSync(fd, `${JSON.stringify(envelope)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return { status: "persisted", event: envelope };
  } catch (error) {
    log("guard_event_error", `Failed to persist ${envelope.event_type}: ${error.message}`);
    return { status: "error", event: envelope, error: error.message };
  }
}

export function buildPnlTickSnapshot(position, tracked = null, tickId = null, guard = {}, positiveExit = null) {
  const audit = positiveExit?.audit ?? positiveExit ?? null;
  return {
    type: "pnl_tick",
    tick_id: tickId,
    position: position?.position ?? null,
    pool: position?.pool ?? null,
    pair: position?.pair ?? null,
    pnl_pct: position?.pnl_pct ?? null,
    pnl_pct_derived: audit?.derived_pnl_pct ?? position?.derived_pnl_pct_raw ?? position?.pnl_pct_derived ?? null,
    reported_pnl_pct: audit?.reported_pnl_pct ?? position?.reported_pnl_pct_raw ?? position?.reported_pnl_pct ?? null,
    pnl_pct_diff: audit?.diff_pct_points ?? position?.pnl_pct_diff ?? null,
    positive_exit_eligible: audit?.eligible ?? null,
    positive_exit_block_code: audit?.block_code ?? null,
    positive_exit_stage: positiveExit?.stage ?? null,
    positive_exit_sanity_max_diff_pct: audit?.sanity_max_diff_pct ?? null,
    reported_pnl_observed_at: position?.reported_pnl_observed_at ?? null,
    reported_pnl_cache_status: position?.reported_pnl_cache_status ?? null,
    reported_pnl_cache_age_ms: position?.reported_pnl_cache_age_ms ?? null,
    reported_pnl_cache_ttl_ms: position?.reported_pnl_cache_ttl_ms ?? null,
    positive_exit_refresh_status: positiveExit?.refresh_status ?? null,
    positive_exit_override: positiveExit?.override ?? null,
    positive_exit_grace_count: positiveExit?.grace_count ?? 0,
    positive_exit_audits: positiveExit?.audits ?? null,
    pnl_usd: position?.pnl_true_usd ?? (position?.pnl_currency === 'SOL' ? null : position?.pnl_usd ?? null),
    pnl_sol: position?.pnl_sol ?? null,
    pnl_currency: position?.pnl_currency ?? null,
    position_value_usd: position?.total_value_true_usd ?? position?.total_value_usd ?? null,
    unclaimed_fees_usd: position?.unclaimed_fees_true_usd ?? position?.unclaimed_fees_usd ?? null,
    collected_fees_usd: position?.collected_fees_true_usd ?? position?.collected_fees_usd ?? null,
    token_price_usd: position?.price_x_usd_raw ?? null,
    sol_price_usd: position?.sol_usd_raw ?? null,
    token_amount: position?.pnl_inputs_raw?.x_human ?? null,
    sol_amount: position?.pnl_inputs_raw?.y_human ?? null,
    lower_bin: position?.lower_bin ?? null,
    upper_bin: position?.upper_bin ?? null,
    active_bin: position?.active_bin ?? null,
    bin_step: position?.bin_step ?? null,
    range_signature: computeRangeSignature(position),
    source_observation_id: position?.source_observation_id ?? null,
    source_observed_at: position?.source_observed_at ?? position?.observed_at ?? null,
    content_fingerprint: computeObservationFingerprint(position),
    scan_id: position?.scan_id ?? null,
    scan_complete: position?.scan_complete ?? null,
    scan_error: position?.scan_error ?? null,
    in_range: position?.in_range ?? null,
    peak_pnl_pct: tracked?.peak_pnl_pct ?? null,
    trailing_active: !!tracked?.trailing_active,
    trailing_trigger_pct: position?.trailing_trigger_pct ?? null,
    pending_peak_pnl_pct: tracked?.pending_peak_pnl_pct ?? null,
    pending_peak_confirm_count: tracked?.pending_peak_confirm_count ?? 0,
    pending_peak_started_at: tracked?.pending_peak_started_at ?? null,
    pending_peak_observation_id: tracked?.pending_peak_observation_id ?? null,
    peak_authority_version: tracked?.peak_authority_version ?? null,
    pending_peak_state_effect: positiveExit?.pending_state_effect ?? null,
    pending_exit_action: tracked?.pending_exit_action ?? null,
    pending_exit_count: tracked?.pending_exit_count ?? 0,
    pnl_pct_suspicious: !!position?.pnl_pct_suspicious,
    pnl_fallback: position?.pnl_fallback ?? null,
    price_proxy_pct: position?.price_proxy_pct ?? null,
    bin_driven_spike: !!position?.bin_driven_spike,
    bin_spike_confirm_count: position?.bin_spike_confirm_count ?? 0,
    bin_spike_detected: !!position?.bin_spike_detected,
    deposits_missing: !!position?.deposits_missing_raw,
    price_missing: !!position?.price_missing_raw,
    // v2.1.0 R15: continuing-deterioration guard observability
    oor_side: position?.oor_side ?? null,
    below_move_pct: position?.below_move_pct ?? null,
    token_inventory_pct: position?.token_inventory_pct ?? null,
    far_below_state: tracked?.far_below_state ?? "INACTIVE",
    far_below_watch_age_seconds: tracked?.far_below_started_at
      ? Math.floor((Date.now() - new Date(tracked.far_below_started_at).getTime()) / 1000)
      : null,
    far_below_entry_pnl_pct: tracked?.far_below_entry_pnl_pct ?? null,
    far_below_entry_move_pct: tracked?.far_below_entry_move_pct ?? null,
    far_below_worst_pnl_pct: tracked?.far_below_worst_pnl_pct ?? null,
    far_below_worst_move_pct: tracked?.far_below_worst_move_pct ?? null,
    far_below_baseline_worst_pnl_pct: tracked?.far_below_baseline_worst_pnl_pct ?? null,
    far_below_baseline_worst_move_pct: tracked?.far_below_baseline_worst_move_pct ?? null,
    far_below_last_meaningful_recovery_at: tracked?.far_below_last_meaningful_recovery_at ?? null,
    far_below_adverse_update_count: tracked?.far_below_adverse_update_count ?? 0,
    far_below_baseline_adverse_update_count: tracked?.far_below_baseline_adverse_update_count ?? 0,
    far_below_observation_fingerprint: tracked?.far_below_last_observation_fingerprint ?? null,
    far_below_observation_id: position?.guard_observation_id ?? tracked?.far_below_last_observation_id ?? null,
    far_below_source_observed_at: position?.guard_source_observed_at ?? tracked?.far_below_last_observation_at ?? null,
    far_below_config_revision: tracked?.far_below_config_revision ?? null,
    far_below_episode_id: tracked?.far_below_episode_id ?? null,
    far_below_pending_branch: tracked?.far_below_pending_branch ?? null,
    far_below_pending_branch_confirm_count: tracked?.far_below_pending_branch_confirm_count ?? 0,
    far_below_boundary_confirm_count: tracked?.far_below_boundary_confirm_count ?? 0,
    far_below_fast_condition: !!position?.far_below_fast_condition,
    far_below_sustained_condition: !!position?.far_below_sustained_condition,
    far_below_shadow_only: position?.far_below_shadow_only ?? false,
    guard_caller: position?.guard_caller ?? guard.caller ?? null,
    guard_block_code: position?.guard_block_code ?? guard.blockCode ?? null,
  };
}
