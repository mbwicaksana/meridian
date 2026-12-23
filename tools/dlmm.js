import { canCloseAtomically, sendFreshCloseTransaction } from "../close-transaction.js";
import { closeCondition, closeExitKind, closePriceFloor } from '../close-priority.js';
import { walletWriter } from "../wallet-write.js";
import { tokenEntryBlock } from '../token-entry-risk.js';
import { getRiskFlags } from './okx.js';
import { reanchorDeployRetryRange } from "../deploy-retry-range.js";
import {
  Keypair,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import BN from "bn.js";
import bs58 from "bs58";
import { config, reloadManagementConfig, reloadScreeningThresholds, MIN_SAFE_BINS_BELOW } from "../config.js";
import {
  buildBaseMintExposureTelemetry,
  calendarSizingCurrent,
  youngEntryCurrent,
  normalizeMeteoraTokenAgeEvidence,
  reconcileTokenAgeEvidence,
  recomputeFinalBaseMintAgePolicy,
  resolveDeploySizing,
  sizingConfigFrom,
} from "../deploy-sizing.js";
import {
  acquireWalletDeploymentLease,
  classifyBaseMintExposure,
  completeExposureMigration,
  confirmBaseMintExposure,
  getLiveReservationSummary,
  getMigrationStatus,
  journalSignedTransaction,
  listReconcilableExposureAttempts,
  loadExposureLedger,
  normalizeEntryProvenance,
  recordSendObservation,
  reserveBaseMintExposure,
  transitionExposureAttempt,
  updateExposureReservationPolicy,
} from "../base-mint-exposures.js";
import { log, logSnapshot } from "../logger.js";
import { checkGuards, guardPriceCurrent, SOL_MINT } from '../guard-evidence.js';
import { guardsActive } from '../entry-guards.js';
import { effectiveTrailingTrigger } from '../trailing-tiers.js';
import { bidDepth, depthLevels, observeSignedSizing, startEntryShadow } from './entry-shadow.js';
import {
  trackPosition,
  isVolumeShadowPending,
  saveVolumeShadow,
  repairTrackedDeployMetadata,
  projectReconciledTrackedPosition,
  markOutOfRange,
  markInRange,
  summariseOutOfRange,
  buildPathSummary,
  recordClaim,
  recordClose,
  setCloseFeeRetry,
  clearCloseIntent,
  getTrackedPosition,
  getTrackedPositions,
  getDynamicTrailingDrop,
  getTrailingStopFloorPct,
  minutesOutOfRange,
  syncOpenPositions,
} from "../state.js";
import {
  LESSONS_FILE,
  beginPerformancePending,
  journalCloseSignature,
  listPerformancePending,
  recordPerformance,
  resolvePerformancePendingFailure,
} from "../lessons.js";
import { evaluateScreeningBlackout, toScreeningBlackoutBlock } from "../screening-blackout.js";
import { getPoolMemory, isBaseMintOnCooldown, isPoolOnCooldown, load as loadPoolMemory } from "../pool-memory.js";
import { normalizeMint, getWalletBalances } from "./wallet.js";
import { appendDecision } from "../decision-log.js";
import { consumeStagedFilterSnapshot, peekStagedFilterSnapshot } from "../signal-tracker.js";
import { cloneFilterSnapshot, signalSnapshotFromFilter } from "../filter-snapshot.js";
import { buildPosition, computePositions } from "./pnl.js";
import { getPoolDetail } from "./screening.js";
import { feeWithinBounds, poolEntryBlock, poolEntryMetrics, poolGuardsEnabled } from "../pool-entry-policy.js";
import { fetchFreshGmgnTokenAgeEvidence, gmgnFetch } from "./gmgn.js";
import { checkVolumeEntry, collectVolumeShadow, VOLUME_METRICS } from "../volume-shadow.js";
import { formatGmgnScreeningStatus, gmgnDeferredStatus, isGmgnDeferred } from "../gmgn-screening-status.js";
import { amountToLamports, inspectOperatorAmountCapability } from "./deploy-context.js";
import {
  DEPLOY_STANDARD_MAX_REPLACEMENTS,
  applyDeployPriorityFee,
  boundedDeployPriorityFeeObservations,
  broadcastAndConfirmDeployTransaction,
  classifyExpiredUnlandedDeployEvidence,
  deployWritableAccountKeys,
  selectDeployPriorityFeeMicroLamports,
  withDeployRpcTimeout,
} from "../deploy-transaction-reliability.js";
import { getFallbackRpcConnection, getFlipRpcConnection, getWriteRpcConnection, getPrimaryRpcConnection, getProgramAccountsScalable, rpcRead, classifyRpcReadError, isRateLimitQuotaError } from "./rpc.js";
import { rpcUsageContext } from "./rpc-usage.js";

// ─── Lazy SDK loader ───────────────────────────────────────────
// @meteora-ag/dlmm → @coral-xyz/anchor uses CJS directory imports
// that break in ESM on Node 24. Dynamic import defers loading until
// an actual on-chain call is needed (never triggered in dry-run).
let _DLMM = null;
let _dlmmSdk = null;
let _StrategyType = null;
let _getBinIdFromPrice = null;
let _getPriceOfBinByBinId = null;
let _getBinArrayKeysCoverage = null;
let _getBinArrayIndexesCoverage = null;
let _deriveBinArrayBitmapExtension = null;
let _isOverflowDefaultBinArrayBitmap = null;
let _BIN_ARRAY_FEE = null;
let _BIN_ARRAY_BITMAP_FEE = null;

async function getDLMM() {
  if (!_DLMM) {
    const mod = await import("@meteora-ag/dlmm");
    _dlmmSdk = mod;
    _DLMM = mod.default;
    _StrategyType = mod.StrategyType;
    _getBinIdFromPrice = mod.default?.getBinIdFromPrice;
    _getPriceOfBinByBinId = mod.getPriceOfBinByBinId;
    _getBinArrayKeysCoverage = mod.getBinArrayKeysCoverage;
    _getBinArrayIndexesCoverage = mod.getBinArrayIndexesCoverage;
    _deriveBinArrayBitmapExtension = mod.deriveBinArrayBitmapExtension;
    _isOverflowDefaultBinArrayBitmap = mod.isOverflowDefaultBinArrayBitmap;
    _BIN_ARRAY_FEE = mod.BIN_ARRAY_FEE;
    _BIN_ARRAY_BITMAP_FEE = mod.BIN_ARRAY_BITMAP_FEE;
  }
  return {
    DLMM: _DLMM,
    StrategyType: _StrategyType,
    getBinIdFromPrice: _getBinIdFromPrice,
    getPriceOfBinByBinId: _getPriceOfBinByBinId,
    getBinArrayKeysCoverage: _getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage: _getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension: _deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap: _isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE: _BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE: _BIN_ARRAY_BITMAP_FEE,
  };
}

// ─── Lazy wallet/connection init ──────────────────────────────
// Avoids crashing on import when WALLET_PRIVATE_KEY is not yet set
// (e.g. during screening-only tests).
let _wallet = null;

function getConnection() {
  return getPrimaryRpcConnection();
}

export async function monitorFlip(options){
  const {runFlip}=await import('./flip-live.js');
  // Manual and reconciled closes also have durable markers, even outside the poller's lock.
  return rpcUsageContext.run('flip_live', () => runFlip({
    ...options, rpc: getFlipRpcConnection(), wallet: getWallet(), reserve: config.management.gasReserve,
    canSubmit: () => !walletWriter.busy && !positionRecoveryAccountingConflict(options.p.position),
  }));
}

function getFallbackConnection() {
  return getFallbackRpcConnection();
}

function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) {
      throw new Error("WALLET_PRIVATE_KEY not set");
    }
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
    log("init", `Wallet: ${_wallet.publicKey.toString()}`);
  }
  return _wallet;
}

export function getWalletAddress() {
  return getWallet().publicKey.toString();
}

function getMeridianApiBase() {
  return String(config.api.url || "https://api.agentmeridian.xyz/api").replace(/\/+$/, "");
}

function getMeridianHeaders() {
  const headers = { "Content-Type": "application/json" };
  if (config.api.publicApiKey) {
    headers["x-api-key"] = config.api.publicApiKey;
  }
  return headers;
}

function shouldUseLpAgentRelay() {
  return !!config.api.lpAgentRelayEnabled;
}

async function meridianJson(pathname, options = {}) {
  const { retry, ...fetchOptions } = options;
  if (!retry) {
    return meridianJsonOnce(pathname, fetchOptions);
  }

  const maxElapsedMs = Number(retry.maxElapsedMs || 30_000);
  const maxAttempts = Number(retry.maxAttempts || 10);
  const startedAt = Date.now();
  let attempt = 0;
  let lastError = null;

  while (Date.now() - startedAt < maxElapsedMs && attempt < maxAttempts) {
    const elapsedMs = Date.now() - startedAt;
    const remainingMs = Math.max(1, maxElapsedMs - elapsedMs);
    try {
      return await meridianJsonOnce(
        pathname,
        fetchOptions,
        Math.min(Number(retry.perAttemptTimeoutMs || 10_000), remainingMs),
      );
    } catch (error) {
      lastError = error;
      if (!isRetryableMeridianError(error) || attempt >= maxAttempts - 1) {
        throw error;
      }
      const waitMs = Math.min(meridianRetryDelayMs(error, attempt), Math.max(0, remainingMs - 1));
      if (waitMs <= 0) break;
      await sleep(waitMs);
      attempt += 1;
    }
  }

  throw lastError || new Error(`${pathname} retry budget exhausted`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isMissingNumber(value) {
  return value == null || !Number.isFinite(Number(value));
}

function isMissingText(value) {
  return value == null || (typeof value === "string" && value.trim() === "");
}

function firstPresentNumber(...values) {
  for (const value of values) {
    if (!isMissingNumber(value)) return value;
  }
  return null;
}

function firstPresentText(...values) {
  for (const value of values) {
    if (!isMissingText(value)) return value;
  }
  return null;
}

/**
 * v2.7.0: accurate out-of-range time, as new fields beside the existing ones.
 *
 * `minutes_in_range` is derived from `out_of_range_since` alone, so an
 * excursion that ended before close counted as zero. That field and its
 * consumers in lessons.js are deliberately left unchanged; these fields carry
 * the measured value instead, and declare how it was obtained.
 */
function outOfRangeObservability(tracked) {
  const summary = summariseOutOfRange(tracked);
  const round = (value) => Number.isFinite(value) ? Number(value.toFixed(1)) : 0;
  return {
    out_of_range_minutes_total: round(summary.total_minutes),
    out_of_range_excursions: summary.excursions,
    out_of_range_open_minutes: round(summary.open_excursion_minutes),
    // Absent on positions opened before this release, which is how a legacy
    // record is recognised rather than silently trusted.
    range_time_source: tracked?.out_of_range_minutes_total === undefined
      ? "legacy_single_timestamp" : "accumulated",
  };
}

export function reconcileCloseFees({ finalValueUsd, initialUsd, feesUsd, triggerSnapshot } = {}) {
  const triggerUnclaimed = Number(triggerSnapshot?.trigger_unclaimed_fees_usd);
  const triggerCollected = Number(triggerSnapshot?.trigger_collected_fees_usd);
  const triggerFeesUsd = (Number.isFinite(triggerUnclaimed) ? triggerUnclaimed : 0)
    + (Number.isFinite(triggerCollected) ? triggerCollected : 0);
  const reconciledFeesUsd = triggerFeesUsd > 0 && (isMissingNumber(feesUsd) || Number(feesUsd) === 0)
    ? triggerFeesUsd
    : firstPresentNumber(feesUsd);
  const pnlUsd = !isMissingNumber(finalValueUsd) && !isMissingNumber(initialUsd) && !isMissingNumber(reconciledFeesUsd)
    ? Number(finalValueUsd) + Number(reconciledFeesUsd) - Number(initialUsd)
    : null;
  const pnlPct = !isMissingNumber(pnlUsd) && Number(initialUsd) > 0
    ? (Number(pnlUsd) / Number(initialUsd)) * 100
    : null;

  return {
    finalValueUsd: firstPresentNumber(finalValueUsd),
    feesUsd: reconciledFeesUsd,
    pnlUsd,
    pnlPct,
    usedTriggerFees: triggerFeesUsd > 0 && (isMissingNumber(feesUsd) || Number(feesUsd) === 0),
  };
}

export function buildCloseSettlementTelemetry({
  triggerSnapshot = null,
  settledPnlPct = null,
  settledPnlUsd = null,
  closedApiSupplied = false,
  cachedFallbackUsed = false,
  settlementSource = null,
} = {}) {
  const triggerReason = firstPresentText(triggerSnapshot?.trigger_reason);
  const reasonDecisionCode = /stop loss/i.test(triggerReason || "")
    ? "STOP_LOSS"
    : /take profit/i.test(triggerReason || "") ? "TAKE_PROFIT" : null;
  const decisionCode = firstPresentText(
    triggerSnapshot?.decision_code,
    triggerSnapshot?.trigger_branch,
    triggerSnapshot?.trigger_exit_action,
    reasonDecisionCode,
  );
  const closeClass = firstPresentText(
    triggerSnapshot?.close_class,
    decisionCode?.startsWith("CONTINUING_DETERIORATION_BELOW_")
      ? "CONTINUING_DETERIORATION_BELOW"
      : decisionCode,
  );
  const settlementStatus = closedApiSupplied && !cachedFallbackUsed &&
    strictSettlementNumber(settledPnlPct) != null && strictSettlementNumber(settledPnlUsd) != null
    ? "authoritative"
    : cachedFallbackUsed ? "provisional" : "unavailable";

  return {
    trigger_pnl_pct: firstPresentNumber(triggerSnapshot?.trigger_pnl_pct),
    trigger_pnl_usd: firstPresentNumber(triggerSnapshot?.trigger_pnl_usd),
    trigger_pnl_sol: firstPresentNumber(triggerSnapshot?.trigger_pnl_sol),
    trigger_pnl_currency: firstPresentText(triggerSnapshot?.trigger_pnl_currency),
    trigger_id: firstPresentText(triggerSnapshot?.trigger_id),
    trigger_time: firstPresentText(triggerSnapshot?.trigger_ts, triggerSnapshot?.trigger_source_observed_at),
    trigger_observation_id: firstPresentText(triggerSnapshot?.trigger_observation_id, triggerSnapshot?.trigger_source_observation_id),
    trigger_observed_at: firstPresentText(triggerSnapshot?.trigger_observed_at, triggerSnapshot?.trigger_source_observed_at),
    settled_pnl_pct: firstPresentNumber(settledPnlPct),
    settled_pnl_usd: firstPresentNumber(settledPnlUsd),
    settlement_status: settlementStatus,
    settlement_source: settlementSource || (closedApiSupplied
      ? "meteora_closed_api"
      : cachedFallbackUsed ? "cached_pre_close_snapshot" : null),
    cached_fallback_used: !!cachedFallbackUsed,
    close_class: closeClass,
    decision_code: decisionCode,
  };
}

export function normalizeDlmmCloseSummary({
  tracked = null,
  cachedCloseSnapshot = null,
  triggerSnapshot = null,
  reason = null,
  poolName = null,
  baseMint = null,
  pnlUsd = null,
  pnlPct = null,
  feesUsd = null,
  minutesHeld = null,
  deployedSol = null,
  strategy = null,
  initialValueUsd = null,
  finalValueUsd = null,
  closedApiSupplied = false,
  cachedFallbackUsed = false,
  settlementSource = null,
} = {}) {
  const getTrackedMinutesHeld = () => {
    if (!tracked?.deployed_at) return null;
    const deployedAt = new Date(tracked.deployed_at).getTime();
    if (!Number.isFinite(deployedAt)) return null;
    return Math.max(0, Math.floor((Date.now() - deployedAt) / 60000));
  };

  const getFallbackFeesUsd = () => {
    const claimedFeesUsd = tracked?.total_fees_claimed_usd;
    const cachedUnclaimedTrueUsd = cachedCloseSnapshot?.unclaimed_fees_true_usd;
    const cachedUnclaimedUsd = cachedCloseSnapshot?.pnl_currency === 'SOL' ? null : cachedCloseSnapshot?.unclaimed_fees_usd;

    if (!isMissingNumber(claimedFeesUsd) && !isMissingNumber(cachedUnclaimedTrueUsd)) {
      return claimedFeesUsd + cachedUnclaimedTrueUsd;
    }
    if (!isMissingNumber(claimedFeesUsd) && !isMissingNumber(cachedUnclaimedUsd)) {
      return claimedFeesUsd + cachedUnclaimedUsd;
    }
    if (!isMissingNumber(claimedFeesUsd)) return claimedFeesUsd;
    if (!isMissingNumber(cachedUnclaimedTrueUsd)) return cachedUnclaimedTrueUsd;
    if (!isMissingNumber(cachedUnclaimedUsd)) return cachedUnclaimedUsd;
    return null;
  };

  // An authoritative summary must not silently supplement missing amounts from cache.
  const normalizedPnlUsd = closedApiSupplied ? firstPresentNumber(pnlUsd) : firstPresentNumber(pnlUsd, cachedCloseSnapshot?.pnl_true_usd, cachedCloseSnapshot?.pnl_currency === 'SOL' ? null : cachedCloseSnapshot?.pnl_usd);
  const normalizedPnlPct = closedApiSupplied ? firstPresentNumber(pnlPct) : firstPresentNumber(pnlPct, cachedCloseSnapshot?.pnl_pct);
  const effectiveCachedFallbackUsed = cachedFallbackUsed || (!closedApiSupplied && (
    isMissingNumber(pnlUsd) && isMissingNumber(pnlPct) &&
    (!isMissingNumber(cachedCloseSnapshot?.pnl_true_usd) ||
      !isMissingNumber(cachedCloseSnapshot?.pnl_usd) ||
      !isMissingNumber(cachedCloseSnapshot?.pnl_pct))
  ));
  return {
    pool_name: firstPresentText(poolName, tracked?.pool_name, cachedCloseSnapshot?.pair),
    base_mint: firstPresentText(baseMint, cachedCloseSnapshot?.base_mint),
    pnl_usd: normalizedPnlUsd,
    pnl_pct: normalizedPnlPct,
    fees_earned_usd: closedApiSupplied ? firstPresentNumber(feesUsd) : firstPresentNumber(feesUsd, getFallbackFeesUsd()),
    deployed_sol: firstPresentNumber(deployedSol, tracked?.amount_sol),
    strategy: firstPresentText(strategy, tracked?.strategy),
    minutes_held: firstPresentNumber(minutesHeld, getTrackedMinutesHeld()),
    close_reason: firstPresentText(reason, "agent decision"),
    initial_value_usd: closedApiSupplied ? firstPresentNumber(initialValueUsd) : firstPresentNumber(initialValueUsd, tracked?.initial_value_usd),
    final_value_usd: closedApiSupplied ? firstPresentNumber(finalValueUsd) : firstPresentNumber(finalValueUsd, cachedCloseSnapshot?.total_value_true_usd, cachedCloseSnapshot?.pnl_currency === 'SOL' ? null : cachedCloseSnapshot?.total_value_usd),
    tracked_deployed_at: tracked?.deployed_at ?? null,
    tracked_total_fees_claimed_usd: firstPresentNumber(tracked?.total_fees_claimed_usd),
    cached_pool_name: firstPresentText(cachedCloseSnapshot?.pair),
    cached_pnl_usd: firstPresentNumber(cachedCloseSnapshot?.pnl_true_usd, cachedCloseSnapshot?.pnl_currency === 'SOL' ? null : cachedCloseSnapshot?.pnl_usd),
    cached_pnl_pct: firstPresentNumber(cachedCloseSnapshot?.pnl_pct),
    cached_unclaimed_fees_true_usd: firstPresentNumber(cachedCloseSnapshot?.unclaimed_fees_true_usd),
    cached_unclaimed_fees_usd: firstPresentNumber(cachedCloseSnapshot?.unclaimed_fees_true_usd, cachedCloseSnapshot?.pnl_currency === 'SOL' ? null : cachedCloseSnapshot?.unclaimed_fees_usd),
    trigger_snapshot: triggerSnapshot,
    trigger_reason: firstPresentText(triggerSnapshot?.trigger_reason, reason),
    ...buildCloseSettlementTelemetry({
      triggerSnapshot,
      settledPnlPct: normalizedPnlPct,
      settledPnlUsd: normalizedPnlUsd,
      closedApiSupplied: closedApiSupplied && validateSettlementAmounts(
        strictSettlementNumber(initialValueUsd), strictSettlementNumber(finalValueUsd), strictSettlementNumber(feesUsd), pnlUsd, pnlPct,
      ).status === "authoritative",
      cachedFallbackUsed: effectiveCachedFallbackUsed,
      settlementSource,
    }),
  };
}

function syncCloseReasonWithFinalPnl(reason, pnlPct, triggerPnlPct = null) {
  const text = firstPresentText(reason);
  if (!text) return reason;
  // For stop-loss: show trigger PnL + final settled PnL so both are visible.
  // Original reason e.g. "Stop loss: PnL -5.05% <= -5%"
  // Final:           "Stop loss: triggered at -5.05%, settled at -3.52%"
  if (!/stop loss/i.test(text)) return text;
  if (isMissingNumber(pnlPct)) return text;
  const triggerMatch = text.match(/PnL\s+(-?\d+(?:\.\d+)?)%/i);
  const triggerPnl = !isMissingNumber(triggerPnlPct)
    ? Number(triggerPnlPct).toFixed(2)
    : triggerMatch?.[1];
  if (!triggerPnl) return text;
  const finalPnl = Number(pnlPct).toFixed(2);
  return `Stop loss: triggered at ${triggerPnl}%, settled at ${finalPnl}%`;
}

function buildSettledCloseReason(reason, pnlPct, triggerSnapshot = null) {
  const text = firstPresentText(reason);
  if (!text) return reason;
  if (/stop loss/i.test(text)) {
    return syncCloseReasonWithFinalPnl(text, pnlPct, triggerSnapshot?.trigger_pnl_pct);
  }
  if (!/take profit/i.test(text) || isMissingNumber(pnlPct) || isMissingNumber(triggerSnapshot?.trigger_pnl_pct)) {
    return text;
  }
  return `Take profit: triggered at ${Number(triggerSnapshot.trigger_pnl_pct).toFixed(2)}%, settled at ${Number(pnlPct).toFixed(2)}%`;
}

const CLOSED_SETTLEMENT_PAGE_SIZE = 50;
const CLOSED_SETTLEMENT_MAX_PAGES = 10;
const CLOSED_SETTLEMENT_TIMEOUT_MS = 10_000;
const CLOSED_SETTLEMENT_MAX_ATTEMPTS = 2;
const CLOSED_SETTLEMENT_MAX_BYTES = 2 * 1024 * 1024;
const CLOSED_SETTLEMENT_MAX_ROWS = 100;
const RECOVERY_RPC_TIMEOUT_MS = 15_000;

function strictSettlementNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function settlementValuesMatch(left, right, tolerance) {
  return Math.abs(left - right) <= tolerance;
}

function validateSettlementAmounts(initialValueUsd, finalValueUsd, feesUsd, upstreamPnlUsd = null, upstreamPnlPct = null) {
  if (!(initialValueUsd > 0) || finalValueUsd == null || finalValueUsd < 0 || feesUsd == null || feesUsd < 0) {
    return { status: "invalid", reason: "incomplete_settlement" };
  }
  const pnlUsd = finalValueUsd + feesUsd - initialValueUsd;
  const pnlPct = (pnlUsd / initialValueUsd) * 100;
  if (![initialValueUsd, finalValueUsd, feesUsd, pnlUsd, pnlPct].every(Number.isFinite)) {
    return { status: "invalid", reason: "nonfinite_settlement" };
  }
  if (upstreamPnlUsd != null && (strictSettlementNumber(upstreamPnlUsd) == null ||
      !settlementValuesMatch(Number(upstreamPnlUsd), pnlUsd, Math.max(0.01, Math.abs(pnlUsd) * 0.000001)))) {
    return { status: "conflict", reason: "pnl_usd_conflict" };
  }
  if (upstreamPnlPct != null && (strictSettlementNumber(upstreamPnlPct) == null ||
      !settlementValuesMatch(Number(upstreamPnlPct), pnlPct, 0.01))) {
    return { status: "conflict", reason: "pnl_pct_conflict" };
  }
  return { status: "authoritative", initialValueUsd, finalValueUsd, feesUsd, pnlUsd, pnlPct };
}

function validateSettlementLifecycle(position, tracked) {
  if (!tracked) return true;
  if (!Number.isFinite(Date.parse(tracked.deployed_at))) return false;
  for (const field of ["deployed_at", "lifecycle_generation", "exposure_attempt_id"]) {
    if (position[field] != null && position[field] !== tracked[field]) return false;
  }
  // Meteora timestamps have second precision; tracked deployment is recorded locally.
  if (position.createdAt != null) {
    const createdAt = strictSettlementNumber(position.createdAt);
    if (createdAt == null || Math.abs(createdAt * 1000 - Date.parse(tracked.deployed_at)) > 300_000) return false;
  }
  return true;
}

function validateClosedSettlementRow(position, { walletAddress, poolAddress, positionAddress, tracked = null }) {
  if (position?.positionAddress !== positionAddress) return { status: "conflict", reason: "position_conflict" };
  for (const field of ["owner", "wallet", "user", "owner_wallet"]) {
    if (position[field] != null && position[field] !== walletAddress) return { status: "conflict", reason: "owner_conflict" };
  }
  for (const field of ["poolAddress", "pool"]) {
    if (position[field] != null && position[field] !== poolAddress) return { status: "conflict", reason: "pool_conflict" };
  }
  if ((position.isClosed != null && position.isClosed !== true) || (position.status != null && position.status !== "closed")) {
    return { status: "conflict", reason: "status_conflict" };
  }
  if (tracked && (tracked.position !== positionAddress || tracked.pool !== poolAddress || tracked.owner_wallet !== walletAddress ||
      !validateSettlementLifecycle(position, tracked))) return { status: "conflict", reason: "lifecycle_conflict" };
  return validateSettlementAmounts(
    strictSettlementNumber(position?.allTimeDeposits?.total?.usd),
    strictSettlementNumber(position?.allTimeWithdrawals?.total?.usd),
    strictSettlementNumber(position?.allTimeFees?.total?.usd), position.pnlUsd, position.pnlPctChange,
  );
}

function validateAccountedClose(entry, tracked, walletAddress) {
  if (!tracked || tracked.owner_wallet !== walletAddress || !entry || entry.position !== tracked.position ||
      entry.owner_wallet !== walletAddress || entry.pool !== tracked.pool || entry.deployed_at !== tracked.deployed_at ||
      !validateSettlementLifecycle(entry, tracked) || !entry.close_attempt_id || !Number.isFinite(Date.parse(entry.recorded_at)) ||
      entry.settlement_status !== "authoritative" || entry.settlement_source !== "meteora_closed_api" || entry.cached_fallback_used !== false) return false;
  for (const field of ["lifecycle_generation", "exposure_attempt_id"]) {
    if (tracked[field] != null && entry[field] !== tracked[field]) return false;
  }
  return validateSettlementAmounts(strictSettlementNumber(entry.initial_value_usd), strictSettlementNumber(entry.final_value_usd),
    strictSettlementNumber(entry.fees_earned_usd), entry.pnl_usd, entry.pnl_pct).status === "authoritative" &&
    strictSettlementNumber(entry.settled_pnl_usd) != null && strictSettlementNumber(entry.settled_pnl_pct) != null &&
    validateSettlementAmounts(entry.initial_value_usd, entry.final_value_usd, entry.fees_earned_usd,
      entry.settled_pnl_usd, entry.settled_pnl_pct).status === "authoritative";
}

async function boundedRecoveryRead(operation, { signal = null, timeoutMs = RECOVERY_RPC_TIMEOUT_MS } = {}) {
  if (signal?.aborted) throw Object.assign(new Error("Recovery cancelled"), { name: "AbortError" });
  let timer;
  let abort;
  const interrupted = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("Recovery read timed out"), { name: "TimeoutError" })), timeoutMs);
    abort = () => reject(Object.assign(new Error("Recovery cancelled"), { name: "AbortError" }));
    signal?.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(operation), interrupted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function readBoundedSettlementJson(response, { signal, timeoutMs }) {
  const reader = response.body?.getReader?.();
  if (!reader) throw new Error("Settlement response has no byte stream");
  const buffer = Buffer.alloc(CLOSED_SETTLEMENT_MAX_BYTES);
  let bytes = 0;
  let complete = false;
  const deadline = Date.now() + timeoutMs;
  try {
    const length = response.headers?.get?.("content-length");
    if (length != null && (!/^\d+$/.test(length) || Number(length) > CLOSED_SETTLEMENT_MAX_BYTES)) {
      throw Object.assign(new Error("Settlement response too large"), { code: "settlement_response_too_large" });
    }
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || signal?.aborted) throw Object.assign(new Error("Settlement body timeout"), { name: "AbortError" });
      const { value, done } = await boundedRecoveryRead(() => reader.read(), { signal, timeoutMs: remaining });
      if (done) { complete = true; break; }
      if (!ArrayBuffer.isView(value) || value.BYTES_PER_ELEMENT !== 1) throw new Error("Invalid settlement byte stream");
      bytes += value.byteLength;
      if (bytes > CLOSED_SETTLEMENT_MAX_BYTES) {
        throw Object.assign(new Error("Settlement response too large"), { code: "settlement_response_too_large" });
      }
      buffer.set(value, bytes - value.byteLength);
    }
    if (signal?.aborted || Date.now() >= deadline) throw Object.assign(new Error("Settlement body timeout"), { name: "AbortError" });
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes)));
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function getAuthoritativeClosedSettlement({
  walletAddress,
  poolAddress,
  positionAddress,
  tracked = null,
  fetchImpl = fetch,
  signal = null,
  pageSize = CLOSED_SETTLEMENT_PAGE_SIZE,
  maxPages = CLOSED_SETTLEMENT_MAX_PAGES,
  timeoutMs = CLOSED_SETTLEMENT_TIMEOUT_MS,
  maxAttempts = CLOSED_SETTLEMENT_MAX_ATTEMPTS,
} = {}) {
  if (![walletAddress, poolAddress, positionAddress].every((value) => typeof value === "string" && value.trim())) {
    return { status: "invalid", reason: "invalid_identity" };
  }
  if (![pageSize, maxPages, timeoutMs, maxAttempts].every((value) => Number.isSafeInteger(value) && value > 0) ||
      pageSize > CLOSED_SETTLEMENT_MAX_ROWS || maxPages > CLOSED_SETTLEMENT_MAX_PAGES || timeoutMs > CLOSED_SETTLEMENT_TIMEOUT_MS || maxAttempts > 6) {
    return { status: "invalid", reason: "invalid_bounds" };
  }
  let found = null;
  let expectedTotal = null;
  let expectedPageSize = null;
  let observedRecords = 0;
  const observedPositions = new Set();
  const deadline = Date.now() + Math.min(30_000, timeoutMs * maxPages);
  for (let page = 1; page <= maxPages; page += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { status: "unavailable", reason: "search_timeout" };
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, remainingMs));
    let data;
    let requestFailure = null;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          if (signal?.aborted) {
            requestFailure = { status: "unavailable", reason: "cancelled" };
            break;
          }
          const url = new URL(`https://dlmm.datapi.meteora.ag/positions/${encodeURIComponent(poolAddress)}/pnl`);
          url.searchParams.set("user", walletAddress);
          url.searchParams.set("status", "closed");
          url.searchParams.set("pageSize", String(pageSize));
          url.searchParams.set("page", String(page));
          const response = await boundedRecoveryRead(async () => {
            const fetched = await fetchImpl(url, { signal: controller.signal });
            // A late response can arrive after the outer wait was cancelled.
            if (controller.signal.aborted) {
              void fetched?.body?.cancel?.().catch(() => {});
              throw Object.assign(new Error("Settlement fetch cancelled"), { name: "AbortError" });
            }
            return fetched;
          }, { signal: controller.signal, timeoutMs });
          if (!response?.ok) {
            await boundedRecoveryRead(() => response?.body?.cancel?.(), { signal: controller.signal, timeoutMs }).catch(() => {});
            if ((response?.status === 429 || response?.status >= 500) && attempt < maxAttempts) {
              continue;
            }
            requestFailure = { status: "unavailable", reason: `http_${response?.status || "error"}` };
            break;
          }
          data = await readBoundedSettlementJson(response, { signal: controller.signal, timeoutMs });
          if (Array.isArray(data?.positions) && (data.positions.length > pageSize || data.positions.length > CLOSED_SETTLEMENT_MAX_ROWS)) {
            return { status: "invalid", reason: "settlement_row_limit" };
          }
          const matches = Array.isArray(data?.positions) ? data.positions.filter((row) => row?.positionAddress === positionAddress) : [];
          const validations = matches.map((row) => validateClosedSettlementRow(row, { walletAddress, poolAddress, positionAddress, tracked }));
          const conflict = validations.find((validation) => validation.status === "conflict");
          if (conflict) return conflict;
          const incomplete = validations.some((validation) => validation.reason === "incomplete_settlement");
          if (incomplete && attempt < maxAttempts) continue;
          break;
        } catch (error) {
          if (error?.code === "settlement_response_too_large") return { status: "invalid", reason: error.code };
          if (attempt < maxAttempts && error?.name !== "AbortError") continue;
          requestFailure = { status: "unavailable", reason: error?.name === "AbortError" ? "timeout_or_cancelled" : "request_failed" };
          break;
        }
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
    if (requestFailure) return requestFailure;
    if (!data || typeof data !== "object" || !Array.isArray(data.positions) || data.positions.some((position) => (
      !position || typeof position !== "object" || Array.isArray(position)
      || typeof position.positionAddress !== "string" || !position.positionAddress.trim()
    ))) {
      return { status: "invalid", reason: "malformed_response" };
    }
    if (data.page != null && data.page !== page) return { status: "invalid", reason: "pagination_conflict" };
    if ((data.hasNext != null && typeof data.hasNext !== "boolean") ||
        (data.totalCount != null && (!Number.isSafeInteger(data.totalCount) || data.totalCount < 0)) ||
        (data.pageSize != null && (!Number.isSafeInteger(data.pageSize) || data.pageSize <= 0 || data.pageSize > pageSize))) {
      return { status: "invalid", reason: "pagination_conflict" };
    }
    const responsePageSize = Number.isSafeInteger(data.pageSize) && data.pageSize > 0 ? data.pageSize : pageSize;
    if (data.positions.length > responsePageSize) return { status: "invalid", reason: "pagination_conflict" };
    if (expectedPageSize != null && responsePageSize !== expectedPageSize) return { status: "invalid", reason: "pagination_conflict" };
    expectedPageSize ??= responsePageSize;
    const totalCount = Number.isSafeInteger(data.totalCount) && data.totalCount >= 0 ? data.totalCount : null;
    if (expectedTotal != null && totalCount != null && totalCount !== expectedTotal) return { status: "invalid", reason: "pagination_conflict" };
    if (expectedTotal == null) expectedTotal = totalCount;
    for (const position of data.positions) {
      if (observedPositions.has(position.positionAddress)) {
        const isTargetDuplicate = position.positionAddress === positionAddress;
        if (!isTargetDuplicate) return { status: "invalid", reason: "duplicate_position" };
      }
      observedPositions.add(position.positionAddress);
    }
    observedRecords += data.positions.length;
    if (expectedTotal != null && (observedRecords > expectedTotal ||
        (data.hasNext === false && observedRecords !== expectedTotal) ||
        (data.hasNext === true && observedRecords >= expectedTotal))) return { status: "invalid", reason: "pagination_conflict" };
    const matches = data.positions.filter((position) => position?.positionAddress === positionAddress);
    for (const position of matches) {
      const normalized = validateClosedSettlementRow(position, { walletAddress, poolAddress, positionAddress, tracked });
      if (normalized.status !== "authoritative") return normalized;
      if (found && JSON.stringify(found) !== JSON.stringify(normalized)) return { status: "invalid", reason: "duplicate_conflict" };
      found = normalized;
    }
    const exhaustedByTotal = expectedTotal != null && observedRecords >= expectedTotal;
    const exhausted = data.hasNext === false || exhaustedByTotal || (data.hasNext == null && expectedTotal == null && data.positions.length < responsePageSize);
    if (exhausted) {
      return found || { status: "not_settled", reason: "result_exhausted" };
    }
    if (data.hasNext !== true && !exhausted) return { status: "invalid", reason: "pagination_ambiguous" };
    if (page === maxPages) return { status: "unavailable", reason: "search_bound_exhausted" };
  }
  return { status: "unavailable", reason: "search_bound_exhausted" };
}

