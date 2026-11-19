import fs from "node:fs";
import path from "node:path";
import { AssessmentEvidence } from "./assessment-evidence.js";

type Policy = { id: string; trigger_pct: number; sub5_drop_pp: number; mid_drop_pp: number;
  high_drop_pp: number; floor_mode: "recomputed" | "ratchet" };
type Candidate = Policy & { holdout_positions: number | null; censored_outcomes: number | null; gate_reasons: string[] };
interface TrailingAdvice {
  decision: "WITHHOLD"; recommended_settings: null; operator_review_required: true; reason_codes: string[];
  replay: { status: "missing" | "invalid" | "available"; manifest_id: string | null; cutoff: string | null;
    evaluated_candidates: Candidate[] };
}
const MAX_BYTES = 2 * 1024 * 1024;
const BLOCKER = "alternative_policy_settlements_not_validated";
const knownReasons = new Set([BLOCKER, "holdout_missing", "chronological_holdout_invalid",
  "holdout_not_frozen_before_selection", "objective_or_sensitivities_not_frozen", "snapshot_or_source_fingerprints_missing",
  "changed_higher_tier_below_30_independent_positions", "holdout_below_30_valid_independent_positions",
  "baseline_parity_or_evidence_incomplete"]);
const limitations = new Map([
  ["Signals are not submitted transactions or alternative settlements.", "signals_are_not_settlements"],
  ["Replay stops at verified historical close; five-minute candles cannot prove two distinct observations within 15 seconds.", "replay_bounded_by_historical_close_and_observation_resolution"],
  ["Fixed-horizon modeled hold deltas are separate evidence, never alternative trailing settlements.", "fixed_horizon_deltas_are_not_trailing_settlements"],
  ["Position grouping prevents horizon inflation; repeated mints/pools remain concentration risks, not proven independence.", "mint_pool_concentration_not_independently_validated"],
  ["No live configuration, transaction authority, or automatic candidate selection.", "analysis_only_no_automatic_selection"],
]);
const codes = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.slice(0, 20).map((v) =>
  typeof v === "string" ? limitations.get(v) ?? (knownReasons.has(v) ? v : "replay_reason_withheld") : "replay_reason_withheld"))] : [];
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const safeId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const percent = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100;
function policy(value: unknown): Policy {
  const c = record(value), { id, trigger_pct, sub5_drop_pp, mid_drop_pp, high_drop_pp, floor_mode } = c;
  if (!safeId(id) || !percent(trigger_pct) || !percent(sub5_drop_pp) || !percent(mid_drop_pp) || !percent(high_drop_pp)
    || (floor_mode !== "recomputed" && floor_mode !== "ratchet") || (c.drop_pct != null && c.drop_pct !== sub5_drop_pp)) throw new Error("Invalid policy");
  return { id, trigger_pct, sub5_drop_pp, mid_drop_pp, high_drop_pp, floor_mode };
}

/** Descriptive replay only, never verified profitability or numerical advice. No application imports. */
export function readTrailingAdvice(root: string, now = Date.now()): TrailingAdvice {
  let directory: number | undefined, fd: number | undefined;
  try {
    if (typeof root !== "string" || !root.length || root.length > 4096) throw new Error("Invalid root");
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    // Linux descriptor-relative traversal pins every ancestor, including the supplied root.
    // Preserve '..' components so lexical normalization cannot hide a symlink ancestor.
    directory = fs.openSync("/", flags | fs.constants.O_DIRECTORY);
    for (const part of [...(path.isAbsolute(root) ? root : `${process.cwd()}/${root}`).split("/").filter(Boolean), "post-close-productivity", "reports"]) {
      const next = fs.openSync(`/proc/self/fd/${directory}/${part}`, flags | fs.constants.O_DIRECTORY);
      fs.closeSync(directory);
      directory = next;
    }
    fd = fs.openSync(`/proc/self/fd/${directory}/trailing-productivity.json`, flags);
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_BYTES) throw new Error("Unsafe report");
    const bytes = Buffer.alloc(before.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = fs.readSync(fd, bytes, total, bytes.length - total, total);
      if (!count) break;
      total += count;
    }
    const after = fs.fstatSync(fd);
    if (total !== before.size || after.size !== before.size || after.nlink !== 1
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("Report changed");
    const report = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total))));
    return projectAdvice(report, now);
  } catch (error) {
    return unavailableAdvice((error as NodeJS.ErrnoException).code === "ENOENT");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (directory !== undefined) fs.closeSync(directory);
  }
}

