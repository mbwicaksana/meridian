import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRecoveryGuard, recoveryGuardConfig } from "../recovery-guard.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-recovery-"));
const file = path.join(dir, "state.json");
const c = recoveryGuardConfig({ recoveryGuardMode: "enforce" });
let evaluate = createRecoveryGuard({ file });
let time = Date.now();
function tick(pct, options = {}) {
  time += 3000;
  const p = { position: "p", pool: "pool", pnl_pct: pct, source_observation_id: String(time),
    source_observed_at: new Date(time).toISOString(), scan_complete: true, ...options };
  return evaluate(p, { complete: true, partial: false, scan_complete: true, total_positions: 1, positions: [p] }, c, "deploy1", time);
}
try {
  assert.equal(tick(-5).armed, false);
  assert.equal(tick(-4).armed, false);
  assert.equal(tick(-6).armed, false);
  assert.equal(tick(-7).armed, true);
  assert.equal(tick(0).action, undefined);
  assert.equal(tick(0, { source_observation_id: String(time) }).status, "duplicate");
  assert.equal(tick(-0.1).action, undefined);
  assert.equal(tick(0).action, undefined);
  assert.equal(tick(0.2).action.exit_action, "RECOVERY_GUARD");
  evaluate = createRecoveryGuard({ file });
  assert.equal(tick(0).action, undefined);
  assert.equal(tick(0).action.exit_action, "RECOVERY_GUARD");
  tick(0, { price_missing: true });
  assert.equal(tick(0).action, undefined);
  time += 20_000;
  assert.equal(tick(0).action, undefined);
  assert.equal(tick(0).action.exit_action, "RECOVERY_GUARD");
  const p = { position: "p", pool: "pool", pnl_pct: 1, source_observation_id: "new", source_observed_at: new Date(time).toISOString(), scan_complete: true };
  assert.equal(evaluate(p, { complete: true, partial: false, scan_complete: true, total_positions: 1, positions: [p] }, c, "deploy2", time).armed, false);
  assert.throws(() => recoveryGuardConfig({ recoveryGuardArmPnlPct: 5 }));
  console.log("Recovery guard: arm, reset, duplicate, persistence, freshness gap and lifecycle checks passed");
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