async function readCloseSettlement({ tracked, walletAddress, poolAddress, positionAddress, cachedCloseSnapshot }) {
  let settlement;
  const deadline = Date.now() + 30_000;
  for (let attempt = 0; attempt < 6 && Date.now() < deadline; attempt++) {
    const remaining = deadline - Date.now();
    const controller = new AbortController();
    try {
      settlement = await boundedRecoveryRead(() => getAuthoritativeClosedSettlement({
        walletAddress, poolAddress: String(poolAddress), positionAddress, tracked,
        timeoutMs: Math.min(CLOSED_SETTLEMENT_TIMEOUT_MS, remaining), signal: controller.signal,
      }), { timeoutMs: remaining });
    } catch {
      settlement = { status: "unavailable", reason: "timeout" };
    } finally {
      controller.abort();
    }
    if (settlement.status === "authoritative" || settlement.status === "conflict") break;
    if (attempt < 5 && Date.now() < deadline) await sleep(Math.min(1000, deadline - Date.now()));
  }
  if (trackedPositionIdentity(getTrackedPosition(positionAddress)) !== trackedPositionIdentity(tracked)) {
    throw new Error("Close settlement lifecycle changed during read");
  }
  if (settlement?.status === "authoritative") return { ...settlement, initialUsd: settlement.initialValueUsd, closedApiSupplied: true, cachedFallbackUsed: false };
  // Display-only fallback. Neither cache nor trigger data can fill authoritative components.
  return {
    pnlUsd: firstPresentNumber(cachedCloseSnapshot?.pnl_true_usd, cachedCloseSnapshot?.pnl_currency === 'SOL' ? null : cachedCloseSnapshot?.pnl_usd),
    pnlPct: firstPresentNumber(cachedCloseSnapshot?.pnl_pct),
    initialUsd: firstPresentNumber(tracked?.initial_value_usd),
    finalValueUsd: firstPresentNumber(cachedCloseSnapshot?.total_value_true_usd),
    feesUsd: firstPresentNumber(tracked?.total_fees_claimed_usd),
    closedApiSupplied: false, cachedFallbackUsed: !!cachedCloseSnapshot,
  };
}

export function buildRecoveredPerformancePayload({ marker, tracked, settlement } = {}) {
  if (settlement?.status !== "authoritative" || validateSettlementAmounts(settlement.initialValueUsd, settlement.finalValueUsd,
    settlement.feesUsd, settlement.pnlUsd, settlement.pnlPct).status !== "authoritative") return null;
  const deployedAt = Date.parse(tracked?.deployed_at);
  const closedAt = Date.parse(tracked?.closed_at);
  if (!Number.isFinite(deployedAt) || !Number.isFinite(closedAt) || closedAt < deployedAt) return null;
  const minutesHeld = Math.floor((closedAt - deployedAt) / 60_000);
  const outAt = tracked?.out_of_range_since ? Date.parse(tracked.out_of_range_since) : null;
  if (tracked?.out_of_range_since && (!Number.isFinite(outAt) || outAt < deployedAt || outAt > closedAt)) return null;
  const minutesOor = Number.isFinite(outAt) ? Math.floor((closedAt - outAt) / 60_000) : 0;
  const evidence = marker?.close_evidence;
  const evidenceMatches = evidence && evidence.position === marker.position &&
    evidence.pool === tracked.pool && evidence.owner_wallet === tracked.owner_wallet &&
    evidence.deployed_at === tracked.deployed_at &&
    (evidence.lifecycle_generation ?? null) === (tracked.lifecycle_generation ?? null) &&
    (evidence.exposure_attempt_id ?? null) === (tracked.exposure_attempt_id ?? null);
  const recoveredTrigger = evidenceMatches ? evidence.trigger_snapshot ?? null : null;
  const recoveredReason = evidenceMatches && typeof evidence.reason === "string" && evidence.reason.trim()
    ? evidence.reason : "authoritative closed-position reconciliation";
  const recoveredTelemetry = buildCloseSettlementTelemetry({ triggerSnapshot: recoveredTrigger,
    settledPnlPct: settlement.pnlPct, settledPnlUsd: settlement.pnlUsd,
    closedApiSupplied: true, cachedFallbackUsed: false });
  return {
    position: marker.position,
    owner_wallet: tracked.owner_wallet,
    lifecycle_generation: tracked.lifecycle_generation ?? null,
    exposure_attempt_id: tracked.exposure_attempt_id ?? null,
    close_attempt_id: marker.close_attempt_id,
    pool: tracked.pool,
    pool_name: tracked.pool_name || tracked.pool,
    base_mint: tracked.filter_snapshot?.base_mint ?? null,
    deployed_at: tracked.deployed_at,
    strategy: tracked.strategy,
    bin_range: tracked.bin_range,
    bin_step: tracked.bin_step ?? null,
    volatility: tracked.volatility ?? null,
    fee_tvl_ratio: tracked.fee_tvl_ratio ?? null,
    organic_score: tracked.organic_score ?? null,
    filter_snapshot: tracked.filter_snapshot ?? null,
    signal_snapshot: tracked.signal_snapshot ?? null,
    amount_sol: tracked.amount_sol,
    fees_earned_usd: settlement.feesUsd,
    final_value_usd: settlement.finalValueUsd,
    initial_value_usd: settlement.initialValueUsd,
    minutes_in_range: Math.max(0, Math.min(minutesHeld, minutesHeld - minutesOor)),
    minutes_held: minutesHeld,
    // v2.7.0 observability. `minutes_in_range` above keeps its original
    // derivation so the learning path is unchanged.
    ...outOfRangeObservability(tracked),
    path_summary: buildPathSummary(tracked),
    ...recoveredTelemetry,
    close_reason: buildSettledCloseReason(recoveredReason, settlement.pnlPct, recoveredTrigger),
    trigger_snapshot: recoveredTrigger,
    settled_pnl_pct: settlement.pnlPct,
    settled_pnl_usd: settlement.pnlUsd,
    settlement_status: "authoritative",
    settlement_source: "meteora_closed_api",
    cached_fallback_used: false,
  };
}

let _pendingCloseReconciliation = null;

export function reconcilePendingCloseAccounting(options = {}) {
  if (_pendingCloseReconciliation) return _pendingCloseReconciliation;
  _pendingCloseReconciliation = reconcilePendingCloseAccountingInner(options)
    .finally(() => { _pendingCloseReconciliation = null; });
  return _pendingCloseReconciliation;
}

async function reconcilePendingCloseAccountingInner({
  signal = null,
  maxMarkers = 20,
  listPending = listPerformancePending,
  getTracked = getTrackedPosition,
  scanPositions = () => getMyPositions({ force: true, silent: true }),
  getAccountInfo = async (position) => {
    const evidence = await verifyTrackedPosition(position, getTracked(position), { walletAddress: walletAddress || getWalletAddress() });
    if (evidence.verified !== true) throw new Error("Exact recovery evidence unavailable");
    return evidence.closed ? null : { present: true };
  },
  getSettlement = getAuthoritativeClosedSettlement,
  recordPerformanceImpl = recordPerformance,
  recordCloseImpl = recordClose,
  walletAddress = null,
} = {}) {
  let markers;
  try {
    markers = listPending().filter(marker => !walletWriter.closing(marker.position));
  } catch (error) {
    log("reconciliation_error", `PENDING_CLOSE_RECONCILIATION_FAILED outcome=metadata_invalid reason=${String(error.message).slice(0, 160)}`);
    return { success: false, accounting_status: "invalid", outcomes: [] };
  }
  if (markers.length === 0) return { success: true, outcomes: [] };
  const runtimeWallet = walletAddress || getWalletAddress();
  const outcomes = [];
  for (const marker of markers.slice(0, maxMarkers)) {
    log("reconciliation", `PENDING_CLOSE_RECONCILIATION_STARTED position=${marker.position} attempt=${marker.close_attempt_id}`);
    const tracked = getTracked(marker.position);
    const identity = trackedPositionIdentity(tracked);
    let exactVerifiedAt = null;
    const validateCurrent = () => !signal?.aborted && !walletWriter.closing(marker.position) &&
      trackedPositionIdentity(getTracked(marker.position)) === identity &&
      !_positionDiscovery.get(runtimeWallet)?.has(marker.position) &&
      exactVerifiedAt != null && Date.now() - exactVerifiedAt <= 30_000;
    let outcome = { position: marker.position, close_attempt_id: marker.close_attempt_id, outcome: "metadata_invalid", retryable: false };
    if (!tracked || tracked.position !== marker.position || !tracked.pool || tracked.owner_wallet !== runtimeWallet ||
        !Number.isFinite(Date.parse(marker.created_at)) || Date.parse(marker.created_at) < Date.parse(tracked.deployed_at) ||
        (tracked.filter_snapshot?.pool != null && tracked.filter_snapshot.pool !== tracked.pool)) {
      outcomes.push(outcome);
      continue;
    }
    let scan;
    try { scan = await boundedRecoveryRead(scanPositions, { signal }); } catch { scan = null; }
    if (signal?.aborted) break;
    if (!isDefinitivePositionScan(scan) || scan.source !== "rpc" || scan.wallet !== runtimeWallet) {
      outcomes.push({ ...outcome, outcome: "evidence_unavailable", retryable: true });
      continue;
    }
    if (scan.positions.some((position) => position.position === marker.position)) {
      if (marker.close_evidence?.transactions?.length && !tracked.closed && !walletWriter.closing(marker.position)) {
        const evidence = marker.close_evidence;
        const same = ['position','owner_wallet','pool','deployed_at','lifecycle_generation','exposure_attempt_id']
          .every(key => (tracked[key] ?? null) === (evidence[key] ?? null));
        if (same && await releaseUnlandedClose(marker, tracked, signal).catch(() => false)) {
          outcomes.push({ ...outcome, outcome: 'released_failed_close', retryable: true });
          continue;
        }
      }
      outcomes.push({ ...outcome, outcome: "still_open", retryable: true });
      continue;
    }
    try {
      if (signal?.aborted) break;
      const account = await boundedRecoveryRead(() => getAccountInfo(marker.position), { signal });
      if (account !== null) {
        outcomes.push({ ...outcome, outcome: "evidence_conflict", retryable: false });
        continue;
      }
      exactVerifiedAt = Date.now();
    } catch (error) {
      const invalidKey = /invalid public key|non-base58|publickey/i.test(String(error.message));
      outcomes.push({ ...outcome, outcome: invalidKey ? "metadata_invalid" : "evidence_unavailable", retryable: !invalidKey });
      continue;
    }
    const settlement = await boundedRecoveryRead(() => getSettlement({
      walletAddress: runtimeWallet, poolAddress: tracked.pool, positionAddress: marker.position, tracked, signal,
    }), { signal }).catch(() => ({ status: "unavailable", reason: "settlement_timeout" }));
    if (signal?.aborted) break;
    if (settlement.status !== "authoritative") {
      const settlementOutcome = settlement.status === "not_settled"
        ? "not_settled"
        : settlement.status === "unavailable"
          ? "evidence_unavailable"
          : settlement.status === "conflict" ? "evidence_conflict" : "accounting_rejected";
      outcomes.push({
        ...outcome,
        outcome: settlementOutcome,
        reason: settlement.reason,
        retryable: ["not_settled", "evidence_unavailable"].includes(settlementOutcome) || settlement.reason === "incomplete_settlement",
      });
      continue;
    }
    const payload = buildRecoveredPerformancePayload({ marker, tracked, settlement });
    if (!payload || !validateCurrent()) {
      outcomes.push(outcome);
      continue;
    }
    const accounting = await recordPerformanceImpl(payload, { validateCurrent });
    if (accounting?.success !== true) {
      outcomes.push({
        ...outcome,
        outcome: accounting?.retryable ? "evidence_unavailable" : "accounting_rejected",
        reason: accounting?.reason,
        retryable: accounting?.retryable === true,
      });
      continue;
    }
    if (!validateCurrent()) {
      outcomes.push({ ...outcome, outcome: "evidence_conflict", reason: "lifecycle_or_discovery_changed_after_accounting" });
      continue;
    }
    const recordedOutcome = accounting.idempotent ? "already_recorded" : "recorded";
    const warnings = [];
    try { recordCloseImpl(marker.position, payload.close_reason, tracked); } catch (error) { warnings.push(String(error.message).slice(0, 160)); }
    outcome = { ...outcome, outcome: recordedOutcome, retryable: false, warnings };
    outcomes.push(outcome);
    log("reconciliation", `PENDING_CLOSE_RECONCILIATION_RECORDED position=${marker.position} attempt=${marker.close_attempt_id} outcome=${recordedOutcome}`);
  }
  for (const outcome of outcomes.filter((item) => !["recorded", "already_recorded"].includes(item.outcome))) {
    const event = outcome.retryable ? "PENDING_CLOSE_RECONCILIATION_DEFERRED" : "PENDING_CLOSE_RECONCILIATION_FAILED";
    log("reconciliation", `${event} position=${outcome.position} attempt=${outcome.close_attempt_id} outcome=${outcome.outcome} retryable=${outcome.retryable}`);
  }
  return { success: true, outcomes };
}

const WALLET_POSITIONS_CACHE_TTL_MS = 5 * 60 * 1000;
const WALLET_POSITIONS_ERROR_BACKOFF_MS = 60 * 1000;
const WALLET_POSITIONS_MIN_RPC_INTERVAL_MS = 1000;

const _walletPositionsCache = new Map(); // wallet -> { result, fetchedAt }
const _walletPositionsInflight = new Map(); // wallet -> Promise
const _walletPositionsBackoffUntil = new Map(); // wallet -> epoch ms
let _walletPositionsQueue = Promise.resolve();
let _walletPositionsLastRpcAt = 0;

function isWalletPositionsRateLimitError(error) {
  const message = String(error?.message || "").toLowerCase();
  return message.includes("429") ||
    message.includes("too many requests") ||
    message.includes("max usage reached") ||
    message.includes("rate limit") ||
    message.includes("throughput");
}

function getCachedWalletPositionsResult(walletAddress, { allowStale = false } = {}) {
  const cached = _walletPositionsCache.get(walletAddress);
  if (!cached?.result) return null;
  if (allowStale) return cached.result;
  if (Date.now() - cached.fetchedAt > WALLET_POSITIONS_CACHE_TTL_MS) return null;
  return cached.result;
}

function setCachedWalletPositionsResult(walletAddress, result) {
  _walletPositionsCache.set(walletAddress, { result, fetchedAt: Date.now() });
  return result;
}

async function queueWalletPositionsFetch(task) {
  const run = _walletPositionsQueue.then(async () => {
    const waitMs = Math.max(0, _walletPositionsLastRpcAt + WALLET_POSITIONS_MIN_RPC_INTERVAL_MS - Date.now());
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    _walletPositionsLastRpcAt = Date.now();
    return task();
  });

  _walletPositionsQueue = run.catch(() => null);
  return run;
}

function isExpiredBlockhashError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return message.includes("block height exceeded") ||
    message.includes("blockhash not found") ||
    message.includes("transactionexpiredblockheightexceedederror") ||
    message.includes("signature has expired");
}

export function closeSignatureFromError(error) {
  const direct = firstPresentText(error?.signature, error?.txid, error?.tx);
  if (direct && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(direct)) return direct;
  const message = String(error?.message || error || "");
  const match = message.match(/\bSignature\s+([1-9A-HJ-NP-Za-km-z]{64,88})\s+has expired\b/i);
  return match?.[1] ?? null;
}

async function releaseUnlandedClose(marker, tracked, signal) {
  const txs = marker.close_evidence.transactions;
  if (!Array.isArray(txs) || !txs.length || txs.length > 64 || txs.some(tx =>
      !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(tx?.signature) || !Number.isSafeInteger(tx.expiry) || tx.expiry <= 0 ||
      !['claim','withdraw'].includes(tx.phase))) return false;
  const rpc = getConnection();
  const read = fn => boundedRecoveryRead(fn, {signal, timeoutMs:5000});
  const height = await read(() => rpc.getBlockHeight('finalized'));
  if (!Number.isSafeInteger(height) || txs.some(tx => height <= tx.expiry + 32)) return false;
  const statuses = await read(() => rpc.getSignatureStatuses(txs.map(tx => tx.signature), {searchTransactionHistory:true}));
  if (!Array.isArray(statuses?.value) || statuses.value.length !== txs.length) return false;
  for (const [i,tx] of txs.entries()) {
    const status = statuses.value[i];
    if (status === null) {
      const transaction = await read(() => rpc.getTransaction(tx.signature, {commitment:'finalized',maxSupportedTransactionVersion:0}));
      if (transaction !== null) return false;
    } else if (status?.confirmationStatus !== 'finalized' || status.err === undefined ||
        (tx.phase === 'withdraw' && status.err === null)) return false;
  }
  const exact = await verifyTrackedPosition(marker.position, tracked);
  if (!exact.verified || exact.closed !== false || walletWriter.closing(marker.position) || signal?.aborted ||
      trackedPositionIdentity(getTrackedPosition(marker.position)) !== trackedPositionIdentity(tracked)) return false;
  const released = resolvePerformancePendingFailure(marker.position, marker.close_attempt_id)?.resolved === true;
  if (released) {
    const last = txs.at(-1);
    if (last.microLamports && statuses.value.at(-1) === null) rememberCloseExpiry(tracked, last);
    if (tracked.close_intent_active) clearCloseIntent(marker.position);
  }
  return released;
}

// A new wallet scan can arrive every three seconds even while this target is
// locked for a close. Read it without mutating peak or exit confirmation state.
function currentCloseCondition(kind, tracked) {
  if (kind === 'MANUAL') return true;
  const scan = selectPositionProtectionScan(_positionsCache, tracked.position);
  const p = scan?.positions.find(p => p.position === tracked.position);
  const age = Date.now() - Date.parse(p?.source_observed_at);
  if (scan?.wallet !== tracked.owner_wallet || p?.pool !== tracked.pool || !(age >= 0 && age <= 15_000) ||
      (p.protection_lifecycle_identity != null && p.protection_lifecycle_identity !== trackedPositionIdentity(tracked))) return null;
  return closeCondition(kind, p, tracked, config.management);
}

function rememberCloseExpiry(tracked, tx) {
  const policy = config.management.adaptiveClosePriorityFee;
  if (!policy.enabled || !tx.kind || !Number.isSafeInteger(tx.microLamports)) return;
  if (tx.conditionEnded || currentCloseCondition(tx.kind, tracked) === false) {
    if (tracked.close_fee_retry) setCloseFeeRetry(tracked, null);
    log('close_fee', `${tracked.position} reset: ${tx.kind} no longer active`);
    return;
  }
  if (setCloseFeeRetry(tracked, tx)) {
    log('close_fee', `${tracked.position} ${tx.kind} verified expiry: ${tx.microLamports} → next floor ${closePriceFloor(policy, tx.kind, tx)} micro-lamports/CU`);
  }
}

export function evaluateCloseRetryReconciliation(scan, positionAddress) {
  if (!isDefinitivePositionScan(scan) || scan.source !== "rpc") {
    return { outcome: "unverifiable", retry: false };
  }
  const stillOpen = scan.positions.some((position) => position.position === positionAddress);
  return stillOpen
    ? { outcome: "still_open", retry: false }
    : { outcome: "already_closed", retry: false };
}

export function evaluateExactCloseAccountVerification(accountInfo) {
  return accountInfo === null
    ? { outcome: "already_closed", retry: false }
    : { outcome: "still_open", retry: false };
}

async function verifyExactPositionClosed(positionAddress) {
  const evidence = await verifyTrackedPosition(positionAddress, getTrackedPosition(positionAddress), { walletAddress: getWalletAddress() });
  if (evidence.verified !== true) return { outcome: "unverifiable", retry: false };
  return { outcome: evidence.closed ? "already_closed" : "still_open", retry: false, evidence };
}

export function isDefinitePreSubmitSimulationFailure(error) {
  return closeSignatureFromError(error) === null
    && String(error?.message || error || "").toLowerCase().includes("transaction simulation failed");
}

export function classifyCloseSubmission({ submissionStarted = false, confirmedFailure = false, definiteNotSubmitted = false } = {}) {
  if (definiteNotSubmitted) return "definite_not_submitted";
  if (confirmedFailure) return "submitted_confirmed_failure";
  return submissionStarted ? "ambiguous_submission" : "definite_not_submitted";
}

function closeSignatureFrom(value) {
  return firstPresentText(
    value?.signature,
    value?.txid,
    value?.tx,
    value?.close_txs?.[0],
    value?.txs?.[0],
  );
}

export async function reconcileAmbiguousCloseSubmission({
  positionAddress,
  expectedTracked = null,
  signature = null,
  signatures = signature ? [signature] : [],
  expiredSignatures = [],
  getSignatureStatus = async (txSignature) => {
    const response = await getConnection().getSignatureStatuses([txSignature], { searchTransactionHistory: true });
    if (!Array.isArray(response?.value) || response.value.length !== 1 || response.value[0] === undefined) throw Error('Malformed signature evidence');
    return response.value[0];
  },
  getTransaction = (txSignature) => getConnection().getTransaction(txSignature, {
    commitment: "finalized",
    maxSupportedTransactionVersion: 0,
  }),
  scanPositions = () => getMyPositions({ force: true, silent: true }),
  verifyClosed = verifyExactPositionClosed,
} = {}) {
  const closeSignatures = [...new Set(signatures.filter((value) => typeof value === "string" && value.trim()))];
  const authenticExpired = new Set(expiredSignatures.filter((value) => closeSignatures.includes(value)));
  const signatureStatuses = [];
  const transactions = [];
  let signatureStatusError = null;
  for (const closeSignature of closeSignatures) {
    try {
      signatureStatuses.push(await boundedRecoveryRead(() => getSignatureStatus(closeSignature)));
    } catch (error) {
      signatureStatusError = error.message;
      signatureStatuses.push(null);
    }
    if (authenticExpired.has(closeSignature) && signatureStatuses.at(-1) === null) {
      try {
        transactions.push(await boundedRecoveryRead(() => getTransaction(closeSignature)));
      } catch (error) {
        signatureStatusError = signatureStatusError || error.message;
        transactions.push(undefined);
      }
    } else {
      transactions.push(undefined);
    }
  }
  const statusObservedAt = Date.now();

  const allConfirmedFailed = signatureStatusError === null && closeSignatures.length > 0
    && signatureStatuses.length === closeSignatures.length
    && closeSignatures.every((closeSignature, index) => (
      signatureStatuses[index]?.err != null && signatureStatuses[index]?.confirmationStatus === "finalized"
    ) || (
      authenticExpired.has(closeSignature) && signatureStatuses[index] === null && transactions[index] === null
    ));
  const anyConfirmedSuccess = signatureStatuses.some((status) => status?.err == null && (
    status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized"
  ));
  let scan;
  try {
    scan = await boundedRecoveryRead(scanPositions);
    // A force read can join a poll already in progress before the status proof.
    if (expectedTracked && allConfirmedFailed && Date.parse(scan?.source_observed_at ?? scan?.observed_at) < statusObservedAt) {
      scan = await boundedRecoveryRead(scanPositions);
    }
  } catch (error) {
    scan = { error: error.message };
  }
  const positionReconciliation = evaluateCloseRetryReconciliation(scan, positionAddress);
  if (positionReconciliation.outcome === "already_closed") {
    const exact = await boundedRecoveryRead(() => verifyClosed(positionAddress)).catch(() => null);
    if (exact?.outcome === "already_closed") return {
      outcome: "already_closed",
      lifecycle: allConfirmedFailed ? "submitted_confirmed_failure" : "ambiguous_submission",
      signature_statuses: signatureStatuses,
      transactions_found: transactions.map(Boolean),
      signature_status_error: signatureStatusError,
      position_reconciliation: positionReconciliation,
    };
  }
  const scanObservedAt = Date.parse(scan?.source_observed_at ?? scan?.observed_at);
  const definitiveStillOpen = allConfirmedFailed
    && !anyConfirmedSuccess
    && positionReconciliation.outcome === "still_open"
    && scan?.source === "rpc"
    && Number.isFinite(scanObservedAt)
    && scanObservedAt >= statusObservedAt
    && Date.now() - scanObservedAt <= 30_000;
  let verifiedOpen = definitiveStillOpen;
  if (verifiedOpen && expectedTracked) {
    const observed = scan.positions.find(p => p.position === positionAddress);
    const exact = await boundedRecoveryRead(() => verifyClosed(positionAddress)).catch(() => null);
    verifiedOpen = exact?.outcome === 'still_open' && scan.wallet === expectedTracked.owner_wallet &&
      observed?.pool === expectedTracked.pool && trackedPositionIdentity(getTrackedPosition(positionAddress)) === trackedPositionIdentity(expectedTracked);
  }
  if (verifiedOpen) {
    return {
      outcome: "definitive_failure_still_open",
      verified_expiry: closeSignatures.every((sig,i) => authenticExpired.has(sig) && signatureStatuses[i] === null && transactions[i] === null),
      lifecycle: "submitted_confirmed_failure",
      retry: true,
      signature_statuses: signatureStatuses,
      transactions_found: transactions.map(Boolean),
      signature_status_error: signatureStatusError,
      position_reconciliation: positionReconciliation,
    };
  }
  return {
    outcome: "reconciliation_pending",
    lifecycle: allConfirmedFailed ? "submitted_confirmed_failure" : "ambiguous_submission",
    retry: false,
    signature_statuses: signatureStatuses,
    transactions_found: transactions.map(Boolean),
    signature_status_error: signatureStatusError,
    position_reconciliation: positionReconciliation,
  };
}

function markCompletePositionScan(result, source = null) {
  const fetchedAt = result?.fetched_at ?? new Date().toISOString();
  const sourceObservedAt = result?.source_observed_at ?? result?.observed_at ?? fetchedAt;
  const scanId = result?.scan_id ?? `scan_${sourceObservedAt}_${result?.wallet ?? "unknown"}`;
  const positions = Array.isArray(result?.positions)
    ? result.positions.map((position) => ({
        ...position,
        observed_at: position.observed_at ?? sourceObservedAt,
        source_observed_at: position.source_observed_at ?? sourceObservedAt,
        fetched_at: position.fetched_at ?? fetchedAt,
        scan_id: position.scan_id ?? scanId,
        scan_source: position.scan_source ?? result?.source ?? source,
        scan_complete: true,
        scan_error: null,
      }))
    : [];
  return {
    ...result,
    positions,
    total_positions: positions.length,
    source: result?.source ?? source,
    complete: true,
    partial: false,
    observed_at: sourceObservedAt,
    source_observed_at: sourceObservedAt,
    fetched_at: fetchedAt,
    scan_id: scanId,
    scan_complete: true,
    scan_error: null,
  };
}

function markFailedPositionScan({ wallet = null, source = null, error, positions = [] } = {}) {
  const fetchedAt = new Date().toISOString();
  return {
    wallet,
    total_positions: positions.length,
    positions,
    source,
    error: String(error?.message ?? error ?? "Position scan failed"),
    complete: false,
    partial: positions.length > 0,
    observed_at: null,
    source_observed_at: null,
    fetched_at: fetchedAt,
    scan_id: null,
    scan_complete: false,
    scan_error: String(error?.message ?? error ?? "Position scan failed"),
  };
}

function isDefinitivePositionScan(scan) {
  if (!scan || scan.protection_only === true || !Array.isArray(scan.positions) || scan.complete !== true || scan.partial !== false ||
      scan.scan_complete !== true || scan.error || scan.scan_error || scan._wideRangeIncomplete === true ||
      !Number.isSafeInteger(scan.total_positions) || scan.total_positions !== scan.positions.length) return false;
  const observedAt = Date.parse(scan.source_observed_at ?? scan.observed_at);
  if (!Number.isFinite(observedAt) || observedAt > Date.now() + 5_000 || Date.now() - observedAt > POSITIONS_CACHE_TTL) return false;
  return new Set(scan.positions.map((position) => position?.position)).size === scan.positions.length && scan.positions.every((position) => (
    position && typeof position.position === "string" && position.position.trim().length > 0
  ));
}

function hasValidRawPositionScan(scan, positions) {
  return Array.isArray(scan?.positions) && scan.scan_complete === true && !scan.error && !scan.scan_error &&
    scan.complete !== false && scan.partial !== true && scan._wideRangeIncomplete !== true &&
    Number.isSafeInteger(scan.total_positions) && scan.total_positions === positions.length &&
    positions.every((position) => position && typeof position.position === "string" && position.position.trim().length > 0);
}

export function rpcEmptyScanContradictsTrackedState(positions, walletAddress) {
  if (!Array.isArray(positions) || positions.length !== 0 || typeof walletAddress !== "string" || !walletAddress) return false;
  return getTrackedPositions(true, walletAddress).length > 0;
}

const _exactPositionInflight = new Map();
const _positionSyncInflight = new Map();
const _positionDiscovery = new Map();
const _positionProtection = new Map();
const _positionProtectionInflight = new Map();

