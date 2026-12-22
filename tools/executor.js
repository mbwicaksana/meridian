import { discoverPools, getPoolDetail, getTopCandidates, invalidateDiscoveryCache } from "./screening.js";
import { ceilOrganicScore } from "../organic-score.js";
import { poolEntryBlock, poolEntryMetrics, poolGuardsEnabled } from "../pool-entry-policy.js";
import { formatGmgnScreeningStatus, gmgnDeferredStatus } from "../gmgn-screening-status.js";
import { computeBinsBelow } from "./bins-helper.js";
import {
  getActiveBin,
  deployPosition,
  getMyPositions,
  selectPositionProtectionScan,
  isCurrentProtectionObservation,
  getWalletPositions,
  getPositionPnl,
  claimFees,
  closePosition,
  searchPools,
} from "./dlmm.js";
import { getRawTokenBalance, getWalletBalances, swapToken } from "./wallet.js";
import { studyTopLPers } from "./study.js";
import { addLesson, clearAllLessons, removeLessonsByKeyword, getPerformanceHistory, pinLesson, unpinLesson, listLessons } from "../lessons.js";
import { getTrackedPosition, setPositionInstruction, setClaimCooldown } from "../state.js";
import { normalizeEntryProvenance } from "../base-mint-exposures.js";

import { getPoolMemory, addPoolNote, load as loadPoolMemory, save as savePoolMemory, setBaseMintCooldown } from "../pool-memory.js";
import { addToBlacklist, removeFromBlacklist, listBlacklist } from "../token-blacklist.js";
import { blockDev, unblockDev, listBlockedDevs } from "../dev-blocklist.js";
import { addSmartWallet, removeSmartWallet, listSmartWallets, checkSmartWalletsOnPool } from "../smart-wallets.js";
import { getTokenInfo, getTokenHolders, getTokenNarrative } from "./token.js";
import { config, reloadManagementConfig, reloadScreeningThresholds, MIN_SAFE_BINS_BELOW } from "../config.js";
import { buildScreeningCron } from "../screening-schedule.js";
import { walletWriter } from "../wallet-write.js";
import { evaluateScreeningBlackout, toScreeningBlackoutBlock } from "../screening-blackout.js";
import { normalizeMeteoraTokenAgeEvidence, resolveDeploySizing, sizingConfigFrom } from "../deploy-sizing.js";
import {
  activateOperatorAmountCapability,
  amountToLamports,
  deactivateOperatorAmountCapability,
  inspectOperatorAmountCapability,
} from "./deploy-context.js";
import { getRecentDecisions } from "../decision-log.js";
import {
  classifyOorSide as guardClassifyOorSide,
  computeBelowMovePct as guardComputeBelowMovePct,
  computeTokenInventoryPct as guardComputeTokenInventoryPct,
  computeRangeSignature as guardComputeRangeSignature,
  isReliableObservation as guardIsReliableObservation,
  OOR_SIDE as GUARD_OOR_SIDE,
} from "./continuing-deterioration.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execSync, spawn } from "child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_CONFIG_PATH = process.env.MERIDIAN_USER_CONFIG_PATH || path.join(__dirname, "../user-config.json");
const GMGN_CONFIG_PATH = process.env.MERIDIAN_GMGN_CONFIG_PATH || path.join(__dirname, "../gmgn-config.json");

function atomicWriteJson(filePath, value) {
  const tmpPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2));
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    log("executor_error", `Failed to write ${path.basename(filePath)}: ${err.message}`);
  }
}
const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
const MIN_VOLATILITY_TIMEFRAME = "30m";
const FALLBACK_VOLATILITY_TIMEFRAME = "1h";
const TIMEFRAME_MINUTES = {
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
  "12h": 720,
  "24h": 1440,
};
import { log, logAction } from "../logger.js";
import { notifyDeploy, notifyClose, notifySwap, notifyClaim } from "../telegram.js";

const SENSITIVE_CONFIG_KEYS = new Set([
  "gmgnApiKey",
  "hiveMindApiKey",
  "publicApiKey",
]);

const REDACTED_CONFIG_VALUE = "***redacted***";

function isSensitiveFieldName(key) {
  const normalized = String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
  return normalized === "authorization" || normalized === "cookie" || normalized === "rpcurl" ||
    normalized.includes("apikey") || normalized.includes("privatekey") ||
    normalized.includes("password") || normalized.includes("passphrase") ||
    normalized.includes("secret") || normalized.includes("credential") ||
    normalized.includes("accesstoken") || normalized.includes("refreshtoken") ||
    normalized.includes("bearertoken") || normalized.includes("mnemonic") ||
    normalized.includes("seedphrase") || normalized.endsWith("bottoken") ||
    normalized === "token";
}

export function sanitizeAuditArgs(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => sanitizeAuditArgs(item, seen));

  const sanitized = {};
  for (const key of Object.keys(value)) {
    if (isSensitiveFieldName(key)) {
      sanitized[key] = REDACTED_CONFIG_VALUE;
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) {
      sanitized[key] = "[redacted accessor]";
      continue;
    }
    if (typeof descriptor.value === "string" && /url$/i.test(key)) {
      try {
        const url = new URL(descriptor.value);
        sanitized[key] = url.username || url.password || url.search || url.hash
          ? REDACTED_CONFIG_VALUE
          : descriptor.value;
      } catch {
        sanitized[key] = REDACTED_CONFIG_VALUE;
      }
      continue;
    }
    sanitized[key] = sanitizeAuditArgs(descriptor.value, seen);
  }
  return sanitized;
}

export function sanitizeAuditAction(action) {
  return sanitizeAuditArgs(action);
}

function auditAction(action) {
  logAction(sanitizeAuditAction(action));
}

export function normalizeGmgnBaseUrl(value) {
  const url = new URL(String(value));
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("invalid_https_gmgn_base_url");
  }
  return url.origin;
}

function redactConfigValue(key, value) {
  if (!SENSITIVE_CONFIG_KEYS.has(key)) return value;
  return REDACTED_CONFIG_VALUE;
}

function redactAppliedConfig(applied) {
  return Object.fromEntries(
    Object.entries(applied || {}).map(([key, value]) => [key, redactConfigValue(key, value)]),
  );
}

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function bufferedRawSwapAmount(rawAmount) {
  const balance = BigInt(rawAmount || "0");
  return balance > 1n ? (balance - 1n).toString() : null;
}

export function applyCloseAutoSwapResult(result, swapResult, tokenLabel) {
  if (swapResult?.skipped === true) {
    result.auto_swapped = false;
    result.auto_swap_skipped = swapResult.reason;
    return null;
  }
  if (swapResult?.success === true && swapResult?.tx) {
    result.auto_swapped = true;
    result.auto_swap_tx = swapResult.tx;
    result.auto_swap_note = `Base token already auto-swapped back to SOL (${tokenLabel} → SOL). Do NOT call swap_token again.`;
    if (swapResult.amount_out) result.sol_received = swapResult.amount_out;
    return true;
  }
  if (swapResult?.dry_run === true) {
    result.auto_swapped = false;
    result.auto_swap_dry_run = true;
    return null;
  }
  result.auto_swapped = false;
  result.auto_swap_error = swapResult?.error || "close auto-swap failed after retries";
  return false;
}

export async function swapBaseToSolWithRetry(baseMint, label = "auto-swap", opts = {}) {
  if (!baseMint) return { success: false, error: "missing base mint" };
  const attempts = Math.max(1, Number(opts.attempts ?? config.management.autoSwapRetryAttempts ?? 3));
  const delayMs = Math.max(0, Number(opts.delayMs ?? config.management.autoSwapRetryDelayMs ?? 3000));
  const readBalance = opts.readBalance || getRawTokenBalance;
  const executeSwap = opts.executeSwap || swapToken;
  let lastResult = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    lastResult = await (async () => {
      const balance = await readBalance(baseMint);
      if (!/^\d+$/.test(String(balance?.raw_amount ?? ""))) return { success: false, error: "token_balance_unavailable" };
      const rawAmount = bufferedRawSwapAmount(balance.raw_amount);
      if (!rawAmount) {
        return { success: false, skipped: true, reason: "token_balance_below_atomic_buffer", terminal: true };
      }
      return executeSwap({
        input_mint: baseMint,
        output_mint: "SOL",
        raw_amount: rawAmount,
      });
    })().catch((error) => ({ success: false, error: error.message }));

    if (lastResult?.skipped) {
      log("swap_skip", `${label}: ${lastResult.reason}`);
      return lastResult;
    }
    if (lastResult?.dry_run === true) return lastResult;
    if (lastResult?.success === true && lastResult?.tx) return lastResult;
    if (lastResult?.ambiguous || lastResult?.success === true || lastResult?.tx) {
      return { ...lastResult, success: false, ambiguous: true, error: lastResult?.error || 'missing transaction signature' };
    }

    const message = lastResult?.error || "missing tx or success=false";
    log("swap_warn", `${label} failed (attempt ${attempt}/${attempts}): ${message}`);
    if (lastResult?.terminal === true) break;
    if (attempt < attempts) await sleep(delayMs);
  }

  return lastResult || { success: false, error: `${label} failed after retries` };
}

function getVolatilityTimeframe(sourceTimeframe) {
  const source = String(sourceTimeframe || "").trim();
  const sourceMinutes = TIMEFRAME_MINUTES[source];
  const minMinutes = TIMEFRAME_MINUTES[MIN_VOLATILITY_TIMEFRAME];
  return sourceMinutes != null && sourceMinutes >= minMinutes ? source : MIN_VOLATILITY_TIMEFRAME;
}

function poolDetailTvl(pool) {
  return numberOrNull(pool?.tvl ?? pool?.active_tvl ?? pool?.liquidity);
}

function poolDetailBinStep(pool) {
  return numberOrNull(pool?.dlmm_params?.bin_step ?? pool?.pool_config?.bin_step);
}

function poolDetailFeeActiveTvlRatio(pool) {
  return numberOrNull(pool?.fee_active_tvl_ratio);
}

function poolDetailVolatility(pool) {
  return numberOrNull(pool?.volatility);
}

function isMissingCloseNumber(value) {
  if (value == null) return true;
  if (typeof value === "number") return Number.isNaN(value);
  if (typeof value === "string" && value.trim() === "") return true;
  const parsed = Number(value);
  return Number.isNaN(parsed);
}

function isMissingCloseText(value) {
  return value == null || (typeof value === "string" && value.trim() === "");
}

function firstPresentCloseNumber(...values) {
  for (const value of values) {
    if (!isMissingCloseNumber(value)) return Number(value);
  }
  return null;
}

function firstPresentCloseText(...values) {
  for (const value of values) {
    if (!isMissingCloseText(value)) return String(value);
  }
  return null;
}

function sumCloseNumbers(left, right) {
  if (isMissingCloseNumber(left) || isMissingCloseNumber(right)) return null;
  return Number(left) + Number(right);
}

function shortCloseId(value, length = 8) {
  const text = firstPresentCloseText(value);
  return text ? text.slice(0, length) : null;
}

function getTrackedMinutesHeld(tracked) {
  if (!tracked?.deployed_at) return null;
  const deployedAt = new Date(tracked.deployed_at).getTime();
  if (!Number.isFinite(deployedAt)) return null;
  return Math.max(0, Math.floor((Date.now() - deployedAt) / 60000));
}

async function resolveClosePoolName(poolAddress) {
  if (isMissingCloseText(poolAddress)) {
    return { livePoolName: null, cachedPoolName: null };
  }

  let livePoolName = null;
  let cachedPoolName = null;

  try {
    const livePool = await getPoolDetail({
      pool_address: poolAddress,
      timeframe: config.screening.timeframe || "5m",
    });
    livePoolName = firstPresentCloseText(livePool?.name);
  } catch {
    // Best-effort live metadata lookup only.
  }

  try {
    const poolMemory = loadPoolMemory();
    cachedPoolName = firstPresentCloseText(poolMemory?.[poolAddress]?.name);
  } catch {
    // Best-effort cached metadata lookup only.
  }

  return { livePoolName, cachedPoolName };
}

