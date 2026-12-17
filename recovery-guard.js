import fs from "node:fs";
import { fileURLToPath } from "node:url";

export function recoveryGuardConfig(input = {}) {
  const c = {
    recoveryGuardMode: input.recoveryGuardMode ?? "off",
    recoveryGuardArmPnlPct: input.recoveryGuardArmPnlPct ?? -5,
    recoveryGuardExitPnlPct: input.recoveryGuardExitPnlPct ?? 0,
    recoveryGuardConfirmObservations: input.recoveryGuardConfirmObservations ?? 2,
    recoveryGuardMaxObservationGapSeconds: input.recoveryGuardMaxObservationGapSeconds ?? 15,
    recoveryGuardMaxObservationAgeSeconds: input.recoveryGuardMaxObservationAgeSeconds ?? 15,
  };
  if (!["off", "shadow", "enforce"].includes(c.recoveryGuardMode)
    || !Number.isFinite(c.recoveryGuardArmPnlPct) || c.recoveryGuardArmPnlPct >= 0
    || !Number.isFinite(c.recoveryGuardExitPnlPct) || c.recoveryGuardExitPnlPct < 0
    || !Number.isInteger(c.recoveryGuardConfirmObservations) || c.recoveryGuardConfirmObservations < 2
    || ![c.recoveryGuardMaxObservationGapSeconds, c.recoveryGuardMaxObservationAgeSeconds].every(v => Number.isFinite(v) && v > 0)) {
    throw new Error("Invalid recovery guard configuration");
  }
  return c;
}

// Persist only durable arm evidence; restart always requires fresh exit confirmations.
export function createRecoveryGuard({ file } = {}) {
  if (file instanceof URL) file = fileURLToPath(file);
  let durable = {};
  if (file && fs.existsSync(file)) {
    try {
      durable = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!durable || typeof durable !== "object" || Array.isArray(durable)) durable = {};
    } catch { console.error("Recovery guard state unavailable; fresh arm evidence required"); }
  }
  const states = new Map();
  const save = () => {
    if (!file) return;
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(durable));
    fs.renameSync(`${file}.tmp`, file);
  };
  return function evaluate(p, scan, input, lifecycle, now = Date.now()) {
    const c = recoveryGuardConfig(input), key = p.position;
    const signature = JSON.stringify([p.pool, lifecycle, c]);
    let s = states.get(key);
    if (!s || s.signature !== signature) {
      s = { signature, armed: durable[key]?.signature === signature, arm: 0, exit: 0, at: null, id: null };
      states.set(key, s);
    }
    const result = status => ({ mode: c.recoveryGuardMode, status, armed: s.armed,
      arm_confirmations: s.arm, exit_confirmations: s.exit,
      arm_pnl_pct: c.recoveryGuardArmPnlPct, exit_pnl_pct: c.recoveryGuardExitPnlPct });
    if (c.recoveryGuardMode === "off") return result("off");
    const at = Date.parse(p.source_observed_at);
    if (!key || !lifecycle || !p.source_observation_id || !Number.isFinite(at) || at > now
      || now - at > c.recoveryGuardMaxObservationAgeSeconds * 1000
      || scan?.complete !== true || scan?.partial !== false || scan?.scan_complete !== true
      || scan?.error || scan?.scan_error || scan?._wideRangeIncomplete
      || !Array.isArray(scan.positions) || scan.total_positions !== scan.positions.length
      || p.scan_complete !== true || p.scan_error || p.valuation_complete === false
      || p.price_missing || p.price_missing_raw || p.deposits_missing || p.deposits_missing_raw
      || p.pnl_fallback || p.pnl_pct_suspicious || p.bin_driven_spike
      || !Number.isFinite(p.pnl_pct)) {
      s.arm = 0; s.exit = 0;
      return result("invalid_observation");
    }
    if (s.at !== null && (at <= s.at || s.id === p.source_observation_id)) return result("duplicate");
    if (s.at !== null && at - s.at > c.recoveryGuardMaxObservationGapSeconds * 1000) { s.arm = 0; s.exit = 0; }
    s.at = at; s.id = p.source_observation_id;
    if (!s.armed) {
      s.arm = p.pnl_pct <= c.recoveryGuardArmPnlPct ? s.arm + 1 : 0;
      if (s.arm >= c.recoveryGuardConfirmObservations) {
        durable[key] = { signature, armed_at: p.source_observed_at };
        save();
        s.armed = true;
      }
    }
    s.exit = s.armed && p.pnl_pct >= c.recoveryGuardExitPnlPct ? s.exit + 1 : 0;
    if (s.exit < c.recoveryGuardConfirmObservations) return result(s.armed ? "armed" : "observing");
    return { ...result("signal"), action: { action: "CLOSE", exit_action: "RECOVERY_GUARD",
      rule: "recovery_guard", reason: `RECOVERY_GUARD: previously <=${c.recoveryGuardArmPnlPct}%, recovered to ${p.pnl_pct}% (${s.exit} observations)` } };
  };
}