export function trackedPositionIdentity(tracked) {
  return JSON.stringify([tracked?.position, tracked?.owner_wallet, tracked?.pool, tracked?.deployed_at,
    tracked?.lifecycle_generation ?? null, tracked?.exposure_attempt_id ?? null,
    tracked?.bin_range?.min ?? null, tracked?.bin_range?.max ?? null]);
}

export function isCurrentProtectionObservation(position) {
  const identity = position?.protection_lifecycle_identity;
  if (typeof identity !== "string") return false;
  const current = getTrackedPosition(position.position);
  const observed = Date.parse(position.source_observed_at ?? position.observed_at);
  return !!current && !current.closed && current.pool === position.pool && trackedPositionIdentity(current) === identity &&
    position.scan_complete === true && !position.scan_error && Number.isFinite(observed) &&
    observed <= Date.now() + 5000 && Date.now() - observed <= 15_000;
}

// This view authorizes only management of listed positions, never wallet capacity
// or absence-based closure. A requested target must be present in the view.
export function selectPositionProtectionScan(scan, positionAddress = null) {
  if (scan?.protection_only === true) return null;
  if (isDefinitivePositionScan(scan)) return scan;
  const protection = scan?.protection_scan;
  if (scan?.discovery_complete !== true || scan?.reconciliation_pending !== true ||
      protection?.protection_only !== true || protection.wallet !== scan.wallet || protection.scan_id !== scan.scan_id ||
      !Array.isArray(protection.positions) || protection.total_positions !== protection.positions.length ||
      protection.complete !== true || protection.partial !== false || protection.scan_complete !== true ||
      protection.error || protection.scan_error || protection._wideRangeIncomplete === true) return null;
  const positions = protection.positions.filter((position) => {
    const tracked = getTrackedPosition(position.position);
    const observed = Date.parse(position.source_observed_at ?? position.observed_at);
    return scan.positions.includes(position) && position.scan_complete === true && !position.scan_error &&
      Number.isFinite(observed) && observed <= Date.now() + 5000 && Date.now() - observed <= 15_000 &&
      tracked && tracked.owner_wallet === scan.wallet && isCurrentProtectionObservation(position);
  });
  if (positionAddress && !positions.some((position) => position.position === positionAddress)) return null;
  return { ...protection, positions, total_positions: positions.length };
}

function positionRecoveryAccountingConflict(position) {
  try {
    // Any durable row, even one needing repair, prevents silent resurrection.
    const ledger = JSON.parse(readFileSync(LESSONS_FILE, "utf8"));
    return !Array.isArray(ledger?.performance) || !Array.isArray(ledger?.performance_pending) ||
      ledger.performance.some((entry) => entry?.position === position) ||
      ledger.performance_pending.some((entry) => entry?.position === position);
  } catch {
    return true;
  }
}

async function refreshOmittedPositionProtection(tracked, evidence) {
  const identity = trackedPositionIdentity(tracked);
  if (_positionProtectionInflight.has(identity)) return _positionProtectionInflight.get(identity);
  if (_positionProtectionInflight.size >= 20) return;
  const deadline = Date.now() + 10_000;
  const operation = Promise.resolve().then(async () => {
    const { DLMM } = await getDLMM();
    if (Date.now() >= deadline) return null;
    // Fresh target pool/position, not another wallet-wide discovery scan.
    const pool = await DLMM.create(getConnection(), new PublicKey(tracked.pool));
    if (Date.now() >= deadline) return null;
    const [position, history] = await Promise.all([
      pool.getPosition(new PublicKey(tracked.position)), fetchDlmmPnlForPool(tracked.pool, tracked.owner_wallet),
    ]);
    const data = position?.positionData;
    const row = history?.[tracked.position];
    if (Date.now() >= deadline) return null;
    if (!data || !row || row.positionAddress !== tracked.position || !validateSettlementLifecycle(row, tracked)) return null;
    if (![data.totalXAmount, data.totalYAmount, data.feeX, data.feeY].every(value => {
      const number = strictSettlementNumber(value?.toString());
      return number != null && number >= 0;
    })) return null;
    if (validateSettlementAmounts(strictSettlementNumber(row.allTimeDeposits?.total?.usd),
      strictSettlementNumber(row.allTimeWithdrawals?.total?.usd), strictSettlementNumber(row.allTimeFees?.total?.usd)).status !== "authoritative") return null;
    for (const field of ["owner", "wallet", "user"]) if (row[field] != null && row[field] !== tracked.owner_wallet) return null;
    if (row.poolAddress != null && row.poolAddress !== tracked.pool) return null;
    if (row.isClosed === true || row.status === "closed") return null;
    const baseMint = pool.lbPair.tokenXMint.toString();
    if (pool.lbPair.tokenYMint.toString() !== config.tokens.SOL) return null;
    const response = await fetch(`https://datapi.jup.ag/v1/assets/search?query=${baseMint},${config.tokens.SOL}`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    const assets = await response.json();
    if (!Array.isArray(assets)) return null;
    const prices = Object.fromEntries(assets.map((asset) => [asset.id, strictSettlementNumber(asset.usdPrice)]));
    const observedAt = new Date().toISOString();
    const result = buildPosition({ position: tracked.position, pool: tracked.pool, baseMint,
      decX: pool.tokenX.mint.decimals, decY: pool.tokenY.mint.decimals,
      active: pool.lbPair.activeId, binStep: pool.lbPair.binStep, lower: data.lowerBinId, upper: data.upperBinId,
      xRaw: data.totalXAmount, yRaw: data.totalYAmount, feeXRaw: data.feeX?.toString(), feeYRaw: data.feeY?.toString(),
    }, prices, prices[config.tokens.SOL], row, !!config.management.solMode, {
      reported_pnl_observed_at: observedAt, reported_pnl_cache_status: "fresh_fetch", reported_pnl_cache_age_ms: 0,
      reported_pnl_cache_ttl_ms: 10_000, reported_pnl_source: "meteora_pnl_api", reported_pnl_authority_valid: true,
    }, false);
    return { ...result, ...buildTrailingStatus(tracked.position, result.pnl_pct),
      observed_at: observedAt, source_observed_at: observedAt, fetched_at: observedAt,
      source_observation_id: `exact_${crypto.randomUUID()}`, scan_id: `exact_${evidence.context_slot}_${observedAt}`,
      scan_source: "exact_position_rpc", scan_complete: true, scan_error: null, exact_position_evidence: evidence };
  });
  const request = boundedRecoveryRead(() => operation, { timeoutMs: 10_000 }).catch(() => null).then(observation => {
    const current = getTrackedPosition(tracked.position);
    if (observation && !current?.closed && trackedPositionIdentity(current) === identity) {
      _positionProtection.set(tracked.position, { identity, observation });
      _positionsCacheAt = 0;
    }
  });
  _positionProtectionInflight.set(identity, request);
  operation.finally(() => { _positionProtectionInflight.delete(identity); }).catch(() => {});
  return request;
}

export function verifyTrackedPosition(position, tracked, {
  walletAddress = tracked?.owner_wallet,
  connection = null,
  getTracked = getTrackedPosition,
  timeoutMs = 10_000,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 10_000) return Promise.resolve({ verified: false, reason: "invalid_timeout" });
  const identity = trackedPositionIdentity(tracked);
  const key = `${position}:${walletAddress}:${identity}:${tracked?.closed === true}`;
  if (_exactPositionInflight.has(key)) return _exactPositionInflight.get(key);
  if (_exactPositionInflight.size >= 20) return Promise.resolve({ verified: false, reason: "verification_capacity" });
  let stage = 'identity', attempts = 0;
  const operation = Promise.resolve().then(async () => {
    connection ??= getConnection();
    if (!tracked || tracked.position !== position || !tracked.pool || !walletAddress ||
        tracked.owner_wallet !== walletAddress ||
        !Number.isFinite(Date.parse(tracked.deployed_at)) ||
        trackedPositionIdentity(getTracked(position)) !== identity) return { verified: false, reason: "identity_conflict" };
    const startedAt = Date.now();
    const read = async (name, request) => {
      stage = name;
      for (attempts = 1; ; attempts++) {
        try {
          const value = await request();
          if (name === 'getBlockTime' && value == null) throw new Error('block time unavailable');
          return value;
        } catch (error) {
          const wait = 180 * attempts;
          if (attempts >= 3 || Date.now() + wait - startedAt >= timeoutMs ||
              !(classifyRpcReadError(error).code === 'RPC_TRANSIENT' || [-32016, -32005, -32004].includes(error.code) ||
                /block time unavailable|minimum context slot|block not available/i.test(error.message))) throw error;
          log('positions_warn', `Exact read retry stage=${stage} attempt=${attempts} position=${position}`);
          await new Promise(resolve => setTimeout(resolve, wait));
          if (Date.now() - startedAt >= timeoutMs || trackedPositionIdentity(getTracked(position)) !== identity) throw error;
        }
      }
    };
    // Pin the exact read to a fresh finalized root, not an indexed portfolio context.
    const minContextSlot = await read('getSlot', () => connection.getSlot("finalized"));
    if (!Number.isSafeInteger(minContextSlot) || minContextSlot <= 0) return { verified: false, reason: "invalid_context" };
    if (Date.now() - startedAt >= timeoutMs) return { verified: false, reason: "verification_timeout" };
    const response = await read('getAccountInfoAndContext', () => connection.getAccountInfoAndContext(new PublicKey(position), { commitment: "finalized", minContextSlot }));
    const slot = response?.context?.slot;
    if (!Number.isSafeInteger(slot) || slot < minContextSlot || !Object.hasOwn(response, "value")) {
      return { verified: false, reason: "stale_or_missing_context" };
    }
    if (Date.now() - startedAt >= timeoutMs) return { verified: false, reason: "verification_timeout" };
    const blockTime = await read('getBlockTime', () => connection.getBlockTime(slot));
    if (!Number.isSafeInteger(blockTime) || blockTime * 1000 < Date.parse(tracked.deployed_at) ||
        blockTime * 1000 > Date.now() + 5000 || startedAt - blockTime * 1000 > 120_000) {
      return { verified: false, reason: "stale_context" };
    }
    const account = response.value;
    if (account !== null) {
      // PositionV2's fixed header is discriminator, pool, wallet (SDK IDL).
      const data = account?.data;
      if (account?.owner?.toString() !== getDlmmProgramId().toString() || account.executable !== false ||
          !Number.isSafeInteger(account.lamports) || account.lamports <= 0 || !Buffer.isBuffer(data) || data.length < 8120 ||
          !data.subarray(0, 8).equals(Buffer.from([117, 176, 212, 199, 245, 180, 133, 182]))) {
        return { verified: false, reason: "invalid_position_account" };
      }
      if (new PublicKey(data.subarray(8, 40)).toString() !== tracked.pool ||
          new PublicKey(data.subarray(40, 72)).toString() !== walletAddress) return { verified: false, reason: "account_identity_conflict" };
      if (tracked.closed && (!Number.isInteger(tracked.bin_range?.min) || !Number.isInteger(tracked.bin_range?.max) ||
          data.readInt32LE(7912) !== tracked.bin_range.min || data.readInt32LE(7916) !== tracked.bin_range.max)) {
        return { verified: false, reason: "range_lifecycle_conflict" };
      }
    }
    if (trackedPositionIdentity(getTracked(position)) !== identity) return { verified: false, reason: "lifecycle_changed" };
    return { verified: true, closed: account === null, position, pool: tracked.pool, owner_wallet: walletAddress,
      deployed_at: tracked.deployed_at, lifecycle_generation: tracked.lifecycle_generation ?? null,
      exposure_attempt_id: tracked.exposure_attempt_id ?? null, commitment: "finalized", context_slot: slot,
      min_context_slot: minContextSlot, block_time: blockTime, observed_at: new Date().toISOString(),
      source: "exact_position_rpc" };
  });
  const request = boundedRecoveryRead(() => operation, { timeoutMs })
    .catch((error) => {
      const code = classifyRpcReadError(error).code;
      const reason = isRateLimitQuotaError(error) ? "verification_unavailable: MAX_USAGE_REACHED (Helius RPC quota exceeded — replace RPC key/endpoint)" : "verification_unavailable";
      log('positions_warn', `${reason} stage=${stage} attempts=${attempts} code=${code} position=${position}`);
      return { verified: false, reason, stage, attempts, code };
    });
  // A non-cancellable SDK request that timed out still occupies its slot. Do not
  // launch an unlimited succession of replacement requests behind the timeout.
  operation.finally(() => { _exactPositionInflight.delete(key); }).catch(() => {});
  _exactPositionInflight.set(key, request);
  return request;
}

async function syncDefinitivePositionScan(scan) {
  if (!isDefinitivePositionScan(scan)) return;
  const active = new Map(scan.positions.map((position) => [position.position, position]));
  _positionDiscovery.set(scan.wallet, active);
  const candidates = getTrackedPositions().filter((tracked) => active.has(tracked.position)
    ? tracked.closed || tracked.owner_wallet !== scan.wallet || active.get(tracked.position).pool !== tracked.pool
    : !tracked.closed && (!tracked.owner_wallet || tracked.owner_wallet === scan.wallet));
  if (!candidates.length && !_positionSyncInflight.has(scan.wallet)) return;
  // Entry sees uncertainty immediately. Keep unrelated per-position protection observations usable.
  Object.assign(scan, { discovery_complete: true, complete: false, partial: true, scan_complete: false,
    scan_error: "Exact position reconciliation pending", reconciliation_pending: true,
    reconciliation_positions: candidates.map((tracked) => tracked.position) });
  for (const [position, cached] of _positionProtection) {
    const current = getTrackedPosition(position);
    if (!current || current.closed || trackedPositionIdentity(current) !== cached.identity ||
        Date.now() - Date.parse(cached.observation.source_observed_at) > 10_000) {
      _positionProtection.delete(position);
    } else if (current.owner_wallet === scan.wallet && !active.has(position)) {
      scan.positions.push({ ...cached.observation });
    }
  }
  scan.total_positions = scan.positions.length;
  for (const tracked of candidates) {
    const observed = active.get(tracked.position);
    if (observed && (tracked.closed || tracked.owner_wallet !== scan.wallet || observed.pool !== tracked.pool)) {
      observed.scan_complete = false;
      observed.scan_error = "Position identity/recovery verification pending";
    }
  }
  const protectionPositions = scan.positions.filter((position) => position.scan_complete === true && !position.scan_error);
  for (const position of protectionPositions) {
    const tracked = getTrackedPosition(position.position);
    Object.defineProperty(position, "protection_lifecycle_identity", {
      value: tracked ? trackedPositionIdentity(tracked) : null, enumerable: true, writable: false, configurable: false,
    });
  }
  scan.protection_scan = { wallet: scan.wallet, source: scan.source, scan_id: scan.scan_id,
    observed_at: scan.source_observed_at ?? scan.observed_at, source_observed_at: scan.source_observed_at, fetched_at: scan.fetched_at,
    positions: protectionPositions, total_positions: protectionPositions.length,
    complete: true, partial: false, scan_complete: true, scan_error: null, protection_only: true };
  if (_positionSyncInflight.has(scan.wallet)) return;
  // Coalesce and start candidates together: state must never serialize network reads here.
  const eligible = candidates.filter((tracked) => !walletWriter.closing(tracked.position) && (active.has(tracked.position) ||
    (tracked.owner_wallet === scan.wallet && Date.now() - Date.parse(tracked.deployed_at) >= 300_000)));
  const evidence = new Map(eligible.slice(0, 20).map((tracked) => [tracked.position,
    verifyTrackedPosition(tracked.position, tracked, { walletAddress: scan.wallet })]));
  const stillObserved = (position) => {
    const latest = _positionDiscovery.get(scan.wallet);
    return !walletWriter.closing(position) && latest?.has(position) === active.has(position) && latest?.get(position)?.pool === active.get(position)?.pool;
  };
  const work = (async () => {
    // Do not allow state's legacy adoption path to infer ownership from an index.
    const safeActive = [];
    for (const [position] of active) {
      const tracked = getTrackedPosition(position);
      if (tracked && !tracked.owner_wallet && !tracked.closed) continue;
      safeActive.push(position);
    }
    const result = await syncOpenPositions(safeActive, {
    isComplete: true, walletAddress: scan.wallet,
    validateCommit: (position, tracked, verified, present) => stillObserved(position) &&
      (!verified.observed_at || Date.now() - Date.parse(verified.observed_at) <= 15_000) &&
      (!present || (!positionRecoveryAccountingConflict(position) && !tracked.close_intent_active)),
    verifyMissing: async (position, tracked) => {
      const verified = await evidence.get(position);
      if (!stillObserved(position)) return { verified: false, conflict: true, reason: "discovery_changed" };
      if (verified?.verified && verified.closed === false) {
        await refreshOmittedPositionProtection(tracked, verified);
      }
      return verified ?? { verified: false, reason: "not_planned" };
    },
    verifyPresent: async (position, tracked) => {
      const verified = await evidence.get(position);
      if (!stillObserved(position)) return { verified: false, conflict: true, reason: "discovery_changed" };
      if (!verified?.verified || verified.closed !== false) return verified ?? { verified: false };
      const observed = active.get(position);
      if (observed?.pool !== tracked.pool) return { verified: false, conflict: true, reason: "pool_conflict" };
      // Discovery cannot resolve a submitted attempt or erase already durable accounting.
      if (positionRecoveryAccountingConflict(position) || tracked.close_intent_active) {
        return { verified: false, conflict: true, reason: "accounting_conflict" };
      }
      return verified;
    },
    prepareCloseAccounting: (position, tracked) => {
      if (!stillObserved(position)) return { success: false, reason: "discovery_changed" };
      const current = tracked ?? getTrackedPosition(position);
      if (trackedPositionIdentity(getTrackedPosition(position)) !== trackedPositionIdentity(current)) return { success: false, reason: "lifecycle_changed" };
      const pending = beginPerformancePending(position);
      if (pending?.already_accounted && !validateAccountedClose(pending.entry, current, scan.wallet)) {
        return { success: false, reason: "accounting_identity_conflict" };
      }
      return pending;
    },
    });
    scan.reconciliation_result = result;
    return result;
  })().catch(() => { log("positions_warn", "Exact position reconciliation deferred"); })
    .finally(() => { _positionSyncInflight.delete(scan.wallet); _positionsCacheAt = 0; });
  _positionSyncInflight.set(scan.wallet, work);
}

function isRetryableMeridianStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function isRetryableMeridianError(error) {
  if (isRetryableMeridianStatus(Number(error?.status || 0))) return true;
  const name = String(error?.name || "");
  const message = String(error?.message || "").toLowerCase();
  return name === "AbortError" ||
    message.includes("aborted") ||
    message.includes("fetch failed") ||
    message.includes("network");
}

function meridianRetryDelayMs(error, attempt) {
  const retryAfter = Number(error?.retryAfter);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, 10_000);
  }
  return Math.min(500 * 2 ** attempt, 5_000);
}

async function meridianFetchWithTimeout(url, options, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetch(url, options);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal;
  const abortFromParent = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", abortFromParent, { once: true });
  }

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", abortFromParent);
  }
}

async function meridianJsonOnce(pathname, options = {}, timeoutMs = null) {
  const res = await meridianFetchWithTimeout(`${getMeridianApiBase()}${pathname}`, options, timeoutMs);
  const text = await res.text().catch(() => "");
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { raw: text };
  }
  if (!res.ok) {
    const error = new Error(payload?.error || `${pathname} ${res.status}`);
    error.status = res.status;
    error.payload = payload;
    error.retryAfter = res.headers.get("retry-after");
    throw error;
  }
  return payload;
}

function signSerializedTransaction(serialized, wallet) {
  const bytes = Buffer.from(serialized, "base64");
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    versioned.sign([wallet]);
    return Buffer.from(versioned.serialize()).toString("base64");
  } catch {
    const legacy = Transaction.from(bytes);
    legacy.partialSign(wallet);
    return legacy
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
  }
}

function deserializeSignedTransaction(signedBase64) {
  const bytes = Buffer.from(signedBase64, "base64");
  try {
    return VersionedTransaction.deserialize(bytes);
  } catch {
    return Transaction.from(bytes);
  }
}

function getStaticAccountKeyStrings(tx) {
  if (tx instanceof VersionedTransaction) {
    return tx.message.staticAccountKeys.map((key) => key.toString());
  }
  return tx.compileMessage().accountKeys.map((key) => key.toString());
}

function getTransactionInstructions(tx) {
  if (!(tx instanceof VersionedTransaction)) return tx.instructions;

  const keys = tx.message.staticAccountKeys;
  return tx.message.compiledInstructions
    .map((ix) => {
      const programId = keys[ix.programIdIndex];
      if (!programId) return null;
      const accounts = ix.accountKeyIndexes
        .map((accountIndex) => keys[accountIndex])
        .filter(Boolean);
      return new TransactionInstruction({
        programId,
        keys: accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
        data: Buffer.from(ix.data),
      });
    })
    .filter(Boolean);
}

function assertNoUnsafeSystemTransfer(tx, wallet, allowedDestinations = []) {
  const owner = wallet.publicKey.toString();
  const allowed = new Set(allowedDestinations.filter(Boolean).map(String));

  for (const ix of getTransactionInstructions(tx)) {
    if (!ix.programId.equals(SystemProgram.programId)) continue;

    let type = null;
    try {
      type = SystemInstruction.decodeInstructionType(ix);
    } catch {
      continue;
    }
    if (type !== "Transfer" && type !== "TransferWithSeed") continue;

    const decoded = type === "Transfer"
      ? SystemInstruction.decodeTransfer(ix)
      : SystemInstruction.decodeTransferWithSeed(ix);
    const source = decoded.fromPubkey?.toString();
    const destination = decoded.toPubkey?.toString();
    if (source === owner && !allowed.has(destination)) {
      throw new Error(
        `Relay transaction contains direct SOL transfer from owner to ${destination?.slice(0, 8) || "unknown"}.`,
      );
    }
  }
}

function signSerializedTransactions(serializedTxs, wallet) {
  return (serializedTxs || [])
    .filter((entry) => typeof entry === "string" && entry.length > 0)
    .map((entry) => signSerializedTransaction(entry, wallet));
}

export function signatureFromSignedTransaction(serialized) {
  if (typeof serialized !== "string" || !serialized) return null;
  try {
    const transaction = deserializeSignedTransaction(serialized);
    const signature = transaction instanceof VersionedTransaction
      ? transaction.signatures?.[0]
      : transaction.signature;
    if (!signature || signature.length !== 64 || signature.every((byte) => byte === 0)) return null;
    return bs58.encode(signature);
  } catch {
    return null;
  }
}

async function signAndSimulateRelayTransactions(serializedTxs, wallet, {
  label,
  allowedDebitMints = [],
  allowedSystemTransferDestinations = [],
  maxSolLoss = 0.05,
  requiredStaticAccounts = [],
} = {}) {
  const signed = [];
  const owner = wallet.publicKey.toString();
  const allowedMints = new Set(allowedDebitMints.filter(Boolean).map(String));
  const maxLamportLoss = Math.floor(Number(maxSolLoss) * 1e9);

  for (const [index, serialized] of (serializedTxs || []).entries()) {
    if (typeof serialized !== "string" || serialized.length === 0) continue;

    const signedBase64 = signSerializedTransaction(serialized, wallet);
    const tx = deserializeSignedTransaction(signedBase64);
    assertNoUnsafeSystemTransfer(tx, wallet, allowedSystemTransferDestinations);
    const staticKeys = getStaticAccountKeyStrings(tx);
    for (const account of requiredStaticAccounts.filter(Boolean)) {
      if (!staticKeys.includes(String(account))) {
        throw new Error(`Relay ${label || "transaction"} ${index + 1} missing required account ${String(account).slice(0, 8)}.`);
      }
    }

    const ownerIndex = staticKeys.indexOf(owner);
    const simulation = await getConnection().simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: false,
    });
    const value = simulation.value;
    if (value.err) {
      throw new Error(`Relay ${label || "transaction"} ${index + 1} simulation failed: ${JSON.stringify(value.err)}`);
    }

    if (ownerIndex >= 0 && value.preBalances?.[ownerIndex] != null && value.postBalances?.[ownerIndex] != null) {
      const lamportDelta = value.postBalances[ownerIndex] - value.preBalances[ownerIndex];
      if (lamportDelta < -maxLamportLoss) {
        throw new Error(
          `Relay ${label || "transaction"} ${index + 1} would debit ${(Math.abs(lamportDelta) / 1e9).toFixed(6)} SOL from owner.`,
        );
      }
    }

    const preByMint = new Map();
    for (const balance of value.preTokenBalances || []) {
      if (balance.owner !== owner) continue;
      preByMint.set(balance.mint, BigInt(balance.uiTokenAmount?.amount || "0"));
    }
    for (const balance of value.postTokenBalances || []) {
      if (balance.owner !== owner) continue;
      const preAmount = preByMint.get(balance.mint) ?? 0n;
      const postAmount = BigInt(balance.uiTokenAmount?.amount || "0");
      if (postAmount < preAmount && !allowedMints.has(balance.mint)) {
        throw new Error(
          `Relay ${label || "transaction"} ${index + 1} would debit unrelated token mint ${balance.mint}.`,
        );
      }
      preByMint.delete(balance.mint);
    }
    for (const [mint, preAmount] of preByMint) {
      if (preAmount > 0n && !allowedMints.has(mint)) {
        throw new Error(`Relay ${label || "transaction"} ${index + 1} would close/debit unrelated token mint ${mint}.`);
      }
    }

    signed.push(signedBase64);
  }

  return signed;
}

function normalizeExecutionSignatures(result) {
  const signatures = [];
  const seen = new Set();
  for (const value of []
    .concat(result?.signatures || [])
    .concat(result?.result?.txHashes || [])
    .concat(result?.result?.signatures || [])
    .concat(result?.result?.signature ? [result.result.signature] : [])) {
    if (typeof value !== "string" || !value) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    signatures.push(value);
  }
  return signatures;
}

const METEORA_INIT_BIN_ARRAY_DISCRIMINATOR = Buffer.from([35, 86, 19, 185, 78, 212, 75, 211]).toString("hex");
const METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR = Buffer.from([47, 157, 226, 180, 12, 240, 33, 71]).toString("hex");

function getDlmmProgramId() {
  return new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
}

function formatSolFee(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number.toFixed(8).replace(/0+$/, "").replace(/\.$/, "") : "unknown";
}

async function assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId) {
  const {
    getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE,
  } = await getDLMM();

  if (!getBinArrayKeysCoverage || !getBinArrayIndexesCoverage) {
    throw new Error("Cannot verify Meteora bin-array initialization risk; refusing deploy.");
  }

  const programId = getDlmmProgramId();
  const poolPubkey = new PublicKey(pool.pubkey?.toString?.() || pool.lbPair?.publicKey?.toString?.() || pool.lbPair?.pubkey?.toString?.());
  const lower = new BN(Math.min(minBinId, maxBinId));
  const upper = new BN(Math.max(minBinId, maxBinId));
  const indexes = getBinArrayIndexesCoverage(lower, upper);
  const keys = getBinArrayKeysCoverage(lower, upper, poolPubkey, programId);
  let bank;
  const levels = depthLevels(config.screening);
  if (levels.length) {
    bank = await getConnection().getMultipleAccountsInfoAndContext([poolPubkey,...keys], 'confirmed').catch(()=>null);
  }
  const accounts = bank?.value?.length === keys.length+1 ? bank.value.slice(1) : await getConnection().getMultipleAccountsInfo(keys, "confirmed");
  const missing = accounts
    .map((account, index) => account ? null : {
      index: indexes[index]?.toString?.() ?? String(index),
      address: keys[index].toString(),
    })
    .filter(Boolean);

  if (missing.length > 0) {
    const totalFee = missing.length * Number(BIN_ARRAY_FEE ?? 0.07143744);
    const sample = missing.slice(0, 3).map((entry) => `${entry.index}:${entry.address.slice(0, 8)}`).join(", ");
    throw new Error(
      `Deploy skipped: selected range requires ${missing.length} missing Meteora bin-array initialization(s) ` +
      `(~${formatSolFee(totalFee)} SOL non-refundable pool rent; ${formatSolFee(BIN_ARRAY_FEE ?? 0.07143744)} SOL each). ` +
      `Missing indexes: ${sample}${missing.length > 3 ? ", ..." : ""}. Pick an already-initialized range/pool.`,
    );
  }

  if (deriveBinArrayBitmapExtension && isOverflowDefaultBinArrayBitmap) {
    const needsBitmapExtension = indexes.some((index) => isOverflowDefaultBinArrayBitmap(index));
    if (needsBitmapExtension) {
      const [bitmapExtension] = deriveBinArrayBitmapExtension(poolPubkey, programId);
      const account = await getConnection().getAccountInfo(bitmapExtension, "confirmed");
      if (!account) {
        throw new Error(
          `Deploy skipped: selected range requires Meteora bin-array bitmap extension initialization ` +
          `(~${formatSolFee(BIN_ARRAY_BITMAP_FEE ?? 0.01180416)} SOL non-refundable pool rent). Pick a closer initialized range/pool.`,
        );
      }
    }
  }
  if (bank && levels.length) {
    try {
      const sdk = await import('@meteora-ag/dlmm');
      return { ...bidDepth({sdk,program:pool.program,pubkey:poolPubkey,mint:pool.lbPair.tokenXMint.toString(),
        keys,accounts,pair:bank.value[0],slot:bank.context.slot,levels}), observed_at:Date.now() };
    } catch { return null; }
  }
}

function assertNoInitializeBinArrayInstructions(serializedTxs) {
  const offenders = [];
  for (const serialized of serializedTxs || []) {
    if (typeof serialized !== "string" || serialized.length === 0) continue;
    for (const discriminator of getDlmmInstructionDiscriminators(serialized)) {
      if (discriminator === METEORA_INIT_BIN_ARRAY_DISCRIMINATOR) {
        offenders.push("initializeBinArray");
      } else if (discriminator === METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR) {
        offenders.push("initializeBinArrayBitmapExtension");
      }
    }
  }
  if (offenders.length > 0) {
    throw new Error(
      `Deploy skipped: generated transaction includes Meteora ${[...new Set(offenders)].join(" / ")} ` +
      "instruction(s), which would charge non-refundable pool initialization rent.",
    );
  }
}

function getDlmmInstructionDiscriminators(serialized) {
  const bytes = Buffer.from(serialized, "base64");
  const dlmmProgramId = getDlmmProgramId().toString();
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    return versioned.message.compiledInstructions
      .map((ix) => {
        const programId = versioned.message.staticAccountKeys[ix.programIdIndex]?.toString();
        if (programId !== dlmmProgramId) return null;
        return Buffer.from(ix.data || []).subarray(0, 8).toString("hex");
      })
      .filter(Boolean);
  } catch {
    const legacy = Transaction.from(bytes);
    return legacy.instructions
      .map((ix) => ix.programId.toString() === dlmmProgramId ? Buffer.from(ix.data || []).subarray(0, 8).toString("hex") : null)
      .filter(Boolean);
  }
}

// ─── Pool Cache ────────────────────────────────────────────────
const poolCache = new Map();
const poolMetadataCache = new Map();

async function getPool(poolAddress) {
  const key = poolAddress.toString();
  if (!poolCache.has(key)) {
    const { DLMM } = await getDLMM();
    const pool = await DLMM.create(getConnection(), new PublicKey(poolAddress));
    poolCache.set(key, pool);
  }
  return poolCache.get(key);
}

setInterval(() => poolCache.clear(), 5 * 60 * 1000).unref();
setInterval(() => poolMetadataCache.clear(), 15 * 60 * 1000).unref();

async function getPoolMetadata(poolAddress) {
  const key = String(poolAddress);
  if (poolMetadataCache.has(key)) {
    return poolMetadataCache.get(key);
  }

  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${key}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      throw new Error(`Pool metadata API ${res.status}`);
    }

    const data = await res.json();
    const tokenX = data?.token_x?.symbol || null;
    const tokenY = data?.token_y?.symbol || null;
    const pair = data?.name || (tokenX && tokenY ? `${tokenX}-${tokenY}` : null);
    const meta = {
      address: data?.address || key,
      name: pair,
      token_x_symbol: tokenX,
      token_y_symbol: tokenY,
    };
    poolMetadataCache.set(key, meta);
    return meta;
  } catch (error) {
    log("pool_meta_warn", `Pool metadata lookup failed for ${key.slice(0, 8)}: ${error.message}`);
    const fallback = { address: key, name: null, token_x_symbol: null, token_y_symbol: null };
    poolMetadataCache.set(key, fallback);
    return fallback;
  }
}

// ─── Get Active Bin ────────────────────────────────────────────
export async function getActiveBin({ pool_address }) {
  pool_address = normalizeMint(pool_address);
  const pool = await getPool(pool_address);
  const activeBin = await pool.getActiveBin();

  return {
    binId: activeBin.binId,
    price: pool.fromPricePerLamport(Number(activeBin.price)),
    pricePerLamport: activeBin.price.toString(),
  };
}