export async function normalizeCloseNotificationPayload(result, args, overrides = {}) {
  const tracked = overrides.tracked ?? getTrackedPosition(args?.position_address);
  const poolAddress = firstPresentCloseText(result?.pool, tracked?.pool, args?.pool_address);
  const { livePoolName, cachedPoolName } = overrides.poolNames ??
    (result?.pool_name || tracked?.pool_name ? {} : await resolveClosePoolName(poolAddress));
  const trackedClaimedFeesUsd = firstPresentCloseNumber(
    result?.tracked_total_fees_claimed_usd,
    tracked?.total_fees_claimed_usd,
  );
  const initialValueUsd = firstPresentCloseNumber(result?.initial_value_usd, tracked?.initial_value_usd);
  const feesEarnedUsd = firstPresentCloseNumber(
    result?.fees_earned_usd,
    sumCloseNumbers(trackedClaimedFeesUsd, result?.cached_unclaimed_fees_true_usd),
    sumCloseNumbers(trackedClaimedFeesUsd, result?.cached_unclaimed_fees_usd),
  );
  const derivedPnlUsd = sumCloseNumbers(
    sumCloseNumbers(result?.final_value_usd, feesEarnedUsd),
    initialValueUsd == null ? null : -Number(initialValueUsd),
  );
  const pnlUsd = firstPresentCloseNumber(
    result?.pnl_usd,
    result?.pnl_true_usd,
    result?.cached_pnl_true_usd,
    result?.cached_pnl_usd,
    derivedPnlUsd,
  );
  const derivedPnlPct = !isMissingCloseNumber(pnlUsd) && !isMissingCloseNumber(initialValueUsd) && Number(initialValueUsd) !== 0
    ? (Number(pnlUsd) / Number(initialValueUsd)) * 100
    : null;
  const minutesHeld = firstPresentCloseNumber(
    result?.minutes_held,
    getTrackedMinutesHeld(tracked),
  );

  const payload = {
    pair: firstPresentCloseText(
      result?.pool_name,
      tracked?.pool_name,
      livePoolName,
      cachedPoolName,
      shortCloseId(poolAddress),
    ),
    pnlUsd,
    pnlPct: firstPresentCloseNumber(result?.pnl_pct, result?.cached_pnl_pct, derivedPnlPct),
    feesEarnedUsd,
    deployedSol: firstPresentCloseNumber(result?.deployed_sol, tracked?.amount_sol),
    strategy: firstPresentCloseText(result?.strategy, tracked?.strategy),
    minutesHeld: isMissingCloseNumber(minutesHeld) ? null : Math.trunc(Number(minutesHeld)),
    reason: firstPresentCloseText(result?.close_reason, args?.reason),
    triggerReason: firstPresentCloseText(result?.trigger_reason, result?.trigger_snapshot?.trigger_reason, args?.reason),
    triggerPnlPct: firstPresentCloseNumber(result?.trigger_pnl_pct, result?.trigger_snapshot?.trigger_pnl_pct),
    settledReason: firstPresentCloseText(result?.settled_reason, result?.close_reason, args?.reason),
  };

  const missingFields = Object.entries(payload)
    .filter(([key, value]) => (
      key === "pair" || key === "strategy" || key === "reason"
        ? isMissingCloseText(value)
        : key === "triggerReason" || key === "settledReason"
          ? false
          : key === "triggerPnlPct"
            ? false
            : isMissingCloseNumber(value)
    ))
    .map(([key]) => key);

  if (missingFields.length > 0) {
    const positionId = shortCloseId(args?.position_address) || "unknown";
    const poolId = shortCloseId(poolAddress) || "unknown";
    if (overrides.suppressWarnings !== true) {
      log(
        "executor_warn",
        `[CLOSE_NOTIFY_NORMALIZATION_FAILED] Skipping notifyClose for position ${positionId} / pool ${poolId}; missing ${missingFields.join(", ")}`,
      );
    }
    return null;
  }

  return payload;
}

