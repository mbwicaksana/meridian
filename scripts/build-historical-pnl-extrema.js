import fs from "fs";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import { atomicWriteJson } from "../utils/atomic-write.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const lessonsPath = process.env.MERIDIAN_LESSONS_PATH || path.join(root, "lessons.json");
const logsPath = process.env.MERIDIAN_LOGS_PATH || path.join(root, "logs");
const outputPath = process.env.MERIDIAN_HISTORICAL_EXTREMA_PATH || path.join(root, "trade-history", "historical-extrema.json");

const ledger = JSON.parse(fs.readFileSync(lessonsPath, "utf8"));
if (!Array.isArray(ledger.performance)) throw new Error("Accounting ledger performance array is unavailable");

const positions = new Map(ledger.performance.map((trade) => [trade.position, {
  deployedAt: Date.parse(trade.deployed_at),
  recordedAt: Date.parse(trade.recorded_at),
  initialValueUsd: Number(trade.initial_value_usd),
  peakPnlPct: null,
  peakPnlUsd: null,
  lowestPnlPct: null,
  lowestPnlUsd: null,
  firstObservedAt: null,
  lastObservedAt: null,
  reliableObservations: 0,
  source: null,
}]));

for (const trade of ledger.performance) {
  const extrema = positions.get(trade.position);
  const match = String(trade.close_reason || "").match(/peak\s+([+-]?\d+(?:\.\d+)?)%/i);
  if (!match) continue;
  extrema.peakPnlPct = Number(match[1]);
  if (Number.isFinite(extrema.initialValueUsd)) extrema.peakPnlUsd = extrema.initialValueUsd * extrema.peakPnlPct / 100;
  extrema.source = "close_reason";
}

const snapshotFiles = fs.readdirSync(logsPath)
  .filter((name) => /^snapshots-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
  .sort();

for (const name of snapshotFiles) {
  const input = readline.createInterface({ input: fs.createReadStream(path.join(logsPath, name)), crlfDelay: Infinity });
  for await (const line of input) {
    if (!line) continue;
    let observation;
    try { observation = JSON.parse(line); } catch { continue; }
    const extrema = positions.get(observation.position);
    if (!extrema) continue;
    const observedAt = Date.parse(observation.timestamp);
    if (!Number.isFinite(observedAt)) continue;
    if (Number.isFinite(extrema.deployedAt) && observedAt < extrema.deployedAt) continue;
    if (Number.isFinite(extrema.recordedAt) && observedAt > extrema.recordedAt) continue;

    const confirmedPeak = Number(observation.peak_pnl_pct);
    if (Number.isFinite(confirmedPeak) && (extrema.peakPnlPct == null || confirmedPeak > extrema.peakPnlPct)) {
      extrema.peakPnlPct = confirmedPeak;
      extrema.peakPnlUsd = Number.isFinite(extrema.initialValueUsd) ? extrema.initialValueUsd * confirmedPeak / 100 : null;
    }

    const pnlPct = Number(observation.pnl_pct);
    const pnlUsd = Number(observation.pnl_true_usd ?? observation.pnl_usd);
    if (observation.pnl_pct_suspicious === true || !Number.isFinite(pnlPct)) continue;
    extrema.reliableObservations += 1;
    extrema.firstObservedAt ??= observation.timestamp;
    extrema.lastObservedAt = observation.timestamp;
    if (extrema.lowestPnlPct == null || pnlPct < extrema.lowestPnlPct) {
      extrema.lowestPnlPct = pnlPct;
      extrema.lowestPnlUsd = Number.isFinite(pnlUsd) ? pnlUsd : null;
    }
    extrema.source = "snapshot_telemetry";
  }
}

const result = {};
for (const [position, extrema] of positions) {
  if (extrema.source == null) continue;
  const lowestPnlPct = extrema.reliableObservations > 0 ? Math.min(0, extrema.lowestPnlPct) : null;
  result[position] = {
    peak_pnl_pct: extrema.peakPnlPct,
    peak_pnl_usd: extrema.peakPnlUsd,
    lowest_pnl_pct: lowestPnlPct,
    lowest_pnl_usd: lowestPnlPct === 0 ? 0 : extrema.lowestPnlUsd,
    extrema_source: extrema.source,
    extrema_first_observed_at: extrema.firstObservedAt,
    extrema_last_observed_at: extrema.lastObservedAt,
    extrema_reliable_observations: extrema.reliableObservations,
  };
}

atomicWriteJson(outputPath, {
  schema_version: 1,
  generated_at: new Date().toISOString(),
  snapshot_files: snapshotFiles.length,
  positions: result,
});
console.log(JSON.stringify({ output: outputPath, snapshot_files: snapshotFiles.length, positions: Object.keys(result).length }, null, 2));