// ─── Deploy Position ───────────────────────────────────────────
export function getRealizedRangeCoveragePct({ activePrice, minPrice, maxPrice }) {
  const downsideCoveragePct = activePrice > 0 ? ((activePrice - minPrice) / activePrice) * 100 : null;
  const upsideCoveragePct = activePrice > 0 ? ((maxPrice - activePrice) / activePrice) * 100 : null;
  const totalWidthPct = minPrice > 0 ? ((maxPrice - minPrice) / minPrice) * 100 : null;

  return {
    downsideCoveragePct,
    upsideCoveragePct,
    totalWidthPct,
  };
}

function normalizeCoverageCap(value) {
  if (value == null) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function normalizeCooldownReason(reason, details = null) {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (text) return text;

  switch (details?.classification) {
    case "LOW_YIELD":
      return "Low yield cooldown active.";
    case "OOR":
      return "Out of range cooldown active.";
    default:
      return "Cooldown active.";
  }
}

function normalizeCooldownExpiry(cooldownUntil) {
  const iso = typeof cooldownUntil === "string" ? cooldownUntil.trim() : "";
  return iso || "unknown expiry";
}

export function formatDeployCooldownError({ scope, cooldownUntil, cooldownReason, cooldownReasonDetails = null }) {
  const label = scope === "token" ? "Token cooldown active" : "Pool cooldown active";
  const reasonText = normalizeCooldownReason(cooldownReason, cooldownReasonDetails);
  const expiryText = normalizeCooldownExpiry(cooldownUntil);
  return `${label} until ${expiryText}: ${reasonText}`;
}

export function getActiveBaseMintCooldownRecord(baseMint, db = loadPoolMemory()) {
  if (!baseMint) return null;

  const now = Date.now();
  let latestRecord = null;

  for (const entry of Object.values(db)) {
    if (entry?.base_mint !== baseMint || !entry?.base_mint_cooldown_until) continue;
    const expiresAt = new Date(entry.base_mint_cooldown_until).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;

    if (!latestRecord || expiresAt > latestRecord.expiresAt) {
      latestRecord = {
        cooldown_until: entry.base_mint_cooldown_until,
        cooldown_reason: entry.base_mint_cooldown_reason || null,
        cooldown_reason_details: entry.base_mint_cooldown_reason_details || null,
        expiresAt,
      };
    }
  }

  return latestRecord;
}

export function resolveDeployRangeSource({ _range_source = null, downside_pct = null, bins_below = null, bins_above = null } = {}) {
  if (typeof _range_source === "string" && _range_source.trim()) return _range_source.trim();
  if (downside_pct != null) return "explicit_percent";
  if (bins_below != null || bins_above != null) return "explicit_bins";
  return "auto";
}

export function evaluateDownsideCoverageCapGuard({
  sourceIntent,
  configuredMaxDownsideCoveragePct,
  isBidAskSingleSideSol,
  downsideCoveragePct,
  activeBinsBelow,
  minSafeBinsBelow,
  activePrice,
  getPriceOfBinByBinId,
  activeBinId,
  actualBinStep,
  maxPrice,
}) {
  const shouldEnforceCoverageCap = isBidAskSingleSideSol && configuredMaxDownsideCoveragePct != null;
  const explicitDownsideIntent = sourceIntent === "explicit_percent";
  const explicitBinsIntent = sourceIntent === "explicit_bins";
  const isAutoDerivedRange = isBidAskSingleSideSol && sourceIntent === "auto";

  if (shouldEnforceCoverageCap && explicitDownsideIntent && Number(downsideCoveragePct) > configuredMaxDownsideCoveragePct) {
    return {
      shouldEnforceCoverageCap,
      explicitDownsideIntent,
      explicitBinsIntent,
      isAutoDerivedRange,
      action: "reject",
      reason: `downside_pct ${downsideCoveragePct} exceeds maxDownsideCoveragePct ${configuredMaxDownsideCoveragePct}. Explicit downside intent over cap is rejected.`,
    };
  }

  let logPayload = null;
  let finalBinsBelow = activeBinsBelow;
  let finalCoveragePct = downsideCoveragePct;

  if (shouldEnforceCoverageCap && isAutoDerivedRange && downsideCoveragePct != null && downsideCoveragePct > configuredMaxDownsideCoveragePct) {
    const originalBinsBelow = activeBinsBelow;
    const originalCoveragePct = downsideCoveragePct;
    let clampedBinsBelow = activeBinsBelow;
    while (clampedBinsBelow > minSafeBinsBelow) {
      const candidateMinPrice = Number(getPriceOfBinByBinId(activeBinId - clampedBinsBelow, actualBinStep).toString());
      const candidateCoverage = getRealizedRangeCoveragePct({
        activePrice,
        minPrice: candidateMinPrice,
        maxPrice,
      }).downsideCoveragePct;
      if (candidateCoverage != null && candidateCoverage <= configuredMaxDownsideCoveragePct) break;
      clampedBinsBelow -= 1;
    }

    if (clampedBinsBelow < minSafeBinsBelow) {
      return {
        shouldEnforceCoverageCap,
        explicitDownsideIntent,
        explicitBinsIntent,
        isAutoDerivedRange,
        action: "reject",
        reason: `Auto-derived clamp would force bins_below below MIN_SAFE_BINS_BELOW. original_bins_below=${originalBinsBelow}, clamped_bins_below=${clampedBinsBelow}, original_coverage_pct=${originalCoveragePct}, configured_cap=${configuredMaxDownsideCoveragePct}, source_intent=${sourceIntent}`,
      };
    }

    finalBinsBelow = clampedBinsBelow;
    finalCoveragePct = getRealizedRangeCoveragePct({
      activePrice,
      minPrice: Number(getPriceOfBinByBinId(activeBinId - finalBinsBelow, actualBinStep).toString()),
      maxPrice,
    }).downsideCoveragePct;
    logPayload = {
      source_intent: sourceIntent,
      configured_cap_pct: configuredMaxDownsideCoveragePct,
      original_bins_below: originalBinsBelow,
      clamped_bins_below: finalBinsBelow,
      original_coverage_pct: originalCoveragePct,
      final_coverage_pct: finalCoveragePct,
    };
  }

  if (shouldEnforceCoverageCap && finalCoveragePct != null && finalCoveragePct > configuredMaxDownsideCoveragePct) {
    return {
      shouldEnforceCoverageCap,
      explicitDownsideIntent,
      explicitBinsIntent,
      isAutoDerivedRange,
      action: "reject",
      reason: `Final downside coverage ${finalCoveragePct} exceeds maxDownsideCoveragePct ${configuredMaxDownsideCoveragePct}.`,
      logPayload,
      finalBinsBelow,
      finalCoveragePct,
    };
  }

  return {
    shouldEnforceCoverageCap,
    explicitDownsideIntent,
    explicitBinsIntent,
    isAutoDerivedRange,
    action: logPayload ? "clamp" : "allow",
    logPayload,
    finalBinsBelow,
    finalCoveragePct,
  };
}

let deployPositionBusy = false;
let exposureStartupAdmission = {
  enabled: true,
  block_code: null,
  reason: null,
};

export function getExposureEntryAdmissionStatus() {
  return { ...exposureStartupAdmission };
}

function exposureFailure(error) {
  return {
    success: false,
    enabled: false,
    blocked: true,
    block_code: error?.code || error?.block_code || "exposure_reconciliation_required",
    reason: String(error?.message || error || "Exposure reconciliation failed"),
  };
}

async function inspectFinalizedExpectedPosition(attempt, scan) {
  const account = await getConnection().getAccountInfo(new PublicKey(attempt.position_address), "finalized");
  if (account === null) return { state: "absent" };
  const scanned = scan.positions.find((position) => position.position === attempt.position_address);
  if (!scanned) return { state: "uncertain", reason: "expected_position_not_in_wallet_scan" };
  const scannedMint = scanned.base_mint ?? scanned.baseMint;
  if (scanned.pool !== attempt.pool_address || scannedMint !== attempt.base_mint) {
    return { state: "uncertain", reason: "expected_position_identity_conflict" };
  }
  const pool = await getPool(attempt.pool_address);
  const position = await pool.getPosition(new PublicKey(attempt.position_address));
  return { state: positionHasNonzeroLiquidity(position) ? "nonzero" : "zero" };
}

function startVolumeObservation(snapshot, position, pool, mint, attemptId) {
  if (!snapshot?.thresholds?.screening?.volumeRatioShadowEnabled || snapshot.observed?.volume_shadow_status !== 'pending') return;
  if (!isVolumeShadowPending({ position, pool, mint, attemptId, capturedAt: snapshot.captured_at })) return;
  void collectVolumeShadow({ snapshot, position, pool, mint, attemptId, request: gmgnFetch,
    retry: config.volumeShadowRetry, isPending: isVolumeShadowPending, save: saveVolumeShadow, log })
    .catch(() => log('volume_shadow', `Observation unavailable for ${position}`));
}

export async function reconcileExposureAdmission({
  walletAddress = null,
  positionScan = null,
  leaseHeld = false,
  startup = false,
  updateAdmission = false,
  ledgerPath,
  scanPositions = () => getMyPositions({ force: true, silent: true }),
  getSignatureStatuses = (signatures) => getConnection().getSignatureStatuses(signatures, { searchTransactionHistory: true }),
  getBlockHeight = () => getConnection().getBlockHeight("finalized"),
  getTransaction = signature => getConnection().getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }),
  inspectExpectedPosition = inspectFinalizedExpectedPosition,
  projectTrackedPosition = projectReconciledTrackedPosition,
  completedAt = new Date().toISOString(),
} = {}) {
  let lease;
  try {
    const wallet = walletAddress || getWalletAddress();
    if (!leaseHeld) lease = acquireWalletDeploymentLease(wallet, ledgerPath ? { ledgerPath } : {});
    loadExposureLedger({ ...(ledgerPath ? { ledgerPath } : {}), create: true });
    const scan = positionScan || await scanPositions();
    if (!isDefinitivePositionScan(scan) || scan.source !== "rpc" || scan.wallet !== wallet) {
      throw Object.assign(new Error("Definitive active-wallet scan unavailable for exposure reconciliation."), {
        block_code: "exposure_reconciliation_required",
      });
    }

    const confirmedMints = [];
    for (const position of scan.positions) {
      const mint = position.base_mint ?? position.baseMint;
      if (typeof mint !== "string" || !mint.trim() || typeof position.pool !== "string" || !position.pool.trim()) {
        throw Object.assign(new Error("Definitive active-wallet scan has incomplete position identity."), {
          block_code: "exposure_reconciliation_required",
        });
      }
      if (!confirmedMints.includes(mint)) confirmedMints.push(mint);
    }
    const migration = getMigrationStatus(wallet, ledgerPath ? { ledgerPath } : {});
    if (migration.migration_status !== "complete") {
      completeExposureMigration({
        wallet,
        scanId: scan.scan_id,
        sourceObservedAt: scan.source_observed_at,
        confirmedMints,
        completedAt,
        ...(ledgerPath ? { ledgerPath } : {}),
      });
    }

    const reconcilable = listReconcilableExposureAttempts({ wallet, ...(ledgerPath ? { ledgerPath } : {}) });
    const blocking = {
      ...reconcilable,
      attempts: reconcilable.attempts.filter(attempt => (
        attempt.status !== "failed_confirmed_absent"
        || scan.positions.some(position => (
          position.position === attempt.position_address
          && position.pool === attempt.pool_address
          && (position.base_mint ?? position.baseMint) === attempt.base_mint
        ))
      )),
    };
    const outcomes = [];
    for (const attempt of blocking.attempts) {
      if (attempt.status === "failed_confirmed_absent") {
        transitionExposureAttempt({
          wallet, baseMint: attempt.base_mint, attemptId: attempt.attempt_id,
          status: "confirmation_pending", at: completedAt,
          ...(ledgerPath ? { ledgerPath } : {}),
        });
      }
      let positionEvidence = { state: "uncertain", reason: "expected_position_missing" };
      if (attempt.position_address) {
        try { positionEvidence = await inspectExpectedPosition(attempt, scan); } catch (error) {
          positionEvidence = { state: "uncertain", reason: String(error.message).slice(0, 160) };
        }
      }
      const signatures = attempt.signed_transactions.map((tx) => tx.signature);
      let statuses = [];
      let blockHeight = null;
      if (signatures.length > 0) {
        try {
          const response = await getSignatureStatuses(signatures);
          if (!Array.isArray(response?.value) || response.value.length !== signatures.length) throw new Error("Invalid signature status response");
          statuses = response.value;
          if (statuses.some((status) => status === null)) {
            blockHeight = await getBlockHeight();
            for (const [index, tx] of attempt.signed_transactions.entries()) {
              if (statuses[index] !== null || !(blockHeight > tx.last_valid_block_height)) continue;
              const landed = await withDeployRpcTimeout(() => getTransaction(tx.signature));
              if (landed === null) continue;
              if (landed?.transaction?.signatures?.[0] !== tx.signature || landed.meta?.err === undefined) throw Error('Invalid finalized transaction evidence');
              statuses[index] = { confirmationStatus: 'finalized', err: landed.meta.err };
            }
            // Absence from a scan taken before expiry cannot release capital.
            if (positionEvidence.state === 'absent' && statuses.includes(null)) positionEvidence = await inspectExpectedPosition(attempt, scan);
          }
        } catch (error) {
          outcomes.push({ attempt_id: attempt.attempt_id, outcome: "uncertain", reason: String(error.message).slice(0, 160) });
          continue;
        }
      }
      const finalizedSignatures = signatures.filter((signature, index) => (
        statuses[index]?.confirmationStatus === "finalized" && statuses[index]?.err === null
      ));
      const allDefinitivelyFailed = signatures.length > 0 && attempt.signed_transactions.every((tx, index) => (
        (statuses[index]?.confirmationStatus === "finalized" && statuses[index]?.err != null)
        || (statuses[index] === null && Number.isSafeInteger(blockHeight) && blockHeight > tx.last_valid_block_height)
      ));
      const transitionInput = {
        wallet,
        baseMint: attempt.base_mint,
        attemptId: attempt.attempt_id,
        at: completedAt,
        ...(ledgerPath ? { ledgerPath } : {}),
      };
      if (positionEvidence.state === "nonzero" && finalizedSignatures.length > 0) {
        const signed = attempt.signed_transactions.find(tx => tx.role !== 'create_position' && finalizedSignatures.includes(tx.signature));
        const filterSnapshot = signed?.filter_snapshot ?? null;
        const actual = scan.positions.find(p => p.position === attempt.position_address);
        const projectionValues = {
          filter_snapshot: filterSnapshot,
          pool_name: filterSnapshot?.candidate_name ?? actual?.pair,
          bin_range: { min: actual?.lower_bin, max: actual?.upper_bin },
          token_age_hours_at_deploy: attempt.token_age_hours,
          owner_wallet: wallet,
          pool: attempt.pool_address,
          deployed_at: attempt.finalized_at || attempt.submitted_at || attempt.reserved_at,
          amount_sol: attempt.adjusted_amount_sol,
          base_mint: attempt.base_mint,
          exposure_attempt_id: attempt.attempt_id,
          entry_provenance: attempt.entry_provenance,
        };
        const initialProjection = projectTrackedPosition(attempt.position_address, projectionValues);
        if (initialProjection?.success !== true) {
          throw Object.assign(new Error(`Confirmed exposure state projection failed: ${initialProjection?.reason || "unknown"}`), {
            block_code: "confirmed_exposure_projection_failed",
            projection: initialProjection,
          });
        }
        const result = confirmBaseMintExposure({
          wallet,
          baseMint: attempt.base_mint,
          attemptId: attempt.attempt_id,
          positionAddress: attempt.position_address,
          finalizedSignatures,
          liquidityEvidence: {
            wallet, poolAddress: attempt.pool_address, baseMint: attempt.base_mint,
            positionAddress: attempt.position_address, observedAt: positionEvidence.observed_at || scan.observed_at || completedAt,
          },
          finalizedAt: completedAt,
          partial: signed?.role !== 'create_and_add_liquidity' && finalizedSignatures.length < signatures.length,
          ...(ledgerPath ? { ledgerPath } : {}),
        });
        const projection = projectTrackedPosition(attempt.position_address, {
          ...projectionValues,
          exposure_ledger_revision: result.revision,
        });
        if (projection?.success !== true) {
          throw Object.assign(new Error(`Confirmed exposure state projection failed: ${projection?.reason || "unknown"}`), {
            block_code: "confirmed_exposure_projection_failed",
            projection,
          });
        }
        startVolumeObservation(filterSnapshot, attempt.position_address, attempt.pool_address, attempt.base_mint, attempt.attempt_id);
        outcomes.push({ attempt_id: attempt.attempt_id, outcome: result.idempotent ? "already_confirmed" : "confirmed", revision: result.revision });
      } else if (positionEvidence.state === "zero" && signatures.length > 0) {
        const result = transitionExposureAttempt({ ...transitionInput, status: "partial_empty_position" });
        outcomes.push({ attempt_id: attempt.attempt_id, outcome: "partial_empty_position", revision: result.revision });
      } else if (positionEvidence.state === "absent" && attempt.status === "reserved") {
        const result = transitionExposureAttempt({ ...transitionInput, status: "failed_pre_submit" });
        outcomes.push({ attempt_id: attempt.attempt_id, outcome: "released_pre_submit", revision: result.revision });
      } else if (positionEvidence.state === "absent" && attempt.status !== "partial_empty_position" && allDefinitivelyFailed) {
        const result = transitionExposureAttempt({ ...transitionInput, status: "failed_confirmed_absent" });
        outcomes.push({ attempt_id: attempt.attempt_id, outcome: "released_confirmed_absent", revision: result.revision });
      } else {
        outcomes.push({ attempt_id: attempt.attempt_id, outcome: "uncertain", reason: positionEvidence.reason || "finalized_evidence_incomplete" });
      }
    }
    const telemetry = [];
    for (const outcome of outcomes.filter(item => item.outcome !== "uncertain")) {
      const attempt = blocking.attempts.find(item => item.attempt_id === outcome.attempt_id);
      const fields = buildBaseMintExposureTelemetry("BASE_MINT_EXPOSURE_RECONCILED", {
        event: "BASE_MINT_EXPOSURE_RECONCILED",
        policy_id: attempt?.policy_id,
        attempt_id: outcome.attempt_id,
        caller: startup ? "startup" : "deploy_admission",
        active_wallet: wallet,
        pool_address: attempt?.pool_address,
        base_mint: attempt?.base_mint,
        exposure_classification: attempt?.exposure_classification,
        confirmed_exposure_count_before: attempt?.confirmed_exposure_count_before,
        token_created_at: attempt?.token_created_at,
        token_age_hours: attempt?.token_age_hours,
        age_source: attempt?.age_source,
        age_observed_at: attempt?.age_observed_at,
        authorized_at: attempt?.authorized_at,
        age_tier: attempt?.age_tier,
        multiplier: attempt?.multiplier,
        canonical_sizing_status: attempt?.canonical_sizing_status,
        canonical_amount_sol: attempt?.canonical_amount_sol,
        raw_adjusted_amount_sol: attempt?.raw_adjusted_amount_sol,
        desired_adjusted_amount_sol: attempt?.desired_adjusted_amount_sol,
        adjusted_amount_sol: attempt?.adjusted_amount_sol,
        minimum_deploy_sol: attempt?.minimum_deploy_sol,
        minimum_clamped: attempt?.minimum_clamped,
        explicit_override: attempt?.explicit_override,
        ledger_status: outcome.outcome,
        exposure_ledger_revision: outcome.revision,
        transaction_signatures: attempt?.signed_transactions?.map(transaction => transaction.signature),
      });
      telemetry.push(fields);
      log("deploy_policy", JSON.stringify(fields));
    }
    const result = { success: true, enabled: true, wallet, scan_id: scan.scan_id, outcomes, telemetry };
    if (startup || updateAdmission) exposureStartupAdmission = { enabled: true, block_code: null, reason: null };
    return result;
  } catch (error) {
    const result = exposureFailure(error);
    if (startup || updateAdmission) exposureStartupAdmission = { enabled: false, block_code: result.block_code, reason: result.reason };
    return result;
  } finally {
    lease?.release();
  }
}

function getDeployBlackoutBlock(caller) {
  const decision = evaluateScreeningBlackout();
  const block = toScreeningBlackoutBlock(decision);
  if (block) {
    try {
      log("screening_blackout", `SCREENING_BLACKOUT_DEPLOY_BLOCKED ${JSON.stringify({
        event: "SCREENING_BLACKOUT_DEPLOY_BLOCKED",
        caller,
        policy_id: decision.policy_id,
        block_code: block.block_code,
        timezone: decision.timezone,
        evaluated_at: decision.evaluated_at,
        local_day: decision.local_day,
        local_time: decision.local_time,
        window_start_local: decision.window_start_local,
        window_end_local: decision.window_end_local,
        resumes_at: decision.resumes_at,
      })}`);
    } catch { /* telemetry must not affect the block */ }
  }
  return block;
}

function assertDeployOutsideBlackout() {
  const block = getDeployBlackoutBlock("deploy_submit");
  if (!block) return;
  const error = new Error(block.reason);
  error.block_code = block.block_code;
  error.blocked = true;
  throw error;
}

export async function deployPosition(args, context = {}) {
  reloadManagementConfig();
  if (!exposureStartupAdmission.enabled) {
    return { success: false, blocked: true, block_code: exposureStartupAdmission.block_code, error: exposureStartupAdmission.reason };
  }
  if (deployPositionBusy) {
    return { success: false, blocked: true, block_code: "entry_lock_busy", error: "Another deploy attempt is already active." };
  }
  deployPositionBusy = true;
  try {
    const blackoutBlock = getDeployBlackoutBlock("deployPosition");
    if (blackoutBlock) return blackoutBlock;
    const walletAddress = getWalletAddress();
    let lease;
    try {
      lease = acquireWalletDeploymentLease(walletAddress);
    } catch (error) {
      return { success: false, blocked: true, block_code: error.code || "wallet_deployment_lease_unavailable", error: error.message };
    }
    try {
      const amountYLamports = args?.amount_y == null ? null : amountToLamports(args.amount_y);
      const amountSolLamports = args?.amount_sol == null ? null : amountToLamports(args.amount_sol);
      if (args?.amount_y != null && args?.amount_sol != null && (
        amountYLamports === null || amountSolLamports === null || amountYLamports !== amountSolLamports
      )) {
        return {
          success: false,
          blocked: true,
          block_code: "deploy_amount_alias_conflict",
          error: "amount_y and amount_sol must represent the same exact lamport amount.",
        };
      }
      const explicitCapability = inspectOperatorAmountCapability(context.operatorAmountCapability);
      const trustedArgs = { ...args };
      if (explicitCapability && explicitCapability.lamports === (amountYLamports ?? amountSolLamports)) {
        trustedArgs.amount_y = explicitCapability.lamports / 1_000_000_000;
        delete trustedArgs.amount_sol;
      } else {
        delete trustedArgs.amount_y;
        delete trustedArgs.amount_sol;
      }
      let entryProvenance = null;
      try {
        entryProvenance = normalizeEntryProvenance(context.entryProvenance);
      } catch (error) {
        return { success: false, blocked: true, block_code: "invalid_entry_provenance", error: error.message };
      }
      return await deployPositionUnlocked(trustedArgs, { ...context, entryProvenance });
    } catch (error) {
      const deferred = gmgnDeferredStatus(error);
      if (deferred) return { ...deferred, error: formatGmgnScreeningStatus(error) };
      throw error;
    } finally {
      lease.release();
    }
  } finally {
    deployPositionBusy = false;
  }
}

export function tokenAgeEvidenceFromPoolDetail(poolDetail, expectedBaseMint, observedAt = new Date().toISOString()) {
  return normalizeMeteoraTokenAgeEvidence(poolDetail, {
    expectedBaseMint,
    requestedAt: observedAt,
    receivedAt: observedAt,
  });
}

async function resolveFreshTokenAgeEvidence({ poolAddress, baseMint, meteoraEvidence = null, meteoraTokenMint = null,
  poolEntry = null, checkEntry = true, volumeCache }) {
  let freshMeteoraEvidence = meteoraEvidence;
  let freshMeteoraMint = meteoraTokenMint;
  const guards = checkEntry && poolGuardsEnabled(config.screening);
  if ((!freshMeteoraEvidence && !freshMeteoraMint) || (guards && !poolEntry)) {
    const requestedAt = new Date().toISOString();
    const timeframe = guards ? "30m" : config.screening.timeframe || "5m";
    const detail = await getPoolDetail({ pool_address: poolAddress, timeframe }).catch(() => null);
    const receivedAt = new Date().toISOString();
    freshMeteoraMint = typeof detail?.token_x?.address === "string" ? detail.token_x.address.trim() : null;
    freshMeteoraEvidence = normalizeMeteoraTokenAgeEvidence(detail, { expectedBaseMint: baseMint, requestedAt, receivedAt });
    if (guards) poolEntry = { pool: detail?.pool_address ?? detail?.address ?? detail?.pool, mint: freshMeteoraMint,
      observedAt:receivedAt, organic_score:detail?.token_x?.organic_score, ...poolEntryMetrics(detail) };
  }
  const gmgn = await fetchFreshGmgnTokenAgeEvidence(baseMint, {
    consumer: "deploy_age", deadlineAt: Date.now() + 5_000, minRequestedAt: Date.now(),
  }).catch(error => {
    // Meteora remains an age-source fallback, never a bypass for required GMGN risk.
    if (String(config.screening.source).toLowerCase() === "gmgn") {
      if (isGmgnDeferred(error)) throw error;
      throw Object.assign(new Error("Required GMGN evidence unavailable"), { code: "deferred_unavailable" });
    }
    return null;
  });
  if (String(config.screening.source).toLowerCase() === "gmgn" && !gmgn?.evidence && !gmgn?.identityMismatch) {
    throw Object.assign(new Error("Required GMGN evidence unavailable"), { code: "deferred_unavailable" });
  }
  let resolved = reconcileTokenAgeEvidence({
    meteoraEvidence: freshMeteoraEvidence,
    gmgnEvidence: gmgn?.evidence ?? null,
    meteoraIdentityMismatch: freshMeteoraMint != null && freshMeteoraMint !== baseMint,
    gmgnIdentityMismatch: gmgn?.identityMismatch === true,
  });
  if (resolved.status === 'blocked') return resolved;
  if (checkEntry) {
    const started = Date.now();
    const risk = config.screening.okxFilterEnabled === false ? null
      : await getRiskFlags(baseMint, undefined, { signal: AbortSignal.timeout(5000), fresh: true }).catch(() => null);
    const ratio = gmgn?.responseMint === baseMint ? gmgn.priceVsAthPct ?? null : null;
    const rejected = tokenEntryBlock(config.screening, config.gmgn, ratio, risk);
    if (rejected) return rejected;
    const checkedAt = ratio != null ? Math.min(started, Date.parse(gmgn.receivedAt)) : started;
    if (!Number.isFinite(checkedAt) || (ratio != null && Date.parse(gmgn.receivedAt) > Date.now()) || Date.now() - checkedAt > 60_000) {
      return {status:'blocked',block_code:'entry_risk_stale',reason:'Stale ATH or risk check'};
    }
    resolved = { ...resolved, entryRisk: { risk, ratio, checkedAt },
      marketCapEvidence:gmgn?.responseMint===baseMint ? {responseMint:baseMint,marketCap:gmgn.marketCap,
        receivedAt:gmgn.receivedAt,botDegenPct:gmgn.botDegenPct} : null };
  }
  if (!guards) return resolved;
  if (poolEntry.pool !== poolAddress || poolEntry.mint !== baseMint || !feeWithinBounds(poolEntry.fee_active_tvl_ratio, config.screening)) {
    return { status: "blocked", block_code: "pool_entry_preflight_invalid", reason: "Fresh pool identity or fee/active-TVL bounds failed." };
  }
  const block = poolEntryBlock({ ...poolEntry, token_age_hours: resolved.evidence.token_age_hours }, config.screening);
  if (block) return { status: 'blocked', ...block };
  if (guardsActive(config.screening)) {
    const poolTime=Date.parse(poolEntry.observedAt), gmgnTime=Date.parse(gmgn?.receivedAt);
    const checkedAt = gmgn ? Math.min(poolTime,gmgnTime) : poolTime;
    if (!Number.isFinite(checkedAt) || poolTime>Date.now() || gmgnTime>Date.now() || Date.now()-checkedAt>60_000) {
      return {status:'blocked',block_code:'entry_guard_stale',reason:'Fresh pool and token observations required'};
    }
    const decision = await checkGuards({...poolEntry,token_age_hours:resolved.evidence.token_age_hours,
      gmgn_token_info_bundler_pct:gmgn?.responseMint===baseMint ? gmgn.bundlerPct : null},config.screening,
      {stage:'deploy',log,gmgnRequest:gmgnFetch,expectedEpoch:gmgn?.cooldownEpoch});
    if (decision.block) return {status:'blocked',...decision.block};
    if (Date.now()-checkedAt > 60_000) return {status:'blocked',block_code:'entry_guard_stale',reason:'Guard input expired during price verification; defer'};
    resolved = {...resolved, guardEvidence:decision.observed, guardCheckedAt:checkedAt};
  }
  if (!config.screening.volumeRatioLiveEnabled) return resolved;
  const unavailable = {status:'blocked', block_code:'volume_ratio_unavailable', reason:'Fresh volume evidence unavailable; defer'};
  if (config.screening.source !== 'gmgn' || gmgn?.responseMint !== baseMint || poolEntry.timeframe !== '30m') return unavailable;
  const timestamps = [Date.parse(poolEntry.observedAt), Date.parse(gmgn.receivedAt)];
  const oldest = Math.min(...timestamps);
  if (!(Math.max(...timestamps) <= Date.now() && Date.now() - oldest <= 60_000)) return unavailable;
  try {
    const checked = await checkVolumeEntry({
      candidate:{base:{mint:baseMint}, timeframe:'30m', volume_window:poolEntry.volume_window,
        pool_volume_observed_at:poolEntry.observedAt, mcap:gmgn.marketCap, token_volume_5m_usd:gmgn.volume5m,
        token_volume_rank_at:gmgn.receivedAt, token_volume_5m_source:'gmgn_info'},
      policy:config.screening.volumeRatioPolicy, request:gmgnFetch, cache:volumeCache,
      context:{consumer:'volume_live',expectedEpoch:gmgn.cooldownEpoch},
    });
    if (checked.block) return {status:'blocked', ...checked.block};
    if (Date.now() - oldest > 60_000) return unavailable;
    return {...resolved, liveVolume:checked.observed, volumeCheckedAt:oldest};
  } catch (error) {
    if (isGmgnDeferred(error)) throw error;
    return unavailable;
  }
}

export function classifyPreSignPolicyTransition(previousPolicy, nextPolicy, { amountBearing = true, liquiditySubmissionStarted = false } = {}) {
  if (nextPolicy?.status === "blocked") return Object.freeze({ action: "block", block_code: nextPolicy.block_code });
  const amountChanged = previousPolicy?.adjusted_amount_lamports !== nextPolicy?.adjusted_amount_lamports;
  const policyChanged = amountChanged || previousPolicy?.age_tier !== nextPolicy?.age_tier ||
    previousPolicy?.exposure_classification !== nextPolicy?.exposure_classification;
  if (policyChanged && liquiditySubmissionStarted) return Object.freeze({ action: "block", block_code: "age_policy_changed_during_submission" });
  if (amountChanged && amountBearing) return Object.freeze({ action: "rebuild", block_code: null });
  return Object.freeze({ action: policyChanged ? "refresh" : "continue", block_code: null });
}

export function applyLiveDeployReservations(walletBalance, positionScan, reservations) {
  const reservedSol = Number(reservations?.reserved_lamports || 0) / 1e9;
  const reservedSlots = Number(reservations?.reserved_position_slots || 0);
  return {
    walletBalance: { ...walletBalance, sol: Number(walletBalance?.sol) - reservedSol,
      ...(walletBalance?.sol_lamports != null && {sol_lamports:walletBalance.sol_lamports - (reservations?.reserved_lamports ?? 0)}) },
    positionScan: {
      ...positionScan,
      positions: [
        ...(positionScan?.positions || []),
        ...Array.from({ length: reservedSlots }, (_, index) => ({
          position: `reserved:${index}`,
          pool: `reserved:${index}`,
          base_mint: `reserved:${index}`,
          _live_deploy_reservation: true,
          total_value_true_usd: 0,
          unclaimed_fees_true_usd: 0,
          valuation_complete: true,
        })),
      ],
      total_positions: Number(positionScan?.total_positions || 0) + reservedSlots,
    },
  };
}

