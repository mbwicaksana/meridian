import { assertCompletePositionScan } from "./portfolio-report.js";
import { readWalletBaseline, fixedSlotSettings } from './wallet-snapshots.js';
import { youngEntryDecision, youngExposureDecision } from './entry-guards.js';
import { PublicKey } from "@solana/web3.js";

export const BASE_MINT_AGE_SIZING_POLICY_ID = "BASE_MINT_AGE_AWARE_SIZING_V1";
export const ACTIVE_POSITION_TIER_MAX_POSITIONS = 8;
export const REMAINING_SLOTS_MIN_POSITIONS = 1;
export const REMAINING_SLOTS_MAX_POSITIONS = Number.MAX_SAFE_INTEGER;

export function isValidDeploySizingMode(activePositionTierSizingEnabled, maxPositions) {
  if (!Number.isSafeInteger(maxPositions)) return false;
  if (activePositionTierSizingEnabled === true) return maxPositions === ACTIVE_POSITION_TIER_MAX_POSITIONS;
  if (activePositionTierSizingEnabled !== false) return false;
  return maxPositions >= REMAINING_SLOTS_MIN_POSITIONS && maxPositions <= REMAINING_SLOTS_MAX_POSITIONS;
}

const LAMPORTS_PER_CENT = 10_000_000;
const MAX_AGE_EVIDENCE_MS = 60_000;
const EARLIEST_METEORA_CREATED_AT_MS = Date.parse("2020-01-01T00:00:00.000Z");
const MAX_SOURCE_CLOCK_SKEW_MS = 5 * 60_000;
export const TOKEN_AGE_SOURCE_CONFLICT_TOLERANCE_MS = 1_000;
const ACCEPTED_TOKEN_AGE_SOURCES = new Set(["meteora_pool_detail", "gmgn_token_info"]);

export const BASE_MINT_EXPOSURE_EVENTS = Object.freeze([
  "BASE_MINT_AGE_SIZING_DECISION",
  "BASE_MINT_EXPOSURE_RESERVED",
  "BASE_MINT_EXPOSURE_SUBMITTED",
  "BASE_MINT_EXPOSURE_CONFIRMED",
  "BASE_MINT_EXPOSURE_RECONCILED",
  "BASE_MINT_EXPOSURE_BLOCKED",
]);

const BASE_MINT_TELEMETRY_FIELDS = Object.freeze([
  "event", "policy_id", "attempt_id", "sizing_decision_id", "caller", "active_wallet", "pool_address", "base_mint",
  "exposure_classification", "confirmed_exposure_count_before", "token_created_at", "token_age_hours",
  "age_source", "age_observed_at", "authorized_at", "age_tier", "multiplier", "canonical_sizing_status",
  "canonical_amount_sol", "raw_adjusted_amount_sol", "desired_adjusted_amount_sol", "adjusted_amount_sol",
  "active_positions", "reserved_position_slots", "allocation_tier", "allocation_divisor",
  "deployable_free_sol", "raw_amount_sol",
  "calendar_captured_at", "calendar_balance_lamports", "available_limit_sol",
  "calendar_finalized_slot",
  "minimum_deploy_sol", "minimum_clamped", "explicit_override", "ledger_status",
  "exposure_ledger_revision", "block_code", "transaction_signatures",
]);

function validPublicKey(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try { return new PublicKey(value.trim()).toString(); } catch { return null; }
}

