import assert from "node:assert/strict";

import {
  adaptProductionObservation,
  computeObservationFingerprint,
  computeRangeSignature,
} from "../tools/continuing-deterioration.js";

const POSITION = "11111111111111111111111111111111";
const POOL = "22222222222222222222222222222222";

function fixture(overrides = {}) {
  return {
    position: POSITION,
    pool: POOL,
    active_bin: -12,
    lower_bin: -10,
    upper_bin: 20,
    bin_step: 80,
    pnl_pct: -12.5,
    pnl_true_usd: -13.25,
    total_value_true_usd: 92.75,
    unclaimed_fees_true_usd: 1.5,
    pnl_pct_suspicious: false,
    price_missing_raw: false,
    deposits_missing_raw: false,
    pnl_inputs_raw: {
      price_x_usd: 0.25,
      sol_usd: 200,
      x_raw: "400000000",
      y_raw: "100000000",
      x_human: 400,
      y_human: 0.1,
      deposits_usd: 107.5,
      withdraw_usd: 0,
      claimed_usd: 2,
    },
    ...overrides,
  };
}

function scan(overrides = {}) {
  return {
    scan_id: "scan_fixture_1",
    source_observed_at: "2026-07-23T12:00:00.000Z",
    fetched_at: "2026-07-23T12:00:01.000Z",
    scan_complete: true,
    scan_error: null,
    ...overrides,
  };
}

const adapted = adaptProductionObservation(fixture(), scan(), { bin_step: 80 });
assert.equal(adapted.ok, true);
assert.deepEqual(Object.keys(adapted.observation), [
  "schema_version", "position_address", "pool_address", "range_signature",
  "source_observation_id", "source_observed_at", "fetched_at", "active_bin",
  "lower_bin", "upper_bin", "bin_step", "pnl_pct", "pnl_usd",
  "position_value_usd", "unclaimed_fees_usd", "token_price_usd",
  "sol_price_usd", "token_amount", "sol_amount", "token_value_usd",
  "sol_value_usd", "pnl_pct_suspicious", "price_missing", "deposits_missing",
  "scan_id", "scan_complete", "scan_error",
]);
assert.equal(adapted.observation.schema_version, 1);
assert.equal(adapted.observation.range_signature, "-10:20:80");
assert.equal(adapted.observation.token_value_usd, 100);
assert.equal(adapted.observation.sol_value_usd, 20);
assert.match(adapted.observation.source_observation_id, /^obs_[0-9a-f]{8}$/);

const laterFetch = adaptProductionObservation(fixture(), scan({ fetched_at: "2026-07-23T12:00:09.000Z" }), { bin_step: 80 });
assert.equal(laterFetch.ok, true);
assert.equal(laterFetch.observation.source_observation_id, adapted.observation.source_observation_id);

assert.equal(adaptProductionObservation(fixture(), scan(), null).ok, true);
assert.equal(adaptProductionObservation(fixture(), scan(), { bin_step: 80 }).ok, true);
const missingFreshStep = adaptProductionObservation(fixture({ bin_step: null }), scan(), { bin_step: 80 });
assert.equal(missingFreshStep.ok, false);
assert.ok(missingFreshStep.missing_or_invalid_fields.includes("bin_step"));
const conflictingStep = adaptProductionObservation(fixture(), scan(), { bin_step: 100 });
assert.equal(conflictingStep.ok, false);
assert.ok(conflictingStep.missing_or_invalid_fields.includes("tracked.bin_step"));

const incomplete = adaptProductionObservation(fixture(), scan({ scan_complete: false, scan_error: "RPC timeout" }));
assert.equal(incomplete.ok, false);
assert.ok(incomplete.missing_or_invalid_fields.includes("scan_authority"));

const equalRange = fixture({ lower_bin: 20, upper_bin: 20, active_bin: 20 });
assert.equal(computeRangeSignature(equalRange), "20:20:80");
assert.equal(adaptProductionObservation(equalRange, scan()).ok, true);

const baselineFingerprint = computeObservationFingerprint(adapted.observation);
assert.ok(baselineFingerprint);
for (const [field, value] of [
  ["active_bin", -13],
  ["lower_bin", -11],
  ["upper_bin", 21],
  ["bin_step", 100],
  ["token_price_usd", 0.3],
  ["sol_price_usd", 201],
  ["token_amount", 401],
  ["sol_amount", 0.2],
  ["pnl_pct", -13],
  ["pnl_usd", -14],
  ["pnl_pct_suspicious", true],
  ["price_missing", true],
  ["deposits_missing", true],
]) {
  assert.notEqual(
    computeObservationFingerprint({ ...adapted.observation, [field]: value }),
    baselineFingerprint,
    `${field} must affect the fingerprint`,
  );
}

console.log("production observation contract: passed");