async function fetchFreshPoolDetail(poolAddress, timeframe = "30m") {
  const requestedAt = new Date().toISOString();
  const encodedTimeframe = encodeURIComponent(timeframe);
  const filter = encodeURIComponent(`pool_address=${poolAddress}`);
  const url = `${POOL_DISCOVERY_BASE}/pools?page_size=1&filter_by=${filter}&timeframe=${encodedTimeframe}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Pool Discovery API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  return {
    detail: (data?.data || [])[0] ?? null,
    requestedAt,
    receivedAt: new Date().toISOString(),
  };
}

export function buildMeteoraTokenAgeEvidence(detail, { requestedAt, receivedAt } = {}) {
  return normalizeMeteoraTokenAgeEvidence(detail, { requestedAt, receivedAt });
}

async function validateDeployPoolThresholds(args, deployContext) {
  let detail;
  let receipt;
  const guards = poolGuardsEnabled(config.screening);
  const volatilityTimeframe = guards ? "30m" : getVolatilityTimeframe(config.screening.timeframe);
  try {
    receipt = await fetchFreshPoolDetail(args.pool_address, volatilityTimeframe);
    detail = receipt.detail;
    if (!detail) throw new Error(`Pool ${args.pool_address} not found`);
  } catch (error) {
    return {
      pass: false,
      reason: `Could not verify pool screening thresholds before deploy: ${error.message}`,
    };
  }

  deployContext.poolDetailPreflight = Object.freeze({
    source: "meteora_pool_detail",
    request_started_at: receipt.requestedAt,
    response_received_at: receipt.receivedAt,
    token_x: Object.freeze({
      address: detail?.token_x?.address ?? null,
      created_at: detail?.token_x?.created_at ?? null,
    }),
    tokenAgeEvidence: buildMeteoraTokenAgeEvidence(detail, receipt),
  });
  deployContext.tokenAgeEvidence = deployContext.poolDetailPreflight.tokenAgeEvidence;

  const freshPoolAddress = detail?.pool_address ?? detail?.address ?? detail?.pool;
  if (freshPoolAddress !== args.pool_address) {
    return { pass: false, reason: "Fresh pool preflight identity does not match the requested pool." };
  }
  if (deployContext.entryProvenance && (
    deployContext.entryProvenance.opportunity_candidate_pool !== freshPoolAddress
    || deployContext.entryProvenance.opportunity_candidate_base_mint !== detail?.token_x?.address
  )) {
    return { pass: false, reason: "Trusted opportunity provenance candidate identity does not match the actual deploy preflight." };
  }

  const tvl = poolDetailTvl(detail);
  const rawOrganic = detail.token_x?.organic_score;
  const organic = ceilOrganicScore(rawOrganic);
  log("executor", `[ORGANIC_PREFLIGHT] raw=${organic == null ? "unavailable" : Number(rawOrganic)} score=${organic} rounding=ceil source=meteora min=${config.screening.minOrganic}`);
  const entryRejection = entryQualityRejection({ volume: detail.volume, organic }, config.screening)
    || readStopLossCooldown(detail.token_x?.address, config.screening.stopLossCooldownMinutes);
  if (entryRejection) return { pass: false, reason: entryRejection };
  if (guards) {
    // Never use caller-supplied volume, fee or age. If the pool omits age,
    // the lower deploy check resolves it through the existing GMGN fallback.
    const inputs = poolEntryMetrics(detail, deployContext.tokenAgeEvidence?.token_age_hours);
    const block = poolEntryBlock(inputs, config.screening);
    if (block && block.block_code !== "pool_entry_age_unavailable") {
      return { pass: false, reason: block.reason, preflight: block };
    }
    deployContext.poolEntryPreflight = Object.freeze({ pool: freshPoolAddress, mint: detail.token_x?.address,
      observedAt:receipt.receivedAt, organic_score:organic, ...inputs });
  }
  const minTvl = numberOrNull(config.screening.minTvl);
  const maxTvl = numberOrNull(config.screening.maxTvl);
  if (tvl == null) {
    return {
      pass: false,
      reason: "Could not verify pool TVL before deploy.",
    };
  }
  if (minTvl != null && minTvl > 0 && tvl < minTvl) {
    return {
      pass: false,
      reason: `Pool TVL $${Math.round(tvl).toLocaleString("en-US")} < min $${Math.round(minTvl).toLocaleString("en-US")}.`,
    };
  }
  if (maxTvl != null && maxTvl > 0 && tvl > maxTvl) {
    return {
      pass: false,
      reason: `Pool TVL $${Math.round(tvl).toLocaleString("en-US")} > max $${Math.round(maxTvl).toLocaleString("en-US")}.`,
    };
  }

  const feeActiveTvlRatio = poolDetailFeeActiveTvlRatio(detail);
  const minFeeActiveTvlRatio = numberOrNull(config.screening.minFeeActiveTvlRatio);
  if (
    minFeeActiveTvlRatio != null &&
    minFeeActiveTvlRatio > 0 &&
    (feeActiveTvlRatio == null || feeActiveTvlRatio < minFeeActiveTvlRatio)
  ) {
    return {
      pass: false,
      reason: `Pool fee/active-TVL ${feeActiveTvlRatio ?? "unknown"}% < min ${minFeeActiveTvlRatio}%.`,
    };
  }
  const maxFeeActiveTvlRatio = numberOrNull(config.screening.maxFeeActiveTvlRatio);
  if (
    maxFeeActiveTvlRatio != null &&
    maxFeeActiveTvlRatio > 0 &&
    feeActiveTvlRatio != null &&
    feeActiveTvlRatio > maxFeeActiveTvlRatio
  ) {
    log("executor", `[FEE_TVL_CEILING] REJECT: fee/TVL ${feeActiveTvlRatio}% > max ${maxFeeActiveTvlRatio}% (pool: ${args.pool_address})`);
    return {
      pass: false,
      reason: `Pool fee/active-TVL ${feeActiveTvlRatio}% > max ${maxFeeActiveTvlRatio}%. Over-pumped pool = buying the top.`,
    };
  }

  let volatility = poolDetailVolatility(detail);
  let effectiveVolatilityTimeframe = volatilityTimeframe;

  if ((volatility == null || volatility <= 0) && volatilityTimeframe !== FALLBACK_VOLATILITY_TIMEFRAME) {
    try {
      const fallbackReceipt = await fetchFreshPoolDetail(args.pool_address, FALLBACK_VOLATILITY_TIMEFRAME);
      const fallbackDetail = fallbackReceipt.detail;
      const fallbackPoolAddress = fallbackDetail?.pool_address ?? fallbackDetail?.address ?? fallbackDetail?.pool;
      if (fallbackPoolAddress !== args.pool_address) {
        return { pass: false, reason: "Volatility fallback pool identity does not match the requested pool." };
      }
      const fallbackVolatility = poolDetailVolatility(fallbackDetail);
      if (fallbackVolatility != null && fallbackVolatility > 0) {
        volatility = fallbackVolatility;
        effectiveVolatilityTimeframe = FALLBACK_VOLATILITY_TIMEFRAME;
        log("executor", `[VOLATILITY_FALLBACK] ${volatilityTimeframe} unavailable; using fresh ${effectiveVolatilityTimeframe} volatility ${volatility.toFixed(2)} (pool: ${args.pool_address})`);
      }
    } catch (error) {
      log("executor", `[VOLATILITY_FALLBACK] ${FALLBACK_VOLATILITY_TIMEFRAME} fetch failed for ${args.pool_address}: ${error.message}`);
    }
  }

  if (volatility == null || volatility <= 0) {
    return {
      pass: false,
      reason: `Pool volatility ${volatility ?? "unknown"} is unusable at ${volatilityTimeframe} and ${FALLBACK_VOLATILITY_TIMEFRAME}. Refusing deploy.`,
    };
  }

  // Check volatility ceiling (added for loss prevention)
  const maxVolatility = numberOrNull(config.screening.maxVolatility);
  if (maxVolatility != null && maxVolatility > 0 && volatility > maxVolatility) {
    log("executor", `[VOLATILITY_CEILING] REJECT: volatility ${volatility.toFixed(2)} > max ${maxVolatility} (pool: ${args.pool_address})`);
    return {
      pass: false,
      reason: `Pool volatility ${volatility.toFixed(2)} > max ${maxVolatility}. High volatility = high risk.`,
    };
  } else {
    log("executor", `[VOLATILITY_CEILING] PASS: volatility ${volatility.toFixed(2)} <= max ${maxVolatility || "none"} (pool: ${args.pool_address})`);
  }

  // Check volatility floor (reject low-volatility "dead" pools)
  const minVolatility = numberOrNull(config.screening.minVolatility);
  if (minVolatility != null && minVolatility > 0 && volatility < minVolatility) {
    log("executor", `[VOLATILITY_FLOOR] REJECT: volatility ${volatility.toFixed(2)} < min ${minVolatility} (pool: ${args.pool_address})`);
    return {
      pass: false,
      reason: `Pool volatility ${volatility.toFixed(2)} < min ${minVolatility}. Low volatility = dead pool, unlikely to profit.`,
    };
  } else if (minVolatility != null && minVolatility > 0) {
    log("executor", `[VOLATILITY_FLOOR] PASS: volatility ${volatility.toFixed(2)} >= min ${minVolatility} (pool: ${args.pool_address})`);
  }

  const actualBinStep = poolDetailBinStep(detail);
  const minStep = numberOrNull(config.screening.minBinStep);
  const maxStep = numberOrNull(config.screening.maxBinStep);
  if (actualBinStep == null || actualBinStep <= 0) {
    return {
      pass: false,
      reason: "Could not verify pool bin_step before deploy.",
    };
  }
  if (minStep != null && actualBinStep < minStep) {
    return {
      pass: false,
      reason: `Pool bin_step ${actualBinStep} < min ${minStep}.`,
    };
  }
  if (maxStep != null && actualBinStep > maxStep) {
    return {
      pass: false,
      reason: `Pool bin_step ${actualBinStep} > max ${maxStep}.`,
    };
  }

  args.volatility = volatility;
  args.bin_step = actualBinStep;
  const rangeSource = freezeDeployRangeSource(args);
  if (rangeSource === "auto" && args._skipBinsCompute !== true) {
    let computedBins;
    try {
      computedBins = computeBinsBelow(
        volatility,
        actualBinStep,
        config.strategy.minBinsBelow,
        config.strategy.maxBinsBelow,
        minVolatility ?? 1.5,
        maxVolatility ?? 10,
        config.strategy.autoBinsExtraBelowByStep,
      );
    } catch (error) {
      return { pass: false, reason: `Could not calculate automatic deploy range: ${error.message}` };
    }
    log("executor", `[BINS_AUTO] volatility=${volatility.toFixed(2)} bin_step=${actualBinStep} bins_below=${computedBins} extra_below=${config.strategy.autoBinsExtraBelowByStep?.[String(actualBinStep)] ?? 0}`);
    args.bins_below = computedBins;
  } else {
    log("executor", `[BINS_OVERRIDE] preserved source=${rangeSource} bins_below=${args.bins_below ?? "none"}`);
  }

  return { pass: true };
}

function freezeDeployRangeSource(args) {
  if (args._range_source != null) {
    if (args._range_source === "auto" && Number(args.downside_pct ?? 0) === 0 && Number(args.upside_pct ?? 0) === 0) {
      delete args.downside_pct;
      delete args.upside_pct;
    }
    return args._range_source;
  }
  // Treat bins_below/bins_above values of 0 as "not provided" — the prompt
  // historically accepted "Pass bins_below=0 or omit it" as equivalent to
  // auto-derive, and DeepSeek often picks the literal 0. Without this guard
  // a 0 here flips us into "explicit_bins" → skip volatility compute → the
  // safety check rejects with "0 < minBinsBelow=35".
  const hasExplicitBinsBelow = args.bins_below != null && Number(args.bins_below) > 0;
  const hasExplicitBinsAbove = args.bins_above != null && Number(args.bins_above) > 0;
  const downsideNumber = args.downside_pct == null ? null : Number(args.downside_pct);
  const upsideNumber = args.upside_pct == null ? null : Number(args.upside_pct);
  const allRangeInputsZeroOrOmitted = !hasExplicitBinsBelow && !hasExplicitBinsAbove
    && (downsideNumber == null || downsideNumber === 0)
    && (upsideNumber == null || upsideNumber === 0);
  if (allRangeInputsZeroOrOmitted) {
    delete args.downside_pct;
    delete args.upside_pct;
  }
  const source = args.downside_pct != null
    ? "explicit_percent"
    : hasExplicitBinsBelow || hasExplicitBinsAbove
      ? "explicit_bins"
      : "auto";
  args._range_source = source;
  return source;
}

// Registered by index.js so update_config can restart cron jobs when intervals change
let _cronRestarter = null;
export function registerCronRestarter(fn) { _cronRestarter = fn; }

// Map tool names to implementations
const toolMap = {
  discover_pools: discoverPools,
  get_top_candidates: getTopCandidates,
  get_pool_detail: getPoolDetail,
  get_position_pnl: getPositionPnl,
  get_active_bin: getActiveBin,
  deploy_position: deployPosition,
  get_my_positions: getMyPositions,
  get_wallet_positions: getWalletPositions,
  search_pools: searchPools,
  get_token_info: getTokenInfo,
  get_token_holders: getTokenHolders,
  get_token_narrative: getTokenNarrative,
  add_smart_wallet: addSmartWallet,
  remove_smart_wallet: removeSmartWallet,
  list_smart_wallets: listSmartWallets,
  check_smart_wallets_on_pool: checkSmartWalletsOnPool,
  claim_fees: claimFees,
  close_position: closePosition,
  get_wallet_balance: getWalletBalances,
  swap_token: swapToken,
  get_top_lpers: studyTopLPers,
  study_top_lpers: studyTopLPers,
  set_position_note: ({ position_address, instruction }) => {
    const ok = setPositionInstruction(position_address, instruction || null);
    if (!ok) return { error: `Position ${position_address} not found in state` };
    return { saved: true, position: position_address, instruction: instruction || null };
  },
  self_update: async () => {
    try {
      const result = execSync("git pull", { cwd: process.cwd(), encoding: "utf8" }).trim();
      if (result.includes("Already up to date")) {
        return { success: true, updated: false, message: "Already up to date — no restart needed." };
      }
      // Delay restart so this tool response (and Telegram message) gets sent first
      setTimeout(() => {
        const child = spawn(process.execPath, process.argv.slice(1), {
          detached: true,
          stdio: "inherit",
          cwd: process.cwd(),
        });
        child.unref();
        process.exit(0);
      }, 3000);
      return { success: true, updated: true, message: `Updated! Restarting in 3s...\n${result}` };
    } catch (e) {
      return { success: false, error: e.message };
    }
  },
  get_performance_history: getPerformanceHistory,
  get_recent_decisions: ({ limit } = {}) => ({ decisions: getRecentDecisions(limit || 6) }),
  get_pool_memory: getPoolMemory,
  add_pool_note: addPoolNote,
  add_to_blacklist: addToBlacklist,
  remove_from_blacklist: removeFromBlacklist,
  list_blacklist: listBlacklist,
  block_deployer: blockDev,
  unblock_deployer: unblockDev,
  list_blocked_deployers: listBlockedDevs,
  add_lesson: ({ rule, tags, pinned, role }) => {
    addLesson(rule, tags || [], { pinned: !!pinned, role: role || null });
    return { saved: true, rule, pinned: !!pinned, role: role || "all" };
  },
  pin_lesson:   ({ id }) => pinLesson(id),
  unpin_lesson: ({ id }) => unpinLesson(id),
  list_lessons: ({ role, pinned, tag, limit } = {}) => listLessons({ role, pinned, tag, limit }),
  clear_lessons: ({ mode, keyword }) => {
    if (mode === "all") {
      const n = clearAllLessons();
      log("lessons", `Cleared all ${n} lessons`);
      return { cleared: n, mode: "all" };
    }
    if (mode === "performance") {
      return {
        success: false,
        rejected: true,
        reason: "Performance accounting cannot be cleared at runtime",
      };
    }
    if (mode === "keyword") {
      if (!keyword) return { error: "keyword required for mode=keyword" };
      const n = removeLessonsByKeyword(keyword);
      log("lessons", `Cleared ${n} lessons matching "${keyword}"`);
      return { cleared: n, mode: "keyword", keyword };
    }
    return { error: "invalid mode" };
  },
  update_config: ({ changes, reason = "" }) => {
    // Flat key → config section mapping (covers everything in config.js)
    const CONFIG_MAP = {
      // screening
      screeningSource: ["screening", "source"],
      minFeeActiveTvlRatio: ["screening", "minFeeActiveTvlRatio"],
      maxFeeActiveTvlRatio: ["screening", "maxFeeActiveTvlRatio"],
      excludeHighSupplyConcentration: ["screening", "excludeHighSupplyConcentration"],
      minTvl: ["screening", "minTvl"],
      maxTvl: ["screening", "maxTvl"],
      minVolume: ["screening", "minVolume"],
      minOrganic: ["screening", "minOrganic"],
      minQuoteOrganic: ["screening", "minQuoteOrganic"],
      minHolders: ["screening", "minHolders"],
      minMcap: ["screening", "minMcap"],
      maxMcap: ["screening", "maxMcap"],
      minBinStep: ["screening", "minBinStep"],
      maxBinStep: ["screening", "maxBinStep"],
      maxVolatility: ["screening", "maxVolatility"],
      minVolatility: ["screening", "minVolatility"],
      timeframe: ["screening", "timeframe"],
      category: ["screening", "category"],
      minTokenFeesSol: ["screening", "minTokenFeesSol"],
      avoidPvpSymbols: ["screening", "avoidPvpSymbols"],
      blockPvpSymbols: ["screening", "blockPvpSymbols"],
      maxBundlePct:     ["screening", "maxBundlePct"],
      maxBotHoldersPct: ["screening", "maxBotHoldersPct"],
      maxTop10Pct: ["screening", "maxTop10Pct"],
      allowedLaunchpads: ["screening", "allowedLaunchpads"],
      blockedLaunchpads: ["screening", "blockedLaunchpads"],
      minTokenAgeHours: ["screening", "minTokenAgeHours"],
      maxTokenAgeHours: ["screening", "maxTokenAgeHours"],
      athFilterPct:     ["screening", "athFilterPct"],
      okxFilterEnabled: ["screening", "okxFilterEnabled"],
      requireOkxRiskCheck: ["screening", "requireOkxRiskCheck"],
      blockOkxRugpull: ["screening", "blockOkxRugpull"],
      loneCandidateMinDegen: ["screening", "loneCandidateMinDegen"],
      minFeePerTvl24h: ["management", "minFeePerTvl24h"],
      // management
      minClaimAmount: ["management", "minClaimAmount"],
      autoSwapAfterClaim: ["management", "autoSwapAfterClaim"],
      autoSwapRetryAttempts: ["management", "autoSwapRetryAttempts"],
      autoSwapRetryDelayMs: ["management", "autoSwapRetryDelayMs"],
      outOfRangeBinsToClose: ["management", "outOfRangeBinsToClose"],
      outOfRangeWaitMinutes: ["management", "outOfRangeWaitMinutes"],
      oorCooldownTriggerCount: ["management", "oorCooldownTriggerCount"],
      oorCooldownHours: ["management", "oorCooldownHours"],
      repeatDeployCooldownEnabled: ["management", "repeatDeployCooldownEnabled"],
      repeatDeployCooldownTriggerCount: ["management", "repeatDeployCooldownTriggerCount"],
      repeatDeployCooldownHours: ["management", "repeatDeployCooldownHours"],
      repeatDeployCooldownScope: ["management", "repeatDeployCooldownScope"],
      repeatDeployCooldownMinFeeEarnedPct: ["management", "repeatDeployCooldownMinFeeEarnedPct"],
      minVolumeToRebalance: ["management", "minVolumeToRebalance"],
      stopLossPct: ["management", "stopLossPct"],
      takeProfitPct: ["management", "takeProfitPct"],
      takeProfitFeePct: ["management", "takeProfitPct"],
      trailingTakeProfit: ["management", "trailingTakeProfit"],
      trailingTriggerPct: ["management", "trailingTriggerPct"],
      trailingDropPct: ["management", "trailingDropPct"],
      trailingDropTiers: ["management", "trailingDropTiers"],
      stagnationExitEnabled: ["management", "stagnationExitEnabled"],
      stagnationPeakPct: ["management", "stagnationPeakPct"],
      stagnationMinAgeMinutes: ["management", "stagnationMinAgeMinutes"],
      stagnationMaxAgeMinutes: ["management", "stagnationMaxAgeMinutes"],
      stopLossSuppressPriceFailure: ["management", "stopLossSuppressPriceFailure"],
      pnlSanityMaxDiffPct: ["management", "pnlSanityMaxDiffPct"],
      solMode: ["management", "solMode"],
      minSolToOpen: ["management", "minSolToOpen"],
      deployAmountSol: ["management", "deployAmountSol"],
      gasReserve: ["management", "gasReserve"],
      positionSizePct: ["management", "positionSizePct"],
      minAgeBeforeYieldCheck: ["management", "minAgeBeforeYieldCheck"],
      // smart wallet refresh
      smartWalletRefreshEnabled: ["smartWalletRefresh", "enabled"],
      smartWalletRefreshCronHours: ["smartWalletRefresh", "cronHours"],
      smartWalletRefreshMaxPools: ["smartWalletRefresh", "maxPools"],
      smartWalletRefreshDelayMs: ["smartWalletRefresh", "delayMs"],
      smartWalletRefreshMinKeep: ["smartWalletRefresh", "minKeep"],
      smartWalletRefreshMaxKeep: ["smartWalletRefresh", "maxKeep"],
      // risk
      maxPositions: ["risk", "maxPositions"],
      maxDeployAmount: ["risk", "maxDeployAmount"],
      // schedule
      managementIntervalMin: ["schedule", "managementIntervalMin"],
      screeningIntervalMin: ["schedule", "screeningIntervalMin"],
      screeningOffsetMin: ["schedule", "screeningOffsetMin"],
      healthCheckIntervalMin: ["schedule", "healthCheckIntervalMin"],
      // models
      managementModel: ["llm", "managementModel"],
      screeningModel: ["llm", "screeningModel"],
      generalModel: ["llm", "generalModel"],
      temperature: ["llm", "temperature"],
      maxTokens: ["llm", "maxTokens"],
      maxSteps: ["llm", "maxSteps"],
      // strategy
      strategy:     ["strategy", "strategy"],
      binsBelow:    ["strategy", "maxBinsBelow", ["maxBinsBelow"]],
      minBinsBelow: ["strategy", "minBinsBelow"],
      maxBinsBelow: ["strategy", "maxBinsBelow"],
      defaultBinsBelow: ["strategy", "defaultBinsBelow"],
      maxDownsideCoveragePct: ["strategy", "maxDownsideCoveragePct"],
      // hivemind
      hiveMindUrl: ["hiveMind", "url"],
      agentId: ["hiveMind", "agentId"],
      hiveMindPullMode: ["hiveMind", "pullMode"],
      // meridian api / relay
      agentMeridianApiUrl: ["api", "url"],
      lpAgentRelayEnabled: ["api", "lpAgentRelayEnabled"],
      // pnl / opportunity
      pnlPollIntervalSec: ["pnl", "pollIntervalSec"],
      pnlConfirmTicks: ["pnl", "confirmTicks"],
      pnlDepositCacheTtlSec: ["pnl", "depositCacheTtlSec"],
      pnlDynamicCacheTtlEnabled: ["pnl", "dynamicCacheTtlEnabled"],
      pnlDynamicCacheTtlMinSec: ["pnl", "dynamicCacheTtlMinSec"],
      pnlDynamicCacheTtlMoveThresholdPct: ["pnl", "dynamicCacheTtlMoveThresholdPct"],
      pnlDepositsMissingFallbackEnabled: ["pnl", "depositsMissingFallbackEnabled"],
      pnlDepositsMissingFallbackMaxAgeMin: ["pnl", "depositsMissingFallbackMaxAgeMin"],
      pnlDepositsMissingFallbackFloorPct: ["pnl", "depositsMissingFallbackFloorPct"],
      pnlPositiveExitGraceTicks: ["pnl", "positiveExitGraceTicks"],
      pnlPositiveExitGraceMinDerivedPct: ["pnl", "positiveExitGraceMinDerivedPct"],
      pnlBinSpikeFilterEnabled: ["pnl", "binSpikeFilterEnabled"],
      pnlBinSpikeJumpThresholdPct: ["pnl", "binSpikeJumpThresholdPct"],
      pnlBinSpikeMinPriceChangePct: ["pnl", "binSpikeMinPriceChangePct"],
      pnlBinSpikeConfirmTicks: ["pnl", "binSpikeConfirmTicks"],
      // GMGN screening
      gmgnBaseUrl: ["gmgn", "baseUrl"],
      gmgnInterval: ["gmgn", "interval"],
      gmgnOrderBy: ["gmgn", "orderBy"],
      gmgnDirection: ["gmgn", "direction"],
      gmgnLimit: ["gmgn", "limit"],
      gmgnEnrichLimit: ["gmgn", "enrichLimit"],
      gmgnRequestDelayMs: ["gmgn", "requestDelayMs"],
      gmgnMaxRetries: ["gmgn", "maxRetries"],
      gmgnHoldersLimit: ["gmgn", "holdersLimit"],
      gmgnKlineResolution: ["gmgn", "klineResolution"],
      gmgnKlineLookbackMinutes: ["gmgn", "klineLookbackMinutes"],
      gmgnFilters: ["gmgn", "filters"],
      gmgnPlatforms: ["gmgn", "platforms"],
      gmgnMinMcap: ["gmgn", "minMcap"],
      gmgnMaxMcap: ["gmgn", "maxMcap"],
      gmgnMinVolume: ["gmgn", "minVolume"],
      gmgnMinHolders: ["gmgn", "minHolders"],
      gmgnMinTokenAgeHours: ["gmgn", "minTokenAgeHours"],
      gmgnMaxTokenAgeHours: ["gmgn", "maxTokenAgeHours"],
      gmgnAthFilterPct: ["gmgn", "athFilterPct"],
      gmgnMaxTop10HolderRate: ["gmgn", "maxTop10HolderRate"],
      gmgnMaxBundlerRate: ["gmgn", "maxBundlerRate"],
      gmgnMaxRatTraderRate: ["gmgn", "maxRatTraderRate"],
      gmgnMaxFreshWalletRate: ["gmgn", "maxFreshWalletRate"],
      gmgnMaxDevTeamHoldRate: ["gmgn", "maxDevTeamHoldRate"],
      gmgnMaxBotDegenRate: ["gmgn", "maxBotDegenRate"],
      gmgnMaxSniperCount: ["gmgn", "maxSniperCount"],
      gmgnMaxSniperHoldRate: ["gmgn", "maxSniperHoldRate"],
      gmgnPreferredKolNames: ["gmgn", "preferredKolNames"],
      gmgnPreferredKolMinHoldPct: ["gmgn", "preferredKolMinHoldPct"],
      gmgnDumpKolNames: ["gmgn", "dumpKolNames"],
      gmgnDumpKolMinHoldPct: ["gmgn", "dumpKolMinHoldPct"],
      gmgnRequireKol: ["gmgn", "requireKol"],
      gmgnMinKolCount: ["gmgn", "minKolCount"],
      gmgnMinSmartDegenCount: ["gmgn", "minSmartDegenCount"],
      gmgnMinTotalFeeSol: ["gmgn", "minTotalFeeSol"],
      gmgnIndicatorFilter: ["gmgn", "indicatorFilter"],
      gmgnIndicatorInterval: ["gmgn", "indicatorInterval"],
      gmgnRequireBullishSt: ["gmgn", "indicatorRules", "requireBullishSupertrend"],
      gmgnRejectAtBottom: ["gmgn", "indicatorRules", "rejectAlreadyAtBottom"],
      gmgnRequireAboveSt: ["gmgn", "indicatorRules", "requireAboveSupertrend"],
      gmgnMinRsi: ["gmgn", "indicatorRules", "minRsi"],
      gmgnMaxRsi: ["gmgn", "indicatorRules", "maxRsi"],
      gmgnRequireBbPosition: ["gmgn", "indicatorRules", "requireBbPosition"],
      // chart indicators
      chartIndicatorsEnabled: ["indicators", "enabled", ["chartIndicators", "enabled"]],
      indicatorEntryPreset: ["indicators", "entryPreset", ["chartIndicators", "entryPreset"]],
      indicatorExitPreset: ["indicators", "exitPreset", ["chartIndicators", "exitPreset"]],
      rsiLength: ["indicators", "rsiLength", ["chartIndicators", "rsiLength"]],
      indicatorIntervals: ["indicators", "intervals", ["chartIndicators", "intervals"]],
      indicatorCandles: ["indicators", "candles", ["chartIndicators", "candles"]],
      rsiOversold: ["indicators", "rsiOversold", ["chartIndicators", "rsiOversold"]],
      rsiOverbought: ["indicators", "rsiOverbought", ["chartIndicators", "rsiOverbought"]],
      requireAllIntervals: ["indicators", "requireAllIntervals", ["chartIndicators", "requireAllIntervals"]],
    };

    const applied = {};
    const unknown = [];

    // Build case-insensitive lookup
    const CONFIG_MAP_LOWER = Object.fromEntries(
      Object.entries(CONFIG_MAP).map(([k, v]) => [k.toLowerCase(), [k, v]])
    );
    const STRATEGY_BIN_KEYS = new Set(["binsBelow", "minBinsBelow", "maxBinsBelow", "defaultBinsBelow"]);

    // Numeric config keys that must be validated as finite numbers
    const NUMERIC_CONFIG_KEYS = new Set([
      "maxVolatility", "minVolatility", "minFeeActiveTvlRatio", "maxFeeActiveTvlRatio",
      "minTvl", "maxTvl", "minVolume", "minOrganic", "minQuoteOrganic", "minHolders",
      "minMcap", "maxMcap", "minBinStep", "maxBinStep", "minTokenFeesSol",
      "maxBundlePct", "maxBotHoldersPct", "maxTop10Pct",
      "deployAmountSol", "maxDeployAmount", "maxPositions", "gasReserve",
      "positionSizePct", "minSolToOpen", "outOfRangeBinsToClose", "outOfRangeWaitMinutes",
      "oorCooldownTriggerCount", "oorCooldownHours", "failedOorCooldownHours",
      "minVolumeToRebalance", "stopLossPct", "takeProfitPct", "minFeePerTvl24h",
      "minAgeBeforeYieldCheck", "trailingTriggerPct", "trailingDropPct",
      "stagnationPeakPct", "stagnationMinAgeMinutes", "stagnationMaxAgeMinutes",
      "stopLossSuppressPriceFailure",
      "pnlSanityMaxDiffPct", "minClaimAmount", "minTokenAgeHours", "maxTokenAgeHours",
      "athFilterPct", "emergencyPriceDropPct", "temperature", "maxTokens", "maxSteps",
      "managementIntervalMin", "screeningIntervalMin", "screeningOffsetMin", "healthCheckIntervalMin",
      "repeatDeployCooldownHours", "repeatDeployCooldownTriggerCount",
      "autoSwapRetryAttempts", "autoSwapRetryDelayMs", "loneCandidateMinDegen",
      "pnlPollIntervalSec", "pnlConfirmTicks",
      "pnlDepositCacheTtlSec", "pnlDynamicCacheTtlMinSec", "pnlDynamicCacheTtlMoveThresholdPct",
      "pnlDepositsMissingFallbackMaxAgeMin", "pnlDepositsMissingFallbackFloorPct",
      "pnlPositiveExitGraceTicks", "pnlPositiveExitGraceMinDerivedPct",
      "pnlBinSpikeJumpThresholdPct", "pnlBinSpikeMinPriceChangePct", "pnlBinSpikeConfirmTicks",
      "gmgnMinTokenAgeHours",
    ]);

    // Boolean config keys
    const BOOLEAN_CONFIG_KEYS = new Set([
      "dryRun", "trailingTakeProfit", "stagnationExitEnabled", "stopLossSuppressPriceFailure",
      "smartWalletRefreshEnabled", "avoidPvpSymbols", "blockPvpSymbols",
      "okxFilterEnabled", "requireOkxRiskCheck", "blockOkxRugpull",
      "excludeHighSupplyConcentration", "repeatDeployCooldownEnabled",
      "darwinEnabled", "solMode", "autoSwapAfterClaim", "lpAgentRelayEnabled",
      "pnlDynamicCacheTtlEnabled", "pnlDepositsMissingFallbackEnabled", "pnlBinSpikeFilterEnabled",
    ]);

    for (const [key, val] of Object.entries(changes)) {
      const match = CONFIG_MAP[key] ? [key, CONFIG_MAP[key]] : CONFIG_MAP_LOWER[key.toLowerCase()];
      if (!match) { unknown.push(key); continue; }
      let normalizedVal = val;
      if (SENSITIVE_CONFIG_KEYS.has(match[0]) && (typeof val !== "string" || !val.trim())) {
        log("config", `update_config rejected invalid credential value for key "${key}"`);
        unknown.push(key);
        continue;
      } else if (match[0] === "gmgnBaseUrl") {
        try {
          normalizedVal = normalizeGmgnBaseUrl(val);
        } catch {
          log("config", `update_config rejected invalid HTTPS GMGN base URL for key "${key}"`);
          unknown.push(key);
          continue;
        }
      } else if (STRATEGY_BIN_KEYS.has(match[0])) {
        const numericVal = Number(val);
        if (!Number.isFinite(numericVal)) {
          unknown.push(key);
          continue;
        }
        normalizedVal = Math.max(MIN_SAFE_BINS_BELOW, Math.round(numericVal));
      } else if (NUMERIC_CONFIG_KEYS.has(match[0])) {
        const numericVal = Number(val);
        if (!Number.isFinite(numericVal)) {
          log("config", `update_config rejected — key "${key}" requires a number, got: ${JSON.stringify(val)}`);
          unknown.push(key);
          continue;
        }
        normalizedVal = numericVal;
      } else if (BOOLEAN_CONFIG_KEYS.has(match[0])) {
        if (typeof val === "string") {
          normalizedVal = val === "true" || val === "1";
        } else {
          normalizedVal = Boolean(val);
        }
      }
      applied[match[0]] = normalizedVal;
    }

    if (Object.keys(applied).length === 0) {
      log("config", `update_config failed — unknown keys: ${JSON.stringify(unknown)}, changes: ${JSON.stringify(sanitizeAuditArgs(changes))}`);
      return { success: false, unknown, reason };
    }

    if (applied.screeningIntervalMin != null || applied.screeningOffsetMin != null) {
      try {
        buildScreeningCron(
          applied.screeningIntervalMin ?? config.schedule.screeningIntervalMin,
          applied.screeningOffsetMin ?? config.schedule.screeningOffsetMin,
        );
      } catch (error) {
        return { success: false, rejected: true, reason: error.message };
      }
    }

    // Apply to live config immediately
    for (const [key, val] of Object.entries(applied)) {
      const [section, field, third] = CONFIG_MAP[key];
      const isNestedField = typeof third === "string"; // string = nested subfield, array = persistPath
      if (isNestedField) {
        if (!config[section][field] || typeof config[section][field] !== "object") config[section][field] = {};
        const before = config[section][field][third];
        config[section][field][third] = val;
        log("config", `update_config: config.${section}.${field}.${third} ${redactConfigValue(key, before)} → ${redactConfigValue(key, val)}`);
      } else {
        const before = config[section][field];
        config[section][field] = val;
        log("config", `update_config: config.${section}.${field} ${redactConfigValue(key, before)} → ${redactConfigValue(key, val)} (verify: ${redactConfigValue(key, config[section][field])})`);
      }
    }
    if (
      applied.binsBelow != null ||
      applied.minBinsBelow != null ||
      applied.maxBinsBelow != null ||
      applied.defaultBinsBelow != null
    ) {
      config.strategy.minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW)));
      config.strategy.maxBinsBelow = Math.max(config.strategy.minBinsBelow, Math.round(Number(config.strategy.maxBinsBelow ?? config.strategy.minBinsBelow)));
      config.strategy.defaultBinsBelow = Math.max(
        config.strategy.minBinsBelow,
        Math.min(
          config.strategy.maxBinsBelow,
          Math.round(Number(config.strategy.defaultBinsBelow ?? config.strategy.maxBinsBelow)),
        ),
      );
    }

    // Persist GMGN tuning to gmgn-config.json, and everything else to user-config.json.
    let userConfig = {};
    if (fs.existsSync(USER_CONFIG_PATH)) {
      try { userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8")); } catch { /**/ }
    }
    let gmgnConfig = {};
    if (fs.existsSync(GMGN_CONFIG_PATH)) {
      try { gmgnConfig = JSON.parse(fs.readFileSync(GMGN_CONFIG_PATH, "utf8")); } catch { /**/ }
    }
    let wroteUserConfig = false;
    let wroteGmgnConfig = false;
    for (const [key, val] of Object.entries(applied)) {
      const [section, field, third] = CONFIG_MAP[key] || [];
      const persistPath = Array.isArray(third) ? third : null;
      const nestedField = typeof third === "string" ? third : null;
      if (section === "gmgn") {
        if (nestedField) {
          if (!gmgnConfig[field] || typeof gmgnConfig[field] !== "object") gmgnConfig[field] = {};
          gmgnConfig[field][nestedField] = val;
        } else {
          gmgnConfig[field] = val;
        }
        wroteGmgnConfig = true;
        continue;
      }
      if (Array.isArray(persistPath) && persistPath.length > 0) {
        let target = userConfig;
        for (const part of persistPath.slice(0, -1)) {
          if (!target[part] || typeof target[part] !== "object" || Array.isArray(target[part])) {
            target[part] = {};
          }
          target = target[part];
        }
        target[persistPath[persistPath.length - 1]] = val;
      } else {
        userConfig[key] = val;
      }
      wroteUserConfig = true;
    }
    const tunedAt = new Date().toISOString();
    if (wroteUserConfig) {
      userConfig._lastAgentTune = tunedAt;
      atomicWriteJson(USER_CONFIG_PATH, userConfig);
    }
    if (wroteGmgnConfig) {
      gmgnConfig._lastAgentTune = tunedAt;
      atomicWriteJson(GMGN_CONFIG_PATH, gmgnConfig);
    }

    // Restart cron jobs if intervals changed
    const intervalChanged =
      applied.managementIntervalMin != null ||
      applied.screeningIntervalMin != null ||
      applied.screeningOffsetMin != null ||
      applied.smartWalletRefreshCronHours != null;
    if (intervalChanged && _cronRestarter) {
      _cronRestarter();
      log("config", `Cron restarted — management: ${config.schedule.managementIntervalMin}m, screening: ${config.schedule.screeningIntervalMin}m offset ${config.schedule.screeningOffsetMin}m`);
    }

    // Save as a lesson — but skip ephemeral per-deploy interval changes
    // (managementIntervalMin / screeningIntervalMin change every deploy based on volatility;
    //  the rule is already in the system prompt, storing it 75+ times is pure noise)
    const lessonsKeys = Object.keys(applied).filter(
      k => k !== "managementIntervalMin" && k !== "screeningIntervalMin" && k !== "screeningOffsetMin"
    );
    if (lessonsKeys.length > 0) {
      const summary = lessonsKeys.map(k => `${k}=${redactConfigValue(k, applied[k])}`).join(", ");
      addLesson(`[SELF-TUNED] Changed ${summary} — ${reason}`, ["self_tune", "config_change"]);
    }

    log("config", `Agent self-tuned: ${JSON.stringify(redactAppliedConfig(applied))} — ${reason}`);
    return { success: true, applied: redactAppliedConfig(applied), unknown, reason };
  },
};

// Tools that modify on-chain state (need extra safety checks)
const WRITE_TOOLS = new Set([
  "deploy_position",
  "claim_fees",
  "close_position",
  "swap_token",
]);
const PROTECTED_TOOLS = new Set([
  ...WRITE_TOOLS,
  "self_update",
  "update_config",
]);
const SCREENING_DISCOVERY_TOOLS = new Set(["discover_pools", "get_top_candidates", "search_pools"]);

export const CONTINUING_DETERIORATION_RELEASE_CAPABILITY = Object.freeze({
  continuingDeteriorationClose: false,
  blockCode: "blocked_release_shadow_only",
});

function getStructuredGuardBranches(args) {
  const snapshot = args?.trigger_snapshot;
  return [
    args?.branch,
    args?.trigger_branch,
    args?.decision_code,
    snapshot?.branch,
    snapshot?.trigger_branch,
    snapshot?.decision_code,
  ].filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim());
}

function isCanonicalGuardCloseRequest(args) {
  return getStructuredGuardBranches(args).some((branch) => GUARD_BRANCH_CODES.has(branch));
}

/**
 * Execute a tool call with safety checks and logging.
 */
let deployExecutionBusy = false;

export async function executeTool(name, args = {}, context = {}) {
  const normalizedName = name.replace(/<.*$/, "").replace(/^default_api[._]/, "").trim();
  const execute = () => executeWithContext(name, normalizedName, args, context);
  return WRITE_TOOLS.has(normalizedName) ? walletWriter.run(normalizedName, args.position_address, execute) : execute();
}

async function executeWithContext(name, normalizedName, args, context) {
  if (normalizedName !== "deploy_position") return executeToolUnlocked(name, args, {
    protectionObservation: context.protectionObservation ?? null,
  });
  if (deployExecutionBusy) {
    return { blocked: true, reason: "Another deploy attempt is already active.", block_code: "entry_lock_busy" };
  }
  deployExecutionBusy = true;
  const deployContext = {};
  const amountYLamports = args.amount_y == null ? null : amountToLamports(args.amount_y);
  const amountSolLamports = args.amount_sol == null ? null : amountToLamports(args.amount_sol);
  try {
    if (context.entryProvenance != null) {
      try {
        deployContext.entryProvenance = normalizeEntryProvenance(context.entryProvenance);
      } catch (error) {
        return {
          success: false,
          blocked: true,
          block_code: "invalid_entry_provenance",
          reason: error.message,
        };
      }
    }
    if (args.amount_y != null && args.amount_sol != null && (
      amountYLamports === null || amountSolLamports === null || amountYLamports !== amountSolLamports
    )) {
      return {
        success: false,
        blocked: true,
        block_code: "deploy_amount_alias_conflict",
        reason: "amount_y and amount_sol must represent the same exact lamport amount.",
      };
    }
    const requestedLamports = amountYLamports ?? amountSolLamports;
    if (requestedLamports !== null && activateOperatorAmountCapability(context.operatorAmountCapability, requestedLamports)) {
      deployContext.operatorAmountCapability = context.operatorAmountCapability;
      args.amount_y = requestedLamports / 1_000_000_000;
      delete args.amount_sol;
    } else {
      delete args.amount_y;
      delete args.amount_sol;
    }
    return await executeToolUnlocked(name, args, deployContext);
  } finally {
    deactivateOperatorAmountCapability(context.operatorAmountCapability);
    deployExecutionBusy = false;
  }
}

async function executeToolUnlocked(name, args, deployContext) {
  const startTime = Date.now();

  // Strip model artifacts like "<|channel|>commentary" appended to tool names
  name = name.replace(/<.*$/, "").replace(/^default_api[._]/, "").trim();

  // ─── Validate tool exists ─────────────────
  const fn = toolMap[name];
  if (!fn) {
    const error = `Unknown tool: ${name}`;
    log("error", error);
    return { error };
  }

  if (SCREENING_DISCOVERY_TOOLS.has(name)) {
    const blackoutDecision = evaluateScreeningBlackout();
    const blackoutBlock = toScreeningBlackoutBlock(blackoutDecision);
    if (blackoutBlock) {
      try {
        log("screening_blackout", `SCREENING_BLACKOUT_SKIP ${JSON.stringify({
          event: "SCREENING_BLACKOUT_SKIP",
          caller: `executeTool:${name}`,
          policy_id: blackoutDecision.policy_id,
          block_code: blackoutBlock.block_code,
          timezone: blackoutDecision.timezone,
          evaluated_at: blackoutDecision.evaluated_at,
          local_day: blackoutDecision.local_day,
          local_time: blackoutDecision.local_time,
          window_start_local: blackoutDecision.window_start_local,
          window_end_local: blackoutDecision.window_end_local,
          resumes_at: blackoutDecision.resumes_at,
        })}`);
      } catch { /* telemetry must not affect the block */ }
      try {
        auditAction({ tool: name, args, result: blackoutBlock, duration_ms: Date.now() - startTime, success: false });
      } catch { /* logging failure cannot authorize screening */ }
      return blackoutBlock;
    }
  }

  if (name === "deploy_position") {
    const blackoutDecision = evaluateScreeningBlackout();
    const blackoutBlock = toScreeningBlackoutBlock(blackoutDecision);
    if (blackoutBlock) {
      try {
        log("screening_blackout", `SCREENING_BLACKOUT_DEPLOY_BLOCKED ${JSON.stringify({
          event: "SCREENING_BLACKOUT_DEPLOY_BLOCKED",
          caller: "executeTool",
          policy_id: blackoutDecision.policy_id,
          block_code: blackoutBlock.block_code,
          timezone: blackoutDecision.timezone,
          evaluated_at: blackoutDecision.evaluated_at,
          local_day: blackoutDecision.local_day,
          local_time: blackoutDecision.local_time,
          window_start_local: blackoutDecision.window_start_local,
          window_end_local: blackoutDecision.window_end_local,
          resumes_at: blackoutDecision.resumes_at,
        })}`);
      } catch { /* telemetry must not affect the block */ }
      try {
        auditAction({ tool: name, args, result: blackoutBlock, duration_ms: Date.now() - startTime, success: false });
      } catch { /* logging failure cannot authorize deployment */ }
      return blackoutBlock;
    }
  }

  if (name === "close_position" && isCanonicalGuardCloseRequest(args) &&
      CONTINUING_DETERIORATION_RELEASE_CAPABILITY.continuingDeteriorationClose !== true) {
    const blockCode = CONTINUING_DETERIORATION_RELEASE_CAPABILITY.blockCode;
    log("safety_block", `${name} blocked: ${blockCode}`);
    const result = { blocked: true, reason: blockCode, block_code: blockCode };
    auditAction({
      tool: name,
      args,
      result,
      duration_ms: Date.now() - startTime,
      success: false,
    });
    return result;
  }

  // ─── Pre-execution safety checks ──────────
  if (PROTECTED_TOOLS.has(name)) {
    if (name === "deploy_position") reloadScreeningThresholds();
    reloadManagementConfig();
    const safetyCheck = await runSafetyChecks(name, args, deployContext);
    if (!safetyCheck.pass) {
      log("safety_block", `${name} blocked: ${safetyCheck.reason}`);
      const result = {
        blocked: true,
        reason: safetyCheck.reason,
        ...(safetyCheck.retryable_same_pool === true ? { retryable_same_pool: true } : {}),
        ...(safetyCheck.preflight?.block_code ? { block_code: safetyCheck.preflight.block_code } : {}),
        ...(safetyCheck.preflight ? { preflight: safetyCheck.preflight } : {}),
      };
      if (safetyCheck.preflight?.code === "already_closed") {
        delete result.blocked;
        result.already_closed = true;
      }
      auditAction({
        tool: name,
        args,
        result,
        duration_ms: Date.now() - startTime,
        success: false,
      });
      return result;
    }
  }

  // ─── Execute ──────────────────────────────
  try {
    if (name === "close_position" && deployContext.protectionObservation && !isCurrentProtectionObservation(deployContext.protectionObservation)) {
      return { success: false, blocked: true, reason: "Protection lifecycle changed before close dispatch" };
    }
    const result = await fn(args, deployContext);
    const duration = Date.now() - startTime;
    const success = result?.success !== false && result?.blocked !== true && !result?.error;

    auditAction({
      tool: name,
      args,
      result: summarizeResult(result),
      duration_ms: duration,
      success,
    });

    if (success && !result?.already_accounted && !result?.dry_run) {
      if (name === "swap_token" && result.tx) {
        notifySwap({ inputSymbol: args.input_mint?.slice(0, 8), outputSymbol: args.output_mint === "So11111111111111111111111111111111111111112" || args.output_mint === "SOL" ? "SOL" : args.output_mint?.slice(0, 8), amountIn: result.amount_in, amountOut: result.amount_out, tx: result.tx }).catch(() => {});
      } else if (name === "deploy_position") {
        notifyDeploy({
          pair: result.pool_name || result.pool?.slice(0, 8) || result.pool_address?.slice(0, 8),
          amountSol: result.amount_y ?? result.adjusted_amount_sol ?? result.sizing?.adjusted_amount_sol ?? result.would_deploy?.amount_y,
          strategy: result.strategy,
          position: result.position,
          tx: result.txs?.[0] ?? result.tx,
          rangeCoverage: result.range_coverage,
          binStep: result.bin_step,
          baseFee: result.base_fee,
        }).catch(() => {});
        invalidateDiscoveryCache();
      } else if (name === "close_position") {
        const normalizedClosePayload = await normalizeCloseNotificationPayload(result, args);
        if (normalizedClosePayload) {
          notifyClose(normalizedClosePayload).catch(() => {});
        }
        invalidateDiscoveryCache();
        // Note low-yield closes in pool memory so screener avoids redeploying
        if (args.reason && args.reason.toLowerCase().includes("yield")) {
          const poolAddr = result.pool || args.pool_address;
          if (poolAddr) addPoolNote({ pool_address: poolAddr, note: `Closed: low yield (fee/TVL below threshold) at ${new Date().toISOString().slice(0,10)}` }).catch?.(() => {});
        }
        // Auto-swap base token back to SOL unless user said to hold
        if (!args.skip_swap && result.base_mint) {
          try {
            await walletWriter.resumeClose(args.position_address);
            const tokenLabel = result.base_mint.slice(0, 8);
            log("executor", `Auto-swapping ${tokenLabel} raw wallet balance back to SOL`);
            const swapResult = await swapBaseToSolWithRetry(result.base_mint, "close auto-swap");
            const swapped = applyCloseAutoSwapResult(result, swapResult, tokenLabel);
            if (swapped === false && swapResult?.terminal !== true) {
              log("executor_warn", `Auto-swap after close exhausted retries: ${result.auto_swap_error}`);
            }
          } catch (e) {
            result.auto_swapped = false;
            result.auto_swap_error = e.message;
            log("executor_warn", `Auto-swap after close failed: ${e.message}`);
          }
        }
      } else if (name === "claim_fees") {
        notifyClaim({
          pair: result.pool_name || args.position_address?.slice(0, 8),
          claimedAmountUsd: result.claimed_amount_usd,
          position: result.position,
          autoSwapEnabled: result.auto_swap_enabled,
          tx: result.txs?.[0] ?? result.tx,
        }).catch(() => {});
        setClaimCooldown();

        if (config.management.autoSwapAfterClaim && result.base_mint) {
          try {
            const balances = await getWalletBalances({});
            if (balances.error) {
              log("executor_warn", `Auto-swap after claim skipped: wallet balance lookup failed: ${balances.error}`);
            }
            const token = balances.tokens?.find(t => t.mint === result.base_mint);
            if (token && token.usd >= 0.10) {
              log("executor", `Auto-swapping claimed ${token.symbol || result.base_mint.slice(0, 8)} ($${token.usd.toFixed(2)}) back to SOL`);
              const swapResult = await swapBaseToSolWithRetry(result.base_mint, "claim auto-swap");
              if (swapResult?.dry_run === true || swapResult?.skipped) {
                log("executor", `Auto-swap after claim skipped: ${swapResult.reason ?? 'DRY_RUN'}`);
              } else if (swapResult?.success !== true || !swapResult?.tx) {
                log("executor_warn", `Auto-swap after claim exhausted retries: ${swapResult?.error || "missing transaction signature"}`);
              }
            }
          } catch (e) {
            log("executor_warn", `Auto-swap after claim failed: ${e.message}`);
          }
        }
      }
    }

    return result;
  } catch (error) {
    const duration = Date.now() - startTime;
    const deferred = gmgnDeferredStatus(error);
    if (deferred) {
      auditAction({ tool: name, error: formatGmgnScreeningStatus(error), duration_ms: duration, success: false });
      return { ...deferred, error: formatGmgnScreeningStatus(error), tool: name };
    }

    auditAction({
      tool: name,
      args,
      error: error.message,
      duration_ms: duration,
      success: false,
    });

    // Return error to LLM so it can decide what to do
    return {
      error: error.message,
      tool: name,
    };
  }
}

/**
 * v2.1.0 R13: Executor preflight for continuing-deterioration guard closes.
 * Revalidates the guard decision against fresh on-chain data immediately
 * before transaction submission.  Returns a structured outcome string.
 *
 * @param {object} args - close_position tool args
 * @returns {Promise<string>} one of: pass, blocked_recovered,
 *   blocked_conditions_changed, blocked_stale_or_unreliable,
 *   blocked_episode_mismatch, already_closed, error
 */
const GUARD_BRANCH_CODES = new Set([
  "CONTINUING_DETERIORATION_BELOW_FAST",
  "CONTINUING_DETERIORATION_BELOW_SUSTAINED",
]);

function guardPreflightOutcome(code, details = {}) {
  return { pass: code === "pass", code, ...details };
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getObservationTime(scan, position) {
  const value = position?.observed_at ?? position?.fetched_at ?? scan?.observed_at ?? scan?.fetched_at;
  const time = value == null ? NaN : new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function getGuardInventoryValues(position) {
  let tokenUsd = finiteNumber(position?.token_value_usd ?? position?.pnl_inputs_raw?.x_usd);
  let solUsd = finiteNumber(position?.sol_value_usd ?? position?.pnl_inputs_raw?.y_usd);
  const raw = position?.pnl_inputs_raw;
  if (tokenUsd == null && raw) {
    const amount = finiteNumber(raw.x_human);
    const price = finiteNumber(position?.price_x_usd_raw ?? raw.price_x_usd);
    if (amount != null && amount >= 0 && price != null && price > 0) tokenUsd = amount * price;
  }
  if (solUsd == null && raw) {
    const amount = finiteNumber(raw.y_human);
    const price = finiteNumber(position?.sol_usd_raw ?? raw.sol_usd);
    if (amount != null && amount >= 0 && price != null && price > 0) solUsd = amount * price;
  }
  return { tokenUsd, solUsd };
}

function isCompleteFreshScan(scan, now, maxAgeMs) {
  if (!scan || scan.protection_only === true || scan.error || scan.scan_error || !Array.isArray(scan.positions)) return false;
  if (scan.complete !== true || scan.partial === true || scan._wideRangeIncomplete === true) return false;
  const observedAt = getObservationTime(scan, null);
  return observedAt != null && now - observedAt >= 0 && now - observedAt <= maxAgeMs;
}

function stopLossPreflightOutcome(code, details = {}) {
  return { pass: code === "pass" || code === "not_applicable", code, ...details };
}

function isStructuredStopLossClose(args) {
  const triggerAction = args?.trigger_snapshot?.trigger_action;
  const triggerExitAction = args?.trigger_snapshot?.trigger_exit_action;
  if (triggerAction === "STOP_LOSS" || triggerExitAction === "STOP_LOSS" || args?.exit_action === "STOP_LOSS") return true;
  return typeof triggerAction === "string" && triggerAction.trim() !== "" &&
    /stop[ _-]?loss/i.test(String(args?.reason || args?.trigger_snapshot?.trigger_reason || ""));
}

/** Pure automatic stop-loss close preflight evaluator. */
export function evaluateStopLossClosePreflight({
  args,
  scan,
  stopLossPct,
  now = Date.now(),
  pollIntervalSec = config.pnl?.pollIntervalSec,
}) {
  if (!isStructuredStopLossClose(args)) return stopLossPreflightOutcome("not_applicable");
  if (typeof stopLossPct !== "number" || !Number.isFinite(stopLossPct)) {
    return stopLossPreflightOutcome("blocked_invalid_threshold");
  }
  if (typeof args?.position_address !== "string" || !args.position_address.trim()) {
    return stopLossPreflightOutcome("blocked_malformed_scan");
  }

  const pollMs = Math.max(0, Number(pollIntervalSec) || 0) * 1000;
  const maxAgeMs = Math.max(15_000, 3 * pollMs);
  if (!scan || scan.error || scan.scan_error || !Array.isArray(scan.positions) ||
      scan.complete !== true || scan.scan_complete === false || scan.partial === true ||
      scan._wideRangeIncomplete === true) {
    return stopLossPreflightOutcome("blocked_incomplete_scan");
  }
  if (scan.total_positions != null &&
      (!Number.isSafeInteger(Number(scan.total_positions)) || Number(scan.total_positions) !== scan.positions.length)) {
    return stopLossPreflightOutcome("blocked_malformed_scan");
  }
  if (scan.positions.some((position) => !position || typeof position !== "object" ||
      typeof (position.position ?? position.position_address) !== "string")) {
    return stopLossPreflightOutcome("blocked_malformed_scan");
  }

  const scanTime = getObservationTime(scan, null);
  if (scanTime == null || now - scanTime < 0 || now - scanTime > maxAgeMs) {
    return stopLossPreflightOutcome("blocked_stale_scan");
  }
  const matches = scan.positions.filter((position) =>
    (position.position ?? position.position_address) === args.position_address);
  if (matches.length === 0) return stopLossPreflightOutcome(scan.protection_only === true ? "blocked_incomplete_scan" : "already_closed");
  if (matches.length !== 1) return stopLossPreflightOutcome("blocked_malformed_scan");

  const position = matches[0];
  if (position.deposits_missing_raw || position.deposits_missing || position.pnl_fallback ||
      (config.management?.stopLossSuppressPriceFailure && (position.price_missing_raw || position.price_missing || position.valuation_complete === false))) {
    return stopLossPreflightOutcome("blocked_missing_pnl");
  }
  if (position.scan_complete === false || position.scan_error) return stopLossPreflightOutcome("blocked_incomplete_scan");
  const positionTime = getObservationTime(scan, position);
  if (positionTime == null || now - positionTime < 0 || now - positionTime > maxAgeMs) {
    return stopLossPreflightOutcome("blocked_stale_position");
  }
  if (typeof position.pnl_pct !== "number" || !Number.isFinite(position.pnl_pct)) {
    return stopLossPreflightOutcome("blocked_missing_pnl");
  }
  if (position.pnl_pct > stopLossPct) {
    return stopLossPreflightOutcome("blocked_recovered", {
      pnl_pct: position.pnl_pct,
      stop_loss_pct: stopLossPct,
    });
  }
  return stopLossPreflightOutcome("pass", {
    pnl_pct: position.pnl_pct,
    stop_loss_pct: stopLossPct,
    pnl_pct_suspicious: position.pnl_pct_suspicious === true,
  });
}

/** Reload policy and obtain an authoritative scan for automatic stop-loss closes. */
export async function stopLossClosePreflight(args, closeContext = {}) {
  const reload = reloadManagementConfig();
  if (!reload?.accepted || typeof reload.stopLossPct !== "number" || !Number.isFinite(reload.stopLossPct)) {
    return evaluateStopLossClosePreflight({ args, scan: null, stopLossPct: null });
  }
  try {
    const walletScan = await getMyPositions({ force: true, silent: true });
    // Only this present target may use protection evidence. The wallet scan
    // remains incomplete for entry and cannot prove another position absent.
    const scan = selectPositionProtectionScan(walletScan, args?.position_address);
    const protectedTarget = scan?.protection_only === true ? scan.positions.find(p => p.position === args?.position_address) : null;
    if (protectedTarget) closeContext.protectionObservation ??= protectedTarget;
    return evaluateStopLossClosePreflight({
      args,
      scan,
      stopLossPct: reload.stopLossPct,
      pollIntervalSec: config.pnl?.pollIntervalSec,
    });
  } catch (error) {
    return stopLossPreflightOutcome("blocked_incomplete_scan", { error: error.message });
  }
}

/** Pure, structured continuing-deterioration close preflight evaluator. */
export function evaluateGuardClosePreflight({
  args,
  tracked,
  scan,
  guardConfig,
  minSafeBinsBelow = MIN_SAFE_BINS_BELOW,
  minBinStep = null,
  maxBinStep = null,
  canonicalObservation = null,
  pollIntervalSec = config.pnl?.pollIntervalSec,
  now = Date.now(),
}) {
  const ts = args?.trigger_snapshot;
  const structuredBranches = getStructuredGuardBranches(args);
  const branch = structuredBranches[0];
  if (!GUARD_BRANCH_CODES.has(branch) || structuredBranches.some((value) => value !== branch)) {
    return guardPreflightOutcome("blocked_invalid_branch");
  }
  if (!guardConfig || guardConfig.continuingDeteriorationMode !== "live") {
    return guardPreflightOutcome("blocked_conditions_changed");
  }

  const identityFields = [
    "trigger_episode_id",
    "trigger_range_signature",
    "trigger_config_revision",
    "trigger_id",
  ];
  const missingIdentityFields = identityFields.filter((key) => typeof ts?.[key] !== "string" || !ts[key].trim());
  if (!args?.position_address || missingIdentityFields.length > 0) {
    return guardPreflightOutcome("blocked_missing_identity", { missing_identity_fields: missingIdentityFields });
  }
  const observation = canonicalObservation ?? scan;
  const configuredPollMs = Math.max(0, Number(pollIntervalSec) || 0) * 1000;
  const maxAgeMs = Math.max(15_000, 3 * configuredPollMs);
  if (!isCompleteFreshScan(observation, now, maxAgeMs)) return guardPreflightOutcome("blocked_stale_or_unreliable");

  const freshPos = observation.positions.find((position) =>
    (position.position ?? position.position_address) === args.position_address);
  if (!freshPos) return guardPreflightOutcome("already_closed");
  if (!tracked || !tracked.far_below_episode_id) return guardPreflightOutcome("blocked_episode_mismatch");

  const activeBin = Number(freshPos.active_bin);
  const lowerBin = Number(freshPos.lower_bin);
  const upperBin = Number(freshPos.upper_bin);
  const binStep = finiteNumber(freshPos.bin_step ?? tracked.bin_step);
  const width = upperBin - lowerBin;
  if (!Number.isSafeInteger(activeBin) || !Number.isSafeInteger(lowerBin) || !Number.isSafeInteger(upperBin) ||
      lowerBin >= upperBin || width < Number(minSafeBinsBelow) ||
      binStep == null || binStep <= 0) {
    return guardPreflightOutcome("blocked_stale_or_unreliable");
  }
  const safeMinBinStep = finiteNumber(minBinStep);
  const safeMaxBinStep = finiteNumber(maxBinStep);
  if ((safeMinBinStep != null && binStep < safeMinBinStep) || (safeMaxBinStep != null && binStep > safeMaxBinStep)) {
    return guardPreflightOutcome("blocked_conditions_changed");
  }
  if (guardClassifyOorSide({ active_bin: activeBin, lower_bin: lowerBin, upper_bin: upperBin }) !== GUARD_OOR_SIDE.OOR_BELOW) {
    return guardPreflightOutcome("blocked_recovered");
  }

  const freshRangeSignature = guardComputeRangeSignature({ lower_bin: lowerBin, upper_bin: upperBin, bin_step: binStep });
  if (!freshRangeSignature || ts.trigger_range_signature !== freshRangeSignature ||
      tracked.far_below_range_signature !== freshRangeSignature) {
    return guardPreflightOutcome("blocked_episode_mismatch");
  }
  if (ts.trigger_episode_id !== tracked.far_below_episode_id ||
      ts.trigger_config_revision !== tracked.far_below_config_revision ||
      ts.trigger_config_revision !== guardConfig._revision) {
    return guardPreflightOutcome("blocked_episode_mismatch");
  }

  const observationTime = getObservationTime(observation, freshPos);
  const inventory = getGuardInventoryValues(freshPos);
  const reliablePosition = {
    ...freshPos,
    bin_step: binStep,
    token_value_usd: inventory.tokenUsd,
    sol_value_usd: inventory.solUsd,
  };
  if (observationTime == null || now - observationTime < 0 ||
      now - observationTime > maxAgeMs || !guardIsReliableObservation(reliablePosition)) {
    return guardPreflightOutcome("blocked_stale_or_unreliable");
  }
  const raw = freshPos.pnl_inputs_raw;
  if (observation.source === "rpc" && (!raw || finiteNumber(raw.x_human) == null || finiteNumber(raw.y_human) == null ||
      finiteNumber(freshPos.price_x_usd_raw ?? raw.price_x_usd) == null ||
      finiteNumber(freshPos.sol_usd_raw ?? raw.sol_usd) == null)) {
    return guardPreflightOutcome("blocked_stale_or_unreliable");
  }
  const tokenInventoryPct = guardComputeTokenInventoryPct({
    token_value_usd: inventory.tokenUsd,
    sol_value_usd: inventory.solUsd,
  });
  if (tokenInventoryPct == null) return guardPreflightOutcome("blocked_stale_or_unreliable");

  const movePct = guardComputeBelowMovePct(activeBin, lowerBin, binStep);
  if (movePct == null || movePct < Number(guardConfig.farBelowWatchMovePct)) {
    return guardPreflightOutcome("blocked_recovered");
  }
  if (tokenInventoryPct < Number(guardConfig.farBelowMinTokenInventoryPct)) {
    return guardPreflightOutcome("blocked_conditions_changed");
  }

  const baselineMovePct = finiteNumber(tracked.far_below_baseline_move_pct);
  const baselinePnlPct = finiteNumber(tracked.far_below_baseline_pnl_pct);
  const baselineAt = tracked.far_below_baseline_at == null ? NaN : new Date(tracked.far_below_baseline_at).getTime();
  const lastRecoveryAt = tracked.far_below_last_meaningful_recovery_at == null
    ? null
    : new Date(tracked.far_below_last_meaningful_recovery_at).getTime();
  const currentPnlPct = finiteNumber(freshPos.pnl_pct);
  if (baselineMovePct == null || baselinePnlPct == null || currentPnlPct == null || !Number.isFinite(baselineAt) ||
      (Number.isFinite(lastRecoveryAt) && lastRecoveryAt > baselineAt) ||
      Number(tracked.far_below_baseline_adverse_update_count ?? 0) < Number(guardConfig.farBelowConfirmTicks)) {
    return guardPreflightOutcome("blocked_conditions_changed");
  }

  const isFast = branch === "CONTINUING_DETERIORATION_BELOW_FAST";
  const windowMs = Number(isFast ? guardConfig.farBelowFastWindowMinutes : guardConfig.farBelowSustainedWindowMinutes) * 60000;
  const elapsedMs = now - baselineAt;
  const fastCandidateAt = tracked.far_below_fast_candidate_created_at == null
    ? null
    : new Date(tracked.far_below_fast_candidate_created_at).getTime();
  const validFastCandidate = Number.isFinite(fastCandidateAt) &&
    fastCandidateAt >= baselineAt && fastCandidateAt <= baselineAt + windowMs;
  if ((isFast && elapsedMs > windowMs && !validFastCandidate) || (!isFast && elapsedMs < windowMs)) {
    return guardPreflightOutcome("blocked_conditions_changed");
  }
  const requiredMove = Number(isFast
    ? guardConfig.farBelowFastAdditionalMovePctPoints
    : guardConfig.farBelowSustainedAdditionalMovePctPoints);
  const requiredPnlDrop = Number(isFast
    ? guardConfig.farBelowFastPnlDropPctPoints
    : guardConfig.farBelowSustainedPnlDropPctPoints);
  if (movePct - baselineMovePct < requiredMove || baselinePnlPct - currentPnlPct < requiredPnlDrop) {
    return guardPreflightOutcome("blocked_conditions_changed");
  }

  return guardPreflightOutcome("pass", { branch, move_pct: movePct, token_inventory_pct: tokenInventoryPct });
}

export async function guardClosePreflight(args) {
  try {
    reloadManagementConfig();
    const guardConfig = config.continuingDeterioration;
    const scan = await getMyPositions({ force: true, silent: true });
    const freshPosition = scan?.positions?.find((position) => position.position === args.position_address);
    if (freshPosition && finiteNumber(freshPosition.bin_step) == null && freshPosition.pool) {
      const { detail } = await fetchFreshPoolDetail(freshPosition.pool, config.screening.timeframe || "5m");
      freshPosition.bin_step = poolDetailBinStep(detail);
    }
    return evaluateGuardClosePreflight({
      args,
      tracked: getTrackedPosition(args.position_address),
      scan,
      guardConfig,
      minSafeBinsBelow: MIN_SAFE_BINS_BELOW,
      minBinStep: config.screening?.minBinStep,
      maxBinStep: config.screening?.maxBinStep,
    });
  } catch (err) {
    log("executor_error", `Guard preflight error: ${err.message}`);
    return guardPreflightOutcome("error");
  }
}

/**
 * Run safety checks before executing write operations.
 */
async function runSafetyChecks(name, args, deployContext = {}) {
  switch (name) {
    case "close_position": {
      // v2.1.0 R13: Continuing-deterioration guard preflight
      const structuredBranches = getStructuredGuardBranches(args);
      const isGuardClose = structuredBranches.some((branch) => GUARD_BRANCH_CODES.has(branch));

      if (structuredBranches.length > 0 && !isGuardClose) {
        return { pass: false, reason: "Continuing-deterioration guard close blocked: blocked_invalid_branch" };
      }

      if (isGuardClose) {
        const preflight = await guardClosePreflight(args);
        if (!preflight.pass) {
          return {
            pass: false,
            reason: `Continuing-deterioration guard close blocked: ${preflight.code}`,
            preflight,
          };
        }
        return { pass: true };
      }

      if (!isStructuredStopLossClose(args)) return { pass: true };
      const preflight = await stopLossClosePreflight(args, deployContext);
      if (!preflight.pass) {
        return {
          pass: false,
          reason: `Stop-loss close blocked: ${preflight.code}`,
          preflight,
        };
      }
      deployContext.stopLoss = true;
      return { pass: true };
    }

    case "deploy_position": {
      freezeDeployRangeSource(args);
      for (const [field, value] of [["downside_pct", args.downside_pct], ["upside_pct", args.upside_pct]]) {
        if (value != null && (!Number.isFinite(Number(value)) || Number(value) <= 0)) {
          return { pass: false, reason: `${field} must be a positive number when provided.`, retryable_same_pool: true };
        }
      }
      for (const [field, value] of [["bins_below", args.bins_below], ["bins_above", args.bins_above]]) {
        if (value != null && Number(value) < 0) {
          return { pass: false, reason: `${field} cannot be negative.`, retryable_same_pool: true };
        }
      }
      const incomingRangeSource = freezeDeployRangeSource(args);
      const poolThresholds = await validateDeployPoolThresholds(args, deployContext);
      if (!poolThresholds.pass) return poolThresholds;

      // Reject pools with bin_step out of configured range
      const minStep = config.screening.minBinStep;
      const maxStep = config.screening.maxBinStep;
      if (args.bin_step != null && (args.bin_step < minStep || args.bin_step > maxStep)) {
        return {
          pass: false,
          reason: `bin_step ${args.bin_step} is outside the allowed range of [${minStep}-${maxStep}].`,
        };
      }

      const deployAmountY = Number(args.amount_y ?? args.amount_sol ?? config.management.deployAmountSol);
      const deployAmountX = Number(args.amount_x ?? 0);
      if (Number.isFinite(deployAmountX) && deployAmountX > 0) {
        return {
          pass: false,
          reason: "This agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.",
        };
      }
      const requestedBinsBelow = Number(args.bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow);
      const requestedBinsAbove = Number(args.bins_above ?? 0);
      const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
      const isSingleSidedSol = deployAmountY > 0 && deployAmountX <= 0;
      const requestedTotalBins = requestedBinsBelow + requestedBinsAbove;
      args._range_source = incomingRangeSource;
      const downsideRaw = args.downside_pct == null ? null : Number(args.downside_pct);
      const upsideRaw = args.upside_pct == null ? null : Number(args.upside_pct);
      if ((args.downside_pct != null && !Number.isFinite(downsideRaw)) || (args.upside_pct != null && !Number.isFinite(upsideRaw))) {
        return {
          pass: false,
          reason: "downside_pct/upside_pct must be valid numbers when provided.",
        };
      }
      const hasDownsidePct = Number.isFinite(downsideRaw) && downsideRaw > 0;
      const hasUpsidePct = Number.isFinite(upsideRaw) && upsideRaw > 0;
      const usePctRange = hasDownsidePct || hasUpsidePct;
      const requestedVolatility = args.volatility == null ? null : Number(args.volatility);
      if (args.volatility != null && (!Number.isFinite(requestedVolatility) || requestedVolatility <= 0)) {
        return {
          pass: false,
          reason: `volatility ${args.volatility} is invalid. Refusing deploy because the volatility feed is unusable.`,
        };
      }
      if (
        !usePctRange &&
        (
          !Number.isFinite(requestedBinsBelow) ||
          !Number.isFinite(requestedBinsAbove) ||
          !Number.isInteger(requestedBinsBelow) ||
          !Number.isInteger(requestedBinsAbove) ||
          requestedBinsBelow < 0 ||
          requestedBinsAbove < 0 ||
          requestedTotalBins < minBinsBelow
        )
      ) {
        return {
          pass: false,
          reason: `deploy range ${requestedTotalBins} total bins is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
      }
      if (
        isSingleSidedSol &&
        !hasDownsidePct &&
        (!Number.isFinite(requestedBinsBelow) || !Number.isInteger(requestedBinsBelow) || requestedBinsBelow < minBinsBelow)
      ) {
        return {
          pass: false,
          reason: `bins_below ${args.bins_below ?? "missing"} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
      }
      if (
        isSingleSidedSol &&
        !hasUpsidePct &&
        (!Number.isFinite(requestedBinsAbove) || !Number.isInteger(requestedBinsAbove) || requestedBinsAbove !== 0)
      ) {
        return {
          pass: false,
          reason: "Single-side SOL deploy must use bins_above=0.",
        };
      }

      // One definitive scan authorizes count, duplicate checks, and sizing.
      const [positions, balance] = await Promise.all([
        getMyPositions({ force: true }),
        getWalletBalances(),
      ]);
      if (positions?.protection_only === true) {
        return { pass: false, reason: "Deploy sizing blocked: position_scan_incomplete." };
      }
      const capturedAt = new Date().toISOString();
      const explicitCapability = inspectOperatorAmountCapability(deployContext.operatorAmountCapability);
      const explicitAmount = explicitCapability !== null;
      const sizing = resolveDeploySizing(balance, positions, sizingConfigFrom(config), capturedAt);
      if (!explicitAmount) {
        if (sizing.status === "blocked") {
          log("deploy_sizing", JSON.stringify({
            event: "deploy_sizing",
            ...sizing,
            wallet: balance?.wallet ? `${balance.wallet.slice(0, 6)}...${balance.wallet.slice(-6)}` : null,
          }));
          return { pass: false, reason: `Deploy sizing blocked: ${sizing.block_code}.`, preflight: sizing };
        }
        args._sizing = sizing;
      } else if (sizing.block_code === "sizing_config_invalid" ||
          sizing.block_code === "position_scan_incomplete" ||
          sizing.block_code === "position_scan_wallet_mismatch" ||
          sizing.block_code === "position_identity_invalid" ||
          sizing.block_code === "wallet_balance_invalid" ||
          sizing.block_code === "max_positions_reached") {
        return { pass: false, reason: `Explicit deploy blocked: ${sizing.block_code}.`, preflight: sizing };
      } else {
        args._sizing = { status: "explicit_override_diagnostic", amount_sol: explicitCapability.lamports / 1_000_000_000 };
      }

      if (positions.total_positions >= config.risk.maxPositions) {
        return {
          pass: false,
          reason: `Max positions (${config.risk.maxPositions}) reached. Close a position first.`,
        };
      }
      const alreadyInPool = positions.positions.some(
        (p) => p.pool === args.pool_address
      );
      if (alreadyInPool) {
        return {
          pass: false,
          reason: `Already have an open position in pool ${args.pool_address}. Cannot open duplicate.`,
        };
      }

      // Block same base token across different pools
      if (args.base_mint) {
        const alreadyHasMint = positions.positions.some(
          (p) => p.base_mint === args.base_mint
        );
        if (alreadyHasMint) {
          return {
            pass: false,
            reason: `Already holding base token ${args.base_mint} in another pool. One position per token only.`,
          };
        }
      }

      // Check amount limits
      const amountY = explicitAmount ? args.amount_y ?? args.amount_sol : sizing.amount_sol;
      if (amountY <= 0) {
        return {
          pass: false,
          reason: `Must provide a positive SOL amount (amount_y).`,
        };
      }

      const minDeploy = Math.max(0.1, config.management.deployAmountSol);
      if (amountY < minDeploy) {
        return {
          pass: false,
          reason: `Amount ${amountY} SOL is below the minimum deploy amount (${minDeploy} SOL). Use at least ${minDeploy} SOL.`,
        };
      }
      if (amountY > config.risk.maxDeployAmount) {
        return {
          pass: false,
          reason: `SOL amount ${amountY} exceeds maximum allowed per position (${config.risk.maxDeployAmount}).`,
        };
      }

      // Check SOL balance
      if (process.env.DRY_RUN !== "true") {
        const gasReserve = config.management.gasReserve;
        const minRequired = amountY + gasReserve;
        if (balance.sol_lamports != null
            ? !Number.isSafeInteger(balance.sol_lamports) || balance.sol_lamports < Math.round(amountY*1e9) + Math.ceil(gasReserve*1e9)
            : balance.sol < minRequired) {
          return {
            pass: false,
            reason: `Insufficient SOL: have ${balance.sol} SOL, need ${minRequired} SOL (${amountY} deploy + ${gasReserve} gas reserve).`,
          };
        }
      }

      return { pass: true };
    }

    case "swap_token": {
      // Validate swap amount is reasonable
      const swapAmount = Number(args.amount ?? 0);
      if (!Number.isFinite(swapAmount) || swapAmount <= 0) {
        return { pass: false, reason: "swap_token: amount must be a positive number" };
      }
      // Block swaps exceeding safety limits (prevents draining wallet via swap)
      const outputMint = String(args.output_mint || "").toUpperCase();
      const inputMint = String(args.input_mint || "").toUpperCase();
      const isSolInput = inputMint === "SOL" || inputMint === "SO11111111111111111111111111111111";
      const isSolOutput = outputMint === "SOL" || outputMint === "SO11111111111111111111111111111111";
      if (isSolInput) {
        const maxSwapSol = config.risk.maxDeployAmount * 2;
        if (swapAmount > maxSwapSol) {
          return { pass: false, reason: `swap_token: SOL amount ${swapAmount} exceeds safety limit (${maxSwapSol}). Use manual swap.` };
        }
      } else if (!isSolOutput) {
        // Non-SOL → non-SOL swaps are blocked — only allow SOL↔token swaps
        return { pass: false, reason: "swap_token: only SOL↔token swaps are allowed (input or output must be SOL)" };
      }
      return { pass: true };
    }

    case "update_config": {
      // Block LLM from changing safety-critical fields
      const BLOCKED_CONFIG_KEYS = new Set([
        "maxDeployAmount", "maxPositions", "gasReserve",
        "fixedSlotAllocation", "youngLowMarketCapGuard", "youngRepeatExposureCap", "firstExposureSizing", "repeatExposureRiskSizing",
        "positionDepthRatio", "sellPressureDepthRatio", "dailyRealizedLossLimit", "portfolioRiskBudget",
        "deployAmountSol", "positionSizePct", "minSolToOpen",
        "stopLossPct",
        "takeProfitPct", "takeProfitFeePct",
        "trailingTakeProfit", "trailingTriggerPct", "trailingDropPct", "trailingDropTiers", "ageBasedTrailing",
        "stagnationExitEnabled", "stagnationPeakPct", "stagnationMinAgeMinutes", "stagnationMaxAgeMinutes",
        "stopLossSuppressPriceFailure",
        "minFeePerTvl24h", "outOfRangeWaitMinutes",
        "minAgeBeforeYieldCheck", "pnlSanityMaxDiffPct",
        "maxVolatility", "minVolatility", "minFeeActiveTvlRatio",
        "okxFilterEnabled", "requireOkxRiskCheck", "blockOkxRugpull", "athFilterPct", "gmgnAthFilterPct",
        "lpAgentRelayEnabled", "solMode",
      ]);
      const changes = args.changes || {};
      const minimumAgeKeys = new Set(["mintokenagehours", "gmgnmintokenagehours"]);
      const loweredMinimumAge = Object.entries(changes).find(([key, value]) => (
        minimumAgeKeys.has(key.toLowerCase()) && (!Number.isFinite(Number(value)) || Number(value) < 6)
      ));
      if (loweredMinimumAge) {
        return {
          pass: false,
          reason: `Cannot lower ${loweredMinimumAge[0]} below the mandatory 6 hour minimum.`,
        };
      }
      // Case-insensitive check: normalize key to lowercase before comparing
      const blockedLower = new Set([...BLOCKED_CONFIG_KEYS].map((k) => k.toLowerCase()));
      const blocked = Object.keys(changes).filter((k) => blockedLower.has(k.toLowerCase()));
      if (blocked.length > 0) {
        return {
          pass: false,
          reason: `Cannot modify safety-critical config keys via LLM: ${blocked.join(", ")}. Use manual /setcfg command.`,
        };
      }
      return { pass: true };
    }

    case "self_update": {
      if (process.env.ALLOW_SELF_UPDATE !== "true") {
        return {
          pass: false,
          reason: "self_update is disabled by default. Set ALLOW_SELF_UPDATE=true locally if you really want to enable it.",
        };
      }
      if (!process.stdin.isTTY) {
        return {
          pass: false,
          reason: "self_update is only allowed from a local interactive TTY session, not from Telegram or background automation.",
        };
      }
      return { pass: true };
    }

    default:
      return { pass: true };
  }
}

/**
 * Summarize a result for logging (truncate large responses).
 */
function summarizeResult(result) {
  const str = JSON.stringify(result);
  if (str.length > 1000) {
    return str.slice(0, 1000) + "...(truncated)";
  }
  return result;
}
import { entryQualityRejection, readStopLossCooldown } from "../entry-tightening.js";