export function normalizeMeteoraTokenAgeEvidence(detail, {
  expectedBaseMint = null,
  requestedAt,
  receivedAt,
} = {}) {
  const baseMint = validPublicKey(detail?.token_x?.address);
  const expectedMint = expectedBaseMint == null ? null : validPublicKey(expectedBaseMint);
  const rawCreatedAt = detail?.token_x?.created_at;
  const createdMs = Number.isSafeInteger(rawCreatedAt)
    ? (rawCreatedAt > 1e12 ? rawCreatedAt : rawCreatedAt * 1000)
    : NaN;
  const requestedMs = Date.parse(requestedAt);
  const receivedMs = Date.parse(receivedAt);
  if (!baseMint || (expectedBaseMint != null && (!expectedMint || baseMint !== expectedMint)) ||
      !Number.isSafeInteger(createdMs) || createdMs < EARLIEST_METEORA_CREATED_AT_MS ||
      !Number.isFinite(requestedMs) || !Number.isFinite(receivedMs) || receivedMs < requestedMs) return null;
  if (createdMs > receivedMs + MAX_SOURCE_CLOCK_SKEW_MS) return null;
  return Object.freeze({
    base_mint: baseMint,
    token_created_at: new Date(createdMs).toISOString(),
    token_age_hours: Math.max(0, (receivedMs - createdMs) / 3_600_000),
    age_source: "meteora_pool_detail",
    age_observed_at: new Date(receivedMs).toISOString(),
  });
}

export function normalizeGmgnTokenAgeEvidence(info, {
  expectedBaseMint = null,
  requestedAt,
  receivedAt,
} = {}) {
  const baseMint = validPublicKey(info?.address);
  const expectedMint = expectedBaseMint == null ? null : validPublicKey(expectedBaseMint);
  const rawCreatedAt = info?.creation_timestamp;
  const createdMs = Number.isSafeInteger(rawCreatedAt) ? rawCreatedAt * 1000 : NaN;
  const requestedMs = Date.parse(requestedAt);
  const receivedMs = Date.parse(receivedAt);
  if (!baseMint || (expectedBaseMint != null && (!expectedMint || baseMint !== expectedMint)) ||
      !Number.isSafeInteger(createdMs) || createdMs < EARLIEST_METEORA_CREATED_AT_MS ||
      !Number.isFinite(requestedMs) || !Number.isFinite(receivedMs) || receivedMs < requestedMs) return null;
  if (createdMs > receivedMs + MAX_SOURCE_CLOCK_SKEW_MS) return null;
  return Object.freeze({
    base_mint: baseMint,
    token_created_at: new Date(createdMs).toISOString(),
    token_age_hours: Math.max(0, (receivedMs - createdMs) / 3_600_000),
    age_source: "gmgn_token_info",
    age_observed_at: new Date(receivedMs).toISOString(),
  });
}

export function reconcileTokenAgeEvidence({
  meteoraEvidence = null,
  gmgnEvidence = null,
  meteoraIdentityMismatch = false,
  gmgnIdentityMismatch = false,
  toleranceMs = TOKEN_AGE_SOURCE_CONFLICT_TOLERANCE_MS,
} = {}) {
  if (meteoraIdentityMismatch || gmgnIdentityMismatch) {
    return Object.freeze({ status: "blocked", block_code: "base_mint_identity_mismatch", resolution: "mint_conflict", evidence: null, conflict_delta_ms: null });
  }
  if (meteoraEvidence && gmgnEvidence) {
    if (meteoraEvidence.base_mint !== gmgnEvidence.base_mint) {
      return Object.freeze({ status: "blocked", block_code: "base_mint_identity_mismatch", resolution: "mint_conflict", evidence: null, conflict_delta_ms: null });
    }
    const deltaMs = Math.abs(Date.parse(meteoraEvidence.token_created_at) - Date.parse(gmgnEvidence.token_created_at));
    if (!Number.isFinite(deltaMs) || !Number.isFinite(toleranceMs) || toleranceMs < 0 || deltaMs > toleranceMs) {
      return Object.freeze({ status: "blocked", block_code: "token_age_source_conflict", resolution: "timestamp_conflict", evidence: null, conflict_delta_ms: Number.isFinite(deltaMs) ? deltaMs : null });
    }
    return Object.freeze({ status: "accepted", block_code: null, resolution: "agreement", evidence: meteoraEvidence, conflict_delta_ms: deltaMs });
  }
  if (meteoraEvidence) return Object.freeze({ status: "accepted", block_code: null, resolution: "meteora_only", evidence: meteoraEvidence, conflict_delta_ms: null });
  if (gmgnEvidence) return Object.freeze({ status: "accepted", block_code: null, resolution: "gmgn_fallback", evidence: gmgnEvidence, conflict_delta_ms: null });
  return Object.freeze({ status: "blocked", block_code: "token_age_unavailable", resolution: "source_unavailable", evidence: null, conflict_delta_ms: null });
}

