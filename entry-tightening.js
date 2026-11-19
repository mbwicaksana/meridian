import fs from "node:fs";
import { ceilOrganicScore } from "./organic-score.js";

export function entryQualityRejection({ volume, organic }, screening) {
  organic = ceilOrganicScore(organic);
  for (const [label, value, minimum] of [["pool volume", volume, screening.minPoolVolume], ["organic score", organic, screening.minOrganic]]) {
    if (!(minimum > 0)) continue;
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return `${label} unavailable`;
    if (Number(value) < minimum) return `${label} ${value} < min ${minimum}`;
  }
  return null;
}

export function stopLossCooldownReason(baseMint, minutes, trades, now = Date.now()) {
  if (!(minutes > 0)) return null;
  if (!baseMint) return "Cannot verify STOP_LOSS cooldown: missing base mint";
  const last = trades.filter(t => t.base_mint === baseMint && t.outcome_code === "STOP_LOSS")
    .reduce((latest, t) => Math.max(latest, Date.parse(t.recorded_at) || 0), 0);
  const remaining = last + minutes * 60_000 - now;
  return last && remaining > 0 ? `STOP_LOSS token cooldown: ${Math.ceil(remaining / 60_000)}m remaining` : null;
}

export function readStopLossCooldown(baseMint, minutes) {
  if (!(minutes > 0)) return null;
  try {
    const history = JSON.parse(fs.readFileSync(new URL("./trade-history/index.json", import.meta.url), "utf8"));
    if (!Array.isArray(history.trades)) throw new Error("Invalid history");
    return stopLossCooldownReason(baseMint, minutes, history.trades);
  } catch { return "Cannot verify STOP_LOSS cooldown: trade history unavailable"; }
}
