import fs from "node:fs";
import { rejectedValuation, snapshotLines } from './snapshot-stream.js';
import { resolveInside } from "./security.js";

/**
 * v2.7.0: a bounded P&L series for one closed position.
 *
 * The persisted `path_summary` answers what happened; this answers what the
 * shape looked like. It reads the agent's own `pnl_tick` stream, which exists
 * for a different purpose, so every guard here assumes the file may be large,
 * truncated, or absent.
 *
 * Nothing is written. A missing log is a legitimate read state, not an error:
 * snapshot logs are not retained forever, so older trades will report
 * `unavailable` rather than a fabricated series.
 */

const MAX_POINTS = 200;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 384 * 1024 * 1024;
const MAX_SPAN_MS = 36 * 60 * 60 * 1000;

export interface PathPoint { at: string; pct: number; usd: number | null }
export interface PathSeries {
  status: "available" | "unavailable" | "partial";
  reason?: string;
  position: string;
  points: PathPoint[];
  total_ticks: number;
  rejected_suspicious: number;
  downsampled: boolean;
  scanned_files: string[];
}

const iso = (value: unknown): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return NaN;
  return Date.parse(value);
};

/** One snapshot file, read line by line under a byte ceiling. */
async function scanFile(file: string, position: string, from: number, to: number,
  sink: PathPoint[], counters: { rejected: number; bytes: number }): Promise<void> {
  const limit = file.endsWith('.gz') ? MAX_ARCHIVE_BYTES : MAX_BYTES;
  for await (const line of snapshotLines(file, limit - counters.bytes)) {
    counters.bytes += Buffer.byteLength(line) + 1;
    // A cheap pre-filter: most lines belong to other positions.
    if (!line.includes(position) || !line.includes("pnl_tick")) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (row.type !== "pnl_tick" || row.position !== position) continue;
    // The agent flags feed failures itself; a -100% reading is not a real loss.
    if (row.pnl_pct_suspicious === true || row.deposits_missing || row.price_missing || row.pnl_fallback || rejectedValuation(row)) { counters.rejected++; continue; }
    const at = iso(row.source_observed_at ?? row.timestamp);
    if (!Number.isFinite(at) || at < from || at > to) continue;
    const pct = row.pnl_pct == null ? NaN : Number(row.pnl_pct);
    if (!Number.isFinite(pct)) continue;
    const usd = row.pnl_usd == null ? NaN : Number(row.pnl_usd);
    sink.push({ at: new Date(at).toISOString(), pct, usd: Number.isFinite(usd) ? usd : null });
  }
}

/** Evenly thin a series to at most `limit` points, always keeping both ends. */
function downsample(points: PathPoint[], limit: number): PathPoint[] {
  if (points.length <= limit) return points;
  const step = (points.length - 1) / (limit - 1);
  const out: PathPoint[] = [];
  for (let i = 0; i < limit; i++) out.push(points[Math.round(i * step)]);
  return out;
}

export async function readTradePath(meridianRoot: string, position: string,
  deployedAt: unknown, closedAt: unknown): Promise<PathSeries> {
  const base: PathSeries = { status: "unavailable", position, points: [],
    total_ticks: 0, rejected_suspicious: 0, downsampled: false, scanned_files: [] };

  const from = iso(deployedAt);
  const to = iso(closedAt);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return { ...base, reason: "trade_window_unavailable" };
  }
  if (to - from > MAX_SPAN_MS) return { ...base, reason: "trade_window_too_long" };

  const days = [];
  for (let day = Math.floor(from/86400000); day <= Math.floor(to/86400000); day++) days.push(new Date(day*86400000).toISOString().slice(0,10));
  const points: PathPoint[] = [];
  const counters = { rejected: 0, bytes: 0 };
  const scanned: string[] = [];
  let truncated = false;

  for (const day of days) {
    let file: string;
    try { file = resolveInside(meridianRoot, `logs/snapshots-${day}.jsonl`); }
    catch { continue; }
    if (!fs.existsSync(file)) file += '.gz';
    if (!fs.existsSync(file)) continue;
    try {
      scanned.push(`snapshots-${day}.jsonl${file.endsWith('.gz') ? '.gz' : ''}`);
      await scanFile(file, position, from, to, points, counters);
    } catch (error) {
      if (error instanceof RangeError || points.length) truncated = true;
    }
    if (truncated) break;
  }

  if (!points.length) {
    return { ...base, reason: scanned.length ? "no_ticks_for_position" : "snapshot_logs_unavailable",
      rejected_suspicious: counters.rejected, scanned_files: scanned };
  }
  points.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const thinned = downsample(points, MAX_POINTS);
  return {
    status: truncated ? "partial" : "available",
    ...(truncated ? { reason: "scan_byte_limit_reached" } : {}),
    position,
    points: thinned,
    total_ticks: points.length,
    rejected_suspicious: counters.rejected,
    downsampled: thinned.length < points.length,
    scanned_files: scanned,
  };
}