export function buildBaseMintExposureTelemetry(event, values = {}) {
  if (!BASE_MINT_EXPOSURE_EVENTS.includes(event)) return null;
  const output = {};
  for (const field of BASE_MINT_TELEMETRY_FIELDS) {
    let value = field === "event" ? event : values[field] ?? null;
    if (field === "transaction_signatures") {
      value = Array.isArray(value) ? value.filter(item => typeof item === "string").slice(0, 20) : [];
    } else if (typeof value === "string") {
      value = value.slice(0, 160);
    }
    output[field] = value;
  }
  return output;
}

function floorCents(value) {
  return Math.floor(value * 100) / 100;
}

function validNumber(value, { positive = false, integer = false } = {}) {
  return typeof value === "number" && Number.isFinite(value) &&
    (positive ? value > 0 : value >= 0) && (!integer || Number.isSafeInteger(value));
}

function exactCents(value) {
  if (!validNumber(value, { positive: true })) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && Math.abs(value - cents / 100) < Number.EPSILON * Math.max(1, value) * 4
    ? cents
    : null;
}

export function applyBaseMintAgeAwareSizing(canonicalSizing, {
  activeWallet,
  baseMint,
  confirmedExposureCount,
  tokenAgeEvidence,
  authorizedAt,
  deployAmountSol,
  explicitAmountSol = null,
  exposureLedgerRevision,
  maxTokenAgeHours = null,
  minDeployTokenAgeHours = 6,
  ageAwareSizingEnabled = true,
  firstExposureSizing = { enabled:true, tokenAgeHoursBelow:24, sizeMultiplier:0.5 },
  youngLowMarketCapGuard, youngRepeatExposureCap, marketCapEvidence,
} = {}) {
  const explicitOverride = explicitAmountSol !== null;
  const canonicalStatus = explicitOverride ? null : canonicalSizing?.status ?? null;
  const calendar = !explicitOverride && canonicalSizing?.status === 'wallet_calendar_allocation';
  const canonicalAmountCents = explicitOverride ? null : exactCents(calendar ? canonicalSizing.canonical_amount_sol : canonicalSizing?.amount_sol);
  const explicitAmountCents = explicitOverride ? exactCents(explicitAmountSol) : null;
  const minimumCents = exactCents(Math.max(0.1, deployAmountSol));
  const base = {
    policy_id: BASE_MINT_AGE_SIZING_POLICY_ID,
    active_wallet: typeof activeWallet === "string" && activeWallet.trim() ? activeWallet.trim() : null,
    base_mint: typeof baseMint === "string" && baseMint.trim() ? baseMint.trim() : null,
    exposure_classification: null,
    confirmed_exposure_count: Number.isSafeInteger(confirmedExposureCount) && confirmedExposureCount >= 0
      ? confirmedExposureCount
      : null,
    token_created_at: null,
    token_age_hours: null,
    age_source: null,
    age_observed_at: null,
    authorized_at: null,
    age_tier: null,
    multiplier: null,
    multiplier_numerator: null,
    canonical_sizing_status: canonicalStatus,
    canonical_amount_sol: explicitOverride || canonicalAmountCents === null ? null : canonicalAmountCents / 100,
    canonical_amount_cents: explicitOverride ? null : canonicalAmountCents,
    active_positions: explicitOverride ? null : canonicalSizing?.active_positions ?? null,
    reserved_position_slots: explicitOverride ? null : canonicalSizing?.reserved_position_slots ?? null,
    allocation_tier: explicitOverride ? null : canonicalSizing?.allocation_tier ?? null,
    allocation_divisor: explicitOverride ? null : canonicalSizing?.allocation_divisor ?? null,
    deployable_free_sol: explicitOverride ? null : canonicalSizing?.deployable_free_sol ?? null,
    raw_amount_sol: explicitOverride ? null : canonicalSizing?.raw_amount_sol ?? null,
    ...(calendar && { calendar_captured_at:canonicalSizing.calendar_captured_at, calendar_finalized_slot:canonicalSizing.calendar_finalized_slot,
      calendar_balance_lamports:canonicalSizing.calendar_balance_lamports, available_limit_sol:canonicalSizing.available_limit_sol }),
    raw_adjusted_amount_sol: null,
    desired_adjusted_amount_sol: null,
    desired_adjusted_amount_cents: null,
    adjusted_amount_sol: null,
    adjusted_amount_cents: null,
    adjusted_amount_lamports: null,
    minimum_deploy_sol: minimumCents === null ? null : minimumCents / 100,
    minimum_clamped: false,
    explicit_override: explicitOverride,
    explicit_amount_sol: explicitOverride && explicitAmountCents !== null ? explicitAmountCents / 100 : null,
    applied_count: 0,
    block_code: null,
    exposure_ledger_revision: Number.isSafeInteger(exposureLedgerRevision) && exposureLedgerRevision >= 0
      ? exposureLedgerRevision
      : null,
  };
  const blocked = (blockCode) => ({ ...base, status: "blocked", block_code: blockCode });

  if (!base.active_wallet || base.confirmed_exposure_count === null || base.exposure_ledger_revision === null) {
    return blocked("exposure_ledger_invalid");
  }
  if (!base.base_mint) return blocked("base_mint_unavailable");
  if (!tokenAgeEvidence || typeof tokenAgeEvidence !== "object") return blocked("token_age_unavailable");

  const evidenceMint = typeof tokenAgeEvidence.base_mint === "string" ? tokenAgeEvidence.base_mint.trim() : "";
  if (!evidenceMint) return blocked("base_mint_unavailable");
  if (evidenceMint !== base.base_mint) return blocked("base_mint_identity_mismatch");

  const createdMs = typeof tokenAgeEvidence.token_created_at === "string"
    ? Date.parse(tokenAgeEvidence.token_created_at)
    : NaN;
  const observedMs = typeof tokenAgeEvidence.age_observed_at === "string"
    ? Date.parse(tokenAgeEvidence.age_observed_at)
    : NaN;
  const authorizedMs = typeof authorizedAt === "string" ? Date.parse(authorizedAt) : NaN;
  const ageSource = typeof tokenAgeEvidence.age_source === "string" ? tokenAgeEvidence.age_source.trim() : "";
  if (!tokenAgeEvidence.token_created_at || !tokenAgeEvidence.age_observed_at || !ageSource) {
    return blocked("token_age_unavailable");
  }
  if (!Number.isFinite(createdMs) || !Number.isFinite(observedMs) || !Number.isFinite(authorizedMs) ||
      !validNumber(tokenAgeEvidence.token_age_hours) || createdMs > authorizedMs || observedMs > authorizedMs) {
    return blocked("token_age_invalid");
  }
  if (!ACCEPTED_TOKEN_AGE_SOURCES.has(ageSource)) return blocked("token_age_source_unaccepted");
  if (authorizedMs - observedMs > MAX_AGE_EVIDENCE_MS) return blocked("token_age_stale");

  const tokenAgeHours = (authorizedMs - createdMs) / 3_600_000;
  const exposureClassification = confirmedExposureCount === 0 ? "first" : "repeat";
  // Admission age remains independent from first-exposure risk sizing.
  if (!validNumber(minDeployTokenAgeHours, { positive: true })) return blocked("sizing_config_invalid");
  if (tokenAgeHours < minDeployTokenAgeHours) return blocked("token_below_minimum_age");
  if (maxTokenAgeHours != null && (!validNumber(maxTokenAgeHours, { positive: true }) || maxTokenAgeHours < minDeployTokenAgeHours)) {
    return blocked("sizing_config_invalid");
  }
  if (maxTokenAgeHours != null && tokenAgeHours > maxTokenAgeHours) return blocked("token_above_maximum_age");

  if (typeof firstExposureSizing?.enabled !== 'boolean' || !validNumber(firstExposureSizing.tokenAgeHoursBelow, {positive:true}) ||
      !validNumber(firstExposureSizing.sizeMultiplier, {positive:true}) || firstExposureSizing.sizeMultiplier > 1 ||
      exactCents(firstExposureSizing.sizeMultiplier) == null) return blocked('sizing_config_invalid');
  const reduce = firstExposureSizing.enabled && !explicitOverride && exposureClassification === 'first' &&
    tokenAgeHours < firstExposureSizing.tokenAgeHoursBelow;
  const multiplier = reduce ? firstExposureSizing.sizeMultiplier : 1;
  const classified = {
    ...base,
    exposure_classification: exposureClassification,
    token_created_at: new Date(createdMs).toISOString(),
    token_age_hours: tokenAgeHours,
    age_source: ageSource,
    age_observed_at: new Date(observedMs).toISOString(),
    authorized_at: new Date(authorizedMs).toISOString(),
    age_tier: null,
    multiplier,
    multiplier_numerator: exactCents(multiplier),
  };

  // Recomputed with fresh token info and the reconciled exposure count on
  // each pre-sign read. No caller-provided market cap or rank age is trusted.
  const cap = youngExposureDecision(youngRepeatExposureCap, {count:confirmedExposureCount, age:tokenAgeHours});
  if (cap) {
    classified.young_exposure_cap = cap.observed;
    if (cap.block) return {...classified,status:'blocked',...cap.block};
  }
  if (['live','shadow'].includes(youngLowMarketCapGuard?.mode)) {
    const at = Date.parse(marketCapEvidence?.receivedAt);
    const valid = marketCapEvidence?.responseMint === base.base_mint && at <= authorizedMs && authorizedMs-at <= MAX_AGE_EVIDENCE_MS;
    const decision = youngEntryDecision(youngLowMarketCapGuard, {count:confirmedExposureCount,age:tokenAgeHours,
      marketCap:valid ? marketCapEvidence.marketCap : null,observedAt:valid ? marketCapEvidence.receivedAt : null});
    classified.young_entry = decision.observed;
    if (decision.block) return {...classified,status:'blocked',...decision.block};
  }

  if (minimumCents === null) return { ...classified, status: "blocked", block_code: "sizing_config_invalid" };
  if (explicitOverride) {
    if (explicitAmountCents === null) return { ...classified, status: "blocked", block_code: "explicit_amount_invalid" };
    if (explicitAmountCents < minimumCents) return { ...classified, status: "blocked", block_code: "explicit_amount_below_minimum" };
    return {
      ...classified,
      status: "explicit_override",
      adjusted_amount_sol: explicitAmountCents / 100,
      adjusted_amount_cents: explicitAmountCents,
      adjusted_amount_lamports: explicitAmountCents * LAMPORTS_PER_CENT,
    };
  }
  if (canonicalSizing?.status === "blocked") {
    return { ...classified, status: "blocked", block_code: canonicalSizing.block_code ?? "canonical_sizing_blocked" };
  }
  if (canonicalSizing?.applied_count !== undefined) {
    return {
      ...classified,
      status: "blocked",
      applied_count: canonicalSizing.applied_count,
      block_code: "age_sizing_already_applied",
    };
  }
  if (canonicalAmountCents === null) {
    return { ...classified, status: "blocked", block_code: "canonical_amount_invalid" };
  }

  if (!calendar && ageAwareSizingEnabled === false && classified.multiplier === 1) {
    return {
      ...classified,
      status: "canonical_passthrough",
      raw_adjusted_amount_sol: canonicalAmountCents / 100,
      desired_adjusted_amount_sol: canonicalAmountCents / 100,
      desired_adjusted_amount_cents: canonicalAmountCents,
      adjusted_amount_sol: canonicalAmountCents / 100,
      adjusted_amount_cents: canonicalAmountCents,
      adjusted_amount_lamports: canonicalAmountCents * LAMPORTS_PER_CENT,
      applied_count: 1,
    };
  }

  // Never undo risk reduction by clamping up. Downstream admission enforces minimum.
  const desiredCents = Math.floor(canonicalAmountCents * classified.multiplier_numerator / 100);
  // Apply the discount to the fixed slot once, then enforce free SOL. A
  // smaller free balance must not halve an already affordable half slot.
  const availableCents = calendar ? exactCents(canonicalSizing.available_limit_sol) : canonicalAmountCents;
  if (availableCents == null) return blocked('canonical_amount_invalid');
  const adjustedCents = Math.min(desiredCents, availableCents);
  return {
    ...classified,
    status: calendar && !reduce ? "canonical_passthrough" : "age_adjusted",
    raw_adjusted_amount_sol: canonicalAmountCents * classified.multiplier / 100,
    desired_adjusted_amount_sol: desiredCents / 100,
    desired_adjusted_amount_cents: desiredCents,
    adjusted_amount_sol: adjustedCents / 100,
    adjusted_amount_cents: adjustedCents,
    adjusted_amount_lamports: adjustedCents * LAMPORTS_PER_CENT,
    minimum_clamped: false,
    applied_count: 1,
  };
}