export async function readTrailingAdviceAsync(root: string, now = Date.now()): Promise<TrailingAdvice> {
  const evidence = new AssessmentEvidence(root);
  try {
    const loaded = await evidence.read("post-close-productivity/reports/trailing-productivity.json", true, MAX_BYTES);
    if (loaded.status !== "available") return unavailableAdvice(loaded.status === "missing");
    if (!await evidence.current()) return unavailableAdvice(false);
    return projectAdvice(loaded.value, now);
  } catch { return unavailableAdvice(false); }
  finally { await evidence.close(); }
}

function unavailableAdvice(missing: boolean): TrailingAdvice {
  return { decision: "WITHHOLD", recommended_settings: null, operator_review_required: true,
    reason_codes: [missing ? "candidate_replay_unavailable" : "candidate_replay_invalid"],
    replay: { status: missing ? "missing" : "invalid", manifest_id: null, cutoff: null, evaluated_candidates: [] } };
}

function projectAdvice(report: Record<string, unknown>, now: number): TrailingAdvice {
    const cutoff = report.cutoff;
    const iso = typeof cutoff === "string" && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(cutoff);
    const local = iso ? `${iso[1]}.${(iso[2] ?? "").padEnd(3, "0")}Z` : "";
    if (report.schema_version !== "post-close-productivity-replay-v1" || report.authority !== "analysis_only_no_config_mutation"
      || !safeId(report.manifest_id) || typeof report.manifest_fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(report.manifest_fingerprint)
      || typeof cutoff !== "string" || !iso || !Number.isFinite(now) || !Number.isFinite(Date.parse(cutoff))
      || Date.parse(cutoff) > now || new Date(local).toISOString() !== local
      || !Array.isArray(report.candidates) || !report.candidates.length || report.candidates.length > 100) throw new Error("Invalid replay");
    const baseline = policy(report.baseline), ids = new Set<string>();
    if (baseline.id !== "baseline" || baseline.floor_mode !== "recomputed" || baseline.mid_drop_pp !== 2 || baseline.high_drop_pp !== 2.5) throw new Error("Invalid baseline");
    const candidates: Candidate[] = report.candidates.map((value: unknown) => {
      const c = record(value), normalized = policy(c);
      if (ids.has(normalized.id)) throw new Error("Duplicate candidate");
      ids.add(normalized.id);
      if (normalized.id === "baseline" && (Object.keys(baseline) as (keyof Policy)[]).some((key) => normalized[key] !== baseline[key])) throw new Error("Baseline mismatch");
      const censored = record(c.counters).censored_outcomes;
      if (censored != null && (typeof censored !== "number" || !Number.isSafeInteger(censored) || censored < 0)) throw new Error("Invalid count");
      // v1 has only per-tier independent holdout counts; split counts are close attempts.
      return { ...normalized, holdout_positions: null, censored_outcomes: censored ?? null,
        gate_reasons: [...new Set([BLOCKER, ...codes(c.gate_reasons)])].slice(0, 20) };
    });
    if (!ids.has("baseline")) throw new Error("Missing baseline");
    return { decision: "WITHHOLD", recommended_settings: null, operator_review_required: true,
      reason_codes: [...new Set([BLOCKER, "descriptive_replay_not_verified_profitable", ...codes(report.limitations)])].slice(0, 20),
      replay: { status: "available", manifest_id: report.manifest_id, cutoff, evaluated_candidates: candidates.filter((c) => c.id !== "baseline") } };
}