export function authorizePreSignSolBalance({ walletSol, walletLamports, requiredSol, gasReserveSol, reservations, attemptId }) {
  const reservedByOthers = (reservations?.attempts || [])
    .filter(attempt => attempt.reserves_capital && attempt.attempt_id !== attemptId)
    .reduce((sum, attempt) => sum + attempt.submitted_lamports, 0);
  if (!Number.isSafeInteger(reservedByOthers) || reservedByOthers < 0) return false;
  if (walletLamports != null) {
    return Number.isSafeInteger(walletLamports) && Number.isFinite(walletSol) && Math.abs(walletLamports-walletSol*1e9)<=501 &&
      Number.isFinite(requiredSol) && requiredSol>=0 &&
      Number.isFinite(gasReserveSol) && gasReserveSol>=0 && walletLamports-reservedByOthers >=
        Math.round(requiredSol*1e9) + Math.ceil(gasReserveSol*1e9);
  }
  const availableSol = Number(walletSol) - reservedByOthers / 1e9;
  return Number.isFinite(availableSol) && Number.isFinite(requiredSol) && Number.isFinite(gasReserveSol) &&
    requiredSol >= 0 && gasReserveSol >= 0 && availableSol >= requiredSol + gasReserveSol;
}

export function selectDeployFailureStatus({ finalizedFailure, submissionStarted, emptyPositionFinalized }) {
  if (!submissionStarted) return "failed_pre_submit";
  if (emptyPositionFinalized) return "partial_empty_position";
  return finalizedFailure ? "failed_confirmed_absent" : "ambiguous";
}

function transactionRecentBlockhash(transaction) {
  return transaction instanceof VersionedTransaction
    ? transaction.message.recentBlockhash
    : transaction.recentBlockhash;
}

function signDeployTransaction(transaction, signers, blockhash) {
  if (transaction instanceof VersionedTransaction) {
    transaction.message.recentBlockhash = blockhash;
    transaction.sign(signers);
    return Buffer.from(transaction.serialize());
  }
  transaction.recentBlockhash = blockhash;
  transaction.feePayer ||= signers[0].publicKey;
  transaction.sign(...signers);
  return transaction.serialize();
}

function signedTransactionSignature(transaction) {
  const signature = transaction instanceof VersionedTransaction ? transaction.signatures?.[0] : transaction.signature;
  if (!signature) throw new Error("Signed deploy transaction has no deterministic signature");
  return bs58.encode(signature);
}

export function positionHasNonzeroLiquidity(positionData) {
  const processed = positionData?.positionData ?? positionData;
  if (!processed) return false;
  if (Array.isArray(processed.positionBinData) && processed.positionBinData.some((bin) => new BN(bin?.positionLiquidity || 0).gt(new BN(0)))) return true;
  return new BN(processed.totalXAmount || 0).gt(new BN(0)) || new BN(processed.totalYAmount || 0).gt(new BN(0));
}

export function classifyPositionLiquidity(positionData) {
  const processed = positionData?.positionData ?? positionData;
  if (!processed || (!Array.isArray(processed.positionBinData)
      && processed.totalXAmount == null && processed.totalYAmount == null)) return "uncertain";
  return positionHasNonzeroLiquidity(processed) ? "nonzero" : "zero";
}