export function applyYoungTokenRisk(policy, cfg, observed = {}) {
  if (!cfg?.enabled || policy.status === 'blocked') return policy;
  if (![cfg.marketCapUsdBelow, cfg.tokenAgeHoursBelow, cfg.sizeMultiplier].every(n => Number.isFinite(n) && n > 0) || cfg.sizeMultiplier > 1 || !Number.isFinite(cfg.gmgnBotDegenPctAbove) || cfg.gmgnBotDegenPctAbove < 0 || cfg.gmgnBotDegenPctAbove > 100) return {...policy, status:'blocked', block_code:'invalid_young_token_risk_config'};
  const {market_cap = null, token_age_hours = null, gmgn_bot_degen_pct = null} = observed;
  const complete = [market_cap, token_age_hours, gmgn_bot_degen_pct].every(n => Number.isFinite(n) && n >= 0) && market_cap > 0 && gmgn_bot_degen_pct <= 100;
  const match = complete && market_cap < cfg.marketCapUsdBelow && token_age_hours < cfg.tokenAgeHoursBelow && gmgn_bot_degen_pct > cfg.gmgnBotDegenPctAbove;
  const cents = match ? Math.floor(policy.adjusted_amount_cents * cfg.sizeMultiplier) : policy.adjusted_amount_cents;
  const audit = {market_cap, token_age_hours, gmgn_bot_degen_pct, reason: !complete ? 'missing_data' : match ? 'matched' : 'not_matched', before_sol:policy.adjusted_amount_sol, final_sol:cents/100};
  if (!match) return {...policy, young_token_risk_sizing:audit};
  return {...policy, young_token_risk_sizing:audit, adjusted_amount_cents:cents, adjusted_amount_sol:cents/100, adjusted_amount_lamports:cents*LAMPORTS_PER_CENT,
    ...(cents <= 0 || cents/100 < policy.minimum_deploy_sol ? {status:'blocked', block_code:'young_token_risk_below_minimum'} : {})};
}

