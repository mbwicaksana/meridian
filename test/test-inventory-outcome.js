import assert from "node:assert/strict";
import { normalizeOutcomeCode } from "../filter-snapshot.js";
for (const code of ["INVENTORY_GUARD_IN_RANGE", "INVENTORY_GUARD_BELOW_RANGE"]) {
  assert.equal(normalizeOutcomeCode({ decision_code: code }), code);
  assert.equal(normalizeOutcomeCode({ trigger_snapshot: { trigger_exit_action: code } }), code);
  assert.equal(normalizeOutcomeCode({ close_reason: `${code}: token 100%, PnL -8%` }), code);
}
assert.equal(normalizeOutcomeCode({ close_reason: "authoritative closed-position reconciliation" }), "UNKNOWN");
assert.equal(normalizeOutcomeCode({ decision_code: "MANUAL", close_reason: "User-requested recovery of failed LOW_YIELD close" }), "MANUAL");
console.log("inventory outcome classification passed");
