#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function sniperBucket(value) {
  if (value == null || value === "") return "unavailable";
  const count = Number(value);
  if (!Number.isFinite(count)) return "unavailable";
  if (count <= 20) return "0-20";
  if (count <= 50) return "21-50";
  if (count <= 75) return "51-75";
  return ">75";
}

function summarize(rows) {
  const settled = rows.filter((row) => Number.isFinite(row.pnl_usd));
  const totalUsd = settled.reduce((sum, row) => sum + row.pnl_usd, 0);
  const outcomes = {};
  for (const row of rows) outcomes[row.outcome_code] = (outcomes[row.outcome_code] ?? 0) + 1;
  return {
    trades: rows.length,
    settled_trades: settled.length,
    total_pnl_usd: Number(totalUsd.toFixed(4)),
    mean_pnl_usd: settled.length ? Number((totalUsd / settled.length).toFixed(4)) : null,
    win_rate_pct: settled.length ? Number((settled.filter((row) => row.pnl_usd > 0).length / settled.length * 100).toFixed(2)) : null,
    outcomes,
  };
}

export function generateSniperOutcomeReport({ indexPath = path.join(ROOT, "trade-history/index.json") } = {}) {
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const historyRoot = path.dirname(indexPath);
  const rows = index.trades.map((entry) => {
    const record = JSON.parse(fs.readFileSync(path.join(historyRoot, entry.json_file), "utf8"));
    const count = record.deploy?.filter_snapshot?.observed?.gmgn_sniper_count;
    const normalizedCount = count == null || count === "" ? null : Number(count);
    return {
      position: entry.position,
      pair: entry.pair,
      outcome_code: entry.outcome_code,
      sniper_count: Number.isFinite(normalizedCount) ? normalizedCount : null,
      bucket: sniperBucket(count),
      pnl_usd: Number.isFinite(Number(record.close?.settlement?.settled_pnl_usd))
        ? Number(record.close.settlement.settled_pnl_usd)
        : null,
    };
  });
  const bucketOrder = ["0-20", "21-50", "51-75", ">75", "unavailable"];
  return {
    schema_version: "sniper-outcomes-v1",
    generated_at: new Date().toISOString(),
    input: { index_path: path.relative(ROOT, indexPath), trades: rows.length },
    buckets: Object.fromEntries(bucketOrder.map((bucket) => [bucket, summarize(rows.filter((row) => row.bucket === bucket))])),
    shadow_threshold: {
      max_sniper_count: 20,
      would_reject: summarize(rows.filter((row) => row.sniper_count != null && row.sniper_count > 20)),
      would_allow: summarize(rows.filter((row) => row.sniper_count != null && row.sniper_count <= 20)),
      unavailable: summarize(rows.filter((row) => row.sniper_count == null)),
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(JSON.stringify(generateSniperOutcomeReport(), null, 2));
}
