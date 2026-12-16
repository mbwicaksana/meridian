import assert from "node:assert/strict";
import {
  applyBaseMintAgeAwareSizing,
  BASE_MINT_AGE_SIZING_POLICY_ID,
  buildBaseMintExposureTelemetry,
  normalizeGmgnTokenAgeEvidence,
  normalizeMeteoraTokenAgeEvidence,
  reconcileTokenAgeEvidence,
  recomputeFinalBaseMintAgePolicy,
} from "../deploy-sizing.js";

const HOUR = 3_600_000;
const authorizedAt = "2026-08-08T12:00:00.000Z";
const authorizedMs = Date.parse(authorizedAt);
const wallet = "Wallet1111111111111111111111111111111111111";
const mint = "Mint111111111111111111111111111111111111111";

function decide({
  ageMs = 6 * HOUR,
  count = 0,
  canonicalAmount = 1.4,
  explicitAmountSol = null,
  observedAt = authorizedAt,
  evidenceMint = mint,
  tokenAgeHours = ageMs / HOUR,
  overrides = {},
} = {}) {
  return applyBaseMintAgeAwareSizing(
    { status: "equal_allocation", amount_sol: canonicalAmount },
    {
      activeWallet: wallet,
      baseMint: mint,
      confirmedExposureCount: count,
      tokenAgeEvidence: {
        base_mint: evidenceMint,
        token_created_at: new Date(authorizedMs - ageMs).toISOString(),
        token_age_hours: tokenAgeHours,
        age_source: "meteora_pool_detail",
        age_observed_at: observedAt,
      },
      authorizedAt,
      deployAmountSol: 0.5,
      explicitAmountSol,
      exposureLedgerRevision: 7,
      ...overrides,
    },
  );
}

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (error) {
    console.error(`FAIL: ${name}\n  ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

test('custom first-exposure cutoff, multiplier, floor and opt-out are independent of admission', () => {
  const firstExposureSizing = {enabled:true, tokenAgeHoursBelow:36, sizeMultiplier:0.65};
  const choose = (hours, count=0, patch={}) => decide({ageMs:hours*HOUR,count,canonicalAmount:1.27,
    overrides:{ageAwareSizingEnabled:false,firstExposureSizing:{...firstExposureSizing,...patch}}});
  assert.equal(choose(35).adjusted_amount_sol,0.82);
  assert.equal(choose(36).adjusted_amount_sol,1.27);
  assert.equal(choose(35,1).adjusted_amount_sol,1.27);
  assert.equal(choose(10,0,{enabled:false}).adjusted_amount_sol,1.27);
  assert.equal(choose(10,0,{sizeMultiplier:1.2}).block_code,'sizing_config_invalid');
  assert.equal(choose(2).block_code,'token_below_minimum_age');
});

test("uses the stable policy identity and honors the configured minimum-age boundary", () => {
  const below = decide({ ageMs: 6 * HOUR - 1 });
  assert.equal(below.policy_id, BASE_MINT_AGE_SIZING_POLICY_ID);
  assert.equal(below.block_code, "token_below_minimum_age");
  // The default floor remains 6h; lowering minDeployTokenAgeHours admits younger tokens.
  assert.equal(decide({ ageMs: 6 * HOUR - 1, overrides: { minDeployTokenAgeHours: 2 } }).status, "age_adjusted");
  assert.equal(decide({ ageMs: 2 * HOUR - 1, overrides: { minDeployTokenAgeHours: 2 } }).block_code, "token_below_minimum_age");
  assert.equal(decide({ ageMs: 6 * HOUR }).status, "age_adjusted");
  assert.equal(decide({ ageMs: 6 * HOUR }).age_tier, null);
  assert.equal(decide({ ageMs: 6 * HOUR }).multiplier, 0.5);
});

test("enforces configured minimum and maximum age in the pure final policy", () => {
  assert.equal(decide({ ageMs: 6 * HOUR - 1, overrides: { maxTokenAgeHours: 720 } }).block_code, "token_below_minimum_age");
  assert.equal(decide({ ageMs: 720 * HOUR, overrides: { maxTokenAgeHours: 720 } }).status, "age_adjusted");
  assert.equal(decide({ ageMs: 720 * HOUR + 1, overrides: { maxTokenAgeHours: 720 } }).block_code, "token_above_maximum_age");
  assert.equal(decide({ overrides: { maxTokenAgeHours: 5 } }).block_code, "sizing_config_invalid");
  // A lowered floor also lowers the smallest admissible maximum-age ceiling.
  assert.equal(decide({ ageMs: 4 * HOUR, overrides: { maxTokenAgeHours: 5, minDeployTokenAgeHours: 2 } }).status, "age_adjusted");
  assert.equal(decide({ overrides: { maxTokenAgeHours: 1, minDeployTokenAgeHours: 2 } }).block_code, "sizing_config_invalid");
  assert.equal(decide({ overrides: { minDeployTokenAgeHours: 0 } }).block_code, "sizing_config_invalid");
});

test("strict Meteora normalizer validates public keys, Unix milliseconds, and plausible bounds", () => {
  const validMint = "So11111111111111111111111111111111111111112";
  const requestedAt = "2026-08-08T11:59:59.000Z";
  const receivedAt = "2026-08-08T12:00:00.000Z";
  const createdMs = Date.parse("2026-08-08T06:00:00.000Z");
  const evidence = normalizeMeteoraTokenAgeEvidence({ token_x: { address: validMint, created_at: createdMs } }, {
    expectedBaseMint: validMint, requestedAt, receivedAt,
  });
  assert.equal(evidence.token_age_hours, 6);
  // created_at in seconds is now accepted and normalized to milliseconds
  const secondsEvidence = normalizeMeteoraTokenAgeEvidence({ token_x: { address: validMint, created_at: Math.floor(createdMs / 1000) } }, { expectedBaseMint: validMint, requestedAt, receivedAt });
  assert.ok(secondsEvidence, "seconds-based created_at should produce valid evidence");
  assert.equal(Math.round(secondsEvidence.token_age_hours), 6);
  assert.equal(normalizeMeteoraTokenAgeEvidence({ token_x: { address: validMint, created_at: new Date(createdMs).toISOString() } }, { expectedBaseMint: validMint, requestedAt, receivedAt }), null);
  assert.equal(normalizeMeteoraTokenAgeEvidence({ token_x: { address: "not-a-key", created_at: createdMs } }, { requestedAt, receivedAt }), null);
  assert.equal(normalizeMeteoraTokenAgeEvidence({ token_x: { address: validMint, created_at: Date.parse("2019-01-01T00:00:00Z") } }, { requestedAt, receivedAt }), null);
  assert.equal(normalizeMeteoraTokenAgeEvidence({ token_x: { address: validMint, created_at: Date.parse(receivedAt) + 5 * 60_000 + 1 } }, { expectedBaseMint: validMint, requestedAt, receivedAt }), null);
});

test("strict Meteora normalizer accepts the observed Doom pool-detail timestamp", () => {
  const doomMint = "Gymbmn9wwMKe4NnmVceyyfpncp9arbwPfSdBsyY9pump";
  const evidence = normalizeMeteoraTokenAgeEvidence({
    token_x: { address: doomMint, created_at: 1785781477000 },
  }, {
    expectedBaseMint: doomMint,
    requestedAt: "2026-08-09T00:42:36.000Z",
    receivedAt: "2026-08-09T00:42:37.000Z",
  });
  assert.equal(evidence.token_created_at, "2026-08-03T18:24:37.000Z");
  assert.equal(evidence.age_source, "meteora_pool_detail");
  assert.ok(evidence.token_age_hours > 24);
});

test("normalizeMeteoraTokenAgeEvidence handles created_at in seconds", () => {
  const validMint = "So11111111111111111111111111111111111111112";
  const requestedAt = "2026-08-12T12:00:00.000Z";
  const receivedAt = "2026-08-12T12:00:01.000Z";
  const createdSeconds = Math.floor(Date.parse("2026-08-09T12:00:00.000Z") / 1000);
  const evidence = normalizeMeteoraTokenAgeEvidence(
    { token_x: { address: validMint, created_at: createdSeconds } },
    { expectedBaseMint: validMint, requestedAt, receivedAt },
  );
  assert.ok(evidence, "evidence should not be null for seconds-based created_at");
  assert.ok(evidence.token_age_hours > 0);
});

test("normalizeMeteoraTokenAgeEvidence still handles created_at in milliseconds (regression)", () => {
  const validMint = "So11111111111111111111111111111111111111112";
  const requestedAt = "2026-08-12T12:00:00.000Z";
  const receivedAt = "2026-08-12T12:00:01.000Z";
  const createdMs = Date.parse("2026-08-09T12:00:00.000Z");
  const evidence = normalizeMeteoraTokenAgeEvidence(
    { token_x: { address: validMint, created_at: createdMs } },
    { expectedBaseMint: validMint, requestedAt, receivedAt },
  );
  assert.ok(evidence, "evidence should not be null for ms-based created_at");
  assert.ok(evidence.token_age_hours > 0);
});

test("strict GMGN normalizer requires exact mint identity and Unix seconds", () => {
  const validMint = "So11111111111111111111111111111111111111112";
  const requestedAt = "2026-08-12T12:00:00.000Z";
  const receivedAt = "2026-08-12T12:00:01.000Z";
  const createdSeconds = Math.floor(Date.parse("2026-08-09T12:00:00.000Z") / 1000);
  const evidence = normalizeGmgnTokenAgeEvidence(
    { address: validMint, creation_timestamp: createdSeconds },
    { expectedBaseMint: validMint, requestedAt, receivedAt },
  );
  assert.equal(evidence.base_mint, validMint);
  assert.equal(evidence.token_created_at, "2026-08-09T12:00:00.000Z");
  assert.equal(evidence.age_source, "gmgn_token_info");
  assert.equal(normalizeGmgnTokenAgeEvidence({ address: validMint, creation_timestamp: createdSeconds * 1000 }, { expectedBaseMint: validMint, requestedAt, receivedAt }), null);
  assert.equal(normalizeGmgnTokenAgeEvidence({ address: "11111111111111111111111111111111", creation_timestamp: createdSeconds }, { expectedBaseMint: validMint, requestedAt, receivedAt }), null);
  assert.equal(normalizeGmgnTokenAgeEvidence({ creation_timestamp: createdSeconds }, { expectedBaseMint: validMint, requestedAt, receivedAt }), null);
});

test("age evidence reconciliation prefers Meteora, permits GMGN fallback, and blocks conflicts", () => {
  const base = {
    base_mint: "So11111111111111111111111111111111111111112",
    token_created_at: "2026-08-09T12:00:00.000Z",
    token_age_hours: 72,
    age_observed_at: "2026-08-12T12:00:00.000Z",
  };
  const meteora = { ...base, age_source: "meteora_pool_detail" };
  const gmgn = { ...base, age_source: "gmgn_token_info" };
  const agreement = reconcileTokenAgeEvidence({ meteoraEvidence: meteora, gmgnEvidence: { ...gmgn, token_created_at: "2026-08-09T12:00:01.000Z" } });
  assert.equal(agreement.status, "accepted");
  assert.equal(agreement.resolution, "agreement");
  assert.equal(agreement.evidence, meteora);
  assert.equal(reconcileTokenAgeEvidence({ gmgnEvidence: gmgn }).resolution, "gmgn_fallback");
  assert.equal(reconcileTokenAgeEvidence({ meteoraEvidence: meteora }).resolution, "meteora_only");
  assert.equal(reconcileTokenAgeEvidence({}).block_code, "token_age_unavailable");
  assert.equal(reconcileTokenAgeEvidence({ meteoraEvidence: meteora, gmgnEvidence: { ...gmgn, token_created_at: "2026-08-09T12:00:01.001Z" } }).block_code, "token_age_source_conflict");
  assert.equal(reconcileTokenAgeEvidence({ meteoraEvidence: meteora, gmgnIdentityMismatch: true }).block_code, "base_mint_identity_mismatch");
});

test("pure pre-sign recomputation keeps full size without age-tier transitions", () => {
  const before = decide({ ageMs: 12 * HOUR - 1, count: 1, canonicalAmount: 2 });
  const signingAt = new Date(authorizedMs + 2).toISOString();
  const after = recomputeFinalBaseMintAgePolicy({ status: "equal_allocation", amount_sol: 2 }, {
    activeWallet: wallet, baseMint: mint, confirmedExposureCount: 1,
    tokenAgeEvidence: {
      base_mint: mint, token_created_at: before.token_created_at, token_age_hours: 12,
      age_source: "meteora_pool_detail", age_observed_at: signingAt,
    },
    authorizedAt: signingAt, deployAmountSol: 0.5, exposureLedgerRevision: 8, maxTokenAgeHours: 720,
  }, before);
  // The tier matrix is removed: no boundary crossing or amount change across 12h.
  assert.equal(after.boundary_crossed, false);
  assert.equal(after.amount_changed, false);
  assert.equal(after.policy.age_tier, null);
  assert.equal(after.policy.adjusted_amount_lamports, 2_000_000_000);
});

test("telemetry uses exact event names and drops non-allowlisted or unbounded values", () => {
  const telemetry = buildBaseMintExposureTelemetry("BASE_MINT_EXPOSURE_CONFIRMED", {
    policy_id: BASE_MINT_AGE_SIZING_POLICY_ID,
    sizing_decision_id: "decision-1",
    block_code: "x".repeat(500),
    transaction_signatures: Array.from({ length: 30 }, (_, index) => `sig-${index}`),
    allocation_tier: "retained_capital",
    allocation_divisor: 1,
    secret: "must-not-appear",
  });
  assert.equal(telemetry.event, "BASE_MINT_EXPOSURE_CONFIRMED");
  assert.equal(telemetry.sizing_decision_id, "decision-1");
  assert.equal(telemetry.block_code.length, 160);
  assert.equal(telemetry.transaction_signatures.length, 20);
  assert.equal(telemetry.allocation_tier, "retained_capital");
  assert.equal(telemetry.allocation_divisor, 1);
  assert.equal(Object.hasOwn(telemetry, "secret"), false);
  assert.equal(buildBaseMintExposureTelemetry("deploy_policy", {}), null);
});

test("reduces only first exposure below twenty-four hours", () => {
  const cases = [
    [6, 0, "first"],
    [6, 1, "repeat"],
    [12, 0, "first"],
    [12, 3, "repeat"],
    [24, 0, "first"],
    [72, 9, "repeat"],
  ];
  for (const [hours, count, classification] of cases) {
    const result = decide({ ageMs: hours * HOUR, count });
    assert.equal(result.exposure_classification, classification, `${hours}h count=${count}`);
    assert.equal(result.multiplier, hours < 24 && count === 0 ? 0.5 : 1, `${hours}h count=${count}`);
    assert.equal(result.age_tier, null, `${hours}h count=${count}`);
    assert.equal(result.confirmed_exposure_count, count);
  }
});

test("classifies fractional age from timestamps rather than a floored evidence age", () => {
  const result = decide({ ageMs: 12 * HOUR + 1, count: 1, tokenAgeHours: 11 });
  assert.equal(result.age_tier, null);
  assert.equal(result.multiplier, 1);
  assert.equal(result.token_age_hours, (12 * HOUR + 1) / HOUR);
});

test("remaining-slot mode also reduces first-young entries and honors exact 24h boundary", () => {
  assert.equal(decide({ ageMs: 24 * HOUR - 1, overrides: { ageAwareSizingEnabled: false } }).multiplier, 0.5);
  assert.equal(decide({ ageMs: 24 * HOUR, overrides: { ageAwareSizingEnabled: false } }).multiplier, 1);
  assert.equal(decide({ count: 1, overrides: { ageAwareSizingEnabled: false } }).multiplier, 1);
});

test("floors half sizing exactly once and emits exact lamports", () => {
  const full = decide({ canonicalAmount: 1.43 });
  assert.equal(full.canonical_amount_cents, 143);
  assert.equal(full.raw_adjusted_amount_sol, 0.715);
  assert.equal(full.desired_adjusted_amount_cents, 71);
  assert.equal(full.desired_adjusted_amount_sol, 0.71);
  assert.equal(full.adjusted_amount_cents, 71);
  assert.equal(full.adjusted_amount_lamports, 710_000_000);
  assert.equal(full.applied_count, 1);

  const same = decide({ ageMs: 12 * HOUR, count: 1, canonicalAmount: 1.99 });
  assert.equal(same.desired_adjusted_amount_cents, 199);
  assert.equal(same.adjusted_amount_lamports, 1_990_000_000);
  assert.equal(same.applied_count, 1);
});

test("exhaustively rounds first-young sizing and preserves other cents", () => {
  for (const [hours, count] of [[6, 0], [12, 0], [20, 0], [12, 1], [24, 0]]) {
    for (let canonicalCents = 50; canonicalCents <= 5_000; canonicalCents++) {
      const result = decide({
        ageMs: hours * HOUR,
        count,
        canonicalAmount: canonicalCents / 100,
      });
      const expected = hours < 24 && count === 0 ? Math.floor(canonicalCents / 2) : canonicalCents;
      assert.equal(result.desired_adjusted_amount_cents, expected);
      assert.equal(result.adjusted_amount_cents, expected);
      assert.equal(result.adjusted_amount_lamports, expected * 10_000_000);
    }
  }
});

test("passes canonical amounts through at full size without clamping", () => {
  for (const canonicalAmount of [1.4, 0.8, 0.4]) {
    const result = decide({ canonicalAmount, count: 1 });
    assert.equal(result.desired_adjusted_amount_sol, canonicalAmount);
    assert.equal(result.adjusted_amount_sol, canonicalAmount);
    assert.equal(result.minimum_deploy_sol, 0.5);
    // No age reduction occurs, so nothing is clamped; amounts below the
    // minimum are rejected downstream by deploy_below_minimum.
    assert.equal(result.minimum_clamped, false);
  }
});

test("uses max(0.1, deployAmountSol) without introducing another minimum", () => {
  const result = decide({
    canonicalAmount: 0.4,
    overrides: { deployAmountSol: 0.1 },
  });
  assert.equal(result.desired_adjusted_amount_sol, 0.2);
  assert.equal(result.adjusted_amount_sol, 0.2);
  assert.equal(result.minimum_deploy_sol, 0.1);
  assert.equal(result.minimum_clamped, false);
});

test("never raises a valid canonical amount above its authority", () => {
  const result = decide({ canonicalAmount: 0.5 });
  assert.equal(result.adjusted_amount_sol, 0.25);
  assert.equal(result.adjusted_amount_cents, result.canonical_amount_cents / 2);
});

test("rejects non-cent canonical values rather than making a second rounding decision", () => {
  assert.equal(decide({ canonicalAmount: 1.001 }).block_code, "canonical_amount_invalid");
});

test("blocks missing, mismatched, stale, and future age evidence at exact boundaries", () => {
  assert.equal(decide({ overrides: { tokenAgeEvidence: null } }).block_code, "token_age_unavailable");
  assert.equal(decide({ evidenceMint: "OtherMint" }).block_code, "base_mint_identity_mismatch");
  assert.equal(decide({ observedAt: new Date(authorizedMs - 60_000).toISOString() }).status, "age_adjusted");
  assert.equal(decide({ observedAt: new Date(authorizedMs - 60_001).toISOString() }).block_code, "token_age_stale");
  assert.equal(decide({ observedAt: new Date(authorizedMs + 1).toISOString() }).block_code, "token_age_invalid");
  assert.equal(decide({ overrides: { tokenAgeEvidence: { base_mint: mint, token_created_at: new Date(authorizedMs - 6 * HOUR).toISOString(), token_age_hours: 6, age_source: "gmgn_rank", age_observed_at: authorizedAt } } }).block_code, "token_age_source_unaccepted");
  assert.equal(decide({ overrides: { tokenAgeEvidence: { base_mint: mint, token_created_at: new Date(authorizedMs - 6 * HOUR).toISOString(), token_age_hours: 6, age_source: "gmgn_token_info", age_observed_at: authorizedAt } } }).status, "age_adjusted");
});

test("blocks invalid dates, negative age, and non-finite age evidence", () => {
  assert.equal(decide({ overrides: { authorizedAt: "invalid" } }).block_code, "token_age_invalid");
  assert.equal(decide({ ageMs: -1 }).block_code, "token_age_invalid");
  assert.equal(decide({ tokenAgeHours: Infinity }).block_code, "token_age_invalid");
  assert.equal(decide({ tokenAgeHours: NaN }).block_code, "token_age_invalid");
});

test("fails closed on invalid wallet-scoped exposure evidence", () => {
  assert.equal(decide({ overrides: { activeWallet: "" } }).block_code, "exposure_ledger_invalid");
  assert.equal(decide({ count: -1 }).block_code, "exposure_ledger_invalid");
  assert.equal(decide({ count: 1.5 }).block_code, "exposure_ledger_invalid");
  assert.equal(decide({ overrides: { exposureLedgerRevision: null } }).block_code, "exposure_ledger_invalid");
});

test("explicit override preserves amount and required null semantics", () => {
  const result = decide({ ageMs: 12 * HOUR, count: 1, explicitAmountSol: 1.37 });
  assert.equal(result.status, "explicit_override");
  assert.equal(result.multiplier, 1);
  assert.equal(result.explicit_override, true);
  assert.equal(result.explicit_amount_sol, 1.37);
  assert.equal(result.canonical_sizing_status, null);
  assert.equal(result.canonical_amount_sol, null);
  assert.equal(result.canonical_amount_cents, null);
  assert.equal(result.raw_adjusted_amount_sol, null);
  assert.equal(result.desired_adjusted_amount_sol, null);
  assert.equal(result.desired_adjusted_amount_cents, null);
  assert.equal(result.adjusted_amount_sol, 1.37);
  assert.equal(result.adjusted_amount_lamports, 1_370_000_000);
  assert.equal(result.minimum_clamped, false);
  assert.equal(result.applied_count, 0);
});

test("null explicit amount selects automatic sizing and explicit minimum remains mandatory", () => {
  assert.equal(decide({ explicitAmountSol: null }).explicit_override, false);
  assert.equal(decide({ explicitAmountSol: 0.49 }).block_code, "explicit_amount_below_minimum");
  assert.equal(decide({ explicitAmountSol: 0.5 }).status, "explicit_override");
  assert.equal(decide({ explicitAmountSol: 0 }).block_code, "explicit_amount_invalid");
});

test("age and identity failures block explicit overrides without changing their amount", () => {
  const mismatch = decide({ explicitAmountSol: 1.37, evidenceMint: "OtherMint" });
  assert.equal(mismatch.block_code, "base_mint_identity_mismatch");
  assert.equal(mismatch.adjusted_amount_sol, null);
  assert.equal(mismatch.applied_count, 0);
});

test("preserves canonical blocks and rejects a second policy application", () => {
  const blocked = applyBaseMintAgeAwareSizing(
    { status: "blocked", amount_sol: null, block_code: "max_positions_reached" },
    {
      activeWallet: wallet,
      baseMint: mint,
      confirmedExposureCount: 0,
      tokenAgeEvidence: {
        base_mint: mint,
        token_created_at: new Date(authorizedMs - 6 * HOUR).toISOString(),
        token_age_hours: 6,
        age_source: "meteora_pool_detail",
        age_observed_at: authorizedAt,
      },
      authorizedAt,
      deployAmountSol: 0.5,
      exposureLedgerRevision: 7,
    },
  );
  assert.equal(blocked.block_code, "max_positions_reached");

  const once = decide();
  const twice = applyBaseMintAgeAwareSizing(once, {
    activeWallet: wallet,
    baseMint: mint,
    confirmedExposureCount: 0,
    tokenAgeEvidence: {
      base_mint: mint,
      token_created_at: new Date(authorizedMs - 6 * HOUR).toISOString(),
      token_age_hours: 6,
      age_source: "meteora_pool_detail",
      age_observed_at: authorizedAt,
    },
    authorizedAt,
    deployAmountSol: 0.5,
    exposureLedgerRevision: 7,
  });
  assert.equal(twice.block_code, "age_sizing_already_applied");
  assert.equal(twice.applied_count, 1);
});

console.log(`\n${passed} base-mint age sizing tests passed`);