async function deployPositionUnlocked({
  pool_address,
  amount_sol, // legacy: will be used as amount_y if amount_y is not provided
  amount_x,
  amount_y,
  strategy,
  bins_below,
  bins_above,
  downside_pct,
  upside_pct,
  _range_source,
  // optional pool metadata for learning (passed by agent when available)
  pool_name,
  bin_step,
  base_fee,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  _sizing = null,
}, context = {}) {
  const initialBlackoutBlock = getDeployBlackoutBlock("deployPositionUnlocked");
  if (initialBlackoutBlock) return initialBlackoutBlock;

  pool_address = normalizeMint(pool_address);
  const activeStrategy = strategy || config.strategy.strategy;
  const configuredMaxDownsideCoveragePct = normalizeCoverageCap(config.strategy.maxDownsideCoveragePct);
  let activeBinsBelow = bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow;
  let activeBinsAbove = bins_above ?? 0;
  const parsedVolatility = volatility == null ? null : Number(volatility);
  const normalizedVolatility = parsedVolatility != null && Number.isFinite(parsedVolatility) ? parsedVolatility : null;

  if (volatility != null && (normalizedVolatility == null || normalizedVolatility <= 0)) {
    throw new Error(`Invalid volatility ${volatility} — refusing deploy because the volatility feed is unusable.`);
  }

  if (isPoolOnCooldown(pool_address)) {
    const poolMemory = getPoolMemory({ pool_address });
    log("deploy", `Pool ${pool_address.slice(0, 8)} is on cooldown — skipping`);
    return {
      success: false,
      error: formatDeployCooldownError({
        scope: "pool",
        cooldownUntil: poolMemory?.cooldown_until,
        cooldownReason: poolMemory?.cooldown_reason,
        cooldownReasonDetails: poolMemory?.cooldown_reason_details,
      }),
    };
  }

  const { StrategyType, getBinIdFromPrice, getPriceOfBinByBinId } = await getDLMM();
  poolCache.delete(pool_address.toString()); // invalidate stale cache before deploy
  const pool = await getPool(pool_address);
  const baseMint = pool.lbPair.tokenXMint.toString();
  if ((guardsActive(config.screening) || config.screening.fixedSlotAllocation?.enabled ||
      config.screening.youngLowMarketCapGuard?.mode==='live' || config.screening.youngRepeatExposureCap?.mode==='live') &&
      pool.lbPair.tokenYMint.toString() !== SOL_MINT) {
    return {success:false,blocked:true,block_code:'pool_quote_mismatch',error:'Expected wrapped SOL as the pool quote.'};
  }
  const entryProvenance = normalizeEntryProvenance(context.entryProvenance);
  if (entryProvenance && (
    entryProvenance.opportunity_candidate_pool !== pool_address
    || entryProvenance.opportunity_candidate_base_mint !== baseMint
  )) {
    return {
      success: false,
      blocked: true,
      block_code: entryProvenance.opportunity_candidate_pool !== pool_address
        ? "pool_identity_mismatch"
        : "base_mint_identity_mismatch",
      error: "Trusted opportunity provenance does not match normalized SDK pool identity.",
    };
  }
  if (isBaseMintOnCooldown(baseMint)) {
    const tokenCooldown = getActiveBaseMintCooldownRecord(baseMint);
    log("deploy", `Base mint ${baseMint.slice(0, 8)} is on cooldown — skipping deploy for pool ${pool_address.slice(0, 8)}`);
    return {
      success: false,
      error: formatDeployCooldownError({
        scope: "token",
        cooldownUntil: tokenCooldown?.cooldown_until,
        cooldownReason: tokenCooldown?.cooldown_reason,
        cooldownReasonDetails: tokenCooldown?.cooldown_reason_details,
      }),
    };
  }
  let activeBin = await pool.getActiveBin();
  const actualBinStep = pool.lbPair.binStep;
  if (bin_step != null && Number(bin_step) !== Number(actualBinStep)) {
    throw new Error(`Pool bin_step changed from preflight ${bin_step} to SDK ${actualBinStep}. Refusing deploy.`);
  }
  let activePrice = Number(getPriceOfBinByBinId(activeBin.binId, actualBinStep).toString());

  const downsideRaw = downside_pct == null ? null : Number(downside_pct);
  const upsideRaw = upside_pct == null ? null : Number(upside_pct);

  if (
    (downside_pct != null && !Number.isFinite(downsideRaw)) ||
    (upside_pct != null && !Number.isFinite(upsideRaw))
  ) {
    throw new Error("downside_pct and upside_pct must be valid numbers.");
  }

  const downsidePct = Math.max(0, downsideRaw ?? 0);
  const upsidePct = Math.max(0, upsideRaw ?? 0);
  const usePctRange = downsidePct > 0 || upsidePct > 0;

  if (usePctRange) {
    if (downsidePct >= 100) {
      throw new Error("downside_pct must be less than 100.");
    }

    const lowerTargetPrice = activePrice * (1 - downsidePct / 100);
    const upperTargetPrice = activePrice * (1 + upsidePct / 100);
    const lowerBinId = getBinIdFromPrice(lowerTargetPrice, actualBinStep, true);
    const upperBinId = getBinIdFromPrice(upperTargetPrice, actualBinStep, false);

    activeBinsBelow = Math.max(0, activeBin.binId - lowerBinId);
    activeBinsAbove = Math.max(0, upperBinId - activeBin.binId);
  }

  // Lower DLMM is the deploy authority; executor checks are advisory only.
  let walletSnapshot = await getWalletBalances().catch(() => null);
  const positionScan = await getMyPositions({ force: true, silent: true });
  if (!isDefinitivePositionScan(positionScan) || positionScan.wallet !== walletSnapshot?.wallet || positionScan.wallet !== getWalletAddress()) {
    return { success: false, blocked: true, block_code: "position_scan_incomplete", error: "Definitive active-wallet scan unavailable." };
  }
  for (const position of positionScan.positions) {
    const mint = position.base_mint ?? position.baseMint;
    if (typeof mint !== "string" || !mint.trim()) {
      return { success: false, blocked: true, block_code: "position_identity_invalid", error: "Definitive scan lacks a base mint identity." };
    }
  }
  const walletAddress = walletSnapshot.wallet;
  const admission = await reconcileExposureAdmission({ walletAddress, positionScan, leaseHeld: true });
  if (!admission.success) return { success: false, blocked: true, block_code: admission.block_code, error: admission.reason };
  const reservations = getLiveReservationSummary({ wallet: walletAddress });
  const available = applyLiveDeployReservations(walletSnapshot, positionScan, reservations);
  walletSnapshot = available.walletBalance;
  const sizingConfig = sizingConfigFrom(config);
  const sizing = resolveDeploySizing(walletSnapshot, available.positionScan, sizingConfig);
  let portfolioPositions = positionScan.positions;
  const explicitAmount = amount_y != null || amount_sol != null;
  const universalBlock = new Set([
    "position_scan_incomplete",
    "position_scan_wallet_mismatch",
    "position_identity_invalid",
    "wallet_balance_invalid",
    "max_positions_reached",
    "sizing_config_invalid",
  ]);
  if (sizing.status === "blocked" && (!explicitAmount || universalBlock.has(sizing.block_code))) {
    log("deploy_sizing", JSON.stringify({
      event: "deploy_sizing",
      ...sizing,
      wallet: walletSnapshot?.wallet ? `${walletSnapshot.wallet.slice(0, 6)}...${walletSnapshot.wallet.slice(-6)}` : null,
    }));
    return { success: false, blocked: true, block_code: sizing.block_code, sizing };
  }
  const entryRevision = JSON.stringify([config.screening, config.gmgn?.athFilterPct]);
  const firstExposureSizing = config.screening.firstExposureSizing;
  const volumeCache = new Map();
  const ageResolution = await resolveFreshTokenAgeEvidence({
    volumeCache,
    poolAddress: pool_address,
    baseMint,
    poolEntry: context.poolEntryPreflight,
    meteoraEvidence: context.tokenAgeEvidence ?? null,
    meteoraTokenMint: context.poolDetailPreflight?.token_x?.address ?? null,
  });
  if (ageResolution.status === "blocked") {
    return { success: false, blocked: true, block_code: ageResolution.block_code, base_mint: baseMint,
      age_evidence_resolution: ageResolution.resolution, reason: ageResolution.reason };
  }
  const tokenAgeEvidence = ageResolution.evidence;
  const exposure = classifyBaseMintExposure({ wallet: walletAddress, baseMint, create:false });
  if (exposure.migration_status !== 'complete') {
    return {success:false,blocked:true,block_code:'exposure_reconciliation_required',reason:'Confirmed exposure history unavailable'};
  }
  const authorizedAt = new Date().toISOString();
  const sizingDecisionId = crypto.createHash("sha256")
    .update(`${walletAddress}:${baseMint}:${pool_address}:${authorizedAt}`)
    .digest("hex");
  const entrySnapshot = cloneFilterSnapshot(peekStagedFilterSnapshot(pool_address));
  let liveCheck = ageResolution;
  const riskOptions = { firstExposureSizing,
    youngLowMarketCapGuard:config.screening.youngLowMarketCapGuard,
    youngRepeatExposureCap:config.screening.youngRepeatExposureCap,
    youngRiskConfig: config.youngTokenRiskSizing, youngRiskObserved: entrySnapshot?.pool === pool_address && entrySnapshot?.base_mint === baseMint ? entrySnapshot.observed : {} };
  const auditYoungEntry = (checked,stage) => {
    const record = (guard,observed,unavailable) => {
      if (!observed) return;
      const decision = checked.block_code===guard ? guard : checked.block_code===unavailable ? 'defer' : 'pass';
      log('entry_guard',JSON.stringify({stage,pool:pool_address,mint:baseMint,guard_checked_at:checked.authorized_at,
        guard,mode:riskOptions[guard].mode,decision,...observed}));
    };
    record('youngRepeatExposureCap',checked.young_exposure_cap,'young_exposure_unavailable');
    record('youngLowMarketCapGuard',checked.young_entry,'young_entry_unavailable');
  };
  let policy = recomputeFinalBaseMintAgePolicy(sizing, {
    ...riskOptions,
    marketCapEvidence:ageResolution.marketCapEvidence,
    activeWallet: walletAddress,
    baseMint,
    confirmedExposureCount: exposure.confirmed_exposure_count,
    tokenAgeEvidence,
    authorizedAt,
    deployAmountSol: config.management.deployAmountSol,
    explicitAmountSol: explicitAmount ? Number(amount_y ?? amount_sol) : null,
    exposureLedgerRevision: exposure.revision,
    maxTokenAgeHours: config.screening.maxTokenAgeHours,
    minDeployTokenAgeHours: sizingConfig.minDeployTokenAgeHours,
    ageAwareSizingEnabled: sizingConfig.activePositionTierSizingEnabled,
  }).policy;
  auditYoungEntry(policy,'deploy');
  if (policy.young_token_risk_sizing) log('deploy_policy', JSON.stringify({sizingDecisionId, pool_address, ...policy.young_token_risk_sizing, block_code:policy.block_code}));
  if (policy.status === "blocked") {
    log("deploy_policy", JSON.stringify(buildBaseMintExposureTelemetry("BASE_MINT_EXPOSURE_BLOCKED", {
      ...policy, sizing_decision_id: sizingDecisionId, caller: "deployPosition", pool_address, confirmed_exposure_count_before: policy.confirmed_exposure_count,
    })));
    return { success: false, blocked: true, block_code: policy.block_code, base_mint: baseMint, policy, reason:policy.reason };
  }
  log("deploy_policy", JSON.stringify(buildBaseMintExposureTelemetry("BASE_MINT_AGE_SIZING_DECISION", {
    ...policy, sizing_decision_id: sizingDecisionId, caller: "deployPosition", pool_address, confirmed_exposure_count_before: policy.confirmed_exposure_count,
  })));
  amount_y = policy.adjusted_amount_sol;
  _sizing = sizing;
  log("deploy_sizing", JSON.stringify({
    event: "deploy_sizing",
    sizing_decision_id: sizingDecisionId,
    ..._sizing,
    wallet: walletSnapshot?.wallet ? `${walletSnapshot.wallet.slice(0, 6)}...${walletSnapshot.wallet.slice(-6)}` : null,
  }));
  if (positionScan.positions.some((position) => position.pool === pool_address) || reservations.attempts.some((attempt) => attempt.pool_address === pool_address)) {
    return { success: false, blocked: true, block_code: "duplicate_pool", error: "Already have an open position in this pool." };
  }
  if (positionScan.positions.some((position) => (position.base_mint ?? position.baseMint) === baseMint)) {
    return { success: false, blocked: true, block_code: "duplicate_base_mint", error: "Already have an open position for this base token." };
  }
  let finalAmountY = Number(amount_y ?? amount_sol);
  const finalAmountX = Number(amount_x ?? 0);
  if (!Number.isFinite(finalAmountY) || !Number.isFinite(finalAmountX) || finalAmountY < 0 || finalAmountX < 0) {
    throw new Error("Invalid deploy amount: amount_x and amount_y must be valid non-negative numbers.");
  }
  if (finalAmountX > 0) {
    throw new Error("Unsupported deploy amount: this agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.");
  }
  if (finalAmountY <= 0) {
    throw new Error("Invalid deploy amount: provide a positive amount_y/amount_sol.");
  }
  const minimumDeploySol = Math.max(0.1, config.management.deployAmountSol);
  if (finalAmountY < minimumDeploySol) {
    return { success: false, blocked: true, block_code: "deploy_below_minimum", error: `Deploy amount is below ${minimumDeploySol} SOL.` };
  }
  if (finalAmountY > config.risk.maxDeployAmount) {
    return { success: false, blocked: true, block_code: "deploy_above_maximum", error: `Deploy amount exceeds ${config.risk.maxDeployAmount} SOL.` };
  }
  const isSingleSidedSol = finalAmountX <= 0 && finalAmountY > 0;
  const estimatedInitialValueUsd = Number.isFinite(Number(walletSnapshot?.sol_price))
    ? Number((finalAmountY * Number(walletSnapshot.sol_price)).toFixed(6))
    : null;
  const providedInitialValueUsd = Number(initial_value_usd);
  let normalizedInitialValueUsd = Number.isFinite(providedInitialValueUsd) && providedInitialValueUsd > 0 && (
    estimatedInitialValueUsd == null || providedInitialValueUsd <= estimatedInitialValueUsd * 5
  )
    ? providedInitialValueUsd
    : estimatedInitialValueUsd;
  if (isSingleSidedSol && (Number(bins_above ?? 0) > 0 || Number(upside_pct ?? 0) > 0)) {
    throw new Error(
      "Single-side SOL deploy cannot use bins_above or upside_pct. Use amount_y with bins_below only; the upper bin is the SDK active bin.",
    );
  }
  if (isSingleSidedSol) {
    activeBinsAbove = 0;
  }
  activeBinsBelow = Number(activeBinsBelow);
  activeBinsAbove = Number(activeBinsAbove);
  if (!Number.isFinite(activeBinsBelow) || !Number.isFinite(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be valid numbers.");
  }
  if (activeBinsBelow < 0 || activeBinsAbove < 0) {
    throw new Error("Invalid bin range: bins_below and bins_above cannot be negative.");
  }
  if (!Number.isInteger(activeBinsBelow) || !Number.isInteger(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be whole-bin integers.");
  }
  const isBidAskSingleSideSol = isSingleSidedSol && activeStrategy === "bid_ask";
  const sourceIntent = resolveDeployRangeSource({ _range_source, downside_pct, bins_below, bins_above });
  const explicitDownsideIntent = sourceIntent === "explicit_percent";
  const explicitBinsIntent = sourceIntent === "explicit_bins";
  const shouldEnforceCoverageCap = isBidAskSingleSideSol && configuredMaxDownsideCoveragePct != null;
  let downsideCoverageCapLog = null;

  if (shouldEnforceCoverageCap && explicitDownsideIntent && Number(downsidePct) > configuredMaxDownsideCoveragePct) {
    throw new Error(
      `downside_pct ${downsidePct} exceeds maxDownsideCoveragePct ${configuredMaxDownsideCoveragePct}. Explicit downside intent over cap is rejected.`,
    );
  }
  const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
  const totalBins = activeBinsBelow + activeBinsAbove;
  if (totalBins < minBinsBelow) {
    throw new Error(
      `Invalid deploy range: total bins ${totalBins} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
    );
  }

  const strategyMap = {
    spot: StrategyType.Spot,
    curve: StrategyType.Curve,
    bid_ask: StrategyType.BidAsk,
  };

  const strategyType = strategyMap[activeStrategy];
  if (strategyType === undefined) {
    throw new Error(`Invalid strategy: ${activeStrategy}. Use spot, curve, or bid_ask.`);
  }

  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      base_mint: baseMint,
      policy,
      would_deploy: {
        pool_address,
        strategy: activeStrategy,
        bins_below: activeBinsBelow,
        bins_above: activeBinsAbove,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        wide_range: totalBins > 69,
      },
      message: "DRY RUN — no transaction sent",
    };
  }

  const isWideRange = totalBins > 69;
  let minBinId = activeBin.binId - activeBinsBelow;
  let maxBinId = isSingleSidedSol ? activeBin.binId : activeBin.binId + activeBinsAbove;
  let minPrice = Number(getPriceOfBinByBinId(minBinId, actualBinStep).toString());
  let maxPrice = Number(getPriceOfBinByBinId(maxBinId, actualBinStep).toString());
  let { downsideCoveragePct, upsideCoveragePct, totalWidthPct } = getRealizedRangeCoveragePct({
    activePrice,
    minPrice,
    maxPrice,
  });

  const isAutoDerivedRange = isBidAskSingleSideSol && sourceIntent === "auto";
  if (shouldEnforceCoverageCap && isAutoDerivedRange && downsideCoveragePct != null && downsideCoveragePct > configuredMaxDownsideCoveragePct) {
    const originalBinsBelow = activeBinsBelow;
    const originalCoveragePct = downsideCoveragePct;
    let clampedBinsBelow = activeBinsBelow;
    while (clampedBinsBelow > MIN_SAFE_BINS_BELOW) {
      const candidateMinPrice = Number(getPriceOfBinByBinId(activeBin.binId - clampedBinsBelow, actualBinStep).toString());
      const candidateCoverage = getRealizedRangeCoveragePct({
        activePrice,
        minPrice: candidateMinPrice,
        maxPrice,
      }).downsideCoveragePct;
      if (candidateCoverage != null && candidateCoverage <= configuredMaxDownsideCoveragePct) break;
      clampedBinsBelow -= 1;
    }

    if (clampedBinsBelow < MIN_SAFE_BINS_BELOW) {
      throw new Error(
        `Auto-derived clamp would force bins_below below MIN_SAFE_BINS_BELOW. original_bins_below=${originalBinsBelow}, clamped_bins_below=${clampedBinsBelow}, original_coverage_pct=${originalCoveragePct}, configured_cap=${configuredMaxDownsideCoveragePct}, source_intent=${sourceIntent}`,
      );
    }

    activeBinsBelow = clampedBinsBelow;
    minBinId = activeBin.binId - activeBinsBelow;
    maxBinId = isSingleSidedSol ? activeBin.binId : activeBin.binId + activeBinsAbove;
    minPrice = Number(getPriceOfBinByBinId(minBinId, actualBinStep).toString());
    maxPrice = Number(getPriceOfBinByBinId(maxBinId, actualBinStep).toString());
    ({ downsideCoveragePct, upsideCoveragePct, totalWidthPct } = getRealizedRangeCoveragePct({
      activePrice,
      minPrice,
      maxPrice,
    }));
    downsideCoverageCapLog = {
      source_intent: sourceIntent,
      configured_cap_pct: configuredMaxDownsideCoveragePct,
      original_bins_below: originalBinsBelow,
      clamped_bins_below: activeBinsBelow,
      original_coverage_pct: originalCoveragePct,
      final_coverage_pct: downsideCoveragePct,
    };
    log("deploy", `Downside cap clamp applied: ${JSON.stringify(downsideCoverageCapLog)}`);
  }

  if (shouldEnforceCoverageCap && downsideCoveragePct != null && downsideCoveragePct > configuredMaxDownsideCoveragePct) {
    throw new Error(
      `Final downside coverage ${downsideCoveragePct} exceeds maxDownsideCoveragePct ${configuredMaxDownsideCoveragePct}.`,
    );
  }

  if (minBinId > maxBinId) {
    throw new Error(`Invalid bin range: ${minBinId} -> ${maxBinId}`);
  }
  if (isSingleSidedSol && maxBinId !== activeBin.binId) {
    throw new Error(
      `Single-side SOL deploy must end at the SDK active bin. Expected ${activeBin.binId}, got ${maxBinId}.`,
    );
  }

  let shadowBook = await assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId);

  // Read base fee directly from pool — baseFactor * binStep / 1e6 gives fee in %
  // Matches SDK getBaseFee: baseFactor * binStep * 10 / FEE_PRECISION(1e9) * 100 = baseFactor * binStep / 1e6
  const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
  const actualBaseFee = base_fee ?? (baseFactor > 0 ? parseFloat((baseFactor * actualBinStep / 1e6).toFixed(4)) : null);

  let totalYLamports = new BN(policy.adjusted_amount_lamports);
  // For X, we assume it's also 9 decimals for now, or we'd need to fetch mint decimals.
  // Most Meteora pools base tokens are 6 or 9. To be safe, we should fetch.
  let totalXLamports = new BN(0);
  if (finalAmountX > 0) {
    const mintInfo = await getConnection().getParsedAccountInfo(new PublicKey(pool.lbPair.tokenXMint));
    const decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
    totalXLamports = new BN(Math.floor(finalAmountX * Math.pow(10, decimals)));
  }


  const wallet = getWallet();
  const newPosition = Keypair.generate();
  const positionAddress = newPosition.publicKey.toString();
  const attemptId = crypto.createHash("sha256")
    .update(`${walletAddress}:${baseMint}:${pool_address}:${positionAddress}`)
    .digest("hex");
  const observeEntry = (book, replacement) => {
    void startEntryShadow({pool:pool_address,mint:baseMint,position:positionAddress,attemptId,settings:config.screening,
      book,observed:entrySnapshot?.base_mint===baseMint ? entrySnapshot.observed : null,
      emit:event=>logSnapshot({...event,replacement})}).catch(()=>log('entry_shadow','Observation unavailable'));
  };
  observeEntry(shadowBook,0);
  const assertSubmitBalance = async ({
    blockCode = "insufficient_free_sol_before_submit",
    requiredAmount = finalAmountY,
  } = {}) => {
    assertDeployOutsideBlackout();
    const submitBalance = await getWalletBalances();
    assertDeployOutsideBlackout();
    const liveReservations = getLiveReservationSummary({ wallet: walletAddress });
    if (submitBalance?.error || submitBalance?.wallet !== wallet.publicKey.toString() ||
        !Number.isFinite(submitBalance?.sol) || submitBalance.sol < 0 ||
        !authorizePreSignSolBalance({
          walletSol: submitBalance.sol, walletLamports:submitBalance.sol_lamports, requiredSol: requiredAmount, gasReserveSol: sizingConfig.gasReserve,
          reservations: liveReservations, attemptId,
        })) {
      const error = new Error("Free SOL changed before transaction submission.");
      error.block_code = blockCode;
      throw error;
    }
  };

  log("deploy", `Pool: ${pool_address}`);
  log("deploy", `Strategy: ${activeStrategy}, Bins: ${minBinId} to ${maxBinId} (${totalBins} bins${isWideRange ? " — WIDE RANGE" : ""})`);
  log("deploy", `Amount: ${finalAmountX} X, ${finalAmountY} Y`);
  log("deploy", `Position: ${newPosition.publicKey.toString()}`);

  const reservation = reserveBaseMintExposure({
    wallet: walletAddress,
    baseMint,
    attemptId,
    poolAddress: pool_address,
    positionAddress,
    canonicalAmountSol: policy.canonical_amount_sol,
    rawAdjustedAmountSol: policy.raw_adjusted_amount_sol,
    desiredAdjustedAmountSol: policy.desired_adjusted_amount_sol,
    adjustedAmountSol: policy.adjusted_amount_sol,
    minimumDeploySol: policy.minimum_deploy_sol,
    minimumClamped: policy.minimum_clamped,
    submittedLamports: policy.adjusted_amount_lamports,
    explicitOverride: policy.explicit_override,
    policyId: policy.policy_id,
    tokenCreatedAt: policy.token_created_at,
    tokenAgeHours: policy.token_age_hours,
    ageSource: policy.age_source,
    ageObservedAt: policy.age_observed_at,
    authorizedAt: policy.authorized_at,
    ageTier: policy.age_tier,
    multiplier: policy.multiplier,
    canonicalSizingStatus: policy.canonical_sizing_status,
    entryProvenance,
    expectedRevision: policy.exposure_ledger_revision,
  });
  let reservationRevision = reservation.revision;
  log("deploy_policy", JSON.stringify(buildBaseMintExposureTelemetry("BASE_MINT_EXPOSURE_RESERVED", {
    ...policy, attempt_id: attemptId, caller: "deployPosition", pool_address,
    confirmed_exposure_count_before: policy.confirmed_exposure_count, ledger_status: "reserved",
    exposure_ledger_revision: reservationRevision,
  })));

  let submissionStarted = false;
  let emptyPositionFinalized = false;
  const finalizedSignatures = [];
  const calendarEvidence = () => policy.calendar_captured_at ? {
    calendar_finalized_slot:policy.calendar_finalized_slot,
    calendar_balance_lamports:policy.calendar_balance_lamports,calendar_captured_at:policy.calendar_captured_at,
    calendar_slot_sol:policy.canonical_amount_sol,calendar_slot_count:policy.allocation_divisor,
    calendar_cap_sol:sizingConfig.maxDeployAmount,calendar_gas_reserve_sol:sizingConfig.gasReserve,
    calendar_available_limit_sol:policy.available_limit_sol,calendar_final_sol:policy.adjusted_amount_sol,
  } : {};
  const signedFilter = () => {
    const filterSnapshot = entrySnapshot?.pool === pool_address && entrySnapshot.base_mint === baseMint ? entrySnapshot : null;
    if (filterSnapshot && liveCheck.guardEvidence) Object.assign(filterSnapshot.observed,liveCheck.guardEvidence);
    if (filterSnapshot && policy.young_entry) Object.assign(filterSnapshot.observed,policy.young_entry);
    if (filterSnapshot && policy.young_exposure_cap) Object.assign(filterSnapshot.observed,policy.young_exposure_cap);
    if (filterSnapshot) Object.assign(filterSnapshot.observed,calendarEvidence());
    if (filterSnapshot && liveCheck.entryRisk) {
      const { ratio, risk, checkedAt } = liveCheck.entryRisk;
      Object.assign(filterSnapshot.observed, {
        price_as_pct_of_ath: ratio ?? null, okx_risk_level: risk?.risk_level ?? null,
        okx_is_rugpull: risk?.is_rugpull ?? null, okx_is_wash_trading: risk?.is_wash ?? null,
        okx_risk_coverage: config.screening.okxFilterEnabled === false ? 'disabled' : risk?.risk_coverage ?? 'unavailable',
        entry_risk_checked_at: new Date(checkedAt).toISOString(),
      });
    }
    if (filterSnapshot && liveCheck.liveVolume) {
      filterSnapshot.observed.live_volume_checked_at = new Date(liveCheck.volumeCheckedAt).toISOString();
      for (const [name,key] of Object.entries(VOLUME_METRICS)) {
        if (filterSnapshot.thresholds.screening.volumeRatioPolicy?.[name]?.mode === 'live') {
          filterSnapshot.observed[`live_${key}`] = liveCheck.liveVolume[key];
        }
      }
    }
    return filterSnapshot;
  };
  const projectConfirmedPosition = (finalizedPosition) => {
    _positionsCacheAt = 0;
    consumeStagedFilterSnapshot(pool_address);
    const filterSnapshot = signedFilter();
    const signalSnapshot = signalSnapshotFromFilter(filterSnapshot);
    const tracked = trackPosition({
      position: positionAddress,
      owner_wallet: walletAddress,
      base_mint: baseMint,
      pool: pool_address,
      pool_name,
      strategy: activeStrategy,
      bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
      bin_step: actualBinStep,
      volatility: normalizedVolatility,
      fee_tvl_ratio,
      organic_score,
      amount_sol: finalAmountY,
      amount_x: finalAmountX,
      active_bin: activeBin.binId,
      initial_value_usd: normalizedInitialValueUsd,
      filter_snapshot: filterSnapshot,
      signal_snapshot: signalSnapshot,
      token_created_at: policy.token_created_at,
      token_age_hours_at_deploy: policy.token_age_hours,
      token_age_source: policy.age_source,
      token_age_observed_at: policy.age_observed_at,
      age_sizing_authorized_at: policy.authorized_at,
      exposure_classification: policy.exposure_classification,
      confirmed_exposure_count_before: policy.confirmed_exposure_count,
      age_sizing_policy_id: policy.policy_id,
      age_sizing_multiplier: policy.multiplier,
      young_token_risk_sizing: policy.young_token_risk_sizing ?? null,
      canonical_amount_sol: policy.canonical_amount_sol,
      raw_adjusted_amount_sol: policy.raw_adjusted_amount_sol,
      desired_adjusted_amount_sol: policy.desired_adjusted_amount_sol,
      adjusted_amount_sol: policy.adjusted_amount_sol,
      minimum_deploy_sol: policy.minimum_deploy_sol,
      minimum_clamped: policy.minimum_clamped,
      explicit_override: policy.explicit_override,
      explicit_amount_sol: policy.explicit_amount_sol,
      exposure_attempt_id: attemptId,
      exposure_ledger_revision: reservationRevision,
      entry_provenance: entryProvenance,
      _wideRangeFinalize: isWideRange,
    });
    if (!tracked) throw Object.assign(new Error("Finalized deploy could not be projected into local position state."), { block_code: "finalized_deploy_projection_failed" });
    startVolumeObservation(filterSnapshot, positionAddress, pool_address, baseMint, attemptId);
  };
  let liquiditySubmissionStarted = false;
  const assertEntryPolicyCurrent = () => {
    if (isWideRange && liquiditySubmissionStarted) return;
    if (walletWriter.emergency) {
      throw Object.assign(new Error('Stop loss has priority over unsigned entry'), {block_code:'stop_loss_priority'});
    }
    if (config.screening.entryPolicyInvalid || JSON.stringify([config.screening, config.gmgn?.athFilterPct]) !== entryRevision) {
      throw Object.assign(new Error('Entry policy changed before signing; defer'), {block_code:'entry_policy_changed'});
    }
  };
  const refreshPolicyBeforeSigning = async ({ amountBearing }) => {
    reloadManagementConfig();
    assertEntryPolicyCurrent();
    const currentSizingConfig = sizingConfigFrom(config);
    if (currentSizingConfig.activePositionTierSizingEnabled !== sizingConfig.activePositionTierSizingEnabled ||
        currentSizingConfig.maxPositions !== sizingConfig.maxPositions ||
        ((!isWideRange || !liquiditySubmissionStarted) && (currentSizingConfig.maxDeployAmount !== sizingConfig.maxDeployAmount ||
          currentSizingConfig.gasReserve !== sizingConfig.gasReserve || currentSizingConfig.deployAmountSol !== sizingConfig.deployAmountSol))) {
      const error = new Error("Deploy sizing policy changed before transaction submission.");
      error.block_code = "sizing_config_changed";
      throw error;
    }
    // Recheck replacements and the first funding of a wide position. Do not
    // strand the remaining chunks once a prior liquidity leg has landed.
    const refreshedAge = await resolveFreshTokenAgeEvidence({ poolAddress: pool_address, baseMint, volumeCache,
      checkEntry: !isWideRange || !liquiditySubmissionStarted });
    if (refreshedAge.status === "blocked") {
      const error = new Error(refreshedAge.reason || `Token age evidence blocked before signing: ${refreshedAge.block_code}.`);
      error.block_code = refreshedAge.block_code;
      throw error;
    }
    if (refreshedAge.liveVolume || refreshedAge.entryRisk) liveCheck = refreshedAge;
    const evidence = refreshedAge.evidence;
    const observedAt = new Date().toISOString();
    if (Math.abs(Date.parse(evidence.token_created_at) - Date.parse(policy.token_created_at)) > 1_000) {
      const error = new Error("Token age evidence changed or no longer matches the on-chain base mint before signing.");
      error.block_code = "token_age_evidence_changed";
      throw error;
    }
    const currentExposure = classifyBaseMintExposure({ wallet: walletAddress, baseMint, create:false });
    if (currentExposure.migration_status !== 'complete') {
      throw Object.assign(Error('Confirmed exposure history unavailable'),{block_code:'exposure_reconciliation_required'});
    }
    const recomputed = recomputeFinalBaseMintAgePolicy(sizing, {
      ...riskOptions,
      youngLowMarketCapGuard: isWideRange && liquiditySubmissionStarted ? undefined : riskOptions.youngLowMarketCapGuard,
      youngRepeatExposureCap: isWideRange && liquiditySubmissionStarted ? undefined : riskOptions.youngRepeatExposureCap,
      marketCapEvidence:refreshedAge.marketCapEvidence,
      activeWallet: walletAddress,
      baseMint,
      confirmedExposureCount: currentExposure.confirmed_exposure_count,
      tokenAgeEvidence: evidence,
      authorizedAt: observedAt,
      deployAmountSol: config.management.deployAmountSol,
      explicitAmountSol: explicitAmount ? policy.explicit_amount_sol : null,
      exposureLedgerRevision: currentExposure.revision,
      maxTokenAgeHours: config.screening.maxTokenAgeHours,
      minDeployTokenAgeHours: sizingConfig.minDeployTokenAgeHours,
      ageAwareSizingEnabled: sizingConfig.activePositionTierSizingEnabled,
    }, policy);
    auditYoungEntry(recomputed.policy,'pre_sign');
    if (recomputed.policy.status !== 'blocked' && recomputed.policy.adjusted_amount_sol < Math.max(0.1, config.management.deployAmountSol)) {
      throw Object.assign(new Error('Refreshed deploy amount below minimum.'), {block_code:'deploy_below_minimum'});
    }
    const transition = classifyPreSignPolicyTransition(policy, recomputed.policy, { amountBearing, liquiditySubmissionStarted });
    if (transition.action === "block") {
      const error = new Error(recomputed.policy.reason ?? `Final token-age policy blocked before signing: ${transition.block_code}.`);
      error.block_code = transition.block_code;
      throw error;
    }
    if (!liquiditySubmissionStarted) {
      const updated = updateExposureReservationPolicy({
        wallet: walletAddress, baseMint, attemptId, policy: recomputed.policy,
        expectedRevision: currentExposure.revision, at: observedAt,
      });
      policy = { ...recomputed.policy, exposure_ledger_revision: updated.revision };
      reservationRevision = updated.revision;
    } else if (!isWideRange) {
      // A reconciled replacement may refresh evidence but never change the
      // journaled amount or exposure classification of the original attempt.
      reservationRevision = currentExposure.revision;
      policy = {...recomputed.policy,exposure_ledger_revision:reservationRevision};
    }
    if (recomputed.amount_changed) {
      finalAmountY = policy.adjusted_amount_lamports / 1_000_000_000;
      totalYLamports = new BN(policy.adjusted_amount_lamports);
      normalizedInitialValueUsd = Number.isFinite(Number(walletSnapshot?.sol_price))
        ? Number((finalAmountY * Number(walletSnapshot.sol_price)).toFixed(6))
        : null;
    }
    return transition;
  };
  const submitTransaction = async (buildTransaction, signers, role) => {
    const amountBearing = role === "add_liquidity" || role === "create_and_add_liquidity";
    const maxReplacements = role === "create_and_add_liquidity" ? DEPLOY_STANDARD_MAX_REPLACEMENTS : 0;
    const phaseTransactions = [];
    for (let replacement = 0; replacement <= maxReplacements; replacement++) {
      if (replacement > 0) {
        // Reached only after finalized expiry and absent-position reconciliation.
        // Refresh SDK state and re-anchor the validated width before rebuilding.
        await withDeployRpcTimeout(() => pool.refetchStates());
        const currentBin = await withDeployRpcTimeout(() => pool.getActiveBin());
        if (Number(pool.lbPair.binStep) !== Number(actualBinStep)) throw new Error("Deploy retry bin step changed");
        if (currentBin.binId !== activeBin.binId) {
          const previousBin = activeBin.binId;
          const range = reanchorDeployRetryRange(currentBin.binId, activeBinsBelow, activeBinsAbove);
          const nextActivePrice = Number(getPriceOfBinByBinId(currentBin.binId, actualBinStep).toString());
          const nextMinPrice = Number(getPriceOfBinByBinId(range.minBinId, actualBinStep).toString());
          const nextMaxPrice = Number(getPriceOfBinByBinId(range.maxBinId, actualBinStep).toString());
          const coverage = getRealizedRangeCoveragePct({
            activePrice: nextActivePrice, minPrice: nextMinPrice, maxPrice: nextMaxPrice,
          });
          if (![nextActivePrice, nextMinPrice, nextMaxPrice].every(v => Number.isFinite(v) && v > 0) ||
              !Number.isFinite(coverage.downsideCoveragePct) ||
              (shouldEnforceCoverageCap && coverage.downsideCoveragePct > configuredMaxDownsideCoveragePct)) {
            throw new Error("Deploy retry range coverage invalid");
          }
          shadowBook = await assertRangeDoesNotRequireBinArrayInitialization(pool, range.minBinId, range.maxBinId);
          activeBin = currentBin;
          activePrice = nextActivePrice;
          ({ minBinId, maxBinId } = range);
          minPrice = nextMinPrice;
          maxPrice = nextMaxPrice;
          ({ downsideCoveragePct, upsideCoveragePct, totalWidthPct } = coverage);
          log("deploy_submit", JSON.stringify({ event: "DEPLOY_RETRY_RANGE_REANCHORED",
            attempt_id: attemptId, replacement, previous_bin: previousBin,
            active_bin: activeBin.binId, min_bin_id: minBinId, max_bin_id: maxBinId }));
        } else if (depthLevels(config.screening).length) {
          shadowBook = await assertRangeDoesNotRequireBinArrayInitialization(pool,minBinId,maxBinId);
        }
        observeEntry(shadowBook,replacement);
      }
      await refreshPolicyBeforeSigning({ amountBearing });
      await assertSubmitBalance({ requiredAmount: amountBearing ? finalAmountY : 0 });
      let transaction = await buildTransaction();
      const primary = getConnection();
      const fallback = getFallbackConnection();
      const feeObservations = await boundedDeployPriorityFeeObservations(
        () => primary.getRecentPrioritizationFees(deployWritableAccountKeys(transaction)),
      );
      const priorityFeeMicroLamports = selectDeployPriorityFeeMicroLamports(feeObservations);
      const finalPolicyTransition = await refreshPolicyBeforeSigning({ amountBearing });
      await assertSubmitBalance({ requiredAmount: amountBearing ? finalAmountY : 0 });
      if (finalPolicyTransition.action === "rebuild") transaction = await buildTransaction();
      applyDeployPriorityFee(transaction, priorityFeeMicroLamports);
      assertDeployOutsideBlackout();
      const block = await withDeployRpcTimeout(() => primary.getLatestBlockhash("confirmed"));
      reloadManagementConfig();
      reloadScreeningThresholds();
      assertEntryPolicyCurrent();
      if ((!isWideRange || !liquiditySubmissionStarted) && liveCheck.entryRisk &&
          !(liveCheck.entryRisk.checkedAt <= Date.now() && Date.now() - liveCheck.entryRisk.checkedAt <= 60_000)) {
        throw Object.assign(new Error('Risk evidence expired before signing; defer'), { block_code: 'entry_risk_stale' });
      }
      if ((!isWideRange || !liquiditySubmissionStarted) && guardsActive(config.screening) &&
          !(liveCheck.guardEvidence && liveCheck.guardCheckedAt <= Date.now() && Date.now()-liveCheck.guardCheckedAt<=60_000)) {
        throw Object.assign(new Error('Pool guard observations expired before signing; defer'), {block_code:'entry_guard_stale'});
      }
      if ((!isWideRange || !liquiditySubmissionStarted) && !guardPriceCurrent(liveCheck.guardEvidence,config.screening,Date.now())) {
        throw Object.assign(new Error('30m pool price window changed before signing; defer'), {block_code:'entry_price_stale'});
      }
      if (config.screening.volumeRatioLiveEnabled && (!isWideRange || !liquiditySubmissionStarted) &&
          !(liveCheck.liveVolume && liveCheck.volumeCheckedAt <= Date.now() && Date.now() - liveCheck.volumeCheckedAt <= 60_000)) {
        throw Object.assign(new Error('Volume evidence expired before signing; defer'), {block_code:'volume_ratio_unavailable'});
      }
      const finalSizingConfig = sizingConfigFrom(config);
      if (finalSizingConfig.activePositionTierSizingEnabled !== sizingConfig.activePositionTierSizingEnabled ||
          finalSizingConfig.maxPositions !== sizingConfig.maxPositions ||
          ((!isWideRange || !liquiditySubmissionStarted) && (finalSizingConfig.maxDeployAmount !== sizingConfig.maxDeployAmount ||
            finalSizingConfig.gasReserve !== sizingConfig.gasReserve || finalSizingConfig.deployAmountSol !== sizingConfig.deployAmountSol ||
            finalAmountY > finalSizingConfig.maxDeployAmount))) {
        const error = new Error("Deploy sizing policy changed before transaction signing.");
        error.block_code = "sizing_config_changed";
        throw error;
      }
      if (!isWideRange || !liquiditySubmissionStarted) {
        if (!explicitAmount && !calendarSizingCurrent(sizing,walletAddress)) {
          throw Object.assign(Error('Wallet Calendar baseline changed or unavailable; defer'),{block_code:'wallet_calendar_changed'});
        }
        if (!youngEntryCurrent(policy,config.screening.youngLowMarketCapGuard)) {
          throw Object.assign(Error('First-exposure market cap expired; defer'),{block_code:'young_entry_unavailable'});
        }
        if (riskOptions.youngRepeatExposureCap?.mode==='live' &&
            (policy.young_exposure_cap?.guard_young_repeat_cap_hit !== false ||
             !(Date.parse(policy.age_observed_at)<=Date.now() && Date.now()-Date.parse(policy.age_observed_at)<=60_000))) {
          throw Object.assign(Error('Mint exposure evidence expired; defer'),{block_code:'young_exposure_unavailable'});
        }
      }
      const raw = signDeployTransaction(transaction, signers, block.blockhash);
      const signature = signedTransactionSignature(transaction);
      if (transactionRecentBlockhash(transaction) !== block.blockhash) throw new Error("Signed transaction blockhash mismatch");
      journalSignedTransaction({
        wallet: walletAddress, baseMint, attemptId, signature, role,
        // Require the same validated count at journaling, before any send.
        ...((!isWideRange || !liquiditySubmissionStarted) && riskOptions.youngRepeatExposureCap?.mode==='live' &&
          {expectedRevision:reservationRevision}),
        filterSnapshot: amountBearing ? signedFilter() : null,
        recentBlockhash: block.blockhash, lastValidBlockHeight: block.lastValidBlockHeight,
        positionAddress,
      });
      if (amountBearing && (!isWideRange || !liquiditySubmissionStarted)) {
        logSnapshot({type:'entry_guard_authorization',pool:pool_address,position:positionAddress,attempt_id:attemptId,
          mint:baseMint,signature,replacement,...liveCheck.guardEvidence,...policy.young_entry,...policy.young_exposure_cap,...calendarEvidence()});
        setImmediate(observeSignedSizing,{identity:{pool:pool_address,position:positionAddress,attempt_id:attemptId,mint:baseMint,signature,replacement},
          settings:{...config.screening},policy,evidence:liveCheck.marketCapEvidence,sdk:_dlmmSdk,pool,now:Date.now(),
          book:shadowBook,range:{strategy:activeStrategy,min:minBinId,max:maxBinId,step:actualBinStep},
          portfolio:{wallet:walletAddress,positions:portfolioPositions,getTracked:()=>getTrackedPositions(true,walletAddress),reservedLamports:reservations.reserved_lamports,
            baseline:sizing.calendar_balance_lamports/1e9},emit:logSnapshot});
      }
      phaseTransactions.push({ signature, lastValidBlockHeight: block.lastValidBlockHeight });
      submissionStarted = true;
      if (amountBearing) liquiditySubmissionStarted = true;
      log("deploy_policy", JSON.stringify(buildBaseMintExposureTelemetry("BASE_MINT_EXPOSURE_SUBMITTED", {
        ...policy, attempt_id: attemptId, caller: "deployPosition", pool_address,
        confirmed_exposure_count_before: policy.confirmed_exposure_count, ledger_status: "submitted",
        transaction_signatures: [signature], exposure_ledger_revision: reservationRevision,
        priority_fee_micro_lamports: priorityFeeMicroLamports, replacement,
      })));
      log("deploy_submit", JSON.stringify({
        event: "DEPLOY_TRANSACTION_SUBMITTED", attempt_id: attemptId, pool_address,
        base_mint: baseMint, role, signature, replacement,
        priority_fee_micro_lamports: priorityFeeMicroLamports,
        rpc_count: fallback ? 2 : 1,
      }));
      try {
        const confirmation = await broadcastAndConfirmDeployTransaction({
          connections: fallback ? [primary, fallback] : [primary],
          rawTransaction: raw,
          signature,
          blockhash: block.blockhash,
          lastValidBlockHeight: block.lastValidBlockHeight,
          onSendObservation: ({ rpcIndex, round, outcome, detail }) => recordSendObservation({
            wallet: walletAddress, baseMint, attemptId, signature, outcome,
            detail: `${rpcIndex === 0 ? "primary" : "fallback"}:r${round}${detail ? `:${detail}` : ""}`.slice(0, 160),
          }),
        });
        if (confirmation?.value?.err) {
          const error = new Error(`Deploy transaction finalized with error: ${JSON.stringify(confirmation.value.err)}`);
          error.finalizedFailure = true;
          throw error;
        }
        finalizedSignatures.push(signature);
        return signature;
      } catch (error) {
        if (error.definitePreflightRejection && phaseTransactions.length === 1 &&
            finalizedSignatures.length === 0 && !emptyPositionFinalized && !isWideRange) {
          submissionStarted = false;
          liquiditySubmissionStarted = false;
          throw error;
        }
        if (error.finalizedFailure) throw error;
        // An expiry notification may arrive after the transaction landed.
        // Resolve this exact signature even on the last allowed attempt.
        const landed = await withDeployRpcTimeout(() => primary.getSignatureStatuses([signature], { searchTransactionHistory: true })).catch(() => null);
        if (landed?.value?.[0]?.confirmationStatus === 'finalized' && landed.value[0].err === null) {
          finalizedSignatures.push(signature);
          log('deploy_submit', `Recovered finalized signature ${signature} after confirmation error`);
          return signature;
        }
        if (!isExpiredBlockhashError(error)) throw error;
        const evidenceObservedAt = new Date().toISOString();
        let retryEvidence;
        try {
          const statusesResponse = await withDeployRpcTimeout(() => primary.getSignatureStatuses(
            phaseTransactions.map(item => item.signature), { searchTransactionHistory: true },
          ));
          const finalizedBlockHeight = await withDeployRpcTimeout(() => primary.getBlockHeight("finalized"));
          const finalizedTransactions = await Promise.all(phaseTransactions.map(item => withDeployRpcTimeout(() => primary.getTransaction(item.signature, {
            commitment: "finalized", maxSupportedTransactionVersion: 0,
          }))));
          const tx = finalizedTransactions.at(-1);
          if (tx?.transaction?.signatures?.[0] === signature && tx.meta?.err === null) {
            finalizedSignatures.push(signature);
            return signature;
          }
          const expectedPositionAccount = await withDeployRpcTimeout(() => primary.getAccountInfo(newPosition.publicKey, "finalized"));
          const walletScan = await withDeployRpcTimeout(() => getMyPositions({ force: true, silent: true }), { timeoutMs: 30_000 });
          retryEvidence = classifyExpiredUnlandedDeployEvidence({
            transactions: phaseTransactions,
            statuses: statusesResponse?.value,
            finalizedTransactions,
            finalizedBlockHeight,
            expectedPositionAccount,
            walletScan,
            wallet: walletAddress,
            poolAddress: pool_address,
            baseMint,
            positionAddress,
            evidenceObservedAt,
            remainingCapacity:sizingConfig.maxPositions-reservations.reserved_position_slots,
          });
          if (retryEvidence.retry) portfolioPositions=walletScan.positions;
        } catch (reconciliationError) {
          retryEvidence = { retry: false, reason: `rpc_unverifiable:${String(reconciliationError.message).slice(0, 120)}` };
        }
        log("deploy_policy", JSON.stringify({
          event: retryEvidence.retry ? "DEPLOY_EXPIRED_RETRY_ALLOWED" : "DEPLOY_EXPIRED_RETRY_BLOCKED",
          attempt_id: attemptId, pool_address, base_mint: baseMint, role, replacement,
          signature, reason: retryEvidence.reason,
        }));
        if (!retryEvidence.retry || replacement === maxReplacements) throw error;
      }
    }
    throw new Error("Deploy replacement budget exhausted.");
  };
  const readFinalizedExpectedPosition = async () => {
    let last = { state: "uncertain", position: null };
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 1500));
      const account = await getConnection().getAccountInfo(newPosition.publicKey, "finalized");
      if (!account) {
        last = { state: "absent", position: null };
        continue;
      }
      poolCache.delete(pool_address.toString());
      try {
        const finalizedPool = await getPool(pool_address);
        const position = await finalizedPool.getPosition(newPosition.publicKey);
        const state = classifyPositionLiquidity(position);
        last = { state, position, poolState: finalizedPool, captured_at: Date.now() };
        if (state === "nonzero") return last;
      } catch {
        last = { state: "uncertain", position: null };
      }
    }
    return last;
  };

  try {
    const txHashes = [];

    if (isWideRange) {
      // ── Wide Range Path (>69 bins) ─────────────────────────────────
      // Solana limits inner instruction realloc to 10240 bytes, so we can't create
      // a large position in a single initializePosition ix.
      // Solution: createExtendedEmptyPosition (returns Transaction | Transaction[]),
      //           then addLiquidityByStrategyChunkable (returns Transaction[]).

      // Phase 1: Create empty position (may be multiple txs)
      const createTxs = await pool.createExtendedEmptyPosition(
        minBinId,
        maxBinId,
        newPosition.publicKey,
        wallet.publicKey,
      );
      const createTxArray = Array.isArray(createTxs) ? createTxs : [createTxs];
      for (let i = 0; i < createTxArray.length; i++) {
        const signers = i === 0 ? [wallet, newPosition] : [wallet];
        const txHash = await submitTransaction(() => createTxArray[i], signers, "create_position");
        txHashes.push(txHash);
        log("deploy", `Create tx ${i + 1}/${createTxArray.length}: ${txHash}`);
      }
      emptyPositionFinalized = true;

      // Phase 2: Add liquidity (may be multiple txs)
      const buildAddTxs = async () => {
        const transactions = await pool.addLiquidityByStrategyChunkable({
          positionPubKey: newPosition.publicKey,
          user: wallet.publicKey,
          totalXAmount: totalXLamports,
          totalYAmount: totalYLamports,
          strategy: { minBinId, maxBinId, strategyType },
          slippage: 10, // 10%
        });
        return Array.isArray(transactions) ? transactions : [transactions];
      };
      const addTxs = await buildAddTxs();
      const addTxArray = Array.isArray(addTxs) ? addTxs : [addTxs];
      for (let i = 0; i < addTxArray.length; i++) {
        const txHash = await submitTransaction(async () => (await buildAddTxs())[i], [wallet], "add_liquidity");
        txHashes.push(txHash);
        log("deploy", `Add liquidity tx ${i + 1}/${addTxArray.length}: ${txHash}`);
      }
    } else {
      // ── Standard Path (≤69 bins) ─────────────────────────────────
      const txHash = await submitTransaction(() => pool.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: newPosition.publicKey,
        user: wallet.publicKey,
        totalXAmount: totalXLamports,
        totalYAmount: totalYLamports,
        strategy: { maxBinId, minBinId, strategyType },
        slippage: 1000, // 10% in bps
      }), [wallet, newPosition], "create_and_add_liquidity");
      txHashes.push(txHash);
    }

    const finalizedPosition = await readFinalizedExpectedPosition();
    if (finalizedPosition.state !== "nonzero") {
      transitionExposureAttempt({
        wallet: walletAddress, baseMint, attemptId,
        status: "confirmation_pending",
      });
      return {
        success: false,
        partial: emptyPositionFinalized,
        ambiguous: true,
        block_code: "finalized_position_pending",
        exposure_attempt_id: attemptId,
        position: positionAddress,
        pool: pool_address,
        base_mint: baseMint,
        entry_source: entryProvenance?.entry_source ?? null,
        opportunity_trigger_id: entryProvenance?.opportunity_trigger_id ?? null,
        opportunity_evidence_fingerprint: entryProvenance?.opportunity_evidence_fingerprint ?? null,
        policy,
        txs: txHashes,
      };
    }
    const confirmation = confirmBaseMintExposure({
      wallet: walletAddress, baseMint, attemptId, positionAddress,
      finalizedSignatures,
      liquidityEvidence: {
        wallet: walletAddress, poolAddress: pool_address, baseMint, positionAddress, observedAt: new Date().toISOString(),
      },
      partial: emptyPositionFinalized && finalizedSignatures.length < txHashes.length,
    });
    log("deploy_policy", JSON.stringify(buildBaseMintExposureTelemetry("BASE_MINT_EXPOSURE_CONFIRMED", {
      ...policy, attempt_id: attemptId, caller: "deployPosition", pool_address,
      confirmed_exposure_count_before: policy.confirmed_exposure_count, ledger_status: confirmation.attempt.status,
      transaction_signatures: finalizedSignatures, exposure_ledger_revision: confirmation.revision,
    })));

    log("deploy", `SUCCESS — ${txHashes.length} tx(s): ${txHashes[0]}`);

    reservationRevision = confirmation.revision;
    try {
      projectConfirmedPosition(finalizedPosition);
    } catch (projectionError) {
      log("deploy_policy", JSON.stringify(buildBaseMintExposureTelemetry("BASE_MINT_EXPOSURE_BLOCKED", {
        ...policy, attempt_id: attemptId, caller: "deployPosition", pool_address,
        confirmed_exposure_count_before: policy.confirmed_exposure_count, ledger_status: confirmation.attempt.status,
        block_code: "finalized_deploy_projection_failed", transaction_signatures: finalizedSignatures,
        exposure_ledger_revision: confirmation.revision,
      })));
      return {
        success: false, partial: false, ambiguous: false,
        block_code: "finalized_deploy_projection_failed", error: projectionError.message,
        position: positionAddress, base_mint: baseMint, policy,
        exposure_confirmation: confirmation, finalized_signatures: finalizedSignatures.slice(0, 20),
      };
    }

    appendDecision({
      type: "deploy",
      actor: "SCREENER",
      pool: pool_address,
      pool_name,
      position: newPosition.publicKey.toString(),
      summary: `Deployed ${finalAmountY} SOL with ${activeStrategy}`,
      reason: `Chosen range ${minBinId}→${maxBinId} around active bin ${activeBin.binId}`,
      risks: [
        normalizedVolatility != null ? `volatility ${normalizedVolatility}` : null,
        fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
      ].filter(Boolean),
      metrics: {
        amount_sol: finalAmountY,
        strategy: activeStrategy,
        active_bin: activeBin.binId,
        min_bin: minBinId,
        max_bin: maxBinId,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
      },
    });

    return {
      success: true,
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
      price_range: { min: minPrice, max: maxPrice },
      range_coverage: {
        downside_pct: downsideCoveragePct,
        upside_pct: upsideCoveragePct,
        width_pct: totalWidthPct,
        active_price: activePrice,
      },
      downside_coverage_cap: downsideCoverageCapLog,
      bin_step: actualBinStep,
      base_fee: actualBaseFee,
      strategy: activeStrategy,
      wide_range: isWideRange,
      amount_x: finalAmountX,
      amount_y: finalAmountY,
      sizing: _sizing,
      base_mint: baseMint,
      policy,
      exposure_confirmation: confirmation,
      txs: txHashes,
    };
  } catch (error) {
    if (finalizedSignatures.length > 0) {
      try {
        const finalizedPosition = await readFinalizedExpectedPosition();
        if (finalizedPosition.state === "nonzero") {
          const confirmation = confirmBaseMintExposure({
            wallet: walletAddress, baseMint, attemptId, positionAddress,
            finalizedSignatures,
            liquidityEvidence: {
              wallet: walletAddress, poolAddress: pool_address, baseMint, positionAddress, observedAt: new Date().toISOString(),
            },
            partial: true,
          });
          reservationRevision = confirmation.revision;
          try {
            projectConfirmedPosition(finalizedPosition);
          } catch (projectionError) {
            log("deploy_policy", JSON.stringify(buildBaseMintExposureTelemetry("BASE_MINT_EXPOSURE_BLOCKED", {
              ...policy, attempt_id: attemptId, caller: "deployPosition", pool_address,
              confirmed_exposure_count_before: policy.confirmed_exposure_count, ledger_status: confirmation.attempt.status,
              block_code: "finalized_deploy_projection_failed", transaction_signatures: finalizedSignatures,
              exposure_ledger_revision: confirmation.revision,
            })));
            return {
              success: false, partial: true, ambiguous: false,
              block_code: "finalized_deploy_projection_failed", error: projectionError.message,
              position: positionAddress, base_mint: baseMint, policy,
              exposure_confirmation: confirmation, finalized_signatures: finalizedSignatures.slice(0, 20),
            };
          }
          return {
            success: false,
            partial: true,
            ambiguous: false,
            block_code: "partial_liquidity",
            error: error.message,
            position: positionAddress,
            base_mint: baseMint,
            policy,
            exposure_confirmation: confirmation,
            finalized_signatures: finalizedSignatures.slice(0, 20),
          };
        }
        emptyPositionFinalized = finalizedPosition.state === "zero";
      } catch { /* unresolved finalized state remains ambiguous below */ }
    }
    try {
      transitionExposureAttempt({
        wallet: walletAddress,
        baseMint,
        attemptId,
        status: selectDeployFailureStatus({
          finalizedFailure: error.finalizedFailure, submissionStarted, emptyPositionFinalized,
        }),
        definitePreflightRejection: error.definitePreflightRejection === true && !submissionStarted,
      });
    } catch { /* preserve the original deploy failure */ }
    const deferred = gmgnDeferredStatus(error);
    if (deferred && !submissionStarted) return { ...deferred, error: formatGmgnScreeningStatus(error), base_mint: baseMint, policy };
    log("deploy_error", isGmgnDeferred(error) ? formatGmgnScreeningStatus(error) : error.message);
    if (error.block_code) {
      log("deploy_policy", JSON.stringify(buildBaseMintExposureTelemetry("BASE_MINT_EXPOSURE_BLOCKED", {
        ...policy, attempt_id: attemptId, caller: "deployPosition", pool_address,
        confirmed_exposure_count_before: policy.confirmed_exposure_count,
        ledger_status: submissionStarted ? "submission_started" : "reserved",
        block_code: error.block_code, transaction_signatures: finalizedSignatures,
        exposure_ledger_revision: reservationRevision,
      })));
      return { success: false, blocked: true, block_code: error.block_code, error: error.message, base_mint: baseMint, policy };
    }
    return {
      success: false,
      error: error.message,
      partial: emptyPositionFinalized,
      ambiguous: submissionStarted && !error.finalizedFailure,
      base_mint: baseMint,
      policy,
      finalized_signatures: finalizedSignatures.slice(0, 20),
    };
  }
}

const POSITIONS_CACHE_TTL = 5 * 60_000; // 5 minutes

let _positionsCache = null;
let _positionsCacheAt = 0;
let _positionsInflight = null; // deduplicates concurrent calls
const LPAGENT_API = "https://api.lpagent.io/open-api/v1";

async function fetchLpAgentOpenPositions(walletAddress) {
  if (!process.env.LPAGENT_API_KEY) return {};

  const url = `${LPAGENT_API}/lp-positions/opening?owner=${walletAddress}`;
  try {
    const res = await fetch(url, {
      headers: {
        "x-api-key": process.env.LPAGENT_API_KEY,
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log("lpagent_api", `HTTP ${res.status} for owner ${walletAddress.slice(0, 8)}: ${body.slice(0, 160)}`);
      return {};
    }
    const data = await res.json();
    const positions = data?.data || [];
    const byAddress = {};
    for (const p of positions) {
      const addr = p.position || p.id || p.tokenId;
      if (addr) byAddress[addr] = p;
    }
    return byAddress;
  } catch (e) {
    log("lpagent_api", `Fetch error for owner ${walletAddress.slice(0, 8)}: ${e.message}`);
    return {};
  }
}

// ─── Fetch DLMM PnL API for all positions in a pool ────────────
async function fetchDlmmPnlForPool(poolAddress, walletAddress) {
  const url = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${walletAddress}&status=open&pageSize=100&page=1`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log("pnl_api", `HTTP ${res.status} for pool ${poolAddress.slice(0, 8)}: ${body.slice(0, 120)}`);
      return {};
    }
    const data = await res.json();
    const positions = data.positions || data.data || [];
    const byAddress = {};
    for (const p of positions) {
      const addr = p.positionAddress || p.address || p.position;
      if (addr) byAddress[addr] = p;
    }
    return byAddress;
  } catch (e) {
    log("pnl_api", `Fetch error for pool ${poolAddress.slice(0, 8)}: ${e.message}`);
    return {};
  }
}

function buildTrailingStatus(positionAddress, pnlPct) {
  const tracked = getTrackedPosition(positionAddress);
  const trackedPeakPnlPct = Number(tracked?.peak_pnl_pct);
  const safePeakPnlPct = Number.isFinite(trackedPeakPnlPct) ? trackedPeakPnlPct : null;
  const trailingStopPnlPct = safePeakPnlPct == null
    ? null
    : Math.round(getTrailingStopFloorPct(
      safePeakPnlPct,
      config.management,
    ) * 100) / 100;
  const effectiveTrailingDropPct = safePeakPnlPct == null || trailingStopPnlPct == null
    ? getDynamicTrailingDrop(safePeakPnlPct, config.management)
    : Math.round((safePeakPnlPct - trailingStopPnlPct) * 100) / 100;
  const safePnlPct = Number(pnlPct);

  return {
    tracked_peak_pnl_pct: safePeakPnlPct,
    effective_trailing_drop_pct: effectiveTrailingDropPct,
    trailing_stop_pnl_pct: trailingStopPnlPct,
    trailing_active: !!tracked?.trailing_active,
    trailing_trigger_pct: effectiveTrailingTrigger(tracked, config.management),
    trailing_current_drop_from_peak_pct: safePeakPnlPct != null && Number.isFinite(safePnlPct)
      ? Math.round((safePeakPnlPct - safePnlPct) * 100) / 100
      : null,
  };
}

// ─── Get Position PnL (Meteora API) ─────────────────────────────
export async function getPositionPnl({ pool_address, position_address }) {
  pool_address = normalizeMint(pool_address);
  position_address = normalizeMint(position_address);
  const walletAddress = getWallet().publicKey.toString();

  // Prefer the RPC PnL path when enabled — same shape as the legacy fallback
  // but with on-chain live values + Jupiter prices + cached Meteora deposits.
  if (config.pnl?.source === "rpc") {
    try {
      const payload = await getMyPositions({ force: true, silent: true });
      const p = payload?.positions?.find((position) => position.position === position_address);
      if (p) {
        const trailing = buildTrailingStatus(position_address, p.pnl_pct);
        return {
          pnl_usd: p.pnl_true_usd ?? (p.pnl_currency === 'SOL' ? null : p.pnl_usd),
          pnl_sol: p.pnl_sol ?? null,
          pnl_currency: p.pnl_currency ?? 'USD',
          pnl_pct: p.pnl_pct,
          pnl_pct_suspicious: !!p.pnl_pct_suspicious,
          current_value_usd: p.total_value_true_usd ?? p.total_value_usd,
          unclaimed_fee_usd: p.unclaimed_fees_true_usd ?? p.unclaimed_fees_usd,
          all_time_fees_usd: p.collected_fees_true_usd ?? p.collected_fees_usd,
          fee_per_tvl_24h: p.fee_per_tvl_24h,
          in_range: p.in_range,
          lower_bin: p.lower_bin,
          upper_bin: p.upper_bin,
          active_bin: p.active_bin,
          age_minutes: p.age_minutes,
          ...trailing,
        };
      }
      log("pnl_warn", "RPC PnL engine did not include requested position; falling back to Meteora API path");
    } catch (error) {
      log("pnl_warn", `RPC PnL lookup failed; falling back to Meteora API path: ${error.message}`);
    }
  }

  if (shouldUseLpAgentRelay()) {
    try {
      const payload = await fetchOpenPositionsFromMeridian({
        walletAddress,
        agentId: config.hiveMind.agentId || "agent-local",
      });
      const p = payload?.positions?.find((position) => position.position === position_address);
      if (p) {
        const trailing = buildTrailingStatus(position_address, p.pnl_pct);
        return {
          pnl_usd: p.pnl_true_usd ?? (p.pnl_currency === 'SOL' ? null : p.pnl_usd),
          pnl_sol: p.pnl_sol ?? null,
          pnl_currency: p.pnl_currency ?? 'USD',
          pnl_pct: p.pnl_pct,
          current_value_usd: p.total_value_true_usd ?? p.total_value_usd,
          unclaimed_fee_usd: p.unclaimed_fees_true_usd ?? p.unclaimed_fees_usd,
          all_time_fees_usd: p.collected_fees_true_usd ?? p.collected_fees_usd,
          fee_per_tvl_24h: p.fee_per_tvl_24h,
          in_range: p.in_range,
          lower_bin: p.lower_bin,
          upper_bin: p.upper_bin,
          active_bin: p.active_bin,
          age_minutes: p.age_minutes,
          ...trailing,
          request_id: payload?.requestId || null,
        };
      }
      log("pnl_warn", "Relay positions API did not include requested position; falling back to Meteora PnL path");
    } catch (error) {
      log("pnl_warn", `Relay PnL lookup failed; falling back to Meteora PnL path: ${error.message}`);
    }
  }
  try {
    const byAddress = await fetchDlmmPnlForPool(pool_address, walletAddress);
    const p = byAddress[position_address];
    if (!p) return { error: "Position not found in PnL API" };

    const unclaimedUsd    = parseFloat(p.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(p.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0);
    const currentValueUsd = parseFloat(p.unrealizedPnl?.balances || 0);
    const pnlPct = Math.round((p.pnlPctChange ?? 0) * 100) / 100;
    const trailing = buildTrailingStatus(position_address, pnlPct);
    return {
      pnl_usd:           Math.round((p.pnlUsd ?? 0) * 100) / 100,
      pnl_pct:           pnlPct,
      current_value_usd: Math.round(currentValueUsd * 100) / 100,
      unclaimed_fee_usd: Math.round(unclaimedUsd * 100) / 100,
      all_time_fees_usd: Math.round(parseFloat(p.allTimeFees?.total?.usd || 0) * 100) / 100,
      fee_per_tvl_24h:   Math.round(parseFloat(p.feePerTvl24h || 0) * 100) / 100,
      in_range:    !p.isOutOfRange,
      lower_bin:   p.lowerBinId      ?? null,
      upper_bin:   p.upperBinId      ?? null,
      active_bin:  p.poolActiveBinId ?? null,
      age_minutes: p.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
      ...trailing,
    };
  } catch (error) {
    log("pnl_error", error.message);
    return { error: error.message };
  }
}

function safeNum(value) {
  const n = parseFloat(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function normalizeRelayPosition(position) {
  if (!position || typeof position !== "object") return position;
  if (!config.management.solMode) return position;

  const totalValueNative = position.total_value_native ?? null;
  const unclaimedFeesNative = position.unclaimed_fees_native ?? null;
  const collectedFeesNative = position.collected_fees_native ?? null;
  const pnlNative = position.pnl_native ?? null;
  const derivedPnlPct = position.pnl_pct_derived_native ?? position.pnl_pct_derived;

  return {
    ...position,
    pnl_currency: 'SOL',
    pnl_sol: position.pnl_native ?? null,
    pnl_true_usd: position.pnl_true_usd ?? position.pnl_usd,
    total_value_true_usd: position.total_value_true_usd ?? position.total_value_usd,
    unclaimed_fees_true_usd: position.unclaimed_fees_true_usd ?? position.unclaimed_fees_usd,
    collected_fees_true_usd: position.collected_fees_true_usd ?? position.collected_fees_usd,
    total_value_usd: totalValueNative,
    unclaimed_fees_usd: unclaimedFeesNative,
    collected_fees_usd: collectedFeesNative,
    pnl_usd: pnlNative,
    pnl_pct_derived: derivedPnlPct,
  };
}

function deriveOpenPnlPct(binData, solMode = false) {
  if (!binData) return null;

  const deposit = solMode
    ? safeNum(binData.allTimeDeposits?.total?.sol)
    : safeNum(binData.allTimeDeposits?.total?.usd);
  if (deposit <= 0) return null;

  const balances = solMode
    ? safeNum(binData.unrealizedPnl?.balancesSol)
    : safeNum(binData.unrealizedPnl?.balances);
  const unclaimedFees = solMode
    ? safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
    : safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd);
  const withdrawals = solMode
    ? safeNum(binData.allTimeWithdrawals?.total?.sol)
    : safeNum(binData.allTimeWithdrawals?.total?.usd);
  const fees = solMode
    ? safeNum(binData.allTimeFees?.total?.sol)
    : safeNum(binData.allTimeFees?.total?.usd);

  const pnl = balances + unclaimedFees + withdrawals + fees - deposit;
  return (pnl / deposit) * 100;
}

function deriveLpAgentPnlPct(lpData, solMode = false) {
  if (!lpData) return null;
  const deposit = solMode ? safeNum(lpData.inputNative) : safeNum(lpData.inputValue);
  if (deposit <= 0) return null;

  const currentValue = solMode ? safeNum(lpData.valueNative) : safeNum(lpData.value);
  const unclaimedFees = solMode ? safeNum(lpData.unCollectedFeeNative) : safeNum(lpData.unCollectedFee);
  const collectedFees = solMode ? safeNum(lpData.collectedFeeNative) : safeNum(lpData.collectedFee);
  const pnl = currentValue + unclaimedFees + collectedFees - deposit;
  return (pnl / deposit) * 100;
}

async function fetchOpenPositionsFromMeridian({ walletAddress, agentId }) {
  const search = new URLSearchParams({
    owner: walletAddress,
    agentId: agentId || "agent-local",
  });
  const payload = await meridianJson(`/positions/open?${search.toString()}`, {
    headers: config.api.publicApiKey ? { "x-api-key": config.api.publicApiKey } : {},
    retry: {
      maxElapsedMs: 30_000,
      perAttemptTimeoutMs: 30_000,
    },
  });
  return {
    ...payload,
    positions: Array.isArray(payload?.positions)
      ? payload.positions.map((position) => normalizeRelayPosition(position))
      : [],
  };
}

// ─── Get My Positions ──────────────────────────────────────────
export async function getMyPositions({ force = false, silent = false, afterInflight = false } = {}) {
  if (!force && _positionsCache?.complete === true && Date.now() - _positionsCacheAt < POSITIONS_CACHE_TTL) {
    return _positionsCache;
  }
  // A post-balance verification must start after the balance read. An existing
  // poll may have dispatched its RPC request before that observation.
  if (afterInflight && _positionsInflight) await _positionsInflight;
  if (_positionsInflight) return _positionsInflight;

  let walletAddress;
  try {
    walletAddress = getWallet().publicKey.toString();
  } catch {
    return markFailedPositionScan({ error: "Wallet not configured" });
  }

  _positionsInflight = (async () => { try {
    // ── RPC-Native PnL path (preferred when config.pnl.source === "rpc") ──
    // Computes live position value on-chain via Meteora DLMM SDK on
    // config.pnl.rpcUrl (defaults to your Helius RPC). Deposit history from
    // Meteora /pnl (cached, sig-invalidated). Token prices from Jupiter.
    // No LPAgent dependency. Falls back to legacy path on any error.
    if (config.pnl?.source === "rpc") {
      try {
        if (!silent) log("positions", "Fetching open positions via RPC PnL engine...");
        const result = await computePositions(walletAddress);
        const positions = Array.isArray(result.positions) ? result.positions : [];
        if (!hasValidRawPositionScan(result, positions) || (result.wallet != null && result.wallet !== walletAddress)) {
          throw new Error("RPC position scan was incomplete or malformed");
        }
        // Augment with trailing status (peak PnL / dynamic trailing drop) so
        // downstream callers (state.updatePnlAndCheckExits, prompt builders)
        // see the same shape they did under the legacy path.
        for (const p of positions) {
          Object.assign(p, buildTrailingStatus(p.position, p.pnl_pct));
        }
        const completeResult = markCompletePositionScan({
          ...result,
          wallet: walletAddress,
          total_positions: positions.length,
          positions,
          source: "rpc",
        }, "rpc");
        if (!isDefinitivePositionScan(completeResult)) {
          throw new Error("RPC position scan was stale or malformed");
        }
        await syncDefinitivePositionScan(completeResult);
        _positionsCache = completeResult;
        _positionsCacheAt = Date.now();
        return _positionsCache;
      } catch (error) {
        const classified = classifyRpcReadError(error);
        if (classified.quota) {
          log("positions_warn", `RPC PnL engine failed [MAX_USAGE_REACHED]; Helius RPC quota exceeded — replace RPC key/endpoint; falling back to legacy path: ${error.message}`);
        } else {
          log("positions_warn", `RPC PnL engine failed; falling back to legacy path: ${error.message}`);
        }
      }
    }

    if (shouldUseLpAgentRelay()) {
      try {
        if (!silent) log("positions", "Fetching open positions via Agent Meridian relay...");
        const result = await fetchOpenPositionsFromMeridian({
          walletAddress,
          agentId: config.hiveMind.agentId || "agent-local",
        });
        const normalizedPositions = Array.isArray(result.positions) ? result.positions : [];
        if ((result?.wallet != null && result.wallet !== walletAddress) || result?.partial !== false || result?.complete !== true || result?.scan_complete !== true ||
            result?.error || result?.scan_error || result?._wideRangeIncomplete === true ||
            !Number.isSafeInteger(result?.total_positions) || result.total_positions !== normalizedPositions.length ||
            normalizedPositions.some((position) => !position || typeof position.position !== "string" || !position.position.trim())) {
          return {
            ...result,
            complete: false,
            partial: true,
            scan_complete: false,
            scan_error: result?.scan_error ?? result?.error ?? "Incomplete relay position scan",
          };
        }
        const completeResult = markCompletePositionScan({
          ...result,
          wallet: walletAddress,
          total_positions: Number(result.total_positions || 0),
          positions: normalizedPositions,
          request_id: result.requestId || null,
        }, "relay");
        if (!isDefinitivePositionScan(completeResult)) {
          throw new Error("Relay position scan was stale or malformed");
        }
        await syncDefinitivePositionScan(completeResult);
        _positionsCache = completeResult;
        _positionsCacheAt = Date.now();
        return _positionsCache;
      } catch (error) {
        log("positions_warn", `Agent Meridian relay failed; falling back to Meteora/local positions path: ${error.message}`);
      }
    }

    // Portfolio API discovers open pools/positions for this wallet.
    // Detailed range data stays on Meteora PnL API; value/PnL can be overridden by LPAgent below.
    if (!silent) log("positions", "Fetching portfolio via Meteora portfolio API...");
    const portfolioUrl = `https://dlmm.datapi.meteora.ag/portfolio/open?user=${walletAddress}`;
    const res = await fetch(portfolioUrl, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Portfolio API ${res.status}: ${await res.text().catch(() => "")}`);
    const portfolio = await res.json();

    if (!Array.isArray(portfolio?.pools) || portfolio.pools.some((pool) => !Array.isArray(pool?.listPositions))) {
      return markFailedPositionScan({ wallet: walletAddress, source: "portfolio", error: "Malformed portfolio position scan" });
    }
    const pools = portfolio.pools;
    log("positions", `Found ${pools.length} pool(s) with open positions`);

    // Fetch bin data (lowerBinId, upperBinId, poolActiveBinId) for all pools in parallel
    // Needed for rules 3 & 4 (active_bin vs upper_bin comparison)
    const binDataByPool = {};
    const pnlMaps = await Promise.all(pools.map(pool => fetchDlmmPnlForPool(pool.poolAddress, walletAddress)));
    pools.forEach((pool, i) => { binDataByPool[pool.poolAddress] = pnlMaps[i]; });
    const lpAgentByPosition = await fetchLpAgentOpenPositions(walletAddress);

    const positions = [];
    for (const pool of pools) {
      for (const positionAddress of (pool.listPositions || [])) {
        const tracked = getTrackedPosition(positionAddress);
        const isOOR = pool.outOfRange || pool.positionsOutOfRange?.includes(positionAddress);

        if (isOOR) markOutOfRange(positionAddress);
        else markInRange(positionAddress);

        // Bin data: from supplemental PnL call (OOR) or tracked state (in-range)
        const binData = binDataByPool[pool.poolAddress]?.[positionAddress];
        if (!binData) {
          log("positions_warn", `PnL API missing data for ${positionAddress.slice(0, 8)} in pool ${pool.poolAddress.slice(0, 8)} — using portfolio only for open-position discovery`);
        }
        const lowerBin  = binData?.lowerBinId      ?? tracked?.bin_range?.min ?? null;
        const upperBin  = binData?.upperBinId      ?? tracked?.bin_range?.max ?? null;
        const activeBin = binData?.poolActiveBinId ?? tracked?.bin_range?.active ?? null;
        const lpData = lpAgentByPosition[positionAddress] || null;

        const ageFromState = tracked?.deployed_at
          ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
          : null;
        const reportedPnlPct = lpData
          ? parseFloat(config.management.solMode ? (lpData.pnl?.percentNative || 0) : (lpData.pnl?.percent || 0))
          : binData
            ? parseFloat(config.management.solMode ? (binData.pnlSolPctChange || 0) : (binData.pnlPctChange || 0))
            : null;
        const derivedPnlPct = lpData
          ? deriveLpAgentPnlPct(lpData, config.management.solMode)
          : binData
            ? deriveOpenPnlPct(binData, config.management.solMode)
            : null;
        const pnlPctDiff = reportedPnlPct != null && derivedPnlPct != null
          ? Math.abs(reportedPnlPct - derivedPnlPct)
          : null;
        // Suspicious flag (legacy path): combine
        //   (a) yunus-0x style — depositsMissing (cost basis = 0 → garbage pnl), and
        //   (b) legacy diff-based — reported vs derived gap > pnlSanityMaxDiffPct.
        // Either signal suppresses stop-loss / trailing TP exits in
        // state.updatePnlAndCheckExits to prevent acting on bad data.
        const legacyDepositsUsd = config.management.solMode
          ? safeNum(binData?.allTimeDeposits?.total?.sol)
          : safeNum(binData?.allTimeDeposits?.total?.usd);
        const depositsMissing = !!binData && legacyDepositsUsd <= 0;
        const diffSuspicious = pnlPctDiff != null && pnlPctDiff > (config.management.pnlSanityMaxDiffPct ?? 5);
        const pnlPctSuspicious = depositsMissing || diffSuspicious;
        if (pnlPctSuspicious) {
          const reason = depositsMissing
            ? `deposits missing (cost basis = 0)`
            : `reported=${reportedPnlPct.toFixed(2)} derived=${derivedPnlPct.toFixed(2)} diff=${pnlPctDiff.toFixed(2)}`;
          log("positions_warn", `Suspicious pnl_pct for ${positionAddress.slice(0, 8)}: ${reason}`);
        }
        const trailing = buildTrailingStatus(positionAddress, reportedPnlPct);
        const valuationComplete = lpData
          ? lpData.value != null && lpData.unCollectedFee != null
          : binData
          ? binData.unrealizedPnl?.balances != null &&
            binData.unrealizedPnl?.unclaimedFeeTokenX?.usd != null &&
            binData.unrealizedPnl?.unclaimedFeeTokenY?.usd != null
          : false;

        const sourceObservedAt = new Date().toISOString();
        const sourceObservationId = `obs_${crypto.createHash("sha256").update(JSON.stringify([
          "portfolio", walletAddress, sourceObservedAt, positionAddress, pool.poolAddress,
          activeBin, lowerBin, upperBin, reportedPnlPct, derivedPnlPct,
        ])).digest("hex").slice(0, 8)}`;
        positions.push({
          position:           positionAddress,
          pnl_currency:       config.management.solMode ? 'SOL' : 'USD',
          deposits_missing_raw: depositsMissing,
          price_missing_raw: !valuationComplete,
          pool:               pool.poolAddress,
          pair:               tracked?.pool_name || `${pool.tokenX}/${pool.tokenY}`,
          base_mint:          pool.tokenXMint,
          lower_bin:          lowerBin,
          upper_bin:          upperBin,
          active_bin:         activeBin,
          in_range:           binData ? !binData.isOutOfRange : !isOOR,
          unclaimed_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.unCollectedFeeNative)
                  : safeNum(lpData.unCollectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol || 0)
                  : parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)
              ) * 10000) / 10000
            : null,
          total_value_usd:    lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.valueNative)
                  : safeNum(lpData.value)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.balancesSol || 0)
                  : parseFloat(binData.unrealizedPnl?.balances || 0)
              ) * 10000) / 10000
            : null,
          // Always-USD fields for internal accounting and lesson recording.
          total_value_true_usd: lpData
            ? Math.round(safeNum(lpData.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.unrealizedPnl?.balances || 0) * 10000) / 10000
            : null,
          collected_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.collectedFeeNative)
                  : safeNum(lpData.collectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.allTimeFees?.total?.sol || 0) : (binData.allTimeFees?.total?.usd || 0)) * 10000) / 10000
            : null,
          collected_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.collectedFee) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.allTimeFees?.total?.usd || 0) * 10000) / 10000
            : null,
          pnl_usd:            lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.pnl?.valueNative)
                  : safeNum(lpData.pnl?.value)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.pnlSol || 0) : (binData.pnlUsd || 0)) * 10000) / 10000
            : null,
          pnl_true_usd:       lpData
            ? Math.round(safeNum(lpData.pnl?.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.pnlUsd || 0) * 10000) / 10000
            : null,
          pnl_pct:            (lpData || binData)
            ? Math.round(reportedPnlPct * 100) / 100
            : null,
          pnl_pct_derived:    derivedPnlPct != null ? Math.round(derivedPnlPct * 100) / 100 : null,
          pnl_pct_diff:       pnlPctDiff != null ? Math.round(pnlPctDiff * 100) / 100 : null,
          reported_pnl_pct:   reportedPnlPct != null ? Math.round(reportedPnlPct * 100) / 100 : null,
          reported_pnl_pct_raw: reportedPnlPct,
          reported_pnl_source: binData ? "meteora_pnl_api" : null,
          reported_pnl_authority_valid: binData ? true : null,
          reported_pnl_observed_at: binData ? sourceObservedAt : null,
          derived_pnl_pct_raw: derivedPnlPct,
          source_observation_id: sourceObservationId,
          source_observed_at: sourceObservedAt,
          pnl_pct_suspicious: !!pnlPctSuspicious,
          valuation_complete: valuationComplete,
          unclaimed_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.unCollectedFee) * 10000) / 10000
            : binData
            ? Math.round((parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)) * 10000) / 10000
            : null,
          fee_per_tvl_24h:    binData
            ? Math.round(parseFloat(binData.feePerTvl24h || 0) * 100) / 100
            : null,
          age_minutes:        binData?.createdAt ? Math.floor((Date.now() - binData.createdAt * 1000) / 60000) : ageFromState,
          minutes_out_of_range: minutesOutOfRange(positionAddress),
          instruction:        tracked?.instruction ?? null,
          ...trailing,
        });
      }
    }

    const result = markCompletePositionScan({ wallet: walletAddress, total_positions: positions.length, positions }, "portfolio");
    if (!isDefinitivePositionScan(result)) {
      return markFailedPositionScan({ wallet: walletAddress, source: "portfolio", error: "Portfolio position scan was stale or malformed" });
    }
    await syncDefinitivePositionScan(result);
    _positionsCache = result;
    _positionsCacheAt = Date.now();
    return result;
  } catch (error) {
    log("positions_error", `Portfolio fetch failed: ${error.stack || error.message}`);
    return markFailedPositionScan({ wallet: walletAddress, source: "portfolio", error });
  } finally {
    _positionsInflight = null;
  }
  })();
  return _positionsInflight;
}

// ─── Get Positions for Any Wallet ─────────────────────────────
export async function getWalletPositions({ wallet_address }) {
  let walletAddress = wallet_address;
  try {
    walletAddress = new PublicKey(wallet_address).toBase58();
  } catch (error) {
    log("wallet_positions_error", error.message);
    return { wallet: wallet_address, total_positions: 0, positions: [], error: error.message };
  }

  const cached = getCachedWalletPositionsResult(walletAddress);
  if (cached) {
    return cached;
  }
  const backoffUntil = _walletPositionsBackoffUntil.get(walletAddress) || 0;
  if (backoffUntil > Date.now()) {
    const stale = getCachedWalletPositionsResult(walletAddress, { allowStale: true });
    if (stale) {
      return stale;
    }
    return {
      wallet: walletAddress,
      total_positions: 0,
      positions: [],
      error: `Wallet positions RPC cooling down after 429 until ${new Date(backoffUntil).toISOString()}`,
    };
  }

  const inflight = _walletPositionsInflight.get(walletAddress);
  if (inflight) {
    return inflight;
  }

  const request = queueWalletPositionsFetch(async () => {
    const freshCached = getCachedWalletPositionsResult(walletAddress);
    if (freshCached) {
      return freshCached;
    }

    const queuedBackoffUntil = _walletPositionsBackoffUntil.get(walletAddress) || 0;
    if (queuedBackoffUntil > Date.now()) {
      const stale = getCachedWalletPositionsResult(walletAddress, { allowStale: true });
      if (stale) {
        return stale;
      }
      return {
        wallet: walletAddress,
        total_positions: 0,
        positions: [],
        error: `Wallet positions RPC cooling down after 429 until ${new Date(queuedBackoffUntil).toISOString()}`,
      };
    }

    try {
      const DLMM_PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
      let fallbackUsed = false;

      const accounts = await rpcRead(connection => getProgramAccountsScalable(connection, DLMM_PROGRAM, {
        filters: [{ memcmp: { offset: 40, bytes: walletAddress } }],
      }), { primary: getConnection(), operationName: "wallet_positions", onFallback: () => { fallbackUsed = true; } });

      if (fallbackUsed) {
        return {
          wallet: walletAddress,
          total_positions: 0,
          positions: [],
          error: "Wallet positions require confirmation from the primary RPC after provider fallback",
        };
      }

      if (accounts.length === 0) {
        _walletPositionsBackoffUntil.delete(walletAddress);
        return setCachedWalletPositionsResult(walletAddress, { wallet: walletAddress, total_positions: 0, positions: [] });
      }

      const raw = accounts.map((acc) => ({
        position: acc.pubkey.toBase58(),
        pool: new PublicKey(acc.account.data.slice(8, 40)).toBase58(),
      }));

      const uniquePools = [...new Set(raw.map((r) => r.pool))];
      const pnlMaps = await Promise.all(uniquePools.map((pool) => fetchDlmmPnlForPool(pool, walletAddress)));
      const pnlByPool = {};
      uniquePools.forEach((pool, i) => { pnlByPool[pool] = pnlMaps[i]; });

      const poolMetas = await Promise.all(uniquePools.map((pool) => getPoolMetadata(pool).catch(() => null)));
      const pairByPool = {};
      uniquePools.forEach((pool, i) => { pairByPool[pool] = poolMetas[i]?.name || null; });

      const positions = raw.map((r) => {
        const p = pnlByPool[r.pool]?.[r.position] || null;

        return {
          position:           r.position,
          pool:               r.pool,
          pair:               pairByPool[r.pool] || null,
          lower_bin:          p?.lowerBinId      ?? null,
          upper_bin:          p?.upperBinId      ?? null,
          active_bin:         p?.poolActiveBinId ?? null,
          in_range:           p ? !p.isOutOfRange : null,
          unclaimed_fees_usd: Math.round((p ? (parseFloat(p.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(p.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)) : 0) * 100) / 100,
          total_value_usd:    Math.round((p ? parseFloat(p.unrealizedPnl?.balances || 0) : 0) * 100) / 100,
          pnl_usd:            Math.round((p?.pnlUsd ?? 0) * 100) / 100,
          pnl_pct:            Math.round((p?.pnlPctChange ?? 0) * 100) / 100,
          age_minutes:        p?.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
        };
      });

      _walletPositionsBackoffUntil.delete(walletAddress);
      return setCachedWalletPositionsResult(walletAddress, { wallet: walletAddress, total_positions: positions.length, positions });
    } catch (error) {
      if (isWalletPositionsRateLimitError(error)) {
        const until = Date.now() + WALLET_POSITIONS_ERROR_BACKOFF_MS;
        _walletPositionsBackoffUntil.set(walletAddress, until);
        const stale = getCachedWalletPositionsResult(walletAddress, { allowStale: true });
        if (stale) {
          log("wallet_positions_backoff", `${walletAddress} hit RPC 429 — serving cached positions until ${new Date(until).toISOString()}`);
          return stale;
        }
      }
      log("wallet_positions_error", error.message);
      return { wallet: walletAddress, total_positions: 0, positions: [], error: error.message };
    }
  }).finally(() => {
    _walletPositionsInflight.delete(walletAddress);
  });

  _walletPositionsInflight.set(walletAddress, request);
  return request;
}

// ─── Search Pools by Query ─────────────────────────────────────
export async function searchPools({ query, limit = 10 }) {
  const url = `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(query)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Pool search API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const pools = (Array.isArray(data) ? data : data.data || []).slice(0, limit);
  return {
    query,
    total: pools.length,
    pools: pools.map((p) => ({
      pool: p.address || p.pool_address,
      name: p.name,
      bin_step: p.bin_step ?? p.dlmm_params?.bin_step,
      fee_pct: p.base_fee_percentage ?? p.fee_pct,
      tvl: p.liquidity,
      volume_24h: p.trade_volume_24h,
      token_x: { symbol: p.mint_x_symbol ?? p.token_x?.symbol, mint: p.mint_x ?? p.token_x?.address },
      token_y: { symbol: p.mint_y_symbol ?? p.token_y?.symbol, mint: p.mint_y ?? p.token_y?.address },
    })),
  };
}

// ─── Claim Fees ────────────────────────────────────────────────
export async function claimFees({ position_address }) {
  position_address = normalizeMint(position_address);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_claim: position_address, message: "DRY RUN — no transaction sent" };
  }

  const tracked = getTrackedPosition(position_address);
  if (tracked?.closed) {
    return { success: false, error: "Position already closed — fees were claimed during close" };
  }

  try {
    log("claim", `Claiming fees for position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const livePositions = await getMyPositions({ force: true, silent: true }).catch(() => null);
    const livePosition = livePositions?.positions?.find((position) => position.position === position_address) || null;
    const claimableUsd = livePosition?.unclaimed_fees_true_usd ?? livePosition?.unclaimed_fees_usd ?? null;
    const minClaimAmount = Number(config.management.minClaimAmount ?? 0);
    if (Number.isFinite(minClaimAmount) && minClaimAmount > 0 && Number.isFinite(Number(claimableUsd)) && Number(claimableUsd) < minClaimAmount) {
      log("claim", `CLAIM_BLOCKED below minClaimAmount: ${position_address.slice(0, 8)} claimable=$${Number(claimableUsd).toFixed(2)} min=$${minClaimAmount}`);
      return {
        success: false,
        error: `Claimable fees $${Number(claimableUsd).toFixed(2)} below minClaimAmount $${minClaimAmount}.`,
        blocked: true,
      };
    }
    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);

    const positionData = await pool.getPosition(new PublicKey(position_address));
    const txs = await pool.claimSwapFee({
      owner: wallet.publicKey,
      position: positionData,
    });

    if (!txs || txs.length === 0) {
      return { success: false, error: "No fees to claim — transaction is empty" };
    }

    const txHashes = [];
    for (const tx of txs) {
      const txHash = await sendFreshCloseTransaction(getWriteRpcConnection(), tx, wallet, undefined, { standaloneClaim:true });
      txHashes.push(txHash);
    }
    log("claim", `SUCCESS txs: ${txHashes.join(", ")}`);
    _positionsCacheAt = 0; // invalidate cache after claim
    const claimedAmountUsd = claimableUsd;
    recordClaim(position_address, claimedAmountUsd);

    return {
      success: true,
      position: position_address,
      txs: txHashes,
      base_mint: pool.lbPair.tokenXMint.toString(),
      pool_name: tracked?.pool_name || livePosition?.pair || null,
      claimed_amount_usd: claimedAmountUsd,
      auto_swap_enabled: !!config.management.autoSwapAfterClaim,
    };
  } catch (error) {
    log("claim_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Close Position ────────────────────────────────────────────
export async function closePosition({ position_address, reason, close_class = null, trigger_snapshot = null, productivity_close_class = null }, closeContext = {}) {
  // v2.6.1: an operator- or LLM-supplied classification has no trigger snapshot
  // to carry it, so it is promoted into a minimal snapshot below.
  const suppliedCloseClass = typeof close_class === "string" && close_class.trim() ? close_class.trim().toUpperCase() : null;
  position_address = normalizeMint(position_address);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_close: position_address, message: "DRY RUN — no transaction sent" };
  }

  const trackedForShadow = getTrackedPosition(position_address);
  if (closeContext.protectionObservation && (closeContext.protectionObservation.position !== position_address ||
      !isCurrentProtectionObservation(closeContext.protectionObservation))) {
    return { success: false, blocked: true, error: "protection_lifecycle_changed" };
  }
  const pending = beginPerformancePending(position_address, undefined, new Date(), trackedForShadow ? {
    position: position_address, pool: trackedForShadow.pool,
    owner_wallet: trackedForShadow.owner_wallet, deployed_at: trackedForShadow.deployed_at,
    lifecycle_generation: trackedForShadow.lifecycle_generation ?? null,
    exposure_attempt_id: trackedForShadow.exposure_attempt_id ?? null,
    reason: reason || "agent decision",
    trigger_snapshot: trigger_snapshot ?? (suppliedCloseClass ? { close_class: suppliedCloseClass, decision_code: suppliedCloseClass } : null),
  } : null);
  if (pending?.success === true && pending.already_accounted === true) {
    let walletAddress;
    try { walletAddress = getWalletAddress(); } catch { /* Missing wallet cannot authorize replay. */ }
    if (!validateAccountedClose(pending.entry, trackedForShadow, walletAddress)) {
      return { success: false, error: "accounting_identity_conflict", accounting_success: false,
        accounting_status: "identity_conflict", retry_blocked: true };
    }
    return { success: true, already_closed: true, already_accounted: true, idempotent: true,
      position: position_address, pool: pending.entry.pool, close_attempt_id: pending.entry.close_attempt_id,
      accounting_success: true, accounting_status: "recorded", accounting_pending: false,
      settlement_status: "authoritative", settlement_source: pending.entry.settlement_source,
      cached_fallback_used: false, pnl_usd: pending.entry.pnl_usd, pnl_pct: pending.entry.pnl_pct };
  }
  if (!pending?.success || !pending?.marker?.close_attempt_id) {
    return {
      success: false,
      retryable: true,
      error: "accounting_precondition",
      accounting_success: false,
      accounting_status: pending?.accounting_status || "persist_failed",
      accounting_error: pending?.reason || "Failed to durably begin close accounting",
    };
  }

  const closeAttemptId = pending.marker.close_attempt_id;
  if (pending.created !== true) {
    return {
      success: false,
      retry_blocked: true,
      reconciliation_pending: true,
      accounting_success: false,
      accounting_status: "pending",
      accounting_pending: true,
      close_attempt_id: closeAttemptId,
      message: "An unresolved close attempt already exists; reconcile it without resubmission.",
    };
  }

  // A supplied classification must reach buildCloseSettlementTelemetry, which
  // reads `close_class` off the snapshot. Never overwrite a machine snapshot.
  if (suppliedCloseClass) {
    trigger_snapshot = trigger_snapshot
      ? { ...trigger_snapshot, close_class: trigger_snapshot.close_class ?? suppliedCloseClass }
      : { snapshot_schema_version: 1, trigger_ts: new Date().toISOString(), trigger_action: "CLOSE",
          trigger_reason: reason ?? null, close_class: suppliedCloseClass, trigger_source: "operator_supplied" };
  }
  let result;
  try {
    result = await _closePositionInner({ position_address, reason, trigger_snapshot, closeAttemptId, stopLoss: closeContext.stopLoss === true });
  } catch (innerErr) {
    result = {
      success: false,
      error: innerErr.message,
      submission_lifecycle: classifyCloseSubmission({ submissionStarted: innerErr.submissionStarted === true }),
      signature: closeSignatureFrom(innerErr),
    };
  }
  result = {
    ...result,
    close_attempt_id: result?.close_attempt_id ?? closeAttemptId,
    signature: closeSignatureFrom(result),
  };
  if (!result.success && !result.already_closed && result.submission_lifecycle === "definite_not_submitted") {
    const markerResolution = resolvePerformancePendingFailure(position_address, closeAttemptId);
    return {
      ...result,
      accounting_success: false,
      accounting_status: markerResolution?.success ? "resolved_not_submitted" : "pending",
      accounting_pending: !markerResolution?.success,
      marker_resolution: markerResolution,
    };
  }
  if (result.success || result.already_closed || ![
    "ambiguous_submission",
    "submitted_confirmed_failure",
  ].includes(result.submission_lifecycle)) return result;

  const closeSignatures = Array.isArray(result.close_txs)
    ? result.close_txs.filter(Boolean)
    : [closeSignatureFrom(result)].filter(Boolean);
  // An expired standalone fee leg aborted the withdrawal before submission.
  // Its own signature still needs the same finalized absence proof.
  const attempted = result.expired_claim && !closeSignatures.length ? [result.expired_claim] : closeSignatures;
  const signature = attempted[0] ?? null;
  const reconciliation = await reconcileAmbiguousCloseSubmission({
    positionAddress: position_address,
    expectedTracked: trackedForShadow,
    signatures: attempted,
    expiredSignatures: result.expired_claim ? [result.expired_claim] : result.expired_close_txs ?? [],
  });
  if (reconciliation.outcome === "definitive_failure_still_open") {
    const markerResolution = resolvePerformancePendingFailure(position_address, closeAttemptId);
    if (markerResolution?.resolved && reconciliation.verified_expiry && result.expired_fee?.signature === signature) {
      rememberCloseExpiry(trackedForShadow, result.expired_fee);
    }
    return {
      ...result,
      success: false,
      retryable: markerResolution?.success === true,
      retry_blocked: markerResolution?.success !== true,
      reconciliation_pending: markerResolution?.success !== true,
      signature,
      close_txs: closeSignatures,
      submission_lifecycle: "submitted_confirmed_failure",
      reconciliation,
      accounting_status: markerResolution?.success ? "resolved_failed_close" : "pending",
      accounting_pending: markerResolution?.success !== true,
      marker_resolution: markerResolution,
    };
  }
  if (reconciliation.outcome === "already_closed") {
    recordClose(position_address, reason || "already closed (submission reconciliation)", trackedForShadow);
    return {
      ...result,
      success: true,
      error: undefined,
      already_closed: true,
      signature,
      reconciliation,
      message: "Close reconciled without resubmission.",
      accounting_success: false,
      accounting_status: "pending",
      accounting_pending: true,
    };
  }
  return {
    ...result,
    success: false,
    retry_blocked: true,
    reconciliation_pending: true,
    signature,
    submission_lifecycle: reconciliation.lifecycle,
    reconciliation,
  };
}

async function _closePositionInner({ position_address, reason, trigger_snapshot = null, closeAttemptId, stopLoss = false }) {

  const tracked = getTrackedPosition(position_address);
  const cachedCloseSnapshot = _positionsCache?.positions?.find((position) => position.position === position_address) || null;
  const lifecycleIdentity = trackedPositionIdentity(tracked);
  const kind = closeExitKind(trigger_snapshot, stopLoss);
  const policy = config.management.adaptiveClosePriorityFee;
  const assertCloseLifecycle = () => {
    const current = getTrackedPosition(position_address);
    if (current?.closed || trackedPositionIdentity(current) !== lifecycleIdentity) throw new Error("Close lifecycle changed");
  };

  function buildCloseSummary({
    poolName = null,
    baseMint = null,
    pnlUsd = null,
    pnlPct = null,
    feesUsd = null,
    minutesHeld = null,
    deployedSol = null,
    strategy = null,
    closeReason = null,
    initialValueUsd = null,
    finalValueUsd = null,
    closedApiSupplied = false,
    cachedFallbackUsed = false,
    settlementSource = null,
  } = {}) {
    return normalizeDlmmCloseSummary({
      tracked,
      cachedCloseSnapshot,
      triggerSnapshot: trigger_snapshot,
      reason: closeReason ?? reason,
      poolName,
      baseMint,
      pnlUsd,
      pnlPct,
      feesUsd,
      minutesHeld,
      deployedSol,
      strategy,
      initialValueUsd,
      finalValueUsd,
      closedApiSupplied,
      cachedFallbackUsed,
      settlementSource,
    });
  }

  let closeSubmissionStarted = false;
  let minContextSlot;
  let closeSubmittedSignature = null;
  const submittedClaimSignatures = [];
  const submittedCloseSignatures = [];
  try {
    log("close", `Closing position: ${position_address}`);
    const wallet = getWallet();

    // Exact finalized account and lifecycle authority, including the absent-account path.
    try {
      const evidence = await verifyTrackedPosition(position_address, tracked, { walletAddress: wallet.publicKey.toString() });
      if (!evidence.verified) throw new Error(`${evidence.reason || "Exact account verification unavailable"} stage=${evidence.stage ?? 'validation'}`);
      minContextSlot = evidence.context_slot;
      if (evidence.closed) {
        log("close_warn", `Position ${position_address} not found on-chain — already closed. Cleaning local state.`);
        recordClose(position_address, reason || "already closed (preflight)", tracked);
        return {
          success: true,
          already_closed: true,
          position: position_address,
          pool: tracked?.pool ?? cachedCloseSnapshot?.pool ?? null,
          message: "Position account does not exist on-chain — already closed. Local state cleaned.",
          accounting_success: false,
          accounting_status: "pending",
          accounting_pending: true,
          ...buildCloseSummary(),
        };
      }
    } catch (preflightError) {
      log("close_warn", `Preflight ownership check failed: ${preflightError.message}`);
      return {
        success: false,
        retryable: true,
        error: `Position account preflight unavailable: ${preflightError.message}`,
        submission_lifecycle: "definite_not_submitted",
      };
    }

    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    // Display metadata is optional; a slow REST endpoint must never delay removal.
    const poolMeta = poolMetadataCache.get(String(poolAddress)) ?? { name: tracked?.pool_name };
    if (shouldUseLpAgentRelay()) {
      let relaySubmitted = false;
      try {
        const pool = await getPool(poolAddress);
        const relayAllowedDebitMints = [
          pool.lbPair.tokenXMint.toString(),
          pool.lbPair.tokenYMint.toString(),
          config.tokens.SOL,
        ];
        const livePositions = await getMyPositions({ force: true, silent: true });
        const livePosition = livePositions?.positions?.find((position) => position.position === position_address);
        const closeFromBinId = livePosition?.lower_bin ?? tracked?.bin_range?.min ?? -887272;
        const closeToBinId = livePosition?.upper_bin ?? tracked?.bin_range?.max ?? 887272;
        const closeOutput = "allToken1";

        const order = await meridianJson("/execution/zap-out/order", {
          method: "POST",
          headers: getMeridianHeaders(),
          body: JSON.stringify({
            agentId: config.hiveMind.agentId || "agent-local",
            idempotencyKey: `close:${position_address}:${closeAttemptId}:10000`,
            positionId: position_address,
            owner: wallet.publicKey.toString(),
            bps: 10000,
            slippageBps: 5000,
            output: closeOutput,
            provider: "OKX",
            type: "meteora",
            fromBinId: closeFromBinId,
            toBinId: closeToBinId,
          }),
        });

        const closeUnsigned = order?.order?.transactions?.close || [];
        const swapUnsigned = order?.order?.transactions?.swap || [];
        if (closeUnsigned.length + swapUnsigned.length === 0) {
          throw new Error("LPAgent close order returned no transactions. Check the position, selected output, and relay order response.");
        }

        const closeSigned = await signAndSimulateRelayTransactions(closeUnsigned, wallet, {
          label: "zap-out close",
          allowedDebitMints: relayAllowedDebitMints,
          maxSolLoss: 0.05,
          requiredStaticAccounts: [wallet.publicKey.toString(), position_address],
        });
        const swapSigned = await signAndSimulateRelayTransactions(swapUnsigned, wallet, {
          label: "zap-out swap",
          allowedDebitMints: relayAllowedDebitMints,
          maxSolLoss: 0.05,
          requiredStaticAccounts: [wallet.publicKey.toString()],
        });

        const closeTxHashes = closeSigned.map(signatureFromSignedTransaction);
        if (closeTxHashes.some((signature) => !signature)) {
          throw new Error("LPAgent close transaction signature could not be derived before submit");
        }
        submittedCloseSignatures.push(...closeTxHashes);
        closeSubmittedSignature = closeTxHashes[0] ?? null;

        assertCloseLifecycle();
        relaySubmitted = true;
        closeSubmissionStarted = true;
        const submit = await meridianJson("/execution/zap-out/submit", {
          method: "POST",
          headers: getMeridianHeaders(),
          body: JSON.stringify({
            requestId: order.requestId,
            lastValidBlockHeight: order?.order?.lastValidBlockHeight,
            transactions: {
              close: closeSigned,
              swap: swapSigned,
            },
          }),
        });

        const txHashes = normalizeExecutionSignatures(submit);

        await new Promise((resolve) => setTimeout(resolve, 5000));
        _positionsCacheAt = 0;

        let closedConfirmed = false;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            const reconciliation = await verifyExactPositionClosed(position_address);
            if (reconciliation.outcome === "already_closed") {
              closedConfirmed = true;
              break;
            }
            log("close_warn", `Relay close verification ${reconciliation.outcome} after submit (attempt ${attempt + 1}/4)`);
          } catch (e) {
            log("close_warn", `Relay close verification failed (attempt ${attempt + 1}/4): ${e.message}`);
          }
          if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 3000));
        }

        if (!closedConfirmed) {
          return {
            success: false,
            error: "Close submit succeeded but position still appears open after verification window",
            position: position_address,
            pool: poolAddress,
            close_txs: closeTxHashes,
            txs: txHashes,
            close_attempt_id: closeAttemptId,
            signature: closeSubmittedSignature,
            submission_lifecycle: "ambiguous_submission",
            reconciliation_pending: true,
          };
        }

        if (tracked) {
          const deployedAt = new Date(tracked.deployed_at).getTime();
          const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);
          let minutesOOR = 0;
          if (tracked.out_of_range_since) {
            minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
          }

          const { pnlUsd, pnlPct, finalValueUsd, initialUsd, feesUsd, closedApiSupplied, cachedFallbackUsed } = await readCloseSettlement({
            tracked, walletAddress: wallet.publicKey.toString(), poolAddress, positionAddress: position_address, cachedCloseSnapshot,
          });

          const finalCloseReason = buildSettledCloseReason(reason || "agent decision", pnlPct, trigger_snapshot);
          const machine = buildCloseSettlementTelemetry({ triggerSnapshot: trigger_snapshot, settledPnlPct: pnlPct, settledPnlUsd: pnlUsd, closedApiSupplied, cachedFallbackUsed });
          const closeFeePerTvl24h = firstPresentNumber(
            trigger_snapshot?.trigger_fee_per_tvl_24h,
            cachedCloseSnapshot?.fee_per_tvl_24h,
          );

          const accountingResult = closedApiSupplied ? await recordPerformance({
            position: position_address,
            owner_wallet: tracked.owner_wallet,
            lifecycle_generation: tracked.lifecycle_generation ?? null,
            exposure_attempt_id: tracked.exposure_attempt_id ?? null,
            close_attempt_id: closeAttemptId,
            pool: poolAddress,
            pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
            base_mint: livePosition?.base_mint || null,
            deployed_at: tracked?.deployed_at || null,
            strategy: tracked.strategy,
            bin_range: tracked.bin_range,
            bin_step: tracked.bin_step || null,
            volatility: tracked.volatility ?? null,
            fee_tvl_ratio: tracked.fee_tvl_ratio || null,
            fee_per_tvl_24h: closeFeePerTvl24h,
            organic_score: tracked.organic_score || null,
            filter_snapshot: tracked.filter_snapshot ?? null,
            signal_snapshot: tracked.signal_snapshot ?? null,
            amount_sol: tracked.amount_sol,
            fees_earned_usd: feesUsd,
            final_value_usd: finalValueUsd,
            initial_value_usd: initialUsd,
            minutes_in_range: minutesHeld - minutesOOR,
            minutes_held: minutesHeld,
            ...outOfRangeObservability(tracked),
            path_summary: buildPathSummary(tracked),
            close_reason: finalCloseReason,
            guard_branch: trigger_snapshot?.trigger_branch ?? null,
            trigger_snapshot,
            close_class: machine.close_class,
            decision_code: machine.decision_code,
            trigger_pnl_pct: machine.trigger_pnl_pct,
            trigger_pnl_usd: machine.trigger_pnl_usd,
            trigger_pnl_sol: machine.trigger_pnl_sol,
            trigger_pnl_currency: machine.trigger_pnl_currency,
            trigger_id: machine.trigger_id,
            trigger_time: machine.trigger_time,
            settled_pnl_pct: machine.settled_pnl_pct,
            settled_pnl_usd: machine.settled_pnl_usd,
            settlement_status: machine.settlement_status,
            settlement_source: machine.settlement_source,
            cached_fallback_used: machine.cached_fallback_used,
          }, { validateCurrent: () => trackedPositionIdentity(getTrackedPosition(position_address)) === trackedPositionIdentity(tracked) }) : { success: false, reason: "Authoritative closed-position settlement is not available yet" };

          recordClose(position_address, reason || "agent decision", tracked);

          appendDecision({
            type: "close",
            actor: "MANAGER",
            pool: poolAddress,
            pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
            position: position_address,
            summary: `Relay closed at ${Number.isFinite(pnlPct) ? pnlPct.toFixed(2) : "?"}%`,
            reason: finalCloseReason,
            risks: [
              minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
              tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
            ].filter(Boolean),
            metrics: {
              pnl_usd: pnlUsd,
              pnl_pct: pnlPct,
              fees_usd: feesUsd,
              minutes_held: minutesHeld,
            },
          });

          return {
            success: true,
            relay: true,
            request_id: order.requestId,
            position: position_address,
            pool: poolAddress,
            claim_txs: [],
            close_txs: closeTxHashes,
            txs: txHashes,
            ...buildCloseSummary({
              poolName: tracked.pool_name || poolMeta.name || null,
              baseMint: livePosition?.base_mint || null,
              pnlUsd,
              pnlPct,
              feesUsd,
              minutesHeld,
              deployedSol: tracked.amount_sol,
              strategy: tracked.strategy,
              closeReason: finalCloseReason,
              initialValueUsd: initialUsd,
              finalValueUsd,
              closedApiSupplied,
              cachedFallbackUsed,
            }),
            settled_reason: finalCloseReason,
            accounting_success: accountingResult?.success === true,
            accounting_status: accountingResult?.success === true ? "recorded" : "pending",
            accounting_pending: accountingResult?.success !== true,
            accounting_error: accountingResult?.success === true ? undefined : accountingResult?.reason,
          };
        }

        recordClose(position_address, reason || "agent decision");

        appendDecision({
          type: "close",
          actor: "MANAGER",
          pool: poolAddress,
          pool_name: poolMeta.name || poolAddress.slice(0, 8),
          position: position_address,
          summary: "Relay closed position",
          reason: reason || "agent decision",
          metrics: {},
        });

        return {
          success: true,
          relay: true,
          request_id: order.requestId,
          position: position_address,
          pool: poolAddress,
          claim_txs: [],
          close_txs: closeTxHashes,
          txs: txHashes,
          ...buildCloseSummary({
            poolName: tracked?.pool_name ?? poolMeta.name ?? null,
            baseMint: livePosition?.base_mint ?? null,
          }),
          accounting_success: false,
          accounting_status: "pending",
          accounting_pending: true,
        };
      } catch (relayError) {
        if (relaySubmitted) throw relayError;
        log("close_warn", `Relay zap-out failed before submit; falling back to local close + Jupiter autoswap: ${relayError.message}`);
      }
    }

    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);

    const positionPubKey = new PublicKey(position_address);
    const claimTxHashes = [];
    const closeTxHashes = [];

    // ─── Step 1: Claim Fees as part of the withdrawal when possible ───
    const readPosition = async () => {
      try {
        const position = await pool.getPosition(positionPubKey);
        const data = position?.positionData;
        if (!Array.isArray(data?.positionBinData) || !data.positionBinData.length ||
            !Number.isInteger(data.lowerBinId) || !Number.isInteger(data.upperBinId) ||
            data.lowerBinId > data.upperBinId || data.positionBinData.some(bin => !/^\d+$/.test(String(bin.positionLiquidity)))) {
          throw new Error('malformed position bins');
        }
        return { position, data, hasLiquidity: data.positionBinData.some(bin => new BN(bin.positionLiquidity).gtn(0)) };
      } catch (e) {
        throw new Error(`Position liquidity preflight unavailable: ${e.message}`);
      }
    };
    const remove = data => pool.removeLiquidity({
      user: wallet.publicKey, position: positionPubKey, fromBinId: data.lowerBinId, toBinId: data.upperBinId,
      bps: new BN(10000), shouldClaimAndClose: true,
    });
    // The poller continues refreshing the wallet scan while a close owns its
    // lifecycle. A recovered signal stops further sends, not reconciliation.
    const stillValid = () => currentCloseCondition(kind, tracked);
    const send = (tx,phase='withdraw') => sendFreshCloseTransaction(getWriteRpcConnection(), tx, wallet, undefined, {
      minContextSlot, assertCurrent: assertCloseLifecycle, policy, kind, retry: tracked.close_fee_retry,
      shouldRebroadcast: stillValid,
      beforeSend: (signature, expiry, microLamports) => {
        if (tracked.close_fee_retry?.kind === kind && !submittedCloseSignatures.length && !submittedClaimSignatures.length) {
          const valid = stillValid();
          if (valid === false) setCloseFeeRetry(tracked, null);
          if (valid !== true) throw Error('Fresh exit evidence no longer authorizes close retry');
        }
        journalCloseSignature(position_address, closeAttemptId, signature, expiry, phase, { kind, microLamports });
      },
      onEvent: event => log('close_tx', JSON.stringify({position:position_address, attempt:closeAttemptId, kind, phase, ...event})),
    });
    let inventory = await readPosition();
    const atomicPlan = inventory.hasLiquidity ? await remove(inventory.data) : null;
    const atomic = canCloseAtomically(atomicPlan, pool, positionPubKey, wallet.publicKey, inventory.data);
    const recentlyClaimed = tracked?.last_claim_at && (Date.now() - new Date(tracked.last_claim_at).getTime()) < 60_000;
    let claimSubmissionStarted = false;
    try {
      if (atomic) {
        log('close', 'Atomic withdrawal: remove liquidity, claim fees and close in one transaction');
      } else if (recentlyClaimed && inventory.hasLiquidity) {
        log("close", `Step 1: Skipping claim — fees already claimed ${Math.round((Date.now() - new Date(tracked.last_claim_at).getTime()) / 1000)}s ago`);
      } else {
        log("close", `Step 1: Claiming fees for ${position_address}`);
        const claimTxs = await pool.claimSwapFee({
          owner: wallet.publicKey,
          position: inventory.position,
        });
        if (claimTxs && claimTxs.length > 0) {
          for (const tx of claimTxs) {
            assertCloseLifecycle();
            claimSubmissionStarted = true;
            const claimHash = await send(tx, 'claim');
            submittedClaimSignatures.push(claimHash);
            claimTxHashes.push(claimHash);
          }
          log("close", `Step 1 OK (claim only): ${claimTxHashes.join(", ")}`);
        }
      }
    } catch (e) {
      if (claimSubmissionStarted && !e.beforeBroadcast) {
        e.ambiguousClaim = true;
        const signature = closeSignatureFromError(e);
        if (signature) submittedClaimSignatures.push(signature);
      }
      if (claimSubmissionStarted) throw e;
      if (!inventory.hasLiquidity && [inventory.data.feeX, inventory.data.feeY].some(v => String(v) !== '0')) throw e;
      log("close_warn", `Step 1 (Claim) failed or nothing to claim: ${e.message}`);
    }

    // ─── Step 2: Remove Liquidity & Close ──────────────────────
    if (claimSubmissionStarted) inventory = await readPosition();
    if (inventory.hasLiquidity) {
      log("close", `Step 2: Removing liquidity and closing account`);
      const closeTx = claimSubmissionStarted ? await remove(inventory.data) : atomicPlan;
      if (!closeTx || (Array.isArray(closeTx) && !closeTx.length)) throw Error('Missing SDK withdrawal plan');

      for (const tx of Array.isArray(closeTx) ? closeTx : [closeTx]) {
        assertCloseLifecycle();
        closeSubmissionStarted = true;
        try {
          const txHash = await send(tx);
          closeSubmittedSignature = txHash;
          submittedCloseSignatures.push(txHash);
          closeTxHashes.push(txHash);
        } catch (error) {
          const closeSignature = closeSignatureFromError(error);
          if (closeSignature && !submittedCloseSignatures.includes(closeSignature)) submittedCloseSignatures.push(closeSignature);
          throw error;
        }
      }
    } else {
      log("close", `Step 2: No position liquidity detected, closing account`);
      if ([inventory.data.feeX, inventory.data.feeY, inventory.data.rewardOne, inventory.data.rewardTwo]
          .some(value => value != null && String(value) !== '0')) throw Error('Unclaimed fees or rewards remain on empty position');
      const closeTx = await pool.closePosition({
        owner: wallet.publicKey,
        position: { publicKey: positionPubKey },
      });
      assertCloseLifecycle();
      closeSubmissionStarted = true;
      try {
        const txHash = await send(closeTx);
        closeSubmittedSignature = txHash;
        submittedCloseSignatures.push(txHash);
        closeTxHashes.push(txHash);
      } catch (error) {
        const closeSignature = closeSignatureFromError(error);
        if (closeSignature && !submittedCloseSignatures.includes(closeSignature)) submittedCloseSignatures.push(closeSignature);
        throw error;
      }
    }
    const txHashes = [...claimTxHashes, ...closeTxHashes];
    log("close", `Step 2 OK (close only): ${closeTxHashes.join(", ") || "none"}`);
    log("close", `SUCCESS txs: ${txHashes.join(", ")}`);
    if (closeTxHashes.length) walletWriter.beginSettlement(position_address);
    // Wait for RPC to reflect withdrawn balances before returning — prevents
    // agent from seeing zero balance when attempting post-close swap
    await new Promise(r => setTimeout(r, 5000));
    _positionsCacheAt = 0;

    let closedConfirmed = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const reconciliation = await verifyExactPositionClosed(position_address);
        if (reconciliation.outcome === "already_closed") {
          closedConfirmed = true;
          break;
        }
        log("close_warn", `Position ${position_address} close verification ${reconciliation.outcome} (attempt ${attempt + 1}/4)`);
      } catch (e) {
        log("close_warn", `Close verification failed (attempt ${attempt + 1}/4): ${e.message}`);
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 3000));
    }

    if (!closedConfirmed) {
      return {
        success: false,
        error: "Close transactions sent but position still appears open after verification window",
        position: position_address,
        pool: poolAddress,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        close_attempt_id: closeAttemptId,
        signature: closeSubmittedSignature,
        submission_lifecycle: "ambiguous_submission",
        reconciliation_pending: true,
      };
    }

    // Record performance for learning
    if (tracked) {
      const deployedAt = new Date(tracked.deployed_at).getTime();
      const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);

      let minutesOOR = 0;
      if (tracked.out_of_range_since) {
        minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
      }

      const { pnlUsd, pnlPct, finalValueUsd, initialUsd, feesUsd, closedApiSupplied, cachedFallbackUsed } = await readCloseSettlement({
        tracked, walletAddress: wallet.publicKey.toString(), poolAddress, positionAddress: position_address, cachedCloseSnapshot,
      });

      const finalCloseReason = buildSettledCloseReason(reason || "agent decision", pnlPct, trigger_snapshot);
      const machine = buildCloseSettlementTelemetry({ triggerSnapshot: trigger_snapshot, settledPnlPct: pnlPct, settledPnlUsd: pnlUsd, closedApiSupplied, cachedFallbackUsed });
      const closeFeePerTvl24h = firstPresentNumber(
        trigger_snapshot?.trigger_fee_per_tvl_24h,
        cachedCloseSnapshot?.fee_per_tvl_24h,
      );

      const accountingResult = closedApiSupplied ? await recordPerformance({
        position: position_address,
        owner_wallet: tracked.owner_wallet,
        lifecycle_generation: tracked.lifecycle_generation ?? null,
        exposure_attempt_id: tracked.exposure_attempt_id ?? null,
        close_attempt_id: closeAttemptId,
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
        base_mint: pool.lbPair.tokenXMint.toString(),
        deployed_at: tracked?.deployed_at || null,
        strategy: tracked.strategy,
        bin_range: tracked.bin_range,
        bin_step: tracked.bin_step || null,
        volatility: tracked.volatility ?? null,
        fee_tvl_ratio: tracked.fee_tvl_ratio || null,
        fee_per_tvl_24h: closeFeePerTvl24h,
        organic_score: tracked.organic_score || null,
        filter_snapshot: tracked.filter_snapshot ?? null,
        signal_snapshot: tracked.signal_snapshot ?? null,
        amount_sol: tracked.amount_sol,
        fees_earned_usd: feesUsd,
        final_value_usd: finalValueUsd,
        initial_value_usd: initialUsd,
        minutes_in_range: minutesHeld - minutesOOR,
        minutes_held: minutesHeld,
        ...outOfRangeObservability(tracked),
        path_summary: buildPathSummary(tracked),
        close_reason: finalCloseReason,
        guard_branch: trigger_snapshot?.trigger_branch ?? null,
        trigger_snapshot,
        close_class: machine.close_class,
        decision_code: machine.decision_code,
        trigger_pnl_pct: machine.trigger_pnl_pct,
        trigger_pnl_usd: machine.trigger_pnl_usd,
        trigger_pnl_sol: machine.trigger_pnl_sol,
        trigger_pnl_currency: machine.trigger_pnl_currency,
        trigger_id: machine.trigger_id,
        trigger_time: machine.trigger_time,
        settled_pnl_pct: machine.settled_pnl_pct,
        settled_pnl_usd: machine.settled_pnl_usd,
        settlement_status: machine.settlement_status,
        settlement_source: machine.settlement_source,
        cached_fallback_used: machine.cached_fallback_used,
      }, { validateCurrent: () => trackedPositionIdentity(getTrackedPosition(position_address)) === trackedPositionIdentity(tracked) }) : { success: false, reason: "Authoritative closed-position settlement is not available yet" };

      recordClose(position_address, reason || "agent decision", tracked);

      appendDecision({
        type: "close",
        actor: "MANAGER",
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
        position: position_address,
        summary: `Closed at ${Number.isFinite(pnlPct) ? pnlPct.toFixed(2) : "?"}%`,
        reason: finalCloseReason,
        risks: [
          minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
          tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
        ].filter(Boolean),
        metrics: {
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          fees_usd: feesUsd,
          minutes_held: minutesHeld,
        },
      });

        return {
          success: true,
          position: position_address,
        pool: poolAddress,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
          ...buildCloseSummary({
            poolName: tracked.pool_name || poolMeta.name || null,
            baseMint: pool.lbPair.tokenXMint.toString(),
            pnlUsd,
            pnlPct,
            feesUsd,
            minutesHeld,
            deployedSol: tracked.amount_sol,
            strategy: tracked.strategy,
            closeReason: finalCloseReason,
            initialValueUsd: initialUsd,
            finalValueUsd,
            closedApiSupplied,
            cachedFallbackUsed,
          }),
          settled_reason: finalCloseReason,
          accounting_success: accountingResult?.success === true,
          accounting_status: accountingResult?.success === true ? "recorded" : "pending",
          accounting_pending: accountingResult?.success !== true,
          accounting_error: accountingResult?.success === true ? undefined : accountingResult?.reason,
        };
    }

    recordClose(position_address, reason || "agent decision");

    appendDecision({
      type: "close",
      actor: "MANAGER",
      pool: poolAddress,
      pool_name: poolMeta.name || poolAddress.slice(0, 8),
      position: position_address,
      summary: "Closed position",
      reason: reason || "agent decision",
      metrics: {},
    });

    return {
      success: true,
      position: position_address,
      pool: poolAddress,
      claim_txs: claimTxHashes,
      close_txs: closeTxHashes,
      txs: txHashes,
      ...buildCloseSummary({
        poolName: tracked?.pool_name ?? poolMeta.name ?? null,
        baseMint: pool.lbPair.tokenXMint.toString(),
      }),
      accounting_success: false,
      accounting_status: "pending",
      accounting_pending: true,
    };
  } catch (error) {
    log("close_error", error.message);
    return {
      success: false,
      error: error.message,
      close_attempt_id: closeAttemptId,
      signature: closeSubmittedSignature ?? closeSignatureFromError(error),
      claim_txs: submittedClaimSignatures,
      close_txs: submittedCloseSignatures,
      expired_claim: error.ambiguousClaim && error.finalizedExpiry ? closeSignatureFromError(error) : null,
      expired_fee: error.finalizedExpiry ? { signature: closeSignatureFromError(error), kind,
        microLamports:error.microLamports, conditionEnded:error.conditionEnded === true } : null,
      expired_close_txs: error.finalizedExpiry === true
        ? submittedCloseSignatures.filter((signature) => signature === closeSignatureFromError(error))
        : [],
      submission_lifecycle: classifyCloseSubmission({
        submissionStarted: closeSubmissionStarted || error.ambiguousClaim === true,
        confirmedFailure: closeSubmissionStarted && error.finalizedExpiry === true,
        definiteNotSubmitted: submittedCloseSignatures.length === 0 && (error.beforeBroadcast === true || isDefinitePreSubmitSimulationFailure(error)),
      }),
    };
  }
}

// ─── Helpers ──────────────────────────────────────────────────
async function lookupPoolForPosition(position_address, walletAddress) {
  // Check state registry first (fast path)
  const tracked = getTrackedPosition(position_address);
  if (tracked?.pool) return tracked.pool;

  // Check in-memory positions cache
  const cached = _positionsCache?.positions?.find((p) => p.position === position_address);
  if (cached?.pool) return cached.pool;

  // SDK scan (last resort)
  const { DLMM } = await getDLMM();
  const allPositions = await DLMM.getAllLbPairPositionsByUser(
    getConnection(),
    new PublicKey(walletAddress)
  );

  for (const [lbPairKey, positionData] of Object.entries(allPositions)) {
    for (const pos of positionData.lbPairPositionsData || []) {
      if (pos.publicKey.toString() === position_address) return lbPairKey;
    }
  }

  throw new Error(`Position ${position_address} not found in open positions`);
}
