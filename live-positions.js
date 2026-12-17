import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { log } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIVE_POSITIONS_FILE = process.env.MERIDIAN_LIVE_POSITIONS_PATH || path.join(__dirname, "live-positions.json");
const LIVE_POSITIONS_TMP = `${LIVE_POSITIONS_FILE}.tmp`;
const recoveryEvidence = new Map();
export function recordRecoveryGuardStatus(position, result) {
  if (result.status === "duplicate") return;
  recoveryEvidence.set(position, { ...result, observed_at: new Date().toISOString() });
}


export function writeLivePositions(positions) {
  try {
    const payload = {
      captured_at: new Date().toISOString(),
      positions: (Array.isArray(positions) ? positions : []).map((position) => ({
        position: position.position,
        recovery_guard: recoveryEvidence.get(position.position) ?? null,
        pool: position.pool,
        pair: position.pair,
        total_value_usd: position.total_value_true_usd ?? (position.pnl_currency === 'SOL' ? null : position.total_value_usd),
        pnl_usd: position.pnl_true_usd ?? (position.pnl_currency === 'SOL' ? null : position.pnl_usd),
        pnl_true_usd: position.pnl_true_usd,
        pnl_sol: position.pnl_sol ?? null,
        pnl_currency: position.pnl_currency ?? null,
        pnl_pct: position.deposits_missing_raw || position.price_missing_raw ? null : position.pnl_pct,
        unclaimed_fees_usd: position.unclaimed_fees_true_usd ?? (position.pnl_currency === 'SOL' ? null : position.unclaimed_fees_usd),
        unclaimed_fees_true_usd: position.unclaimed_fees_true_usd,
        fee_per_tvl_24h: position.fee_per_tvl_24h,
        deposit_sol: position.deposits_sol_raw > 0 ? position.deposits_sol_raw : null,
        deposits_missing: position.deposits_missing_raw,
        in_range: position.in_range,
        minutes_out_of_range: position.minutes_out_of_range,
        age_minutes: position.age_minutes,
        active_bin: position.active_bin,
        lower_bin: position.lower_bin,
        upper_bin: position.upper_bin,
      })),
    };
    fs.writeFileSync(LIVE_POSITIONS_TMP, JSON.stringify(payload));
    fs.renameSync(LIVE_POSITIONS_TMP, LIVE_POSITIONS_FILE);
  } catch (error) {
    log("state_error", `Failed to persist live positions: ${error.message}`);
  }
}