export function recomputeFinalBaseMintAgePolicy(canonicalSizing, options = {}, previousPolicy = null) {
  const policy = applyYoungTokenRisk(applyBaseMintAgeAwareSizing(canonicalSizing, options), options.youngRiskConfig, options.youngRiskObserved);
  const changed = previousPolicy != null && [
    "exposure_classification", "confirmed_exposure_count", "age_tier", "multiplier_numerator",
    "adjusted_amount_lamports", "block_code",
  ].some(field => previousPolicy[field] !== policy[field]);
  return Object.freeze({
    policy,
    changed,
    amount_changed: previousPolicy != null && previousPolicy.adjusted_amount_lamports !== policy.adjusted_amount_lamports,
    boundary_crossed: previousPolicy != null && previousPolicy.age_tier !== policy.age_tier,
  });
}

export function resolveDeploySizing(walletBalance, positionScan, sizingConfig, capturedAt = new Date().toISOString(), baselineReader = readWalletBaseline) {
  const minimumDeploySol = Math.max(0.1, sizingConfig.deployAmountSol);
  const base = {
    amount_sol: null,
    raw_amount_sol: null,
    max_positions: sizingConfig.maxPositions,
    open_positions: Array.isArray(positionScan?.positions) ? positionScan.positions.length : null,
    active_positions: Array.isArray(positionScan?.positions) ? positionScan.positions.length : null,
    reserved_position_slots: Array.isArray(positionScan?.positions)
      ? positionScan.positions.filter(position => position?._live_deploy_reservation === true).length
      : null,
    gas_reserve_sol: sizingConfig.gasReserve,
    max_deploy_amount_sol: sizingConfig.maxDeployAmount,
    fallback_max_deploy_amount_sol: sizingConfig.fallbackMaxDeployAmount,
    free_sol: validNumber(walletBalance?.sol) ? walletBalance.sol : null,
    scan_source: positionScan?.source ?? null,
    scan_id: positionScan?.scan_id ?? null,
    scan_observed_at: positionScan?.source_observed_at ?? positionScan?.observed_at ?? null,
    allocation_tier: null,
    allocation_divisor: null,
    canonical_amount_sol: null,
    deployable_free_sol: validNumber(walletBalance?.sol) && validNumber(sizingConfig?.gasReserve)
      ? Math.max(0, walletBalance.sol - sizingConfig.gasReserve)
      : null,
    block_code: null,
  };

  const activeTierEnabled = sizingConfig.activePositionTierSizingEnabled;
  let fixed;
  try { fixed = fixedSlotSettings(sizingConfig.fixedSlotAllocation).enabled; }
  catch { return { ...base, status:'blocked', block_code:'sizing_config_invalid' }; }
  const validMode = isValidDeploySizingMode(activeTierEnabled, sizingConfig.maxPositions);
  if (!validNumber(sizingConfig.maxPositions, { positive: true, integer: true }) ||
      !validMode || sizingConfig.entryPolicyInvalid || (fixed && activeTierEnabled) ||
      !validNumber(sizingConfig.gasReserve) ||
      !validNumber(sizingConfig.maxDeployAmount, { positive: true }) ||
      !validNumber(sizingConfig.deployAmountSol, { positive: true })) {
    return { ...base, status: "blocked", block_code: "sizing_config_invalid" };
  }

  const wallet = typeof walletBalance?.wallet === "string" ? walletBalance.wallet.trim() : "";
  const capturedAtMs = Date.parse(capturedAt);
  try {
    if (!wallet || walletBalance?.error || !validNumber(walletBalance?.sol) || !Number.isFinite(capturedAtMs)) throw new Error("wallet");
    assertCompletePositionScan(positionScan, wallet, capturedAtMs, { requireExposureIdentity: true });
  } catch (error) {
    const message = error.message || "";
    const code = message.includes("does not match") ? "position_scan_wallet_mismatch"
      : message.includes("identity") ? "position_identity_invalid"
        : message === "wallet" ? "wallet_balance_invalid" : "position_scan_incomplete";
    return { ...base, status: "blocked", block_code: code };
  }

  if (positionScan.positions.length >= sizingConfig.maxPositions) {
    return { ...base, status: "blocked", block_code: "max_positions_reached" };
  }

  const activePositions = positionScan.positions.length;
  if (fixed) {
    const snapshot = baselineReader(wallet,capturedAtMs);
    if (snapshot?.wallet !== wallet || !Number.isSafeInteger(snapshot.lamports) || snapshot.lamports < 0 ||
        !(Date.parse(snapshot.captured_at) <= capturedAtMs)) {
      return {...base,status:'blocked',block_code:'wallet_calendar_unavailable'};
    }
    // RPC callers pass the original integer. Round only the legacy SOL input
    // back to lamports (e.g. 4.14 * 1e9 can be 4,139,999,999.9999995).
    const balance = walletBalance.sol_lamports ?? Math.round(walletBalance.sol*1e9);
    if (!Number.isSafeInteger(balance) || balance < 0 || Math.abs(balance-walletBalance.sol*1e9)>501) {
      return {...base,status:'blocked',block_code:'wallet_balance_invalid'};
    }
    const free = Math.max(0,balance-Math.ceil(sizingConfig.gasReserve*1e9));
    const slotCents = Math.floor(snapshot.lamports / sizingConfig.maxPositions / LAMPORTS_PER_CENT);
    const capCents = exactCents(sizingConfig.maxDeployAmount) ?? Math.floor(sizingConfig.maxDeployAmount*100);
    const canonical = Math.min(slotCents,capCents);
    const available = Math.floor(free/LAMPORTS_PER_CENT);
    const amount = Math.min(canonical,available)/100;
    const allocation = {...base,status:'wallet_calendar_allocation',allocation_tier:'wallet_calendar',
      calendar_finalized_slot:snapshot.finalized_slot ?? null,
      allocation_divisor:sizingConfig.maxPositions,calendar_balance_lamports:snapshot.lamports,
      calendar_captured_at:snapshot.captured_at,raw_amount_sol:snapshot.lamports/1e9/sizingConfig.maxPositions,
      canonical_amount_sol:canonical/100,available_limit_sol:available/100,deployable_free_sol:free/1e9,amount_sol:amount};
    return amount < minimumDeploySol
      ? {...allocation,status:'blocked',amount_sol:null,block_code:'canonical_amount_below_minimum'} : allocation;
  }
  const deployableFreeSol = Math.max(0, walletBalance.sol - sizingConfig.gasReserve);
  const allocationTier = activeTierEnabled
    ? activePositions < 4 ? "bootstrap_quarter" : "retained_capital"
    : "remaining_slots";
  const allocationDivisor = activeTierEnabled
    ? activePositions < 4 ? 4 : 1
    : sizingConfig.maxPositions - activePositions;
  const rawAmount = deployableFreeSol / allocationDivisor;
  const amount = floorCents(Math.min(rawAmount, sizingConfig.maxDeployAmount));
  const allocation = {
    ...base,
    status: activeTierEnabled ? "active_position_tier_allocation" : "remaining_slots_allocation",
    amount_sol: amount,
    raw_amount_sol: rawAmount,
    allocation_tier: allocationTier,
    allocation_divisor: allocationDivisor,
    canonical_amount_sol: amount,
  };
  if (amount < minimumDeploySol) {
    return { ...allocation, status: "blocked", amount_sol: null, block_code: "canonical_amount_below_minimum" };
  }
  return allocation;
}

export function sizingConfigFrom(config) {
  return {
    fixedSlotAllocation: config.screening?.fixedSlotAllocation,
    entryPolicyInvalid: config.screening?.entryPolicyInvalid,
    activePositionTierSizingEnabled: config.risk.activePositionTierSizingEnabled,
    maxPositions: config.risk.maxPositions,
    maxDeployAmount: config.risk.maxDeployAmount,
    fallbackMaxDeployAmount: config.risk.fallbackMaxDeployAmount,
    deployAmountSol: config.management.deployAmountSol,
    gasReserve: config.management.gasReserve,
    positionSizePct: config.management.positionSizePct,
    minDeployTokenAgeHours: config.risk.minDeployTokenAgeHours,
  };
}

export function calendarSizingCurrent(sizing, wallet, now = Date.now(), read = readWalletBaseline) {
  if (sizing.status !== 'wallet_calendar_allocation') return true;
  const latest = read(wallet,now);
  return latest?.wallet === wallet && latest.captured_at === sizing.calendar_captured_at &&
    latest.lamports === sizing.calendar_balance_lamports && (latest.finalized_slot ?? null) === sizing.calendar_finalized_slot;
}

export function youngEntryCurrent(policy, rule, now = Date.now()) {
  if (rule?.mode !== 'live' || policy.exposure_classification === 'repeat' || policy.token_age_hours >= rule.tokenAgeHoursBelow) return true;
  const check=policy.young_entry, at=Date.parse(check?.guard_young_mcap_at);
  return check?.guard_young_first === true && check.guard_young_low_mcap_hit === false &&
    check.guard_young_mcap_usd >= rule.marketCapUsdBelow && at<=now && now-at<=MAX_AGE_EVIDENCE_MS;
}
