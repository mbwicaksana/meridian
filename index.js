import "./envcrypt.js";
import cron from "node-cron";
import readline from "readline";
import path from "path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "url";
import { agentLoop } from "./deterministic-runtime.js";
import { buildPnlTickSnapshot, log, logSnapshot, writeGuardEvent } from "./logger.js";
import { getMyPositions, trackedPositionIdentity, getActiveBin, getWalletAddress, getExposureEntryAdmissionStatus, reconcileExposureAdmission, reconcilePendingCloseAccounting, applyLiveDeployReservations, selectPositionProtectionScan, isCurrentProtectionObservation } from "./tools/dlmm.js";
import { walletWriter, exitPriority } from "./wallet-write.js";
import { closeCondition } from './close-priority.js';
import { setCloseFeeRetry } from './state.js';
import { findExposureAttemptByPosition, getLiveReservationSummary, loadExposureLedger } from "./base-mint-exposures.js";
import { getWalletBalances } from "./tools/wallet.js";
import { assertCandidateGenerationCurrent, degenScore, getLaunchpadRejectReason, getTopCandidates, invalidateDiscoveryCache } from "./tools/screening.js";
import { assertGmgnAvailable } from "./tools/gmgn.js";
import { formatGmgnScreeningStatus, gmgnDeferredStatus } from "./gmgn-screening-status.js";
import { formatGmgnCandidateForPrompt } from "./tools/gmgn.js";
import { config, reloadManagementConfig } from "./config.js";
import { resolveDeploySizing, sizingConfigFrom } from "./deploy-sizing.js";
import { createWalletSnapshots, readWalletBaseline } from './wallet-snapshots.js';
import { observeFlatWallet } from './wallet-observation.js';
import { PublicKey } from '@solana/web3.js';
import { withDeployRpcTimeout } from './deploy-transaction-reliability.js';
import { createDailyLossObserver } from './daily-loss-shadow.js';
import { getPerformanceSummary, listPerformancePending } from "./lessons.js";
import { executeTool, registerCronRestarter } from "./tools/executor.js";
import { buildScreeningCron } from "./screening-schedule.js";
import {
  startPolling,
  stopPolling,
  sendMessage,
  sendMessageChunks,
  sendMessageWithButtons,
  sendHTML,
  editMessage,
  editMessageWithButtons,
  answerCallbackQuery,
  notifyOutOfRange,
  isEnabled as telegramEnabled,
  createLiveMessage,
} from "./telegram.js";
import { generateBriefing } from "./briefing.js";
import { buildPortfolioSnapshot, formatPortfolioReport, validatePortfolioSnapshot, partialPortfolioReport } from "./portfolio-report.js";
import { getLastBriefingDate, setLastBriefingDate, getPortfolioReportSnapshot, setPortfolioReportSnapshot, getTrackedPosition, getTrackedPositions, setPositionInstruction, setPendingCloseTrigger, updateLowestPnlObservation, updatePnlAndCheckExits, pruneClosedPositions, trackPosition, repairTrackedDeployMetadata, confirmPeak, confirmPeakV215, evaluateTrailingExitV215, evaluateDirectTPV215, migrateLegacyPeaks, clearCloseIntent, registerExitSignal, registerStopLossObservation, isClaimCooldownActive, claimCooldownRemaining, mutateFarBelowWatch, readValidatedFarBelowWatch, FAR_BELOW_STATE_DEFAULTS } from "./state.js";
import { recordPositionSnapshot, recallForPool, addPoolNote, getActiveBaseMintCooldowns, flushSnapshotsToDisk } from "./pool-memory.js";
import { checkSmartWalletsOnPool } from "./smart-wallets.js";
import { getTokenNarrative, getTokenInfo } from "./tools/token.js";
import { stageFilterSnapshot } from "./signal-tracker.js";
import { createYieldObserver } from './tools/entry-shadow.js';
import { GUARD_KEYS } from './entry-guards.js';
import { buildFilterSnapshot } from "./filter-snapshot.js";
import { VERSION } from "./version.js";
import { insertDeploySizingReportDetails, enforceDeployReportOutcome } from "./deploy-report.js";
import { getWeightsSummary } from "./signal-weights.js";
import { bootstrapHiveMind, ensureAgentId, getHiveMindPullMode, isHiveMindEnabled, pullHiveMindLessons, pullHiveMindPresets, registerHiveMindAgent, startHiveMindBackgroundSync } from "./hivemind.js";
import { appendDecision } from "./decision-log.js";
import { writeLivePositions, recordRecoveryGuardStatus } from "./live-positions.js";
import { createRecoveryGuard } from "./recovery-guard.js";
import { runSmartWalletRefresh, getSmartWalletRefreshStatus, formatSmartWalletRefreshSummary } from "./smart-wallet-refresh.js";
import { buildLowYieldCloseReason, buildOorCloseReason } from "./cooldown-policy.js";
import { evaluateScreeningBlackout, toScreeningBlackoutBlock } from "./screening-blackout.js";
import { requestMeteoraPnlRefresh, POSITIVE_EXIT_REFRESH_COOLDOWN_MS } from "./tools/pnl.js";
import { PEAK_AUTHORITY_VERSION } from "./positive-exit-authority.js";

// PM2 imports ESM through ProcessContainerFork.js rather than setting argv[1].
const entrypoint = typeof process.send === "function" && process.env.pm_exec_path
  ? process.env.pm_exec_path : process.argv[1];
const isMain = Boolean(entrypoint && path.resolve(entrypoint) === fileURLToPath(import.meta.url));

const _positiveExitEpisodes = new Map();
// v2.9.2: Grace-period tracking for cross-source divergence overrides.
// Keyed by position address → { graceCount, lastDerivedPct, startedAt, overrideApplied }.
const _positiveExitGraceEpisodes = new Map();

function repairPositionFromExposure(position, wallet) {
  const current = getTrackedPosition(position.position);
  if (current?.exposure_attempt_id && current.exposure_ledger_revision && current.base_mint && current.age_sizing_policy_id) return false;
  const exposure = findExposureAttemptByPosition({ wallet, positionAddress: position.position });
  if (exposure?.status !== "confirmed" && exposure?.status !== "partial_liquidity") return false;
  const entryProvenance = exposure.entry_provenance ?? {};
  return repairTrackedDeployMetadata(position.position, {
    amount_sol: exposure.adjusted_amount_sol ?? position.deposits_sol_raw,
    base_mint: exposure.base_mint,
    token_created_at: exposure.token_created_at,
    token_age_hours_at_deploy: exposure.token_age_hours,
    token_age_source: exposure.age_source,
    token_age_observed_at: exposure.age_observed_at,
    age_sizing_authorized_at: exposure.authorized_at,
    exposure_classification: exposure.exposure_classification,
    confirmed_exposure_count_before: exposure.confirmed_exposure_count_before,
    age_sizing_policy_id: exposure.policy_id,
    age_sizing_multiplier: exposure.multiplier,
    canonical_amount_sol: exposure.canonical_amount_sol,
    raw_adjusted_amount_sol: exposure.raw_adjusted_amount_sol,
    desired_adjusted_amount_sol: exposure.desired_adjusted_amount_sol,
    adjusted_amount_sol: exposure.adjusted_amount_sol,
    minimum_deploy_sol: exposure.minimum_deploy_sol,
    minimum_clamped: exposure.minimum_clamped,
    explicit_override: exposure.explicit_override,
    exposure_attempt_id: exposure.attempt_id,
    exposure_ledger_revision: exposure.ledger_revision,
    entry_source: entryProvenance.entry_source,
    opportunity_trigger_id: entryProvenance.opportunity_trigger_id,
    opportunity_triggered_at: entryProvenance.opportunity_triggered_at,
    opportunity_candidate_pool: entryProvenance.opportunity_candidate_pool,
    opportunity_candidate_base_mint: entryProvenance.opportunity_candidate_base_mint,
    opportunity_evidence_fingerprint: entryProvenance.opportunity_evidence_fingerprint,
    opportunity_config_revision: entryProvenance.opportunity_config_revision,
    opportunity_base_score: entryProvenance.opportunity_base_score,
    opportunity_bonus: entryProvenance.opportunity_bonus,
    opportunity_boosted_score: entryProvenance.opportunity_boosted_score,
    opportunity_min_score: entryProvenance.opportunity_min_score,
    opportunity_score_timeframe: entryProvenance.opportunity_score_timeframe,
  });
}

function finiteText(value, suffix = "%") {
  if (value == null || value === "") return "n/a";
  const number = Number(value);
  return Number.isFinite(number) ? `${number.toFixed(2)}${suffix}` : "n/a";
}

function coordinatePositiveExit(position, result, peakResult, requiredCount) {
  const audit = peakResult?.audit ?? null;
  const tracked = getTrackedPosition(position.position);
  const stage = "peak_candidate";
  let refreshStatus = "not_applicable";
  let positiveExitOverride = null;
  const refreshable = peakResult?.blocked
    && ["cross_source_not_comparable", "reported_pnl_unavailable", "cross_source_divergence"].includes(audit?.block_code)
    && Number(audit?.derived_pnl_pct) > Number(tracked?.peak_pnl_pct ?? 0)
    && result?.source === "rpc"
    && position.reported_pnl_source === "meteora_pnl_api"
    && !tracked?.close_intent_active;

  if (refreshable) {
    const refresh = requestMeteoraPnlRefresh({
      poolAddress: position.pool,
      walletAddress: result.wallet,
      positionAddress: position.position,
    });
    refreshStatus = refresh.status;
    if (refresh.status === "requested") {
      refresh.promise.then((completion) => {
        log("positive_exit_refresh", `position=${position.position.slice(0, 8)} pool=${position.pool.slice(0, 8)} status=${completion.status} duration_ms=${completion.duration_ms ?? "n/a"} error_code=${completion.error_code ?? "n/a"} trigger=${audit.block_code}`);
      }).catch(() => {
        log("positive_exit_refresh", `position=${position.position.slice(0, 8)} pool=${position.pool.slice(0, 8)} status=failed error_code=fetch_failed trigger=${audit.block_code}`);
      });
    }
  }

  // v2.9.2: Grace-period override for cross-source divergence blocks.
  // When derived PnL stays strongly positive for N consecutive ticks despite
  // a cross-source block, force a refresh and override the block to allow exit.
  const graceTicks = Math.max(2, Number(config.pnl?.positiveExitGraceTicks ?? 3));
  const graceMinDerivedPct = Number(config.pnl?.positiveExitGraceMinDerivedPct ?? 3);
  const graceKey = position.position;
  const graceEpisode = _positiveExitGraceEpisodes.get(graceKey);
  const derivedPct = Number(audit?.derived_pnl_pct);
  const blockIsCrossSource = ["cross_source_divergence", "cross_source_not_comparable"].includes(audit?.block_code);

  if (blockIsCrossSource && Number.isFinite(derivedPct) && derivedPct >= graceMinDerivedPct) {
    const current = graceEpisode ?? { graceCount: 0, startedAt: Date.now(), overrideApplied: false };
    if (graceEpisode == null) {
      _positiveExitGraceEpisodes.set(graceKey, current);
    }
    current.graceCount++;
    current.lastDerivedPct = derivedPct;

    if (current.graceCount >= graceTicks && !current.overrideApplied) {
      // Force a refresh bypassing cooldown
      const forcedRefresh = requestMeteoraPnlRefresh({
        poolAddress: position.pool,
        walletAddress: result.wallet,
        positionAddress: position.position,
        force: true,
      });
      refreshStatus = forcedRefresh.status === "requested" ? "grace_forced_refresh" : refreshStatus;
      if (forcedRefresh.status === "requested") {
        forcedRefresh.promise.then((completion) => {
          log("positive_exit_refresh", `position=${position.position.slice(0, 8)} pool=${position.pool.slice(0, 8)} status=${completion.status} duration_ms=${completion.duration_ms ?? "n/a"} error_code=${completion.error_code ?? "n/a"} trigger=grace_override`);
        }).catch(() => {
          log("positive_exit_refresh", `position=${position.position.slice(0, 8)} pool=${position.pool.slice(0, 8)} status=failed error_code=fetch_failed trigger=grace_override`);
        });
      }
      // Override the block — mark as eligible
      current.overrideApplied = true;
      positiveExitOverride = "grace_period_derived_sustained";
      log("positive_exit_override", `position=${position.position.slice(0, 8)} pair=${String(position.pair || "n/a").slice(0, 32)} override=${positiveExitOverride} grace_ticks=${current.graceCount}/${graceTicks} derived=${finiteText(derivedPct)} block_code=${audit.block_code} obs=${String(position.source_observation_id || "n/a").slice(0, 12)}`);
    }
  } else if (graceEpisode && (!blockIsCrossSource || (Number.isFinite(derivedPct) && derivedPct < graceMinDerivedPct))) {
    // Reset grace counter when derived drops below threshold or block clears
    _positiveExitGraceEpisodes.delete(graceKey);
  }

  const positiveExit = {
    stage,
    audit,
    refresh_status: refreshStatus,
    pending_state_effect: peakResult?.pending_state_effect ?? "unchanged",
    override: positiveExitOverride,
    grace_count: graceEpisode?.graceCount ?? 0,
  };
  // If override is applied, clear the block so the peak can be confirmed
  if (positiveExitOverride && peakResult?.blocked) {
    peakResult.blocked = false;
    peakResult.pending_state_effect = "confirmed";
  }
  if (!peakResult?.blocked || !audit) return positiveExit;

  const episodeKey = `${position.position}:${stage}`;
  const now = Date.now();
  const fingerprint = [audit.block_code, finiteText(audit.derived_pnl_pct), finiteText(audit.reported_pnl_pct), refreshStatus, tracked?.pending_peak_confirm_count ?? 0].join(":");
  const episode = _positiveExitEpisodes.get(episodeKey);
  const emitFull = !episode || episode.fingerprint !== fingerprint;
  if (emitFull) {
    log("positive_exit", `position=${position.position.slice(0, 8)} pair=${String(position.pair || "n/a").slice(0, 32)} stage=${stage} outcome=blocked block_code=${audit.block_code} derived=${finiteText(audit.derived_pnl_pct)} reported=${finiteText(audit.reported_pnl_pct)} diff=${finiteText(audit.diff_pct_points, "pp")} limit=${finiteText(audit.sanity_max_diff_pct, "pp")} reported_cache=${position.reported_pnl_cache_status ?? "n/a"} age_ms=${position.reported_pnl_cache_age_ms ?? "n/a"}/${position.reported_pnl_cache_ttl_ms ?? "n/a"} refresh=${refreshStatus} pending=${tracked?.pending_peak_confirm_count ?? 0}/${requiredCount} pending_effect=${peakResult.pending_state_effect ?? "unchanged"} confirmed_peak=${finiteText(tracked?.peak_pnl_pct)} obs=${String(position.source_observation_id || "n/a").slice(0, 12)}`);
    _positiveExitEpisodes.set(episodeKey, { fingerprint, startedAt: episode?.startedAt ?? now, lastLogAt: now, observations: (episode?.observations ?? 0) + 1, min: audit.derived_pnl_pct, max: audit.derived_pnl_pct });
  } else {
    episode.observations++;
    episode.min = Math.min(episode.min, audit.derived_pnl_pct);
    episode.max = Math.max(episode.max, audit.derived_pnl_pct);
    if (now - episode.lastLogAt >= 60_000) {
      log("positive_exit", `position=${position.position.slice(0, 8)} stage=${stage} still_blocked=${audit.block_code} observations=${episode.observations} duration_s=${Math.floor((now - episode.startedAt) / 1000)} derived_range=${finiteText(episode.min)}..${finiteText(episode.max)} refresh=${refreshStatus}`);
      episode.lastLogAt = now;
    }
  }
  return positiveExit;
}

if (isMain) {
  log("startup", "DLMM LP Agent starting...");
  log("startup", `Mode: ${process.env.DRY_RUN === "true" ? "DRY RUN" : "LIVE"}`);
  log('startup', `Close priority (micro-lamports/CU): ${JSON.stringify(config.management.adaptiveClosePriorityFee)}`);
  const s = config.screening;
  log("startup", `Pool entry: R=${s.matureTokenRiskGuardEnabled} B=${s.highBaseFeeGuardEnabled} feePriority[${s.feeActiveTvlPriorityMinPct},${s.feeActiveTvlPriorityMaxPct})=${s.feeActiveTvlPriorityEnabled} fee/active-TVL=${s.minFeeActiveTvlRatio}..${s.maxFeeActiveTvlRatio}% age=${s.matureTokenRiskMinAgeHours}h boundary=${s.poolVolumeActiveTvlBoundaryPct}% baseFee=${s.highBaseFeeMinPct}%`);
  log("startup", `OKX entry filter: ${s.okxFilterEnabled === false ? "off" : "on"} | ATH limit: ${s.athFilterPct ?? "off"}`);
  if (s.fixedSlotAllocation.enabled) {
    let baseline;
    try { baseline = readWalletBaseline(getWalletAddress()); } catch { /* admission verifies wallet identity */ }
    log('startup', `Wallet Calendar sizing: ${baseline ? `${baseline.lamports / 1e9} SOL at ${baseline.captured_at}` : 'unavailable'} | capture once after last close | slots=${config.risk.maxPositions} cap=${config.risk.maxDeployAmount} SOL gas=${config.management.gasReserve} SOL`);
  }
  log("startup", `Volume ratios: ${JSON.stringify(s.volumeRatioPolicy)} firstExposure=${JSON.stringify(s.firstExposureSizing)} invalid=${s.entryPolicyInvalid}`);
  log('startup', `Entry guards: ${JSON.stringify(Object.fromEntries(GUARD_KEYS.map(k=>[k,s[k]])))}`);
  log('startup', `Trailing: enabled=${config.management.trailingTakeProfit} initial=${config.management.trailingTriggerPct}% ageBasedTrailing=${JSON.stringify(config.management.ageBasedTrailing)} drop=${config.management.trailingDropPct}%`);
  log("startup", `Model: ${process.env.LLM_MODEL || "MiMo-V2.5"}`);
  log("startup", `Positive-exit authority=2.1.15 confirm_ticks=${config.pnl?.confirmTicks ?? 2} sanity_limit=${config.management?.pnlSanityMaxDiffPct ?? 5}pp meteora_cache_ttl=${config.pnl?.depositCacheTtlSec ?? 60}s dynamic_ttl=${config.pnl?.dynamicCacheTtlEnabled ? "on" : "off"}/${config.pnl?.dynamicCacheTtlMinSec ?? 15}s refresh_cooldown=${POSITIVE_EXIT_REFRESH_COOLDOWN_MS / 1000}s grace_ticks=${config.pnl?.positiveExitGraceTicks ?? 3} deposits_missing_fallback=${config.pnl?.depositsMissingFallbackEnabled ? "on" : "off"} bin_spike_filter=${config.pnl?.binSpikeFilterEnabled ? "on" : "off"}/${config.pnl?.binSpikeJumpThresholdPct ?? 5}%`);
  ensureAgentId();
  bootstrapHiveMind().catch((error) => log("hivemind_warn", `Bootstrap failed: ${error.message}`));
  startHiveMindBackgroundSync();
}

// ═══════════════════════════════════════════
//  CYCLE TIMERS
// ═══════════════════════════════════════════
const timers = {
  managementLastRun: null,
  screeningLastRun: null,
};

function nextRunIn(lastRun, intervalMin) {
  if (!lastRun) return intervalMin * 60;
  const elapsed = (Date.now() - lastRun) / 1000;
  return Math.max(0, intervalMin * 60 - elapsed);
}

function formatCountdown(seconds) {
  if (seconds <= 0) return "now";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function buildPrompt() {
  const mgmt = formatCountdown(nextRunIn(timers.managementLastRun, config.schedule.managementIntervalMin));
  const scrn = formatCountdown(nextRunIn(timers.screeningLastRun, config.schedule.screeningIntervalMin));
  return `[manage: ${mgmt} | screen: ${scrn}]\n> `;
}

// ═══════════════════════════════════════════
//  CRON DEFINITIONS
// ═══════════════════════════════════════════
let _cronTasks = [];
let _managementBusy = false; // prevents overlapping management cycles
let _healthBusy = false; // prevents overlapping health checks — does NOT block management/poller
let _pnlSnapshotSequence = 0;
let _guardRevisionActivatedAt = 0;
let _screeningBusy = false;  // prevents overlapping screening cycles
let _screeningLastTriggered = 0; // epoch ms — prevents management from spamming screening
let _opportunityBusy = false; // prevents overlapping opportunity poller cycles
let _lastOpportunityConfigDiagnostic = null;
let _entryBusy = false; // prevents concurrent deploy-capable paths
import {monitorFlip} from './tools/dlmm.js';
import {flipError,recordFlipTick,reconcileFlips} from './tools/flip-live.js';
import {TRADE_HISTORY_PATH as flipHistoryRoot} from './trade-history.js';
import {getPrimaryRpcConnection} from './tools/rpc.js';
const flipRpc = getPrimaryRpcConnection;
const flipEvidence=new Map();
const observeEarlyYield = createYieldObserver(logSnapshot);
// The finalized root can still precede a just-confirmed withdrawal or swap.
// Fence the read at the confirmed head observed after the wallet writer exits.
async function settledBalance(wallet) {
  const rpc = getPrimaryRpcConnection();
  const minContextSlot = await withDeployRpcTimeout(()=>rpc.getSlot('confirmed'));
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot <= 0) throw Error('Invalid settlement slot');
  for (let i = 0; i < 5; i++) {
    if (shutdownStarted || walletWriter.busy || walletWriter.emergency) return null;
    if (await withDeployRpcTimeout(()=>rpc.getSlot('finalized')) >= minContextSlot) {
      const balance = await withDeployRpcTimeout(()=>rpc.getBalanceAndContext(new PublicKey(wallet),{commitment:'finalized',minContextSlot}));
      return balance?.context?.slot >= minContextSlot ? balance : null;
    }
    if (i < 4) await new Promise(resolve=>setTimeout(resolve,4000));
  }
  return null;
}

async function observeZeroPositions() {
  const disabled = () => shutdownStarted || config.dryRun || process.env.DRY_RUN==='true';
  const busy = () => disabled() || walletWriter.busy || walletWriter.emergency || _closeInFlightPositions.size || _closeReconciliationPending.size;
  const pendingClose = () => listPerformancePending().length > 0;
  if (disabled()) return {status:'disabled'};
  if (_entryBusy || busy() || pendingClose()) return {status:'unavailable'};
  _entryBusy = true;
  const generation = _cronGeneration;
  try {
    return await observeFlatWallet({
      getWallet:getWalletAddress, busy:()=>busy() || generation!==_cronGeneration,
      writeRevision:()=>walletWriter.revision,
      scan:()=>withDeployRpcTimeout(()=>getMyPositions({force:true,silent:true,afterInflight:true})),
      readBalance:settledBalance,
      tracked:wallet=>getTrackedPositions(true,wallet),
      reservations:wallet=>getLiveReservationSummary({wallet,create:false}),
      pendingClose,
    });
  } finally { _entryBusy=false; }
}
const walletSnapshotTick = createWalletSnapshots({
  getWallet:getWalletAddress, tracked:wallet=>getTrackedPositions(false,wallet), observe:observeZeroPositions,
  emit:event=>log('wallet_snapshot',JSON.stringify(event)),
});
if (isMain) {
  const observeLoss = createDailyLossObserver({getWallet:getWalletAddress,getTracked:getTrackedPositions,
    emit:logSnapshot,notify:sendMessage});
  const tick = () => {
    if (process.env.DRY_RUN!=='true' && !config.dryRun && !walletWriter.busy && !walletWriter.emergency) void observeLoss(config.screening.dailyRealizedLossLimit)
      .catch(()=>log('entry_shadow','Daily SOL observation unavailable'));
  };
  setInterval(tick,60_000).unref();
  tick();
}
let _pollTriggeredAt = 0; // epoch ms — cooldown for poller-triggered management
let _smartWalletRefreshRetryTimer = null;
let _portfolioReportBusy = false;
let _accountingRecoveryTimer = null;
let _accountingRecoveryController = null;
let _accountingRecoveryPromise = null;
const _accountingRecoverySuppressed = new Set();
const _closeInFlightPositions = new Set();
const _closeReconciliationPending = new Map();
const _confirmedStops = new Map();
let _pnlPollBusy = false;
let _cronGeneration = 0;
const _opportunityReplay = new Map();
const _opportunityCompletions = new Set();

const OPPORTUNITY_RETRY_MS = 5 * 60_000;
const OPPORTUNITY_TELEMETRY_TIMEOUT_MS = 24 * 60 * 60_000;

const OPPORTUNITY_BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const OPPORTUNITY_TRIGGER_KEYS = new Set([
  "schema_version", "trigger_id", "triggered_at", "caller", "candidate_pool", "candidate_name",
  "candidate_base_mint", "candidate_timeframe", "base_score", "smart_wallet_bonus", "boosted_score",
  "minimum_score", "score_components", "score_observed", "score_targets", "discovery_source",
  "discovery_observed_at", "evidence_fingerprint", "config_revision",
]);
const OPPORTUNITY_FLAT_KEYS = Object.freeze({
  score_components: new Set(["trading", "lpActivity", "feeYield", "liquidity"]),
  score_observed: new Set(["volumeActiveTvlPct30m", "lpActivity30m", "lpMetric", "feeActiveTvlPct30m", "activeTvlUsd"]),
  score_targets: new Set(["targetVolumeActiveTvlPct", "targetLpCount30m", "targetFeeActiveTvlPct30m", "targetActiveLiquidityUsd"]),
});
const OPPORTUNITY_TIMEFRAMES = new Set(["5m", "15m", "30m", "1h", "2h", "4h", "12h", "24h"]);

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function opportunityHash(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function boundedOpportunityFlat(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be a flat object`);
  const allowed = OPPORTUNITY_FLAT_KEYS[field];
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.has(key)) throw new Error(`${field}.${key} is not allowed`);
    if (typeof item === "number" ? !Number.isFinite(item) : typeof item !== "boolean" && typeof item !== "string") {
      throw new Error(`${field}.${key} is invalid`);
    }
    if (typeof item === "string" && (key !== "lpMetric" || !["unique_lps", "positions_created", "active_positions"].includes(item))) {
      throw new Error(`${field}.${key} is invalid`);
    }
    result[key] = item;
  }
  if (Object.keys(result).length > 16 || Buffer.byteLength(JSON.stringify(result)) > 2048) throw new Error(`${field} exceeds bounds`);
  return result;
}

function validOpportunityTimestamp(value) {
  return typeof value === "string" && value.length <= 35 && Number.isFinite(Date.parse(value)) && value.endsWith("Z");
}

export function validateOpportunityTrigger(trigger) {
  if (!trigger || typeof trigger !== "object" || Array.isArray(trigger)) return false;
  if (Object.keys(trigger).some((key) => !OPPORTUNITY_TRIGGER_KEYS.has(key)) || trigger.schema_version !== 1) return false;
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(trigger.trigger_id || "") || trigger.caller !== "opportunity_poller") return false;
  if (!OPPORTUNITY_BASE58.test(trigger.candidate_pool || "") || !OPPORTUNITY_BASE58.test(trigger.candidate_base_mint || "")) return false;
  if (!validOpportunityTimestamp(trigger.triggered_at) || !validOpportunityTimestamp(trigger.discovery_observed_at)) return false;
  if (!OPPORTUNITY_TIMEFRAMES.has(trigger.candidate_timeframe) || !["meteora", "gmgn"].includes(trigger.discovery_source)) return false;
  if (typeof trigger.candidate_name !== "string" || trigger.candidate_name.length < 1 || trigger.candidate_name.length > 64 || Buffer.byteLength(trigger.candidate_name) > 128) return false;
  for (const key of ["base_score", "smart_wallet_bonus", "boosted_score", "minimum_score"]) {
    if (!Number.isFinite(trigger[key]) || trigger[key] < 0 || trigger[key] > 100) return false;
  }
  if (!/^[a-f0-9]{64}$/.test(trigger.evidence_fingerprint || "") || !/^[a-f0-9]{64}$/.test(trigger.config_revision || "")) return false;
  try {
    boundedOpportunityFlat(trigger.score_components, "score_components");
    boundedOpportunityFlat(trigger.score_observed, "score_observed");
    boundedOpportunityFlat(trigger.score_targets, "score_targets");
  } catch { return false; }
  return true;
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function opportunityConfigRevision() {
  return opportunityHash({
    opportunity: {
      scoreMode: config.opportunity?.scoreMode,
      minScore: config.opportunity?.minScore,
      smartWalletScoreBonus: config.opportunity?.smartWalletScoreBonus,
      scoreTargets: config.opportunity?.scoreTargets,
    },
    screening: config.screening,
  });
}

export function buildOpportunityTriggerSeed(best, topCandidates, minScore) {
  const scoreComponents = boundedOpportunityFlat(best.score.components, "score_components");
  const scoreObserved = boundedOpportunityFlat(best.score.observed, "score_observed");
  const scoreTargets = boundedOpportunityFlat(best.score.targets, "score_targets");
  const evidence = {
    candidate_pool: best.pool.pool,
    candidate_base_mint: best.pool.base?.mint,
    candidate_timeframe: best.score.timeframe,
    base_score: best.baseScore,
    smart_wallet_bonus: best.bonus,
    boosted_score: best.boostedScore,
    minimum_score: minScore,
    score_components: scoreComponents,
    score_observed: scoreObserved,
    score_targets: scoreTargets,
    discovery_source: topCandidates.source,
  };
  const seed = {
    schema_version: 1,
    caller: "opportunity_poller",
    candidate_pool: best.pool.pool,
    candidate_name: String(best.pool.name || "unknown").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 64),
    candidate_base_mint: best.pool.base?.mint,
    candidate_timeframe: best.score.timeframe,
    base_score: best.baseScore,
    smart_wallet_bonus: best.bonus,
    boosted_score: best.boostedScore,
    minimum_score: minScore,
    score_components: scoreComponents,
    score_observed: scoreObserved,
    score_targets: scoreTargets,
    discovery_source: topCandidates.source,
    evidence_fingerprint: opportunityHash(evidence),
    config_revision: opportunityConfigRevision(),
    discovery_observed_at: topCandidates.requested_at || topCandidates.received_at || new Date().toISOString(),
  };
  return deepFreeze(seed);
}

function buildOpportunityTrigger(seed) {
  const triggeredAt = new Date().toISOString();
  const trigger = {
    ...seed,
    trigger_id: `opp:${Date.now()}:${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    triggered_at: triggeredAt,
    discovery_observed_at: seed.discovery_observed_at,
  };
  if (!validateOpportunityTrigger(trigger)) throw new Error("invalid_trigger_schema");
  return deepFreeze(trigger);
}

export function opportunityReplayKey(trigger) {
  return [trigger.candidate_pool, trigger.candidate_base_mint, trigger.evidence_fingerprint, trigger.config_revision].join(":");
}

function opportunityEvidenceKey(value) {
  return `${value.evidence_fingerprint}:${value.config_revision}`;
}

export function classifyDurableOpportunityAttempt(attempt, now = Date.now()) {
  const provenance = attempt?.entry_provenance;
  if (!provenance?.opportunity_trigger_id || !provenance?.opportunity_evidence_fingerprint || !provenance?.opportunity_config_revision) return null;
  const confirmed = ["confirmed", "partial_liquidity"].includes(attempt.status);
  const permanentConfirmation = confirmed && (
    provenance.entry_source === "opportunity_poller"
    || provenance.opportunity_exact_candidate_block_class === "permanent"
  );
  const pending = ["reserved", "ready_to_submit", "submitted", "confirmation_pending", "partial_empty_position", "ambiguous"].includes(attempt.status);
  const firstSubmissionAt = Date.parse(attempt.submitted_at || attempt.reserved_at || attempt.updated_at);
  const telemetryExpired = Number.isFinite(firstSubmissionAt) && now - firstSubmissionAt >= OPPORTUNITY_TELEMETRY_TIMEOUT_MS;
  return {
    trigger_id: provenance.opportunity_trigger_id,
    evidence_key: `${provenance.opportunity_evidence_fingerprint}:${provenance.opportunity_config_revision}`,
    replay_key: opportunityReplayKey({
      candidate_pool: provenance.opportunity_candidate_pool,
      candidate_base_mint: provenance.opportunity_candidate_base_mint,
      evidence_fingerprint: provenance.opportunity_evidence_fingerprint,
      config_revision: provenance.opportunity_config_revision,
    }),
    pending,
    confirmed,
    timed_out: pending && telemetryExpired,
    late_confirmation: confirmed && telemetryExpired,
    permanent_confirmation: permanentConfirmation,
    retry_not_before: pending || permanentConfirmation ? Infinity : Date.parse(attempt.updated_at) + OPPORTUNITY_RETRY_MS,
    attempt,
    provenance,
  };
}

export function collectDurableOpportunityAttempts(ledger, now = Date.now()) {
  const durable = [];
  for (const wallet of Object.values(ledger?.wallets || {})) {
    for (const mint of Object.values(wallet?.mints || {})) {
      for (const attempt of Object.values(mint?.attempts || {})) {
        const classified = classifyDurableOpportunityAttempt(attempt, now);
        if (classified) durable.push(classified);
      }
    }
  }
  return durable;
}

function opportunityCompletionTelemetry(durable, outcome) {
  const { attempt, provenance } = durable;
  const completionState = durable.late_confirmation ? "late" : durable.timed_out ? "timeout" : "confirmed";
  return {
    schema_version: 1,
    event: "OPPORTUNITY_TRIGGER_COMPLETED",
    completion_id: `${durable.trigger_id}:${completionState}`,
    trigger_id: durable.trigger_id,
    candidate_pool: provenance.opportunity_candidate_pool,
    base_score: provenance.opportunity_base_score,
    boosted_score: provenance.opportunity_boosted_score,
    outcome,
    block_code: "none",
    attempted_pool: attempt.pool_address,
    deployed_pool: durable.confirmed ? attempt.pool_address : null,
    position: durable.confirmed ? attempt.position_address : null,
    entry_source: provenance.entry_source,
    block_class: durable.confirmed ? "permanent" : "none",
    retry_not_before: null,
    duration_ms: Math.min(OPPORTUNITY_TELEMETRY_TIMEOUT_MS, Math.max(0, Date.now() - Date.parse(attempt.reserved_at))),
  };
}

export function reconcileOpportunityReplayFromLedger(ledger, now = Date.now(), emit = () => {}) {
  const durableAttempts = collectDurableOpportunityAttempts(ledger, now);
  for (const durable of durableAttempts) {
    _opportunityReplay.set(durable.replay_key, {
      pending: durable.pending,
      permanent: durable.permanent_confirmation,
      retryNotBefore: durable.retry_not_before,
      evidenceKey: durable.evidence_key,
    });
    const state = durable.late_confirmation ? "late" : durable.timed_out ? "timeout" : durable.confirmed ? "confirmed" : "pending";
    const completionKey = `${durable.trigger_id}:${state}`;
    if (_opportunityCompletions.has(completionKey)) continue;
    if (durable.late_confirmation) {
      emit({
        ...opportunityCompletionTelemetry(durable,
          durable.provenance.entry_source === "opportunity_poller" ? "exact_candidate_deployed" : "fallback_deployed"),
        event: "OPPORTUNITY_LATE_RECONCILIATION",
      });
    } else if (durable.confirmed) {
      emit(opportunityCompletionTelemetry(durable,
        durable.provenance.entry_source === "opportunity_poller" ? "exact_candidate_deployed" : "fallback_deployed"));
    } else if (durable.timed_out) {
      emit(opportunityCompletionTelemetry(durable, "deploy_reconciliation_timeout"));
    } else if (durable.pending) {
      emit({ schema_version: 1, event: "OPPORTUNITY_CONFIRMATION_PENDING", trigger_id: durable.trigger_id, exposure_attempt_id: durable.attempt.attempt_id });
    } else {
      continue;
    }
    _opportunityCompletions.add(completionKey);
  }
  return durableAttempts;
}

function reconcileOpportunityReplay() {
  try {
    return reconcileOpportunityReplayFromLedger(loadExposureLedger(), Date.now(), event => log("opportunity", JSON.stringify(event)));
  } catch (error) {
    log("opportunity", JSON.stringify({ schema_version: 1, event: "OPPORTUNITY_REPLAY_RECONCILIATION_FAILED", block_code: "screening_failed", detail: String(error.message).slice(0, 80) }));
    return [];
  }
}

function opportunityPollSkip(reason) {
  log("opportunity", JSON.stringify({ schema_version: 1, event: "OPPORTUNITY_POLL_SKIPPED", reason }));
}

export function displayManagementPair(position, trackedOverride) {
  const address = position?.position;
  if (typeof address !== "string" || !address) return position?.pair;
  const tracked = trackedOverride === undefined ? getTrackedPosition(address) : trackedOverride;
  const trackedAddress = tracked?.position_address ?? tracked?.position;
  return trackedAddress === address && tracked?.entry_source === "opportunity_poller" ? `⚡ ${position.pair}` : position.pair;
}

export function formatCloseExecutionResult(pair, reason, result) {
  const clean = (value, max = 240) => typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
    : "";
  const detail = clean(
    result?.error || result?.reason || result?.message || result?.accounting_error
      || result?.reconciliation?.outcome || result?.block_code || "unspecified close failure",
  );
  const attempt = clean(result?.close_attempt_id, 64);
  if (result?.retry_blocked && result?.reconciliation_pending) {
    return `${pair}: close BLOCKED — ${detail}${attempt ? ` (attempt ${attempt})` : ""}`;
  }
  return `${pair}: close FAILED — ${detail}${attempt ? ` (attempt ${attempt})` : ""}`;
}

/** Strip <think>...</think> reasoning blocks that some models leak into output */
function stripThink(text) {
  if (!text) return text;
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

function sanitizeUntrustedPromptText(text, maxLen = 500) {
  if (!text) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned ? JSON.stringify(cleaned) : null;
}

function shouldUsePnlRecheck() {
  return !config.api.lpAgentRelayEnabled;
}

let briefingBusy = false;
async function runBriefing() {
  if (briefingBusy || !telegramEnabled() || getLastBriefingDate() === new Date().toISOString().slice(0,10)) return;
  briefingBusy = true;
  log("cron", "Starting morning briefing");
  try {
    const briefing = await generateBriefing();
    const result = await sendHTML(briefing);
    if (result?.ok !== true || !result.result?.message_id) throw new Error('Telegram did not confirm briefing delivery');
    setLastBriefingDate();
  } catch (error) {
    log("cron_error", `Morning briefing failed: ${error.message}`);
  } finally { briefingBusy = false; }
}

/**
 * If the agent restarted after the 1:00 AM UTC cron window,
 * fire the briefing immediately on startup so it's never skipped.
 */
async function maybeRunMissedBriefing() {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const lastSent = getLastBriefingDate();

  if (lastSent === todayUtc) return; // already sent today

  // Only fire if it's past the scheduled time (1:00 AM UTC)
  const nowUtc = new Date();
  const briefingHourUtc = 1;
  if (nowUtc.getUTCHours() < briefingHourUtc) return; // too early, cron will handle it

  log("cron", `Missed briefing detected (last sent: ${lastSent || "never"}) — sending now`);
  await runBriefing();
}

async function runPortfolioReport() {
  if (_portfolioReportBusy) return;
  _portfolioReportBusy = true;
  log("cron", "Starting Daily Wallet Report");
  try {
    if (!telegramEnabled()) throw new Error("Telegram is not configured");
    const [walletBalance, positionScan] = await Promise.all([
      getWalletBalances(),
      getMyPositions({ force: true, silent: true }),
    ]);
    const partial = partialPortfolioReport(walletBalance, positionScan);
    if (partial) {
      const delivery = await sendHTML(partial);
      if (delivery?.ok !== true || !delivery.result?.message_id) throw new Error('Telegram did not confirm partial report delivery');
      log('cron', 'Daily Wallet Report delivered — partial valuation; baseline retained');
      return;
    }
    const snapshot = buildPortfolioSnapshot(walletBalance, positionScan);
    const storedPrevious = getPortfolioReportSnapshot(snapshot.wallet);
    const previous = storedPrevious == null ? null : validatePortfolioSnapshot(storedPrevious);
    if (storedPrevious != null && !previous) throw new Error("Previous portfolio report snapshot is invalid");
    if (previous && previous.wallet !== snapshot.wallet) throw new Error("Previous portfolio report snapshot belongs to another wallet");
    const delivery = await sendHTML(formatPortfolioReport(snapshot, previous));
    if (delivery?.ok !== true || !delivery.result?.message_id) throw new Error("Telegram did not confirm report delivery");
    setPortfolioReportSnapshot(snapshot);
    log("cron", `Daily Wallet Report delivered — total=$${snapshot.total_value_usd.toFixed(2)} (${snapshot.total_sol_equivalent.toFixed(4)} SOL-eq)`);
  } catch (error) {
    log("cron_error", `Daily Wallet Report failed: ${error.message}`);
  } finally {
    _portfolioReportBusy = false;
  }
}

function checkScreeningBlackout(caller) {
  const decision = evaluateScreeningBlackout();
  const block = toScreeningBlackoutBlock(decision);
  if (!block) return { decision, block: null };
  try {
    log("screening_blackout", JSON.stringify({
      event: "SCREENING_BLACKOUT_SKIP",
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
    }));
  } catch { /* telemetry must not affect the block */ }
  return { decision, block };
}

function buildScreeningBlackoutReport(decision, block) {
  return [
    `Screening skipped - ${block.reason.toLowerCase()}`,
    `block_code=${block.block_code} timezone=${decision.timezone}`,
    `local_time=${decision.local_day || "unknown"} ${decision.local_time || "unknown"} resumes_at=${decision.resumes_at || "unknown"}`,
  ].join("\n");
}


function stopCronJobs() {
  ++_cronGeneration;
  flipEvidence.clear();
  _confirmedStops.clear();
  for (const task of _cronTasks) task.stop();
  if (_cronTasks._cycleDispatchWatchdogInterval) clearInterval(_cronTasks._cycleDispatchWatchdogInterval);
  if (_cronTasks._pnlPollInterval) clearInterval(_cronTasks._pnlPollInterval);
  if (_cronTasks._flipAuditInterval) clearInterval(_cronTasks._flipAuditInterval);
  if (_cronTasks._opportunityPollInterval) clearInterval(_cronTasks._opportunityPollInterval);
  if (_cronTasks._smartWalletRefreshRetryTimer) clearTimeout(_cronTasks._smartWalletRefreshRetryTimer);
  if (_smartWalletRefreshRetryTimer) clearTimeout(_smartWalletRefreshRetryTimer);
  _smartWalletRefreshRetryTimer = null;
  _cronTasks = [];
}

export function buildTriggerSnapshot(position, action = null, trackedOverride = null) {
  if (!position) return null;
  const tracked = trackedOverride ?? getTrackedPosition(position.position);
  const solMode = (position.pnl_currency ?? (config.management.solMode ? 'SOL' : 'USD')) === 'SOL';
  const missing = position.deposits_missing_raw || position.price_missing_raw || position.pnl_fallback;
  return {
    snapshot_schema_version: 1,
    trigger_id: action?.trigger_id ?? null,
    trigger_ts: new Date().toISOString(),
    trigger_tick_id: position.pnl_tick_id ?? null,
    trigger_source_tick_id: action?.tick_id ?? null,
    trigger_action: action?.action ?? null,
    trigger_exit_action: action?.exit_action ?? null,
    trigger_rule: action?.rule ?? null,
    trigger_reason: action?.reason ?? null,
    trigger_branch: action?.branch ?? null,
    // v2.6.1: the settlement telemetry reads `close_class` and `decision_code`
    // from this snapshot, but only `exit_action` and `branch` were ever written.
    // Deterministic rules that carry `close_class` (the stagnation exit) therefore
    // persisted nulls and normalized to UNKNOWN. Both carriers are now written.
    close_class: action?.close_class ?? null,
    decision_code: action?.decision_code ?? null,
    trigger_episode_id: action?.episode_id ?? tracked?.far_below_episode_id ?? null,
    trigger_range_signature: action?.range_signature ?? tracked?.far_below_range_signature ?? null,
    trigger_config_revision: action?.config_revision ?? tracked?.far_below_config_revision ?? null,
    trigger_pnl_pct: missing ? null : position.pnl_pct ?? null,
    trigger_pnl_usd: missing ? null : position.pnl_true_usd ?? (solMode ? null : position.pnl_usd ?? null),
    trigger_pnl_sol: missing ? null : position.pnl_sol ?? (solMode ? position.pnl_usd ?? null : null),
    trigger_pnl_currency: solMode ? 'SOL' : 'USD',
    trigger_pnl_pct_derived: position.pnl_pct_derived ?? null,
    trigger_pnl_pct_diff: position.pnl_pct_diff ?? null,
    trigger_pnl_pct_suspicious: !!position.pnl_pct_suspicious,
    trigger_position_value_usd: position.total_value_true_usd ?? (solMode ? null : position.total_value_usd ?? null),
    trigger_total_value_usd: position.total_value_true_usd ?? (solMode ? null : position.total_value_usd ?? null),
    trigger_unclaimed_fees_usd: position.unclaimed_fees_true_usd ?? (solMode ? null : position.unclaimed_fees_usd ?? null),
    trigger_collected_fees_usd: position.collected_fees_true_usd ?? (solMode ? null : position.collected_fees_usd ?? null),
    trigger_fee_per_tvl_24h: position.fee_per_tvl_24h ?? null,
    trigger_peak_pnl_pct: position.tracked_peak_pnl_pct ?? tracked?.peak_pnl_pct ?? null,
    trigger_pending_peak_pnl_pct: tracked?.pending_peak_pnl_pct ?? null,
    trigger_pending_peak_confirm_count: tracked?.pending_peak_confirm_count ?? null,
    trigger_trailing_active: tracked?.trailing_active ?? !!position.trailing_active,
    trigger_trailing_trigger_pct: position.trailing_trigger_pct ?? null,
    trigger_trailing_stop_pnl_pct: position.trailing_stop_pnl_pct ?? null,
    trigger_active_bin: position.active_bin ?? null,
    trigger_lower_bin: position.lower_bin ?? null,
    trigger_upper_bin: position.upper_bin ?? null,
    trigger_bin_step: action?.bin_step ?? position.bin_step ?? tracked?.bin_step ?? null,
    trigger_below_move_pct: action?.below_move_pct ?? null,
    trigger_token_inventory_pct: action?.token_inventory_pct ?? null,
    trigger_token_amount: position.pnl_inputs_raw?.x_human ?? null,
    trigger_sol_amount: position.pnl_inputs_raw?.y_human ?? null,
    trigger_token_value_usd: position.token_value_usd ?? null,
    trigger_sol_value_usd: position.sol_value_usd ?? null,
    trigger_token_price_usd: position.price_x_usd_raw ?? position.pnl_inputs_raw?.price_x_usd ?? null,
    trigger_sol_price_usd: position.sol_usd_raw ?? position.pnl_inputs_raw?.sol_usd ?? null,
    trigger_pool_price_sol: Number(position.price_x_usd_raw ?? position.pnl_inputs_raw?.price_x_usd) > 0
      && Number(position.sol_usd_raw ?? position.pnl_inputs_raw?.sol_usd) > 0
      ? Number(position.price_x_usd_raw ?? position.pnl_inputs_raw?.price_x_usd) / Number(position.sol_usd_raw ?? position.pnl_inputs_raw?.sol_usd)
      : null,
    trigger_source_observation_id: action?.source_observation_id ?? position.source_observation_id ?? null,
    trigger_source_observed_at: action?.source_observed_at ?? position.source_observed_at ?? position.observed_at ?? null,
    trigger_observation_id: action?.source_observation_id ?? position.source_observation_id ?? null,
    trigger_observed_at: action?.source_observed_at ?? position.source_observed_at ?? position.observed_at ?? null,
    trigger_scan_id: action?.scan_id ?? position.scan_id ?? null,
    watch_started_at: tracked?.far_below_started_at ?? null,
    watch_entry_tick_id: tracked?.far_below_entry_tick_id ?? null,
    watch_entry_pnl_pct: tracked?.far_below_entry_pnl_pct ?? null,
    watch_entry_move_pct: tracked?.far_below_entry_move_pct ?? null,
    baseline_at: tracked?.far_below_baseline_at ?? null,
    baseline_tick_id: tracked?.far_below_baseline_tick_id ?? null,
    baseline_pnl_pct: tracked?.far_below_baseline_pnl_pct ?? null,
    baseline_move_pct: tracked?.far_below_baseline_move_pct ?? null,
    baseline_worst_tick_id: tracked?.far_below_baseline_worst_tick_id ?? null,
    baseline_worst_move_pct: tracked?.far_below_baseline_worst_move_pct ?? null,
    baseline_worst_pnl_pct: tracked?.far_below_baseline_worst_pnl_pct ?? null,
    worst_tick_id: tracked?.far_below_worst_tick_id ?? null,
    worst_pnl_pct: tracked?.far_below_worst_pnl_pct ?? null,
    worst_move_pct: tracked?.far_below_worst_move_pct ?? null,
    last_meaningful_recovery_at: tracked?.far_below_last_meaningful_recovery_at ?? null,
    adverse_update_count: tracked?.far_below_adverse_update_count ?? 0,
    baseline_adverse_update_count: tracked?.far_below_baseline_adverse_update_count ?? 0,
    branch_confirm_count: action?.branch_confirm_count ?? tracked?.far_below_baseline_adverse_update_count ?? 0,
    caller: action?.caller ?? null,
    shadow_only: action?.shadow_only ?? false,
    // v2.1.15 positive-exit authority fields
    trigger_peak_authority_version: tracked?.peak_authority_version ?? null,
    trigger_lifecycle_generation: tracked?.lifecycle_generation ?? null,
    trigger_close_intent_active: !!tracked?.close_intent_active,
    trigger_reported_pnl_pct: position.reported_pnl_pct ?? null,
    trigger_positive_exit_classification: action?.positive_exit_classification ?? null,
    trigger_positive_exit_audit: action?.positive_exit_audit ?? null,
    trigger_confirmed_peak_before_tick: action?.confirmed_peak_before_tick ?? null,
    trigger_confirmed_peak_after_tick: action?.confirmed_peak_after_tick ?? null,
  };
}

/**
 * v2.1.0: Evaluate the continuing-deterioration guard for a position.
 * Calls the pure evaluator, persists state transitions, logs shadow events,
 * and returns a close decision (or null). Shadow mode logs but never closes.
 *
 * @returns {object|null} close action or null
 */



function isTakeProfitSpikeBlocked(position, tracked) {
  if (config.pnl?.tpSpikeGuardEnabled !== true) return false;
  const currentPnlPct = Number(position?.pnl_pct);
  if (!Number.isFinite(currentPnlPct)) return false;
  const threshold = Number(config.pnl?.maxPnlJumpPerTickPct ?? 2);
  if (!Number.isFinite(threshold) || threshold <= 0) return false;
  const baseline = Number(position?.tracked_peak_pnl_pct ?? tracked?.peak_pnl_pct);
  if (!Number.isFinite(baseline)) return false;
  return Math.abs(currentPnlPct - baseline) > threshold;
}

// A scan and a write may span several polls. Bind even a complete scan to
// its original position, just like a protection-only observation.
function bindExitObservation(p, wallet) {
  if (_closeInFlightPositions.has(p.position) || walletWriter.closing(p.position) || _closeReconciliationPending.has(p.position)) return null;
  const tracked = getTrackedPosition(p.position);
  if (!tracked || tracked.closed || tracked.owner_wallet !== wallet || tracked.pool !== p.pool) return null;
  const observation = { ...p, protection_lifecycle_identity: p.protection_lifecycle_identity ?? trackedPositionIdentity(tracked) };
  if (!isCurrentProtectionObservation(observation)) return null;
  const retry = tracked.close_fee_retry;
  if (retry && closeCondition(retry.kind, observation, tracked, config.management) === false) {
    if (setCloseFeeRetry(tracked, null)) log('close_fee', `${p.position} reset: ${retry.kind} no longer active`);
  }
  return observation;
}

function releaseUnusedExit(p) {
  const current = getTrackedPosition(p.position);
  if (current?.close_intent_active && !_closeInFlightPositions.has(p.position) &&
      trackedPositionIdentity(current) === p.protection_lifecycle_identity) clearCloseIntent(p.position);
}

// Retain a confirmation, never a deferred transaction. Each new tick must
// still prove the same lifecycle and loss; executor always refreshes once more.
function prioritizeConfirmedStop(p, action) {
  const held = _confirmedStops.get(p.position);
  const threshold = config.management.stopLossPct;
  const observed = Date.parse(p.source_observed_at);
  if (action?.exit_action === 'STOP_LOSS') {
    _confirmedStops.set(p.position, { identity: p.protection_lifecycle_identity, threshold, observed });
    walletWriter.prioritizeStop();
    return action;
  }
  if (!held) return action;
  if (held.identity !== p.protection_lifecycle_identity || held.threshold !== threshold ||
      !Number.isFinite(observed) || Math.abs(observed - held.observed) > 15_000 || !p.source_observation_id ||
      !Number.isFinite(p.pnl_pct) || p.pnl_pct > threshold || p.price_missing_raw || p.deposits_missing_raw ||
      p.pnl_fallback || p.valuation_complete === false) {
    _confirmedStops.delete(p.position);
    return action;
  }
  walletWriter.prioritizeStop();
  return { action:'CLOSE', rule:'exit', exit_action:'STOP_LOSS', caller:'fresh_deferred_stop',
    reason:`Stop loss: PnL ${p.pnl_pct.toFixed(2)}% <= ${threshold}%` };
}

async function executeManagementActions(actionPositions, actionMap, { liveMessage = null, cur = "$" } = {}) {
  const lines = [];
  const instructionPositions = [];

  const mechanical = actionPositions.filter((p) => actionMap.get(p.position).action !== "INSTRUCTION");
  if (mechanical.length) {
    log("cron", `Management: executing ${mechanical.length} mechanical action(s) — no LLM`);
  }

  for (const p of actionPositions) {
    const act = actionMap.get(p.position);
    const displayPair = displayManagementPair(p);
    if (act.action === "INSTRUCTION") {
      instructionPositions.push(p);
      continue;
    }

    if (act.action === "CLOSE") {
      if (act.rule === "guard" || act.decision_code?.startsWith("CONTINUING_DETERIORATION_BELOW_")) {
        lines.push(`${displayPair}: close BLOCKED — v2.1.1 guard is shadow-only`);
        continue;
      }
      if (_closeInFlightPositions.has(p.position)) {
        lines.push(`${displayPair}: close skipped — position close already in flight`);
        continue;
      }
      const reason = act.reason || (act.rule ? `Rule ${act.rule}` : "rule close");
      _closeInFlightPositions.add(p.position);
      try {
        const trigger_snapshot = buildTriggerSnapshot(p, act);
        if (liveMessage) await liveMessage.toolStart("close_position");
        if (p.protection_lifecycle_identity !== undefined && !isCurrentProtectionObservation(p)) {
          lines.push(`${displayPair}: close BLOCKED - protection lifecycle changed`);
          continue;
        }
        const res = await executeTool("close_position", { position_address: p.position, reason, trigger_snapshot },
          { protectionObservation: p.protection_lifecycle_identity !== undefined ? p : null }).catch((e) => ({ error: e.message }));
        const ok = res?.success !== false && !res?.error && !res?.blocked;
        await liveMessage?.toolFinish("close_position", res, ok);
        if (res?.reconciliation_pending && res?.close_attempt_id) {
          _closeReconciliationPending.set(p.position, res.close_attempt_id);
        } else if (!res?.reconciliation_pending) {
          _closeReconciliationPending.delete(p.position);
        }
        lines.push(ok ? `${displayPair}: closed (${reason})` : formatCloseExecutionResult(displayPair, reason, res));
      } finally {
        _closeInFlightPositions.delete(p.position);
        // Submission can outlive the observation's freshness. Only the same
        // lifecycle owns the intent, even after a long failed confirmation.
        if (p.protection_lifecycle_identity === undefined || trackedPositionIdentity(getTrackedPosition(p.position)) === p.protection_lifecycle_identity) clearCloseIntent(p.position);
      }
    } else if (act.action === "CLAIM") {
      await liveMessage?.toolStart("claim_fees");
      if (shutdownStarted || walletWriter.busy || !isCurrentProtectionObservation(p)) continue;
      const res = await executeTool("claim_fees", { position_address: p.position }).catch((e) => ({ error: e.message }));
      const ok = res?.success !== false && !res?.error && !res?.blocked;
      await liveMessage?.toolFinish("claim_fees", res, ok);
      lines.push(`${displayPair}: ${ok ? "fees claimed" : `claim FAILED — ${res?.error || res?.reason || "unknown"}`}`);
    }
  }

  if (instructionPositions.length > 0) {
    log("cron", `Management: ${instructionPositions.length} instruction position(s) — invoking LLM [model: ${config.llm.managementModel}]`);
    const actionBlocks = instructionPositions.map((p) => [
      `POSITION: ${displayManagementPair(p)} (${p.position})`,
      `  pool: ${p.pool}`,
      `  pnl_pct: ${p.pnl_pct}% | unclaimed_fees: ${cur}${p.unclaimed_fees_usd} | value: ${cur}${p.total_value_usd} | fee_per_tvl_24h: ${p.fee_per_tvl_24h ?? "?"}%`,
      `  bins: lower=${p.lower_bin} upper=${p.upper_bin} active=${p.active_bin} | oor_minutes: ${p.minutes_out_of_range ?? 0}`,
      `  instruction: "${p.instruction}"`,
    ].join("\n")).join("\n\n");

    const { content } = await agentLoop(`
INSTRUCTION EVALUATION — ${instructionPositions.length} position(s)

${actionBlocks}

For each position, evaluate the instruction condition against the live data:
- If the condition is MET → call close_position (it claims fees internally; do NOT call claim_fees first).
- If NOT met → HOLD, do nothing.

After evaluating, write a brief one-line result per position.
    `, config.llm.maxSteps, [], "MANAGER", config.llm.managementModel, 2048, {
      onToolStart: async ({ name }) => { await liveMessage?.toolStart(name); },
      onToolFinish: async ({ name, result, success }) => { await liveMessage?.toolFinish(name, result, success); },
    });
    if (content) lines.push(content);
  }

  return lines.join("\n");
}

// Suppress STALE warnings for very young positions — Meteora /pnl indexer
// can take a few minutes to pick up a freshly opened position, so missing
// fee_per_tvl_24h on a < 5 min old position is expected, not a degraded
// data source. The hard fields (value/unclaimed/pnl_pct) come from the RPC
// path and should always be present, so they still trigger STALE.
const STALE_GRACE_MIN = 5;

function getStalePositionFields(position) {
  const missing = [];
  if (position.total_value_usd == null) missing.push("value");
  if (position.unclaimed_fees_usd == null) missing.push("unclaimed");
  if (position.pnl_pct == null) missing.push("pnl_pct");
  // fee_per_tvl_24h comes from Meteora /pnl API which lags fresh deploys;
  // only suppress the stale flag once the position is provably young
  // (age_minutes is set AND below grace window). If age_minutes is missing
  // entirely, that's itself a degraded data source — fall through to flag.
  const ageMin = position.age_minutes;
  const isFreshlyDeployed = Number.isFinite(Number(ageMin)) && Number(ageMin) < STALE_GRACE_MIN;
  if (position.fee_per_tvl_24h == null && !isFreshlyDeployed) {
    missing.push("fee_per_tvl_24h");
  }
  return missing;
}

export function confirmAutomaticStopLoss({ productionPosition: position, scanMetadata, caller, exit = null, stopLossPct = config.management.stopLossPct }) {
  const sourceObservationId = typeof position?.source_observation_id === "string"
    ? position.source_observation_id.trim()
    : "";
  const sourceObservedAt = position?.source_observed_at ?? position?.observed_at ?? null;
  const scanId = typeof (position?.scan_id ?? scanMetadata?.scan_id) === "string"
    ? (position.scan_id ?? scanMetadata.scan_id).trim()
    : "";
  const completeScan = !!scanMetadata &&
    Array.isArray(scanMetadata.positions) &&
    Number.isSafeInteger(scanMetadata.total_positions) &&
    scanMetadata.total_positions === scanMetadata.positions.length &&
    scanMetadata.complete === true &&
    scanMetadata.partial === false &&
    scanMetadata.scan_complete === true &&
    !scanMetadata.error &&
    !scanMetadata.scan_error &&
    scanMetadata._wideRangeIncomplete !== true;
  const pnlPct = position?.pnl_pct;
  const threshold = stopLossPct;
  const reliable = !!sourceObservationId && !!sourceObservedAt && !!scanId && completeScan &&
    !position.deposits_missing_raw && !position.deposits_missing && !position.pnl_fallback;
  // v2.2.8: suppress SL confirmation when price feed failed — do not let
  // fabricated pnl_pct accumulate toward the two-tick confirmation.
  const priceMissingThisTick = position?.price_missing_raw === true || position?.price_missing === true
    || position?.valuation_complete === false;
  if (config.management.stopLossSuppressPriceFailure === true && priceMissingThisTick) {
    return null;
  }
  const confirmation = registerStopLossObservation(position?.position, {
    sourceObservationId,
    sourceObservedAt,
    pnlPct,
    stopLossPct: threshold,
    reliable,
  });
  if (!confirmation.fire) return null;

  return {
    action: "CLOSE",
    rule: "exit",
    reason: exit?.action === "STOP_LOSS"
      ? exit.reason
      : `Stop loss: PnL ${pnlPct.toFixed(2)}% <= ${threshold}%`,
    exit_action: "STOP_LOSS",
    source_observation_id: sourceObservationId,
    source_observed_at: sourceObservedAt,
    scan_id: scanId,
    caller,
  };
}

export async function runManagementCycle({ silent = false } = {}) {
  if (_managementBusy) return null;
  reloadManagementConfig();
  _managementBusy = true;
  timers.managementLastRun = Date.now();
  log("cron", "Starting management cycle");
  let mgmtReport = null;
  let positions = [];
  let liveMessage = null;
  const screeningCooldownMs = 5 * 60 * 1000;

  try {
    const livePositions = await getMyPositions({ force: true }).catch((e) => {
      log("cron_error", `getMyPositions failed in management cycle: ${e?.message || e}`);
      return null;
    });
    if (livePositions) {
      writeLivePositions(livePositions.positions);
      void walletSnapshotTick(livePositions);
    }
    const protectionScan = selectPositionProtectionScan(livePositions);
    positions = protectionScan?.positions || [];

    if (positions.length === 0) {
      if (!livePositions || livePositions.complete !== true || livePositions.partial !== false) {
        mgmtReport = "Position discovery incomplete; entry blocked while exact-position reconciliation continues.";
        log("cron", mgmtReport);
        return mgmtReport;
      }
      log("cron", "No open positions — triggering screening cycle");
      mgmtReport = "No open positions. Triggering screening cycle.";
      runScreeningCycle({ caller: "management_no_positions" }).catch((e) => log("cron_error", `Triggered screening failed: ${e.message}`));
      return mgmtReport;
    }

    // Snapshot + load pool memory
    // getMyPositions owns missing-position close reconciliation. Management only
    // auto-tracks positions discovered on-chain but absent from local state.
    for (const p of positions) {
      if (!getTrackedPosition(p.position)) {
        log("state", `Auto-tracking untracked on-chain position: ${p.position.slice(0, 8)} (${p.pair || p.pool?.slice(0, 8)})`);
        const autoDeployedAt = Number.isFinite(Number(p.age_minutes))
          ? new Date(Date.now() - Number(p.age_minutes) * 60000).toISOString()
          : null;
        trackPosition({
          position: p.position,
          owner_wallet: livePositions.wallet,
          pool: p.pool,
          pool_name: p.pair || null,
          strategy: "bid_ask",
          bin_range: { min: p.lower_bin ?? null, max: p.upper_bin ?? null, active: p.active_bin ?? null },
          amount_sol: 0,
          active_bin: p.active_bin ?? null,
          deployed_at: autoDeployedAt,
        });
      }
      repairPositionFromExposure(p, livePositions.wallet);
    }

    const positionData = positions.map(p => bindExitObservation(p, livePositions.wallet)).filter(Boolean).map((p) => {
      recordPositionSnapshot(p.pool, p);
      const staleFields = getStalePositionFields(p);
      const observation = {
        ...p,
        display_pair: displayManagementPair(p),
        recall: recallForPool(p.pool),
        data_source_stale: staleFields.length > 0,
        data_source_missing_fields: staleFields,
      };
      if (p.protection_lifecycle_identity !== undefined) Object.defineProperty(observation, "protection_lifecycle_identity", {
        value: p.protection_lifecycle_identity, enumerable: true, writable: false, configurable: false,
      });
      return observation;
    });

    // Classify SL/trailing first. Guard runs before deferred OOR-above/low-yield.
    // v2.1.15: Use coherent peak confirmation and positive-exit authority.
    const confirmTicksV215 = Math.max(2, Number(config.pnl?.confirmTicks ?? 2));
    const priorityExitMap = new Map();
    const deferredExitMap = new Map();
    for (const p of positionData) {
      // v2.1.15: Classify before mutating peak state
      if (p.protection_lifecycle_identity !== undefined && !isCurrentProtectionObservation(p)) continue;
      const peakResult = confirmPeakV215(p.position, p, config.pnl, config.management);
      coordinatePositiveExit(p, protectionScan, peakResult, confirmTicksV215);

      // v2.1.15: Evaluate positive exits through shared authority
      const trailingResult = evaluateTrailingExitV215(p.position, p, config.pnl, config.management);
      const tpResult = evaluateDirectTPV215(p.position, p, config.pnl, config.management);

      // Stop loss is NOT routed through positive-exit gate
      const exit = updatePnlAndCheckExits(p.position, p, config.management);
      const confirmedStopLoss = prioritizeConfirmedStop(p, confirmAutomaticStopLoss({
        productionPosition: p,
        scanMetadata: protectionScan,
        caller: "scheduled_management",
        exit,
      }));
      if (confirmedStopLoss) {
        priorityExitMap.set(p.position, confirmedStopLoss);
        log("state", `Exit alert for ${p.pair}: ${confirmedStopLoss.reason}`);
      } else if (trailingResult?.action === "TRAILING_TP" && !trailingResult.needs_confirmation) {
        setPendingCloseTrigger(p.position, null);
        priorityExitMap.set(p.position, { action: "CLOSE", rule: "exit", reason: trailingResult.reason, exit_action: "TRAILING_TP" });
        log("state", `Exit alert for ${p.pair}: ${trailingResult.reason}`);
      } else if (tpResult?.action === "TAKE_PROFIT" && !tpResult.needs_confirmation) {
        setPendingCloseTrigger(p.position, null);
        priorityExitMap.set(p.position, { action: "CLOSE", rule: "exit", reason: tpResult.reason, exit_action: "TAKE_PROFIT" });
        log("state", `Exit alert for ${p.pair}: ${tpResult.reason}`);
      } else if (exit && exit.action !== "STOP_LOSS" && exit.action !== "TRAILING_TP") {
        setPendingCloseTrigger(p.position, exit.action === "LOW_YIELD" ? "LOW_YIELD_CHECK" : null);
        deferredExitMap.set(p.position, { action: "CLOSE", rule: "exit", reason: exit.reason, exit_action: exit.action });
        log("state", `Exit alert for ${p.pair}: ${exit.reason}`);
      }
    }

    // ── Deterministic rule checks (no LLM) ──────────────────────────
    // action: CLOSE | CLAIM | STAY | INSTRUCTION (needs LLM)
    const actionMap = new Map();
    for (const p of positionData) {
      // Hard exit — highest priority
      if (priorityExitMap.has(p.position)) {
        actionMap.set(p.position, priorityExitMap.get(p.position));
        continue;
      }
      if (deferredExitMap.has(p.position)) {
        actionMap.set(p.position, deferredExitMap.get(p.position));
        continue;
      }

      const closeRule = getDeterministicCloseRule(p, config.management);
      if (closeRule) {
        setPendingCloseTrigger(p.position, closeRule.rule === 5 ? "LOW_YIELD_CHECK" : closeRule.rule === 6 ? "STAGNATION_CHECK" : null);
        actionMap.set(p.position, closeRule);
        continue;
      }
      // Instructions are lower priority than deterministic OOR-above/low-yield.
      if (p.instruction) {
        actionMap.set(p.position, { action: "INSTRUCTION" });
        continue;
      }
      setPendingCloseTrigger(p.position, null);
      // Claim rule
      if (((p.unclaimed_fees_true_usd ?? p.unclaimed_fees_usd) ?? 0) >= config.management.minClaimAmount) {
        actionMap.set(p.position, { action: "CLAIM" });
        continue;
      }
      actionMap.set(p.position, { action: "STAY" });
    }

    // ── Build JS report ──────────────────────────────────────────────
    const totalValue = positionData.reduce((s, p) => s + (p.total_value_usd ?? 0), 0);
    const totalUnclaimed = positionData.reduce((s, p) => s + (p.unclaimed_fees_usd ?? 0), 0);
    const totalPnl = positionData.reduce((s, p) => s + (p.pnl_usd ?? 0), 0);

    const reportLines = positionData.map((p) => {
      const act = actionMap.get(p.position);
      const inRange = p.in_range ? "🟢 IN" : `🔴 OOR ${p.minutes_out_of_range ?? 0}m`;
      const val = config.management.solMode ? `◎${p.total_value_usd ?? "?"}` : `$${p.total_value_usd ?? "?"}`;
      const unclaimed = config.management.solMode ? `◎${p.unclaimed_fees_usd ?? "?"}` : `$${p.unclaimed_fees_usd ?? "?"}`;
      const statusLabel = act.action === "INSTRUCTION" ? "HOLD (instruction)" : act.action;
      const pnlDisplay = p.deposits_missing_raw ? "n/a" : config.management.solMode ? `◎${(p.pnl_usd ?? 0).toFixed(4)}` : `$${(p.pnl_usd ?? 0).toFixed(2)}`;
      let line = `**${p.display_pair}** | Age: ${p.age_minutes ?? "?"}m | Val: ${val} | Unclaimed: ${unclaimed} | PnL: ${pnlDisplay} (${p.pnl_pct ?? "?"}%) | Yield: ${p.fee_per_tvl_24h ?? "?"}% | ${inRange} | ${statusLabel}`;
      if (p.data_source_stale) {
        line += `\n⚠ DATA SOURCE STALE: missing ${p.data_source_missing_fields.join(", ")} (PnL API unavailable, portfolio fallback only)`;
      }
      if (p.instruction) line += `\nNote: "${p.instruction}"`;
      if (act.action === "CLOSE" && act.rule === "exit") line += `\n⚡ Exit: ${act.reason}`;
      if (act.action === "CLOSE" && act.rule && act.rule !== "exit") line += `\nRule ${act.rule}: ${act.reason}`;
      if (act.action === "CLAIM") line += `\n→ Claiming fees`;
      return line;
    });

    const stalePositions = positionData.filter((p) => p.data_source_stale);
    const staleSummary = stalePositions.length > 0
      ? `\n\n⚠ DATA SOURCE STALE: ${stalePositions.length} position(s) missing live PnL fields (${stalePositions.map((p) => p.display_pair).join(", ")}).`
      : "";

    const needsAction = [...actionMap.values()].filter(a => a.action !== "STAY");
    const actionSummary = needsAction.length > 0
      ? needsAction.map(a => a.action === "INSTRUCTION" ? "EVAL instruction" : `${a.action}${a.reason ? ` (${a.reason})` : ""}`).join(", ")
      : "no action";

    const cur = config.management.solMode ? "◎" : "$";
    const pnlSign = totalPnl >= 0 ? "+" : "";
    const noActionLine = actionMap.size > 0 && actionSummary === "no action"
      ? "No tool actions needed."
      : null;
    mgmtReport = [
      noActionLine,
      reportLines.join("\n\n"),
      `Summary: 💼 ${positions.length} positions | ${cur}${totalValue.toFixed(4)} | fees: ${cur}${totalUnclaimed.toFixed(4)} | PnL: ${cur}${pnlSign}${totalPnl.toFixed(4)} | ${actionSummary}${staleSummary}`,
    ].filter(Boolean).join("\n\n");

    // ── Call LLM only if action needed ──────────────────────────────
    // Execute at most one close from this scan. Never replay another position's
    // old decision after a slow settlement; the fast poll will reevaluate it.
    const ranked = positionData.filter(p => actionMap.get(p.position).action !== 'STAY')
      .sort((a,b) => exitPriority(actionMap.get(a.position)) - exitPriority(actionMap.get(b.position)));
    const wantsClose = actionMap.get(ranked[0]?.position)?.action === 'CLOSE';
    const actionPositions = shutdownStarted || (wantsClose ? !walletWriter.canClose : walletWriter.busy) ? [] :
      wantsClose ? ranked.slice(0, 1) : ranked;
    for (const p of ranked) if (!actionPositions.includes(p)) releaseUnusedExit(p);
    for (const p of actionPositions) _confirmedStops.delete(p.position);

    if (actionPositions.length > 0) {
      const content = await executeManagementActions(actionPositions, actionMap, { liveMessage, cur });
      mgmtReport += content ? `\n\n${content}` : "";
    } else {
      log("cron", "Management: all positions STAY — skipping LLM");
    }

    // Trigger screening after management
    const afterPositions = await getMyPositions({ force: true }).catch(() => null);
    const afterCount = afterPositions?.positions?.length ?? 0;
    if (afterCount < config.risk.maxPositions && Date.now() - _screeningLastTriggered > screeningCooldownMs) {
      log("cron", `Post-management: ${afterCount}/${config.risk.maxPositions} positions — triggering screening`);
      runScreeningCycle({ caller: "management_available_slot" }).catch((e) => log("cron_error", `Triggered screening failed: ${e.message}`));
    }
  } catch (error) {
    log("cron_error", `Management cycle failed: ${error.message}`);
    mgmtReport = `Management cycle failed: ${error.message}`;
  } finally {
    _managementBusy = false;
    if (!silent && telegramEnabled()) {
      if (mgmtReport) {
        if (liveMessage) await liveMessage.finalizeAndNotify(stripThink(mgmtReport)).catch(() => {});
        else {
          const notification = await sendMessage(`🔄 Management Cycle\nv${VERSION} | Mode: Deterministic\n\n${stripThink(mgmtReport)}`).catch(() => null);
          const messageId = notification?.result?.message_id;
          if (messageId) log("telegram", `Final cycle notification delivered: 🔄 Management Cycle message_id=${messageId}`);
          else log("telegram_error", "Final cycle notification failed after retries: 🔄 Management Cycle");
        }
      }
      for (const p of positions) {
        if (!p.in_range && p.minutes_out_of_range >= config.management.outOfRangeWaitMinutes) {
          notifyOutOfRange({ pair: p.pair, minutesOOR: p.minutes_out_of_range }).catch(() => { });
        }
      }
    }
  }
  return mgmtReport;
}

const OPPORTUNITY_RESULT_VALUES = new Set(["unavailable", "rejected", "not_admitted", "attempt_blocked", "submission_started", "confirmation_pending", "deployed", "failed"]);
const OPPORTUNITY_BLOCK_CLASSES = new Set(["permanent", "transient", "none"]);
const OPPORTUNITY_ENTRY_SOURCES = new Set(["opportunity_poller", "opportunity_screening_fallback"]);
const OPPORTUNITY_BLOCK_CODES = new Set([
  "none", "opportunity_candidate_unavailable", "stale_candidate_evidence", "pool_identity_mismatch",
  "base_mint_identity_mismatch", "hard_filter_rejected", "below_deploy_admission",
  "deploy_attempt_blocked", "deploy_submission_failed", "reconciliation_failed", "screening_failed",
  "invalid_trigger_schema",
]);

export function buildOpportunityScreeningResult(trigger, overrides = {}) {
  const exact = overrides.exactCandidate ?? {
    pool: trigger?.candidate_pool ?? null,
    base_mint: trigger?.candidate_base_mint ?? null,
    evidence_fingerprint: trigger?.evidence_fingerprint ?? null,
    result: overrides.status === "failed" ? "failed" : "not_admitted",
    block_code: overrides.blockCode ?? "below_deploy_admission",
    block_class: overrides.blockClass ?? (overrides.status === "failed" ? "transient" : "permanent"),
    attempted: false,
    exposure_attempt_id: null,
  };
  const attempts = (Array.isArray(overrides.attempts) ? overrides.attempts : []).slice(0, 10).map(attempt => ({
    pool: OPPORTUNITY_BASE58.test(attempt?.pool || "") ? attempt.pool : null,
    base_mint: OPPORTUNITY_BASE58.test(attempt?.base_mint || "") ? attempt.base_mint : null,
    entry_source: OPPORTUNITY_ENTRY_SOURCES.has(attempt?.entry_source) ? attempt.entry_source : null,
    result: OPPORTUNITY_RESULT_VALUES.has(attempt?.result) ? attempt.result : "failed",
    block_code: OPPORTUNITY_BLOCK_CODES.has(attempt?.block_code) ? attempt.block_code : "screening_failed",
    exposure_attempt_id: /^[A-Za-z0-9._:-]{1,64}$/.test(attempt?.exposure_attempt_id || "") ? attempt.exposure_attempt_id : null,
    position_address: OPPORTUNITY_BASE58.test(attempt?.position_address || "") ? attempt.position_address : null,
  }));
  const boundedExact = {
    pool: OPPORTUNITY_BASE58.test(exact?.pool || "") ? exact.pool : null,
    base_mint: OPPORTUNITY_BASE58.test(exact?.base_mint || "") ? exact.base_mint : null,
    evidence_fingerprint: /^[a-f0-9]{64}$/.test(exact?.evidence_fingerprint || "") ? exact.evidence_fingerprint : null,
    result: OPPORTUNITY_RESULT_VALUES.has(exact?.result) ? exact.result : "failed",
    block_code: OPPORTUNITY_BLOCK_CODES.has(exact?.block_code) ? exact.block_code : "screening_failed",
    block_class: OPPORTUNITY_BLOCK_CLASSES.has(exact?.block_class) ? exact.block_class : "transient",
    attempted: exact?.attempted === true,
    exposure_attempt_id: /^[A-Za-z0-9._:-]{1,64}$/.test(exact?.exposure_attempt_id || "") ? exact.exposure_attempt_id : null,
  };
  return {
    schema_version: 1,
    trigger_id: trigger?.trigger_id ?? null,
    status: ["completed", "failed"].includes(overrides.status) ? overrides.status : "completed",
    exact_candidate: boundedExact,
    attempts,
    final_selection: ["exact", "fallback", "none"].includes(overrides.finalSelection) ? overrides.finalSelection : "none",
    position_address: OPPORTUNITY_BASE58.test(overrides.positionAddress || "") ? overrides.positionAddress : null,
    entry_source: OPPORTUNITY_ENTRY_SOURCES.has(overrides.entrySource) ? overrides.entrySource : null,
  };
}

function screeningReturn(report, structured, trigger, overrides) {
  return structured ? buildOpportunityScreeningResult(trigger, overrides) : report;
}

async function notifyScreeningResult(report, silent) {
  if (!silent && report && telegramEnabled()) {
    await sendMessage(`🔍 Screening Cycle\nv${VERSION} | Mode: Deterministic\n\n${stripThink(report)}`).catch(() => {});
  }
}

function deployResultState(result, success) {
  if (result?.ambiguous || result?.block_code === "finalized_position_pending") return "confirmation_pending";
  if (success && result?.position) return "deployed";
  if (result?.blocked) return "attempt_blocked";
  return "failed";
}

export function buildOpportunityEntryProvenance(trigger, candidate, exact, exactBlockClass = null) {
  return {
    schema_version: 2,
    entry_source: exact ? "opportunity_poller" : "opportunity_screening_fallback",
    opportunity_trigger_id: trigger.trigger_id,
    opportunity_triggered_at: trigger.triggered_at,
    opportunity_candidate_pool: candidate.pool,
    opportunity_candidate_base_mint: candidate.base.mint,
    ...(!exact ? {
      opportunity_original_candidate_pool: trigger.candidate_pool,
      opportunity_original_candidate_base_mint: trigger.candidate_base_mint,
      opportunity_exact_candidate_block_class: exactBlockClass === "permanent" ? "permanent" : "transient",
    } : {}),
    opportunity_evidence_fingerprint: trigger.evidence_fingerprint,
    opportunity_config_revision: trigger.config_revision,
    opportunity_base_score: trigger.base_score,
    opportunity_bonus: trigger.smart_wallet_bonus,
    opportunity_boosted_score: trigger.boosted_score,
    opportunity_min_score: trigger.minimum_score,
    opportunity_score_timeframe: trigger.candidate_timeframe,
    opportunity_score_components: trigger.score_components,
    opportunity_score_observed: trigger.score_observed,
    opportunity_score_targets: trigger.score_targets,
  };
}

export async function runScreeningCycle({ silent = false, caller = "direct", opportunityTrigger = null, structured = false } = {}) {
  const wantsStructured = structured === true || opportunityTrigger !== null;
  if (opportunityTrigger && !validateOpportunityTrigger(opportunityTrigger)) {
    const report = "Screening blocked - invalid opportunity trigger";
    await notifyScreeningResult(report, silent);
    return screeningReturn(report, wantsStructured, opportunityTrigger, { status: "failed", blockCode: "invalid_trigger_schema" });
  }
  const blackout = checkScreeningBlackout(caller);
  if (blackout.block) {
    const report = buildScreeningBlackoutReport(blackout.decision, blackout.block);
    await notifyScreeningResult(report, silent);
    return screeningReturn(report, wantsStructured, opportunityTrigger, { blockCode: "below_deploy_admission" });
  }
  if (_screeningBusy) {
    log("cron", "Screening skipped — previous cycle still running");
    return screeningReturn(null, wantsStructured, opportunityTrigger, { status: "failed", blockCode: "screening_failed", blockClass: "transient" });
  }
  _screeningBusy = true; // set immediately — prevents TOCTOU race with concurrent callers
  _screeningLastTriggered = Date.now();

  // Hard guards — don't even run the agent if preconditions aren't met
  let prePositions, preBalance;
  let liveMessage = null;
  let screenReport = null;
  let structuredResult = opportunityTrigger ? buildOpportunityScreeningResult(opportunityTrigger) : null;
  let exactFreshRefreshUsed = false;
  let workflowDeferred = null;
  try {
    reloadManagementConfig();

    let exposureAdmission = getExposureEntryAdmissionStatus();
    if (!exposureAdmission.enabled) {
      await reconcileExposureAdmission({ updateAdmission: true });
      exposureAdmission = getExposureEntryAdmissionStatus();
    }
    if (!exposureAdmission.enabled) {
      screenReport = `Screening blocked - ${exposureAdmission.reason}\nblock_code=${exposureAdmission.block_code}`;
      log("cron", screenReport.replace(/\n/g, " "));
      return screeningReturn(screenReport, wantsStructured, opportunityTrigger, { blockCode: "below_deploy_admission", blockClass: "transient" });
    }

    try {
      prePositions = await getMyPositions({ force: true });
      const wallet = getWalletAddress();
      const reconciliation = await reconcileExposureAdmission({
        walletAddress: wallet,
        positionScan: prePositions,
        updateAdmission: true,
      });
      if (reconciliation?.success !== true) {
        screenReport = `Screening blocked - ${reconciliation?.reason || "exposure reconciliation required"}\nblock_code=${reconciliation?.block_code || "exposure_reconciliation_required"}`;
        log("cron", screenReport.replace(/\n/g, " "));
        return screeningReturn(screenReport, wantsStructured, opportunityTrigger, { blockCode: reconciliation?.block_code || "exposure_reconciliation_required", blockClass: "transient" });
      }
      const snapshot = await walletSnapshotTick(prePositions);
      if (config.screening.fixedSlotAllocation?.enabled && !prePositions.total_positions && snapshot && !['captured','disabled'].includes(snapshot.status)) {
        screenReport = 'Screening deferred — waiting for a verified flat-wallet baseline.';
        return screeningReturn(screenReport, wantsStructured, opportunityTrigger, { blockCode: 'below_deploy_admission', blockClass: 'transient' });
      }
      const reservations = getLiveReservationSummary({ wallet });
      if (prePositions.total_positions + (reservations.reserved_position_slots ?? 0) >= config.risk.maxPositions) {
        screenReport = 'Screening skipped — deploy sizing blocked (max_positions_reached).';
        return screeningReturn(screenReport, wantsStructured, opportunityTrigger, { blockCode: "below_deploy_admission" });
      }
    } catch (e) {
      log("cron_error", `Screening pre-check failed: ${e.message}`);
      screenReport = `Screening pre-check failed: ${e.message}`;
      return screeningReturn(screenReport, wantsStructured, opportunityTrigger, { status: "failed", blockCode: "screening_failed", blockClass: "transient" });
    }

    timers.screeningLastRun = Date.now();
    log("cron", `Starting screening cycle [model: ${config.llm.screeningModel}]`);

    // Fetch top candidates via shared discovery cache, then recon each sequentially with a small delay to avoid 429s
    const topCandidates = await getTopCandidates({ limit: 10, consumer: "screening", forceFresh: Boolean(opportunityTrigger) }).catch((e) => ({ _error: e }));
    if (topCandidates?._error) {
      workflowDeferred = gmgnDeferredStatus(topCandidates._error);
      screenReport = formatGmgnScreeningStatus(topCandidates._error) || `Screening failed: ${topCandidates._error.message}`;
      if (workflowDeferred) return { ...workflowDeferred, report: screenReport };
      return screeningReturn(screenReport, wantsStructured, opportunityTrigger, {
        exactCandidate: opportunityTrigger ? { ...structuredResult.exact_candidate, result: "unavailable", block_code: "opportunity_candidate_unavailable", block_class: "transient" } : undefined,
      });
    }
    let exactGeneration = topCandidates;
    let candidates = (topCandidates?.candidates || topCandidates?.pools || []).slice(0, 10);
    if (opportunityTrigger) {
      const exactIndex = candidates.findIndex((pool) => pool.pool === opportunityTrigger.candidate_pool);
      const exact = exactIndex >= 0 ? candidates[exactIndex] : null;
      if (!exact || exact.base?.mint !== opportunityTrigger.candidate_base_mint) {
        structuredResult = buildOpportunityScreeningResult(opportunityTrigger, {
          exactCandidate: { ...structuredResult.exact_candidate, result: "unavailable", block_code: exact ? "base_mint_identity_mismatch" : "opportunity_candidate_unavailable", block_class: "transient" },
        });
        if (exact) candidates = candidates.filter((pool) => pool !== exact);
      } else {
        candidates = [exact, ...candidates.slice(0, exactIndex), ...candidates.slice(exactIndex + 1)];
      }
    }
    const earlyFilteredExamples = topCandidates?.filtered_examples || [];
    const gmgnStageCounts = topCandidates?.stage_counts ?? null;
    const gmgnAllFiltered = topCandidates?.all_filtered ?? [];

    const allCandidates = [];
    for (const pool of candidates) {
      const mint = pool.base?.mint;
      const [smartWallets, narrative, tokenInfo] = await Promise.allSettled([
        checkSmartWalletsOnPool({ pool_address: pool.pool }),
        mint ? getTokenNarrative({ mint }) : Promise.resolve(null),
        mint ? getTokenInfo({ query: mint }) : Promise.resolve(null),
      ]);
      allCandidates.push({
        pool,
        sw: smartWallets.status === "fulfilled" ? smartWallets.value : null,
        n: narrative.status === "fulfilled" ? narrative.value : null,
        ti: tokenInfo.status === "fulfilled" ? tokenInfo.value?.results?.[0] : null,
        mem: recallForPool(pool.pool),
      });
      await new Promise(r => setTimeout(r, 150)); // avoid 429s
    }

    // Hard filters after token recon — block launchpads and excessive Jupiter bot holders
    // Skipped for GMGN: platforms already filtered upstream; bundler/bot data from GMGN pipeline
    const filteredOut = [];
    const passing = allCandidates.filter(({ pool, ti }) => {
      if (pool.gmgn) return true;
      const launchpad = ti?.launchpad ?? null;
      const launchpadRejectReason = getLaunchpadRejectReason(launchpad, config.screening);
      if (launchpadRejectReason) {
        log("screening", `Skipping ${pool.name} — ${launchpadRejectReason}`);
        filteredOut.push({ name: pool.name, reason: launchpadRejectReason });
        return false;
      }
      const botPct = ti?.audit?.bot_holders_pct;
      const maxBotHoldersPct = config.screening.maxBotHoldersPct;
      if (botPct != null && maxBotHoldersPct != null && botPct > maxBotHoldersPct) {
        log("screening", `Bot-holder filter: dropped ${pool.name} — bots ${botPct}% > ${maxBotHoldersPct}%`);
        filteredOut.push({ name: pool.name, reason: `bot holders ${botPct}% > ${maxBotHoldersPct}%` });
        return false;
      }
      return true;
    });
    if (opportunityTrigger && structuredResult.exact_candidate.result === "not_admitted" && !passing.some(({ pool }) => pool.pool === opportunityTrigger.candidate_pool)) {
      structuredResult = buildOpportunityScreeningResult(opportunityTrigger, {
        exactCandidate: { ...structuredResult.exact_candidate, result: "rejected", block_code: "hard_filter_rejected", block_class: "permanent" },
      });
    }
    const passingByPool = new Map(passing.map(item => [item.pool.pool, item.pool]));

    if (passing.length === 0) {
      const combined = filteredOut.length > 0 ? filteredOut : earlyFilteredExamples;
      const combinedExamples = combined.slice(0, 5)
        .map((entry) => `- ${entry.name}: ${entry.reason}`)
        .join("\n");
      const funnelBlock = buildGmgnFunnelReport(gmgnStageCounts, gmgnAllFiltered, { fromStage: 2 });
      const thresholds = `Thresholds: tvl>$${config.screening.minTvl} | vol>$${config.screening.minVolume} | organic>${config.screening.minOrganic}% | holders>${config.screening.minHolders} | fee/tvl>${config.screening.minFeeActiveTvlRatio}%`;
      screenReport = funnelBlock
        ? `No candidates available.\n\n${funnelBlock}`
        : combinedExamples
          ? `No candidates available.\nFiltered examples:\n${combinedExamples}`
          : `No candidates available (all filtered).\n${thresholds}`;
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "No candidates available",
        reason: funnelBlock || combinedExamples || "All candidates filtered before deploy",
        rejected: combined.slice(0, 5).map((entry) => `${entry.name}: ${entry.reason}`),
      });
      return wantsStructured ? structuredResult : screenReport;
    }

    // Discovery needs position identities, not a wallet balance. Only price a
    // real shortlist. The executor still revalidates funds before every entry.
    try {
      preBalance = await getWalletBalances();
      if (preBalance?.error || typeof preBalance?.wallet !== 'string' || !preBalance.wallet.trim() || preBalance.wallet !== prePositions.wallet ||
          !Number.isFinite(preBalance.sol) || preBalance.sol < 0) {
        throw new Error(preBalance?.error_code === 'MAX_USAGE_REACHED'
          ? 'Wallet balance unavailable [MAX_USAGE_REACHED] (Helius RPC quota exceeded — replace RPC key/endpoint); screening blocked until a valid RPC snapshot is available'
          : 'Wallet balance unavailable; screening blocked until a valid RPC snapshot is available');
      }
      const reservations = getLiveReservationSummary({ wallet: preBalance.wallet });
      const available = applyLiveDeployReservations(preBalance, prePositions, reservations);
      prePositions = available.positionScan;
      preBalance = available.walletBalance;
      const minRequired = config.management.deployAmountSol + config.management.gasReserve;
      if (process.env.DRY_RUN !== 'true' && preBalance.sol < minRequired) {
        screenReport = `Screening skipped — insufficient SOL (${preBalance.sol.toFixed(3)} < ${minRequired} needed for deploy + gas).`;
        log('cron',screenReport);
        appendDecision({ type:'skip', actor:'SCREENER', summary:'Screening skipped',
          reason:`Insufficient SOL (${preBalance.sol.toFixed(3)} < ${minRequired})` });
        return screeningReturn(screenReport, wantsStructured, opportunityTrigger, { blockCode: 'below_deploy_admission' });
      }
    } catch (e) {
      screenReport = `Screening pre-check failed: ${e.message}`;
      log('cron_error',screenReport);
      return screeningReturn(screenReport, wantsStructured, opportunityTrigger, { status: 'failed', blockCode: 'screening_failed', blockClass: 'transient' });
    }
    const currentBalance = preBalance;
    const sizing = resolveDeploySizing(currentBalance, prePositions, sizingConfigFrom(config));
    if (sizing.status === "blocked") {
      screenReport = `Screening skipped — deploy sizing blocked (${sizing.block_code}).`;
      return screeningReturn(screenReport, wantsStructured, opportunityTrigger, { blockCode: "below_deploy_admission" });
    }
    const deployAmount = sizing.amount_sol;
    const sizingMode = sizing.status === 'wallet_calendar_allocation' ? 'Wallet Calendar' : sizing.status === "active_position_tier_allocation" ? "active-position tier" : "remaining slots";
    const sizingDiagnostic = `Sizing mode: ${sizingMode} | ${sizing.allocation_tier} (divisor ${sizing.allocation_divisor})`;
    log("cron", `Deploy sizing diagnostic: ${sizing.status}, ${deployAmount} SOL (wallet: ${currentBalance.sol} SOL, active positions: ${sizing.active_positions}, reserved slots: ${sizing.reserved_position_slots}, tier: ${sizing.allocation_tier}, divisor: ${sizing.allocation_divisor}, deployable free: ${sizing.deployable_free_sol} SOL, canonical amount: ${sizing.canonical_amount_sol} SOL)` +
      (sizing.calendar_captured_at ? ` Calendar: ${sizing.calendar_balance_lamports/1e9} SOL at ${sizing.calendar_captured_at}` : ''));

    if (passing.length <= 1 && gmgnStageCounts) {
      const funnelBlock = buildGmgnFunnelReport(gmgnStageCounts, gmgnAllFiltered, { fromStage: 2 });
      if (funnelBlock) log("screening", `GMGN funnel (sparse):\n${funnelBlock}`);
    }

    // Pre-fetch active_bin for all passing candidates in parallel
    const activeBinResults = await Promise.allSettled(
      passing.map(({ pool }) => getActiveBin({ pool_address: pool.pool }))
    );

    // Build compact candidate blocks
    const candidateBlocks = passing.map(({ pool, sw, n, ti, mem }, i) => {
      const botPct = ti?.audit?.bot_holders_pct ?? "?";
      const top10Pct = ti?.audit?.top_holders_pct ?? "?";
      const feesSol = ti?.global_fees_sol ?? "?";
      const launchpad = ti?.launchpad ?? null;
      const priceChange = ti?.stats_1h?.price_change;
      const netBuyers = ti?.stats_1h?.net_buyers;
      const activeBin = activeBinResults[i]?.status === "fulfilled" ? activeBinResults[i].value?.binId : null;

      // OKX signals
      const okxParts = [
        pool.risk_level     != null ? `risk=${pool.risk_level}`               : null,
        pool.bundle_pct     != null ? `bundle=${pool.bundle_pct}%`            : null,
        pool.sniper_pct     != null ? `sniper=${pool.sniper_pct}%`            : null,
        pool.suspicious_pct != null ? `suspicious=${pool.suspicious_pct}%`    : null,
        pool.new_wallet_pct != null ? `new_wallets=${pool.new_wallet_pct}%`   : null,
        pool.is_rugpull != null ? `rugpull=${pool.is_rugpull ? "YES" : "NO"}` : null,
        pool.is_wash != null ? `wash=${pool.is_wash ? "YES" : "NO"}` : null,
      ].filter(Boolean).join(", ");
      const okxUnavailable = config.screening.okxFilterEnabled !== false && !okxParts && pool.price_vs_ath_pct == null;

      const okxTags = [
        pool.smart_money_buy    ? "smart_money_buy"    : null,
        pool.kol_in_clusters    ? "kol_in_clusters"    : null,
        pool.dex_boost          ? "dex_boost"          : null,
        pool.dex_screener_paid  ? "dex_screener_paid"  : null,
        pool.dev_sold_all       ? "dev_sold_all(bullish)" : null,
      ].filter(Boolean).join(", ");
      const pvpLine = pool.is_pvp
        ? `  pvp: HIGH — rival ${pool.pvp_rival_name || pool.pvp_symbol} (${pool.pvp_rival_mint?.slice(0, 8)}...) has pool ${pool.pvp_rival_pool?.slice(0, 8)}..., tvl=$${pool.pvp_rival_tvl}, holders=${pool.pvp_rival_holders}, fees=${pool.pvp_rival_fees}SOL`
        : null;
      let block;
      if (pool.gmgn) {
        block = [
          `POOL: ${pool.name} (${pool.pool})`,
          formatGmgnCandidateForPrompt(pool),
          pvpLine,
          `  smart_wallets: ${sw?.in_pool?.length ?? 0} present${sw?.in_pool?.length ? ` → CONFIDENCE BOOST (${sw.in_pool.map(w => w.name).join(", ")})` : ""}`,
          activeBin != null ? `  active_bin: ${activeBin}` : null,
          n?.narrative ? `  narrative_untrusted: ${sanitizeUntrustedPromptText(n.narrative, 500)}` : `  narrative_untrusted: none`,
          mem ? `  memory_untrusted: ${sanitizeUntrustedPromptText(mem, 500)}` : null,
        ].filter(Boolean).join("\n");
      } else {
        const gmgnPriceLine = pool.gmgn_price_action
          ? `  gmgn_price: rsi2=${pool.gmgn_price_action.rsi2 ?? "?"}, supertrend=${pool.gmgn_price_action.supertrend?.direction || "?"}, price_vs_ath=${pool.gmgn_price_action.priceVsAthPct ?? "?"}%, 1h_change=${pool.gmgn_price_action.priceChangePct ?? "?"}%, max_vol_candle=${pool.gmgn_price_action.maxVolumeShare ?? "?"}%`
          : null;
        block = [
          `POOL: ${pool.name} (${pool.pool})`,
          `  metrics: bin_step=${pool.bin_step}, fee_pct=${pool.fee_pct}%, fee_tvl=${pool.fee_active_tvl_ratio}, vol=$${pool.volume_window}, tvl=$${pool.tvl ?? pool.active_tvl}, volatility_${pool.volatility_timeframe || "30m"}=${pool.volatility}, mcap=$${pool.mcap}, organic=${pool.organic_score}${pool.token_age_hours != null ? `, age=${pool.token_age_hours}h` : ""}`,
          `  audit: top10=${top10Pct}%, bots=${botPct}%, fees=${feesSol}SOL${launchpad ? `, launchpad=${launchpad}` : ""}`,
          gmgnPriceLine,
          pvpLine,
          okxParts ? `  okx: ${okxParts}` : okxUnavailable ? `  okx: unavailable` : null,
          okxTags  ? `  tags: ${okxTags}` : null,
          pool.price_vs_ath_pct != null ? `  ath: price_vs_ath=${pool.price_vs_ath_pct}%${pool.top_cluster_trend ? `, top_cluster=${pool.top_cluster_trend}` : ""}` : null,
          `  smart_wallets: ${sw?.in_pool?.length ?? 0} present${sw?.in_pool?.length ? ` → CONFIDENCE BOOST (${sw.in_pool.map(w => w.name).join(", ")})` : ""}`,
          activeBin != null ? `  active_bin: ${activeBin}` : null,
          priceChange != null ? `  1h: price${priceChange >= 0 ? "+" : ""}${priceChange}%, net_buyers=${netBuyers ?? "?"}` : null,
          n?.narrative ? `  narrative_untrusted: ${sanitizeUntrustedPromptText(n.narrative, 500)}` : `  narrative_untrusted: none`,
          mem ? `  memory_untrusted: ${sanitizeUntrustedPromptText(mem, 500)}` : null,
        ].filter(Boolean).join("\n");
      }

      stageFilterSnapshot(pool.pool, buildFilterSnapshot({
        candidate: pool,
        tokenInfo: ti,
        smartWalletResult: sw,
        source: topCandidates?.source,
        screeningConfig: config.screening,
        gmgnConfig: config.gmgn,
        capturedAt: new Date().toISOString(),
      }));

      return block;
    });

    const weightsSummary = config.darwin?.enabled ? getWeightsSummary() : null;

    if (_entryBusy) {
      log("cron", "Screening skipped deploy phase — entry lock busy");
      screenReport = "Screening skipped — entry lock busy (another deploy path active).";
      return screeningReturn(screenReport, wantsStructured, opportunityTrigger, { status: "failed", blockCode: "screening_failed", blockClass: "transient" });
    }
    let entryLockHeld = false;

    let deployAttempted = false;
    let deploySucceeded = false;
    let successfulDeployResult = null;
    let lastDeployResult = null;
    const deployAttempts = [];
    const trustedAttemptIdentity = new Map();
    let exactRefreshBlock = null;
    try {
    const { content } = await agentLoop(`
SCREENING CYCLE
Positions: ${prePositions.total_positions}/${config.risk.maxPositions} | SOL: ${currentBalance.sol.toFixed(3)} | Deploy: ${deployAmount} SOL
${sizingDiagnostic}

PRE-LOADED CANDIDATES (${passing.length} pools):
${candidateBlocks.join("\n\n")}

STEPS:
1. MANDATORY: If any candidate passed all hard filters and a position slot is available, you MUST deploy. The screening pipeline already filtered bad tokens.
2. Candidates are pre-ranked by fee/TVL descending. Start with candidate #1.${opportunityTrigger ? " Candidate #1 is the force-fresh exact opportunity candidate; do not reorder it." : ""}
3. Call deploy_position on candidate #1 (active_bin is pre-fetched above — no need to call get_active_bin).
   strategy = ${config.strategy.strategy} (always use this, never change it).
    bins_below is auto-computed by the executor from pool volatility. Do not calculate it yourself. Pass bins_below=0 or omit it.
    pass deploy_position.volatility = the candidate volatility value.
    bins_above = 0. Single-side SOL only: omit amount_y/amount_sol so executor calculates it; keep amount_x = 0.
   DO NOT pass downside_pct/upside_pct unless the user explicitly requested percentage-based range. For normal cycle deploys, omit both fields.
4. FALLBACK: Follow deploy_failure_class from the tool result. local_correctable allows one corrected call on the SAME pool. permanent or transient allows the NEXT ranked candidate. confirmation_pending means STOP all deploy attempts immediately because the transaction may have landed. Each definitively attempted pool locks after one attempt. Continue until a deploy succeeds, confirmation is pending, all candidates have been tried, or the 5-deploy-attempt soft cap is reached.
5. Report in this exact format when a deploy succeeds (no tables, no extra sections):
   🚀 DEPLOYED

   <pool name>
   <pool address>

   ◎ <deploy amount> SOL | <strategy> | bin <active_bin>
   Range: <minPrice> → <maxPrice>
   Range cover: <downside %> downside | <upside %> upside | <total width %> total

   IMPORTANT:
   - Do NOT calculate the range percentages yourself.
   - Use the actual deploy_position tool result:
     range_coverage.downside_pct
     range_coverage.upside_pct
     range_coverage.width_pct
   - Sizing details are inserted automatically from the final deploy result. Do not add or calculate sizing lines yourself.

   MARKET
   Fee/TVL: <x>%
   Volume: $<x>
   TVL: $<x>
   Volatility: <x>
   Organic: <x>
   Mcap: $<x>
   Age: <x>h

   AUDIT
   Top10: <x>%
   Bots: <x>%
   Fees paid: <x> SOL
   Smart wallets: <names or none>

   RISK
   <If OKX advanced/risk data exists, list only the fields that actually exist: Risk level, Bundle, Sniper, Suspicious, ATH distance, Rugpull, Wash.>
   <If only rugpull/wash exist, list just those.>
   <If OKX enrichment is missing, write exactly: OKX: unavailable>

   WHY THIS WON
   <2-4 concise sentences on why this pool won, key risks, and why it still beat the alternatives>
6. If ALL candidates were attempted and blocked (or soft cap reached), report in this exact format:
   ⛔ NO DEPLOY

   Cycle finished with no valid entry.

   BEST LOOKING CANDIDATE
   <name of highest-ranked attempted candidate>

   WHY SKIPPED
   <2-4 concise sentences explaining why all attempts were blocked>

   REJECTED
   <flat list of ALL attempted candidates with their block reasons, e.g. "ANDV: volatility 7.65>6, HENTAI: fee/TVL 12>5, RoyalPop: rugpull flag">
IMPORTANT:
- Never write "unknown" for OKX. Use real values, omit missing fields, or write exactly "OKX: unavailable".
- Keep the whole report compact and highly scannable for Telegram.
      `, config.llm.maxSteps, [], "SCREENER", config.llm.screeningModel, 2048, {
        candidates: passing.map(({ pool }) => pool),
        opportunity: opportunityTrigger,
        toolExecutionContext: async ({ name, args }) => {
          if (name !== "deploy_position") return {};
          if (workflowDeferred) throw Object.assign(new Error(formatGmgnScreeningStatus(workflowDeferred)), workflowDeferred);
          let candidate = passingByPool.get(args.pool_address);
          if (!candidate) {
            throw Object.assign(new Error("Requested pool is not eligible in this screening cycle."), {
              code: "screening_candidate_not_eligible",
            });
          }
          const exact = opportunityTrigger && candidate?.pool === opportunityTrigger.candidate_pool;
          if (opportunityTrigger && !exact && structuredResult.exact_candidate.result === "not_admitted") {
            throw new Error("fallback_before_exact_candidate");
          }
          try {
            assertCandidateGenerationCurrent(topCandidates, undefined, { localOnly: true });
            if (exact) {
              const completedAt = Date.parse(exactGeneration.completed_at);
              const age = Date.now() - completedAt;
              if (!Number.isFinite(completedAt) || age < 0) throw Object.assign(new Error("Invalid completed generation"), { code: "deferred_generation_expired" });
              if (age > 60_000) {
                if (exactFreshRefreshUsed) throw Object.assign(new Error("Completed generation expired"), { code: "deferred_generation_expired" });
                exactFreshRefreshUsed = true;
                // Full final-shortlist admission, not an unproven singleton refresh.
                log("screening", "Opportunity revalidation: full_discovery_fallback outside entry lock");
                exactGeneration = await getTopCandidates({ limit: 10, consumer: "opportunity_revalidation", forceFresh: true });
                candidate = exactGeneration.candidates.find(pool => pool.pool === opportunityTrigger.candidate_pool);
                if (!candidate || candidate.base?.mint !== opportunityTrigger.candidate_base_mint) {
                  exactRefreshBlock = candidate ? "base_mint_identity_mismatch" : "stale_candidate_evidence";
                }
              }
            }
          } catch (error) {
            workflowDeferred = gmgnDeferredStatus(error);
            throw error;
          }
          let gmgnAvailability;
          if (config.screening.source === "gmgn") {
            try { gmgnAvailability = await assertGmgnAvailable(); } catch (error) {
              workflowDeferred = gmgnDeferredStatus(error);
              throw error;
            }
          }
          try {
            assertCandidateGenerationCurrent(topCandidates, config.screening.source === "gmgn" ? gmgnAvailability ?? null : undefined);
            if (exact) {
              assertCandidateGenerationCurrent(exactGeneration, config.screening.source === "gmgn" ? gmgnAvailability ?? null : undefined);
              const age = Date.now() - Date.parse(exactGeneration.completed_at);
              if (!Number.isFinite(age) || age < 0 || age > 60_000) throw Object.assign(new Error("Completed generation expired"), { code: "deferred_generation_expired" });
            }
          } catch (error) { workflowDeferred = gmgnDeferredStatus(error); throw error; }
          if (_entryBusy) throw new Error("entry_lock_busy");
          if (!opportunityTrigger) {
            _entryBusy = true;
            entryLockHeld = true;
            return {};
          }
          if ((exact && exactRefreshBlock) || !candidate) {
            trustedAttemptIdentity.set(args.pool_address, { pool: opportunityTrigger.candidate_pool, base_mint: opportunityTrigger.candidate_base_mint, exact });
            return { entryProvenance: {} };
          }
          trustedAttemptIdentity.set(args.pool_address, { pool: candidate.pool, base_mint: candidate.base?.mint, exact });
          _entryBusy = true;
          entryLockHeld = true;
          return {
            entryProvenance: buildOpportunityEntryProvenance(
              opportunityTrigger,
              candidate,
              exact,
              structuredResult.exact_candidate.block_class,
            ),
          };
        },
        onToolStart: async ({ name }) => {
          if (name === "deploy_position") deployAttempted = true;
          await liveMessage?.toolStart(name);
        },
        onToolFinish: async ({ name, args, result, success }) => {
          if (name === "deploy_position") {
            if (entryLockHeld) { _entryBusy = false; entryLockHeld = false; }
            workflowDeferred ||= gmgnDeferredStatus(result);
            if (workflowDeferred) throw Object.assign(new Error(formatGmgnScreeningStatus(workflowDeferred)), workflowDeferred);
            deployAttempted = true;
            lastDeployResult = result;
            deploySucceeded = Boolean(success && result?.success !== false && !result?.error && !result?.blocked);
            if (deploySucceeded) successfulDeployResult = result;
            const selected = trustedAttemptIdentity.get(args?.pool_address);
            const resultPool = result?.pool ?? result?.pool_address ?? null;
            const resultMint = result?.base_mint ?? null;
            const trustedIdentity = selected && (!resultPool || resultPool === selected.pool) && (!resultMint || resultMint === selected.base_mint);
            const pool = trustedIdentity ? selected.pool : resultPool;
            const exact = trustedIdentity && selected.exact;
            const staleUnavailable = selected?.exact && exactRefreshBlock;
            const state = staleUnavailable ? "unavailable" : trustedIdentity ? deployResultState(result, deploySucceeded) : "failed";
            const attempt = {
              pool,
              base_mint: trustedIdentity ? selected.base_mint : resultMint,
              entry_source: trustedIdentity ? exact ? "opportunity_poller" : "opportunity_screening_fallback" : null,
              result: state,
              block_code: staleUnavailable || result?.block_code || (state === "attempt_blocked" ? "deploy_attempt_blocked" : state === "failed" ? "deploy_submission_failed" : "none"),
              exposure_attempt_id: result?.exposure_attempt_id ?? result?.attempt_id ?? result?.policy?.attempt_id ?? null,
              position_address: state === "deployed" ? result?.position ?? null : null,
            };
            deployAttempts.push(attempt);
            if (opportunityTrigger) {
              const exactAttempt = exact ? {
                ...structuredResult.exact_candidate,
                result: state,
                block_code: attempt.block_code,
                block_class: state === "deployed" ? "none" : "transient",
                attempted: true,
                exposure_attempt_id: attempt.exposure_attempt_id,
              } : structuredResult.exact_candidate;
              structuredResult = buildOpportunityScreeningResult(opportunityTrigger, {
                exactCandidate: exactAttempt,
                attempts: deployAttempts,
                finalSelection: state === "deployed" ? exact ? "exact" : "fallback" : "none",
                positionAddress: state === "deployed" ? attempt.position_address : null,
                entrySource: state === "deployed" ? attempt.entry_source : null,
              });
              if (exact) log("opportunity", JSON.stringify({ schema_version: 1, event: "OPPORTUNITY_EXACT_CANDIDATE_RESULT", trigger_id: opportunityTrigger.trigger_id, result: state, block_code: attempt.block_code }));
            }
          }
          await liveMessage?.toolFinish(name, result, success);
        },
      });
    const deployReport = enforceDeployReportOutcome(insertDeploySizingReportDetails(content, successfulDeployResult), deploySucceeded, lastDeployResult);
    const funnelAppend = buildGmgnFunnelReport(gmgnStageCounts, gmgnAllFiltered, { fromStage: 2 });
    screenReport = workflowDeferred ? formatGmgnScreeningStatus(workflowDeferred)
      : funnelAppend ? `${deployReport}\n\n─────────────\n${funnelAppend}` : deployReport;
    if (/⛔\s*NO DEPLOY/i.test(content)) {
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "Deterministic cycle did not deploy",
        reason: stripThink(content).slice(0, 500),
      });
    } else if (!deploySucceeded) {
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: deployAttempted ? "Deploy attempt did not succeed" : "No successful deploy in screening cycle",
        reason: stripThink(content).slice(0, 500),
      });
    }
    } catch (entryError) {
      workflowDeferred ||= gmgnDeferredStatus(entryError);
      screenReport = formatGmgnScreeningStatus(workflowDeferred) || `Screening deploy phase failed: ${entryError.message}`;
      log("cron_error", screenReport);
      if (opportunityTrigger) structuredResult = buildOpportunityScreeningResult(opportunityTrigger, {
        status: "failed",
        exactCandidate: structuredResult.exact_candidate,
        attempts: deployAttempts,
      });
    } finally {
      if (entryLockHeld) _entryBusy = false;
    }
  } catch (error) {
    workflowDeferred ||= gmgnDeferredStatus(error);
    screenReport = formatGmgnScreeningStatus(workflowDeferred) || `Screening cycle failed: ${error.message}`;
    log("cron_error", screenReport);
    if (opportunityTrigger) structuredResult = buildOpportunityScreeningResult(opportunityTrigger, {
      status: "failed",
      exactCandidate: structuredResult.exact_candidate,
      attempts: structuredResult.attempts,
    });
  } finally {
    _screeningBusy = false;
    if (!silent && telegramEnabled()) {
      if (screenReport) {
        if (liveMessage) await liveMessage.finalizeAndNotify(stripThink(screenReport)).catch(() => {});
        else {
          const notification = await sendMessage(`🔍 Screening Cycle\nv${VERSION} | Mode: Deterministic\n\n${stripThink(screenReport)}`).catch(() => null);
          const messageId = notification?.result?.message_id;
          if (messageId) log("telegram", `Final cycle notification delivered: 🔍 Screening Cycle message_id=${messageId}`);
          else log("telegram_error", "Final cycle notification failed after retries: 🔍 Screening Cycle");
        }
      }
    }
  }
  if (workflowDeferred) return { ...workflowDeferred, report: screenReport };
  return wantsStructured ? structuredResult ?? buildOpportunityScreeningResult(opportunityTrigger, { status: "failed", blockCode: "screening_failed" }) : screenReport;
}

const evaluateRecoveryGuard = createRecoveryGuard({ file: new URL("./recovery-guard-state.json", import.meta.url) });

function evaluatePnlPollPosition(p, result, pollTickId, inClaimCooldown, confirmTicks) {
  updateLowestPnlObservation(p.position, p);
  // v2.1.15: Use coherent peak confirmation and shared positive-exit authority
  const peakResult = inClaimCooldown ? null : confirmPeakV215(p.position, p, config.pnl, config.management);
  const positiveExit = peakResult ? coordinatePositiveExit(p, result, peakResult, confirmTicks) : null;
  const trailingExit = inClaimCooldown ? null : evaluateTrailingExitV215(p.position, p, config.pnl, config.management);
  const directTpExit = inClaimCooldown ? null : evaluateDirectTPV215(p.position, p, config.pnl, config.management);
  const exit = trailingExit; // alias for stop-loss confirmation compatibility
  const confirmedStopLoss = inClaimCooldown ? null : confirmAutomaticStopLoss({
    productionPosition: p,
    scanMetadata: result,
    caller: "pnl_poller",
    exit,
  });
  const confirmedTrailing = trailingExit?.action === "TRAILING_TP" && trailingExit.needs_confirmation === false ? trailingExit : null;
  const confirmedDirectTp = directTpExit?.action === "TAKE_PROFIT" && directTpExit.needs_confirmation === false ? directTpExit : null;
  let recoveryGuard = null;
  try {
    const tracked = getTrackedPosition(p.position);
    recoveryGuard = evaluateRecoveryGuard(inClaimCooldown ? { ...p, valuation_complete: false } : p, result, config.management,
      tracked?.deployed_at);
    if (inClaimCooldown) recoveryGuard = { ...recoveryGuard, action: null };
    recordRecoveryGuardStatus(p.position, recoveryGuard);
    logSnapshot({ timestamp: new Date().toISOString(), type: "recovery_guard", position: p.position, ...recoveryGuard });
  } catch (error) {
    log("recovery_guard_error", error.message);
  }
  const priorityExit = confirmedStopLoss || confirmedTrailing || confirmedDirectTp
    || (!inClaimCooldown && recoveryGuard?.mode === "enforce" ? recoveryGuard.action : null);
  if (positiveExit) {
    positiveExit.audits = {
      peak_candidate: peakResult?.audit ?? null,
      trailing_drop: trailingExit?.audit ?? null,
      direct_take_profit: directTpExit?.audit ?? null,
    };
  }
  return { priorityExit, deferredExit: null, positiveExit };
}

export function startCronJobs() {
  stopCronJobs(); // stop any running tasks before (re)starting
  migrateLegacyPeaks();
  pruneClosedPositionsRetainingPending();

  const managementIntervalMs = Math.max(1, config.schedule.managementIntervalMin) * 60_000;
  const screeningIntervalMs = Math.max(1, config.schedule.screeningIntervalMin) * 60_000;
  const dispatchHeartbeat = {
    management: performance.now(),
    screening: performance.now(),
  };

  const generation = _cronGeneration;
  const dispatchManagement = async () => {
    if (shutdownStarted || generation !== _cronGeneration) return;
    dispatchHeartbeat.management = performance.now();
    if (_managementBusy) return;
    timers.managementLastRun = Date.now();
    await runManagementCycle();
  };

  const dispatchScreening = (caller = "scheduled") => {
    if (shutdownStarted || generation !== _cronGeneration) return;
    dispatchHeartbeat.screening = performance.now();
    return runScreeningCycle({ caller });
  };

  // node-cron otherwise loses the entire cycle when synchronous I/O crosses
  // second zero. Coalesce delayed callbacks; never replay a backlog of orders.
  const scheduled = (label, run) => {
    let last = -1;
    return due => {
      const at = Math.floor(due.getTime()/60_000)*60_000;
      const drift = Date.now() - at;
      if (at <= last || drift >= 60_000 || drift < 0) return;
      last = at;
      if (drift > 1000) log('cron', `${label} dispatch delayed by ${drift}ms`);
      return run();
    };
  };
  const catchUp = { recoverMissedExecutions: true };
  const mgmtTask = cron.schedule(`*/${Math.max(1, config.schedule.managementIntervalMin)} * * * *`, scheduled('Management', () => dispatchManagement()), catchUp);

  const screeningCron = buildScreeningCron(config.schedule.screeningIntervalMin, config.schedule.screeningOffsetMin);
  const screenTask = cron.schedule(screeningCron, scheduled('Screening', () => dispatchScreening()), { ...catchUp });

  const healthTask = cron.schedule(`0 * * * *`, async () => {
    if (_healthBusy) return;
    _healthBusy = true;
    log("cron", "Starting health check");
    try {
      await agentLoop(`
HEALTH CHECK

Summarize the current portfolio health, total fees earned, and performance of all open positions. Recommend any high-level adjustments if needed.
      `, Math.min(config.llm.maxSteps, 5), [], "HEALTH");
    } catch (error) {
      log("cron_error", `Health check failed: ${error.message}`);
    } finally {
      _healthBusy = false;
    }
  });

  // Morning Briefing at 8:00 AM UTC+7 (1:00 AM UTC)
  const briefingTask = cron.schedule(`0 1 * * *`, async () => {
    await runBriefing();
  }, { timezone: 'UTC', recoverMissedExecutions: true });

  // Every 6h — catch up if briefing was missed (agent restart, crash, etc.)
  const briefingWatchdog = cron.schedule(`0 */6 * * *`, async () => {
    await maybeRunMissedBriefing();
  }, { timezone: 'UTC' });

  const portfolioReportTask = cron.schedule(`55 23 * * *`, async () => {
    await runPortfolioReport();
  }, { timezone: "Asia/Jakarta", recoverMissedExecutions: true });

  const refreshEveryHours = Math.max(1, Math.round(Number(config.smartWalletRefresh?.cronHours ?? 6)));
  _smartWalletRefreshRetryTimer = null;

  const runSmartWalletRefreshTask = async (trigger = "cron") => {
    try {
      const report = await runSmartWalletRefresh({ trigger });
      const summary = formatSmartWalletRefreshSummary(report);
      log("smart_wallet_refresh", summary.replace(/\n/g, " | "));
      if (telegramEnabled()) {
        await sendMessage(summary).catch(() => {});
      }
    } catch (error) {
      const message = `⚠️ Smart Wallet Refresh (${trigger}) failed: ${error.message}`;
      log("smart_wallet_refresh_error", message);
      if (telegramEnabled()) {
        await sendMessage(message).catch(() => {});
      }
    }
  };

  const smartWalletRefreshTask = cron.schedule(`8 */${refreshEveryHours} * * *`, async () => {
    if (_managementBusy || _screeningBusy || busy) {
      log("smart_wallet_refresh", "Cron refresh skipped — system busy");
      if (!_smartWalletRefreshRetryTimer) {
        _smartWalletRefreshRetryTimer = setTimeout(async () => {
          _smartWalletRefreshRetryTimer = null;
          if (_managementBusy || _screeningBusy || busy) {
            log("smart_wallet_refresh", "Retry refresh skipped — still busy");
            return;
          }
          await runSmartWalletRefreshTask("cron-retry");
        }, 10 * 60 * 1000);
      }
      return;
    }
    await runSmartWalletRefreshTask("cron");
  }, { timezone: 'UTC' });

  // Fast PnL poller — updates peak/exit state between management cycles, no LLM.
  // Interval is config.pnl.pollIntervalSec (default 3s).
  const auditError=e=>log('cron_error',`Flip audit retry: ${e.code??e.name}`);
  const audit=async()=>{
    if(shutdownStarted)return;
    try{await reconcileFlips(flipRpc(),flipHistoryRoot,msg=>{log('flip',msg);sendMessage(msg).catch(()=>{});},auditError);}
    catch(e){auditError(e);}
  };
  const flipAuditInterval = setInterval(audit,10000).unref();
  void audit();
  const pnlPollIntervalSec = Math.max(1, Number(config.pnl?.pollIntervalSec ?? 3));
  const pnlPollIntervalMs = pnlPollIntervalSec * 1000;
  const pnlPollInterval = setInterval(async () => {
    if (_pnlPollBusy || shutdownStarted || generation !== _cronGeneration) return;
    // Include sync-auto-closed records so rediscovery can restore monitoring.
    _pnlPollBusy = true;
    try {
      const registry = getTrackedPositions(false, getWalletAddress());
      if (!registry.length) return;
      reloadManagementConfig();
      const result = await getMyPositions({ force: true, silent: true }).catch((e) => {
        log("cron_error", `getMyPositions failed in PnL poller: ${e?.message || e}`);
        return null;
      });
      if (shutdownStarted || generation !== _cronGeneration) return;
      if (result) {
        writeLivePositions(result.positions);
        void walletSnapshotTick(result,registry);
      }
      const protectionScan = selectPositionProtectionScan(result);
      // A missing position or a failed scan revokes authorization for in-flight rebroadcasts.
      flipEvidence.clear();
      if (!protectionScan?.positions?.length) return;

      const inClaimCooldown = isClaimCooldownActive();
      if (inClaimCooldown) {
        log("cron", `[PnL poll] Skipping exit check — claim cooldown (${claimCooldownRemaining()}s remaining)`);
      }

      const pollTickId = `${Date.now()}-${++_pnlSnapshotSequence}`;
      const exits = [];
      for (const raw of protectionScan.positions) {
        if (_closeInFlightPositions.has(raw.position) || walletWriter.closing(raw.position) || _closeReconciliationPending.has(raw.position)) continue;
        try { repairPositionFromExposure(raw, result.wallet); }
        catch (error) { log('state_warn', `Exposure repair unavailable for ${raw.position}: ${error.code ?? error.name}`); }
        const p = bindExitObservation(raw, result.wallet);
        if (!p) continue;
        p.pnl_tick_id = pollTickId;
        recordPositionSnapshot(p.pool, p);
        const confirmTicks = Math.max(1, Number(config.pnl?.confirmTicks ?? 2));
        const evaluated = evaluatePnlPollPosition(p, protectionScan, pollTickId, inClaimCooldown, confirmTicks);
        const { deferredExit, positiveExit } = evaluated;
        const priorityExit = inClaimCooldown ? null : prioritizeConfirmedStop(p, evaluated.priorityExit);
        const pnlSnapshot = buildPnlTickSnapshot(p, getTrackedPosition(p.position), pollTickId, {}, positiveExit);
        logSnapshot(pnlSnapshot);
        if (config.screening?.earlyYieldDetection?.mode==='shadow') {
          try { observeEarlyYield(p,getTrackedPosition(p.position),config.screening.earlyYieldDetection); }
          catch { log('entry_shadow','Early yield observation unavailable'); }
        }
        try{recordFlipTick(getTrackedPosition(p.position),pnlSnapshot,config.gradualBidAskFlip);}catch(e){auditError(e);}
        if (_closeReconciliationPending.has(p.position)) continue;
        if (inClaimCooldown) continue;
        const closeRule = priorityExit || deferredExit ? null : getDeterministicCloseRule(p, config.management);
        let signal = null;
        let reason = null;
        let rule = "exit";
        let closeAction = null;
        if (priorityExit) {
          signal = priorityExit.exit_action ?? priorityExit.action;
          reason = priorityExit.reason;
          closeAction = priorityExit.action === "CLOSE"
            ? priorityExit
            : { action: "CLOSE", rule, reason, exit_action: priorityExit.action };
        } else if (deferredExit) {
          signal = deferredExit.action;
          reason = deferredExit.reason;
          closeAction = { action: "CLOSE", rule, reason, exit_action: deferredExit.action };
        } else if (closeRule) {
          signal = `RULE_${closeRule.rule}`;
          reason = closeRule.reason;
          rule = closeRule.rule;
          closeAction = { ...closeRule };
        }

        const fire = signal === "RECOVERY_GUARD" || signal === "STOP_LOSS" || signal === "TRAILING_TP" || signal === "TAKE_PROFIT" || signal?.startsWith("INVENTORY_GUARD_")
          ? true
          : registerExitSignal(p.position, signal, confirmTicks).fire;
        const c=config.gradualBidAskFlip;
        if(!signal&&c?.mode==='live'&&!config.dryRun&&!p.price_missing_raw&&!p.deposits_missing_raw&&!p.pnl_fallback){
          const tracked=getTrackedPosition(p.position);
          if(tracked&&!tracked.closed){
            flipEvidence.set(p.position,pnlSnapshot);
            const current=()=>{
              const latest=getTrackedPosition(p.position);
              const evidence=flipEvidence.get(p.position);
              return generation===_cronGeneration&&!shutdownStarted&&!walletWriter.busy&&!walletWriter.emergency&&!config.dryRun&&config.gradualBidAskFlip?.mode==='live'&&
                !_managementBusy&&!_entryBusy&&!isClaimCooldownActive()&&!_closeInFlightPositions.has(p.position)&&
                !_closeReconciliationPending.has(p.position)&&latest?.deployed_at===tracked.deployed_at&&latest.closed===false&&
                latest.owner_wallet===tracked.owner_wallet&&latest.pool===tracked.pool&&latest.lifecycle_generation===tracked.lifecycle_generation&&
                latest.exposure_attempt_id===tracked.exposure_attempt_id&&!latest.close_intent_active&&!latest.pending_close_trigger&&
                evidence?.active_bin===pnlSnapshot.active_bin&&evidence.pnl_pct_suspicious===false&&evidence.pnl_pct>config.management.stopLossPct&&
                evidence.token_amount>0&&evidence.scan_complete===true&&!evidence.scan_error&&
                Date.parse(evidence.source_observed_at)>=Date.parse(pnlSnapshot.source_observed_at)&&Date.parse(evidence.source_observed_at)<=Date.now();
            };
            void monitorFlip({p:tracked,t:pnlSnapshot,c,stop:config.management.stopLossPct,current})
              .catch(e=>log('cron_error',`Flip retry ${p.position}: ${flipError(e)}`));
          }
        }
        if (!signal || !fire) continue;

        exits.push({ p, closeAction, signal, reason, confirmTicks });
      }
      exits.sort((a,b) => exitPriority(a.closeAction) - exitPriority(b.closeAction));
      const next = walletWriter.canClose ? exits.shift() : null;
      for (const deferred of exits) releaseUnusedExit(deferred.p);
      if (!next) return;
      const { p, closeAction, signal, reason, confirmTicks } = next;
      _confirmedStops.delete(p.position);
      log("state", `[PnL poll] ${signal} confirmed (${confirmTicks} ticks): ${p.pair} — ${reason} — closing directly`);
      // executeManagementActions acquires the per-position lock synchronously.
      void executeManagementActions([p], new Map([[p.position, closeAction]])).then(rpt => {
        log("state", `[PnL poll] ${p.pair}: ${rpt || "closed"}`);
        if (/close (FAILED|BLOCKED)/.test(rpt)) sendMessage(`⚠️ Critical close failed for ${p.pair}\nReason: ${reason}\n${rpt}`).catch(() => {});
      }).catch(e => {
        log("cron_error", `Poll-triggered close failed: ${e.message}`);
        sendMessage(`⚠️ Critical close crashed for ${p.pair}\nReason: ${reason}\nError: ${e.message}`).catch(() => {});
      });
    } catch (error) {
      log('cron_error', `PnL observation failed: ${error.message}`);
    } finally {
      _pnlPollBusy = false;
    }
  }, pnlPollIntervalMs);


  const cycleDispatchWatchdogInterval = setInterval(() => {
    const now = performance.now();
    const managementStaleAfterMs = Math.max(managementIntervalMs * 2, managementIntervalMs + 60_000);
    const screeningStaleAfterMs = Math.max(screeningIntervalMs * 2, screeningIntervalMs + 60_000);
    if (now - dispatchHeartbeat.management >= managementStaleAfterMs) {
      log("cron_warn", `Management scheduler silent for ${Math.round((now - dispatchHeartbeat.management) / 1000)}s — watchdog dispatching recovery cycle`);
      void dispatchManagement().catch((error) => log("cron_error", `Management watchdog dispatch failed: ${error.message}`));
    }
    if (now - dispatchHeartbeat.screening >= screeningStaleAfterMs) {
      log("cron_warn", `Screening scheduler silent for ${Math.round((now - dispatchHeartbeat.screening) / 1000)}s — watchdog dispatching recovery cycle`);
      void dispatchScreening("scheduler_watchdog")?.catch((error) => log("cron_error", `Screening watchdog dispatch failed: ${error.message}`));
    }
  }, 30_000);

  _cronTasks = [mgmtTask, screenTask, healthTask, briefingTask, briefingWatchdog, portfolioReportTask, smartWalletRefreshTask];
  // Store interval ref so stopCronJobs can clear it
  _cronTasks._cycleDispatchWatchdogInterval = cycleDispatchWatchdogInterval;
  _cronTasks._pnlPollInterval = pnlPollInterval;
  _cronTasks._flipAuditInterval = flipAuditInterval;
  log("cron", `PnL poller interval: ${(pnlPollIntervalMs / 1000).toFixed(1)}s (config.pnl.pollIntervalSec)`);
  _cronTasks._smartWalletRefreshRetryTimer = _smartWalletRefreshRetryTimer;
  log("cron", `Cycles started — management every ${config.schedule.managementIntervalMin}m, screening every ${config.schedule.screeningIntervalMin}m offset ${config.schedule.screeningOffsetMin}m (${screeningCron}), smart-wallet refresh every ${refreshEveryHours}h`);
  log("cron", "Daily Wallet Report scheduled at 23:55 Asia/Jakarta");
}

function pruneClosedPositionsRetainingPending() {
  try {
    const retained = listPerformancePending().map((marker) => marker.position);
    return pruneClosedPositions({ retainPositions: retained });
  } catch (error) {
    log("state_warn", `Closed-position pruning skipped - pending accounting invalid: ${String(error.message).slice(0, 160)}`);
    return 0;
  }
}

async function runPendingCloseRecovery(caller) {
  if (_accountingRecoveryController) return null;
  _accountingRecoveryController = new AbortController();
  _accountingRecoveryPromise = (async () => {
    const result = await reconcilePendingCloseAccounting({
      signal: _accountingRecoveryController.signal,
      listPending: () => listPerformancePending().filter((marker) => (
        !_accountingRecoverySuppressed.has(`${marker.position}:${marker.close_attempt_id}`)
      )),
    });
    for (const outcome of result?.outcomes || []) {
      const key = `${outcome.position}:${outcome.close_attempt_id}`;
      if (outcome.retryable === false && !["recorded", "already_recorded"].includes(outcome.outcome)) _accountingRecoverySuppressed.add(key);
      if (["recorded", "already_recorded", "released_failed_close"].includes(outcome.outcome)) {
        _accountingRecoverySuppressed.delete(key);
        if (_closeReconciliationPending.get(outcome.position) === outcome.close_attempt_id) _closeReconciliationPending.delete(outcome.position);
      }
    }
    pruneClosedPositionsRetainingPending();
    return result;
  })();
  try {
    return await _accountingRecoveryPromise;
  } catch (error) {
    log("reconciliation_error", `PENDING_CLOSE_RECONCILIATION_FAILED caller=${caller} reason=${String(error.message).slice(0, 160)}`);
    return null;
  } finally {
    _accountingRecoveryPromise = null;
    _accountingRecoveryController = null;
  }
}

function startPendingCloseRecoveryTimer() {
  if (_accountingRecoveryTimer) return;
  _accountingRecoveryTimer = setInterval(() => {
    runPendingCloseRecovery("pending_close_retry").catch(() => {});
  }, 5 * 60_000);
}

async function stopPendingCloseRecovery() {
  if (_accountingRecoveryTimer) clearInterval(_accountingRecoveryTimer);
  _accountingRecoveryTimer = null;
  _accountingRecoveryController?.abort();
  if (_accountingRecoveryPromise) await Promise.race([
    _accountingRecoveryPromise.catch(() => null),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);
}

// ═══════════════════════════════════════════
//  GRACEFUL SHUTDOWN
// ═══════════════════════════════════════════
let shutdownStarted = false;
async function shutdown(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  walletWriter.stop();
  log("shutdown", `Received ${signal}. Shutting down...`);
  stopCronJobs();
  stopPolling();
  const closeDrainDeadline = Date.now() + 45000;
  while ((_closeInFlightPositions.size > 0 || walletWriter.busy) && Date.now() < closeDrainDeadline) {
    log('shutdown', `Waiting for ${_closeInFlightPositions.size} in-flight close(s)`);
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  await stopPendingCloseRecovery();
  try {
    flushSnapshotsToDisk();
  } catch (e) {
    log("shutdown", `flushSnapshotsToDisk failed: ${e?.message || e}`);
  }
  try {
    const positions = await getMyPositions();
    log("shutdown", `Open positions at shutdown: ${positions.total_positions}`);
  } catch (err) {
    log("shutdown", `Could not fetch positions: ${err.message}`);
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// ═══════════════════════════════════════════
//  FORMAT CANDIDATES TABLE
// ═══════════════════════════════════════════
function formatCandidates(candidates) {
  if (!candidates.length) return "  No eligible pools found right now.";

  const lines = candidates.map((p, i) => {
    const name = (p.name || "unknown").padEnd(20);
    const ftvl = `${p.fee_active_tvl_ratio ?? p.fee_tvl_ratio ?? "?"}%`.padStart(8);
    const vol = `$${((p.volume_window ?? p.volume ?? 0) / 1000).toFixed(1)}k`.padStart(8);
    const active = `${p.active_pct != null ? p.active_pct + "%" : "n/a"}`.padStart(6);
    const org = String(p.organic_score ?? "n/a").padStart(4);
    return `  [${i + 1}]  ${name}  fee/aTVL:${ftvl}  vol:${vol}  in-range:${active}  organic:${org}`;
  });

  return [
    "  #   pool                  fee/aTVL     vol    in-range  organic",
    "  " + "─".repeat(68),
    ...lines,
  ].join("\n");
}

/**
 * v2.2.7: Shared stagnation-exit evaluator.
 *
 * Contract (mirrors prds/meridian-v2.2.7-stagnation-exit-prd.md):
 * - master switch stagnationExitEnabled must be true
 * - position age must be >= stagnationMinAgeMinutes
 * - normal path uses the stored peak (missing/non-finite means zero), requires
 *   it below stagnationPeakPct, and requires no armed trailing
 * - stagnationMaxAgeMinutes (when set) is a last-resort path that fires even
 *   without usable peak data, for positions whose PnL feed went dark
 * - returns { reason, details } or null
 */
export function evaluateStagnationExit(tracked, position, managementConfig) {
  if (!managementConfig || managementConfig.stagnationExitEnabled !== true) return null;
  const stagnationPeak = Number(managementConfig.stagnationPeakPct);
  const stagnationMinAge = Number(managementConfig.stagnationMinAgeMinutes);
  const maxAge = managementConfig.stagnationMaxAgeMinutes == null
    ? null
    : Number(managementConfig.stagnationMaxAgeMinutes);
  if (!Number.isFinite(stagnationPeak) || stagnationPeak <= 0) return null;
  if (!Number.isInteger(stagnationMinAge) || stagnationMinAge < 1) return null;
  if (maxAge != null && (!Number.isInteger(maxAge) || maxAge <= stagnationMinAge)) return null;

  const ageMinutes = Number(position?.age_minutes ?? tracked?.age_minutes);
  if (!Number.isFinite(ageMinutes) || ageMinutes < stagnationMinAge) return null;

  const peakPct = Number(tracked?.peak_pnl_pct);
  const trailingActive = tracked?.trailing_active === true;
  if (trailingActive) return null; // trailing owns this position

  // Last-resort path: hard age ceiling fires even without usable peak data.
  if (maxAge != null && ageMinutes >= maxAge) {
    const reason = `Stagnation exit: age ${Math.round(ageMinutes)}m >= hard ceiling ${maxAge}m (peak ${Number.isFinite(peakPct) ? peakPct.toFixed(2) : "unknown"}%)`;
    log("cron", `Stagnation exit (last-resort) armed for ${position?.pair ?? tracked?.pool_name ?? "position"}: ${reason}`);
    return {
      reason,
      details: {
        stagnation_peak_pct: Number.isFinite(peakPct) ? peakPct : null,
        stagnation_threshold_pct: stagnationPeak,
        stagnation_age_minutes: Math.round(ageMinutes),
        stagnation_last_resort: true,
      },
    };
  }

  // Stagnation uses the stored lifecycle peak, not positive-exit authority.
  const effectivePeak = Number.isFinite(peakPct) ? peakPct : 0;
  if (effectivePeak >= stagnationPeak) return null;

  const reason = `Stagnation exit: peak ${effectivePeak.toFixed(2)}% < ${stagnationPeak}% for ${Math.round(ageMinutes)}m (>= ${stagnationMinAge}m)`;
  return {
    reason,
    details: {
      stagnation_peak_pct: effectivePeak,
      stagnation_threshold_pct: stagnationPeak,
      stagnation_age_minutes: Math.round(ageMinutes),
      stagnation_last_resort: false,
    },
  };
}

function getDeterministicCloseRule(position, managementConfig) {
  const tracked = getTrackedPosition(position.position);
  const pnlSuspicious = !!position.pnl_pct_suspicious;
  // v2.2.8: check for price-feed failure that fabricates pnl_pct <= -90%
  const priceMissingThisTick = position?.price_missing_raw === true
    || position?.valuation_complete === false;
  const suppressPriceFailure = managementConfig.stopLossSuppressPriceFailure === true
    && pnlSuspicious
    && priceMissingThisTick
    && Number.isFinite(Number(position.pnl_pct))
    && Number(position.pnl_pct) <= -90;
  const pnlSuspect = (() => {
    if (suppressPriceFailure) {
      log("sl_suppress", `SL suppressed for ${position.pair}: priceMissing=true, pnl_pct=${position.pnl_pct}% (fabricated by price failure)`);
      return true;
    }
    if (pnlSuspicious) {
      log("cron_warn", `Suspect PnL for ${position.pair}: pnl_pct_suspicious=true — suppressing TP/trailing, SL still allowed`);
      return true;
    }
    if (position.pnl_pct == null) return false;
    if (position.pnl_pct > -90) return false;
    // If position is untracked, extreme PnL is likely bad data — treat as suspect
    if (!tracked) {
      log("cron_warn", `Suspect PnL for ${position.pair}: ${position.pnl_pct}% (untracked position) — skipping PnL rules`);
      return true;
    }
    if (tracked.amount_sol && (position.total_value_usd ?? 0) > 0.01) {
      log("cron_warn", `Suspect PnL for ${position.pair}: ${position.pnl_pct}% but position still has value — skipping PnL rules`);
      return true;
    }
    return false;
  })();

  if (
    position.active_bin != null &&
    position.upper_bin != null &&
    position.active_bin > position.upper_bin + managementConfig.outOfRangeBinsToClose
  ) {
    return { action: "CLOSE", rule: 3, reason: "pumped far above range" };
  }
  if (
    position.active_bin != null &&
    position.upper_bin != null &&
    position.active_bin > position.upper_bin &&
    (position.minutes_out_of_range ?? 0) >= managementConfig.outOfRangeWaitMinutes
  ) {
    return {
      action: "CLOSE",
      rule: 4,
      reason: buildOorCloseReason({
        minutesOutOfRange: position.minutes_out_of_range,
        outOfRangeWaitMinutes: managementConfig.outOfRangeWaitMinutes,
      }),
    };
  }
  // v2.1.0 R9: OOR-below timeout removed — OOR-below positions are governed by
  // stop loss, trailing TP, continuing-deterioration guard, low yield, and manual close.
  // Only OOR-above retains the generic outOfRangeWaitMinutes timeout (rule 4 above).
  if (
    position.fee_per_tvl_24h != null &&
    position.fee_per_tvl_24h < managementConfig.minFeePerTvl24h &&
    (position.age_minutes ?? 0) >= (managementConfig.minAgeBeforeYieldCheck ?? 45)
  ) {
    return {
      action: "CLOSE",
      rule: 5,
      reason: buildLowYieldCloseReason({
        feePerTvl24h: position.fee_per_tvl_24h,
        minFeePerTvl24h: managementConfig.minFeePerTvl24h,
        ageMinutes: position.age_minutes,
      }),
    };
  }
  // v2.2.7 Stagnation exit — flat-capital cleanup, evaluated last so it can
  // never preempt a profitable or protective exit. Fires only when trailing
  // never armed (peak below stagnationPeakPct) and the position survived
  // every earlier rule for stagnationMinAgeMinutes.
  {
    const stagnation = evaluateStagnationExit(tracked, position, managementConfig);
    if (stagnation) {
      return {
        action: "CLOSE",
        rule: 6,
        reason: stagnation.reason,
        close_class: "STAGNATION",
        stagnation: stagnation.details,
      };
    }
  }
  return null;
}

function safeFunnelText(value, maxLength, fallback) {
  if (typeof value !== "string") return fallback;
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized || /<!doctype|<\s*\/?\s*[a-z][^>]*>|cloudflare/i.test(normalized)) return fallback;
  return normalized.slice(0, maxLength);
}

export function buildGmgnFunnelReport(stageCounts, allFiltered = [], { fromStage = 1 } = {}) {
  if (!stageCounts) return null;
  const sc = stageCounts;
  const funnel = `GMGN funnel: ranked=${sc.ranked ?? "?"} → S1=${sc.s1 ?? "?"} → S2=${sc.s2 ?? "?"} → S3=${sc.s3 ?? "?"} → S4=${sc.s4 ?? "?"} → final=${sc.s5 ?? "?"}`;
  const byStage = {};
  for (const f of allFiltered) {
    if (f.stage == null || f.stage < fromStage) continue;
    const key = `s${f.stage}`;
    if (!byStage[key]) byStage[key] = [];
    const name = safeFunnelText(f.name, 80, "unknown");
    const reason = safeFunnelText(f.reason, 240, "upstream error details omitted");
    byStage[key].push(`${name}: ${reason}`);
  }
  const stageLabels = { s2: "S2 info", s3: "S3 pool", s4: "S4 indicators", s5: "S5 pick", s6: "S6 eligibility", s7: "S7 risk", s8: "S8 indicators" };
  const stageEmpty = {
    s2: "(all passed token info checks)",
    s3: "(all had valid Meteora DLMM pools)",
    s4: "(all passed indicator filter, or filter disabled)",
    s5: "(all pools selected successfully)",
    s6: "(all passed eligibility checks)",
    s7: "(all passed risk checks)",
    s8: "(all passed indicator confirmation)",
  };
  const allStages = ["s2", "s3", "s4", "s5", "s6", "s7", "s8"].filter(s => {
    const n = Number(s.slice(1));
    return n >= fromStage;
  });
  const details = allStages
    .map((key) => {
      const label = stageLabels[key] || key;
      const items = byStage[key];
      if (!items || items.length === 0) {
        return `${label}:\n  ${stageEmpty[key] || "(none filtered)"}`;
      }
      return `${label}:\n${items.map(r => `  • ${r}`).join("\n")}`;
    })
    .join("\n");
  return `${funnel}\n\n${details}`;
}

function getLoneCandidateSkipReason({ pool, sw, n, ti } = {}) {
  if (!pool) return "missing candidate data";
  const smartWalletCount = Math.max(sw?.in_pool?.length ?? 0, Number(pool.gmgn_smart_wallets ?? 0) || 0);
  const tokenInfo = ti || {};
  const hasNarrative = !!n?.narrative;
  const score = degenScore(pool);
  const minDegen = Number(config.screening.loneCandidateMinDegen ?? 65);
  // Fee source for the minTokenFeesSol gate. When config.gmgn.feeSource ===
  // "gmgn" (default), prefer GMGN total_fee (more accurate). Jupiter t.fees
  // is the auto-fallback when GMGN value is absent (no api key, API error,
  // or pool wasn't enriched via GMGN). When feeSource === "jupiter", always
  // use Jupiter regardless of GMGN availability.
  const feeSource = config.gmgn?.feeSource === "jupiter" ? "jupiter" : "gmgn";
  const gmgnFee = Number(pool.gmgn_total_fee_sol);
  const jupFee = Number(tokenInfo.global_fees_sol);
  const globalFeesSol = feeSource === "gmgn" && Number.isFinite(gmgnFee) && gmgnFee > 0
    ? gmgnFee
    : (Number.isFinite(jupFee) ? jupFee : gmgnFee);
  const top10Pct = Number(tokenInfo.audit?.top_holders_pct ?? pool.gmgn_token_info_top10_pct ?? pool.gmgn_top10_holder_pct);
  const botPct = Number(tokenInfo.audit?.bot_holders_pct ?? pool.gmgn_bot_degen_pct);
  if (config.screening.okxFilterEnabled !== false) {
    if (pool.is_wash) return "wash trading was flagged";
    if (pool.is_rugpull && smartWalletCount === 0) return "rugpull risk was flagged and no smart wallets offset it";
  }
  if (pool.is_pvp && smartWalletCount === 0) return "PVP symbol conflict and no smart-wallet confirmation";
  if (Number.isFinite(globalFeesSol) && globalFeesSol < config.screening.minTokenFeesSol) {
    return `token fees ${globalFeesSol} SOL below minimum ${config.screening.minTokenFeesSol} SOL`;
  }
  if (Number.isFinite(top10Pct) && top10Pct > config.screening.maxTop10Pct) {
    return `top10 concentration ${top10Pct}% above maximum ${config.screening.maxTop10Pct}%`;
  }
  if (Number.isFinite(botPct) && botPct > config.screening.maxBotHoldersPct) {
    return `bot holders ${botPct}% above maximum ${config.screening.maxBotHoldersPct}%`;
  }
  if (!hasNarrative && score < minDegen) {
    return `only candidate has no narrative and Degen Score ${score} < ${minDegen}`;
  }
  return null;
}

// ═══════════════════════════════════════════
//  INTERACTIVE REPL
// ═══════════════════════════════════════════
const isTTY = process.stdin.isTTY;
let cronStarted = false;
let busy = false;
const _telegramQueue = []; // queued messages received while agent was busy
const sessionHistory = []; // persists conversation across REPL turns
const MAX_HISTORY = 20;    // keep last 20 messages (10 exchanges)
let _ttyInterface = null;
let _latestCandidates = [];
let _latestCandidatesAt = null;
let _pendingInput = null; // { key, page, menuMsgId }

function setLatestCandidates(candidates = []) {
  _latestCandidates = Array.isArray(candidates) ? candidates : [];
  _latestCandidatesAt = new Date().toISOString();
}

function getLatestCandidatesMeta() {
  return {
    candidates: _latestCandidates,
    count: _latestCandidates.length,
    updatedAt: _latestCandidatesAt,
  };
}

function describeLatestCandidates(limit = 5) {
  if (!_latestCandidates.length) return "No cached candidates yet. Run /screen first.";
  const lines = _latestCandidates.slice(0, limit).map((pool, i) => {
    const feeTvl = pool.fee_active_tvl_ratio ?? pool.fee_tvl_ratio ?? "?";
    const vol = pool.volume_window ?? pool.volume_24h ?? "?";
    const active = pool.active_pct ?? "?";
    const organic = pool.organic_score ?? "?";
    return `${i + 1}. ${pool.name} | fee/aTVL ${feeTvl}% | vol $${vol} | in-range ${active}% | organic ${organic}`;
  });
  const age = _latestCandidatesAt ? new Date(_latestCandidatesAt).toLocaleString("en-US", { hour12: false }) : "unknown";
  return `Latest candidates (${_latestCandidates.length}) — updated ${age}\n\n${lines.join("\n")}`;
}

function formatWalletStatus(wallet, positions) {
  const sizing = resolveDeploySizing(wallet, positions, sizingConfigFrom(config));
  const sizingLine = sizing.status === "blocked"
    ? `Next deploy: blocked (${sizing.block_code})`
    : sizing.status === 'wallet_calendar_allocation'
    ? `Wallet Calendar: ${sizing.calendar_balance_lamports/1e9} SOL / ${sizing.allocation_divisor} slots (${sizing.calendar_captured_at}) | Base: ${sizing.canonical_amount_sol} SOL | Next deploy up to ${sizing.amount_sol} SOL`
    : `Next deploy amount: ${sizing.amount_sol} SOL (${sizing.allocation_tier}; divisor ${sizing.allocation_divisor})`;
  const hive = isHiveMindEnabled() ? "on" : "off";
  return [
    `Wallet: ${wallet.sol} SOL ($${wallet.sol_usd})`,
    `SOL price: $${wallet.sol_price}`,
    `Open positions: ${positions.total_positions}/${config.risk.maxPositions}`,
    sizingLine,
    `Dry run: ${process.env.DRY_RUN === "true" ? "yes" : "no"}`,
    `HiveMind: ${hive}`,
  ].join("\n");
}

function formatConfigSnapshot() {
  const age = config.management.ageBasedTrailing;
  const cap = config.screening.youngRepeatExposureCap;
  const repeatDeployCooldownSummary = [
    "Repeat deploy cooldown: deprecated/no-op",
    `${config.management.repeatDeployCooldownEnabled ? "enabled" : "disabled"} legacy key`,
    `${config.management.repeatDeployCooldownTriggerCount}x / ${config.management.repeatDeployCooldownHours}h`,
    `min fee earned ${config.management.repeatDeployCooldownMinFeeEarnedPct}%`,
    config.management.repeatDeployCooldownScope,
  ].join(" | ");
  const activeTokenCooldowns = getActiveBaseMintCooldowns();
  const tokenCooldownLine = activeTokenCooldowns.length > 0
    ? `Token cooldowns: ${activeTokenCooldowns.map((entry) => `${entry.name || entry.base_mint.slice(0, 8)} -> ${entry.cooldown_reason || "cooldown"}`).join(" | ")}`
    : "Token cooldowns: none";
  return [
    "Config snapshot",
    "",
    `Screening source: ${config.screening.source}`,
    `Strategy: ${config.strategy.strategy} | bins: [${config.strategy.minBinsBelow}–${config.strategy.maxBinsBelow}] (volatility-scaled)`,
    config.strategy.maxDownsideCoveragePct == null
      ? "Downside cap: off"
      : `Downside cap: on | max realized downside coverage ${config.strategy.maxDownsideCoveragePct}%`,
    `Deploy: ${config.management.deployAmountSol} SOL | gasReserve: ${config.management.gasReserve} | maxPositions: ${config.risk.maxPositions}`,
    `Stop loss: ${config.management.stopLossPct}% | take profit: ${config.management.takeProfitPct}%`,
    `Trailing: ${config.management.trailingTakeProfit ? "on" : "off"} | trigger ${config.management.trailingTriggerPct}%` +
      (age.mode==='live' ? ` → ${age.triggerPct}% at ${age.afterMinutes}m` : '') + ` | drop ${config.management.trailingDropPct}%`,
    `Young mint exposure cap: ${cap.mode} | ${cap.maxConfirmedExposures} confirmed entries before ${cap.tokenAgeHoursBelow}h`,
    `Smart-wallet refresh: ${config.smartWalletRefresh.enabled ? "on" : "off"} | every ${config.smartWalletRefresh.cronHours}h | max pools ${config.smartWalletRefresh.maxPools}`,
    `OOR close: ${config.management.outOfRangeWaitMinutes}m | bad-outcome cooldown: fixed 3x LOW_YIELD/OOR closes -> 6h (pool+token) | legacy stored keys ${config.management.oorCooldownTriggerCount}x / ${config.management.oorCooldownHours}h deprecated/no-op for this path`,
    repeatDeployCooldownSummary,
    `Yield floor: ${config.management.minFeePerTvl24h}% | min age ${config.management.minAgeBeforeYieldCheck}m`,
    tokenCooldownLine,
    `Screening: ${config.screening.category} / ${config.screening.timeframe} | TVL ${config.screening.minTvl}-${config.screening.maxTvl}`,
    `GMGN interval: ${config.gmgn.interval} | OrderBy: ${config.gmgn.orderBy} | Dir: ${config.gmgn.direction}`,
    `Intervals: manage ${config.schedule.managementIntervalMin}m | screen ${config.schedule.screeningIntervalMin}m`,
    `HiveMind: ${isHiveMindEnabled() ? "enabled" : "disabled"}${config.hiveMind.agentId ? ` | ${config.hiveMind.agentId}` : ""}`,
  ].join("\n");
}

function parseConfigValue(raw) {
  const value = String(raw ?? "").trim();
  if (!value.length) return "";
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^null$/i.test(value)) return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if ((value.startsWith("[") && value.endsWith("]")) || (value.startsWith("{") && value.endsWith("}"))) {
    return JSON.parse(value);
  }
  return value;
}

function settingValue(key) {
  const values = {
    solMode: config.management.solMode,
    lpAgentRelayEnabled: config.api.lpAgentRelayEnabled,
    chartIndicatorsEnabled: config.indicators.enabled,
    trailingTakeProfit: config.management.trailingTakeProfit,
    blockPvpSymbols: config.screening.blockPvpSymbols,
    screeningSource: config.screening.source,
    gmgnRequireKol: config.gmgn.requireKol,
    gmgnInterval: config.gmgn.interval,
    gmgnIndicatorFilter: config.gmgn.indicatorFilter,
    gmgnMinVolume: config.gmgn.minVolume,
    gmgnMinTokenAgeHours: config.gmgn.minTokenAgeHours,
    gmgnMaxTokenAgeHours: config.gmgn.maxTokenAgeHours,
    gmgnMaxBundlerRate: config.gmgn.maxBundlerRate,
    gmgnPreferredKolNames: config.gmgn.preferredKolNames,
    gmgnPreferredKolMinHoldPct: config.gmgn.preferredKolMinHoldPct,
    gmgnDumpKolNames: config.gmgn.dumpKolNames,
    gmgnDumpKolMinHoldPct: config.gmgn.dumpKolMinHoldPct,
    gmgnIndicatorInterval: config.gmgn.indicatorInterval,
    gmgnRequireBullishSt: config.gmgn.indicatorRules?.requireBullishSupertrend,
    gmgnRejectAtBottom: config.gmgn.indicatorRules?.rejectAlreadyAtBottom,
    gmgnRequireAboveSt: config.gmgn.indicatorRules?.requireAboveSupertrend,
    gmgnMinRsi: config.gmgn.indicatorRules?.minRsi,
    gmgnMaxRsi: config.gmgn.indicatorRules?.maxRsi,
    gmgnMinKolCount: config.gmgn.minKolCount,
    gmgnMinTotalFeeSol: config.gmgn.minTotalFeeSol,
    gmgnMinHolders: config.gmgn.minHolders,
    strategy: config.strategy.strategy,
    minBinsBelow: config.strategy.minBinsBelow,
    maxBinsBelow: config.strategy.maxBinsBelow,
    deployAmountSol: config.management.deployAmountSol,
    gasReserve: config.management.gasReserve,
    maxPositions: config.risk.maxPositions,
    maxDeployAmount: config.risk.maxDeployAmount,
    takeProfitPct: config.management.takeProfitPct,
    stopLossPct: config.management.stopLossPct,
    trailingTriggerPct: config.management.trailingTriggerPct,
    trailingDropPct: config.management.trailingDropPct,
    repeatDeployCooldownEnabled: config.management.repeatDeployCooldownEnabled,
    repeatDeployCooldownTriggerCount: config.management.repeatDeployCooldownTriggerCount,
    repeatDeployCooldownHours: config.management.repeatDeployCooldownHours,
    repeatDeployCooldownMinFeeEarnedPct: config.management.repeatDeployCooldownMinFeeEarnedPct,
    managementIntervalMin: config.schedule.managementIntervalMin,
    screeningIntervalMin: config.schedule.screeningIntervalMin,
    indicatorEntryPreset: config.indicators.entryPreset,
    indicatorExitPreset: config.indicators.exitPreset,
    rsiLength: config.indicators.rsiLength,
    indicatorIntervals: config.indicators.intervals,
    requireAllIntervals: config.indicators.requireAllIntervals,
  };
  return values[key];
}

function fmtSettingValue(value) {
  if (Array.isArray(value)) return value.join(",");
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
}

function settingButton(label, data) {
  return { text: label, callback_data: data };
}

function toggleButton(key, label) {
  return settingButton(`${label}: ${fmtSettingValue(settingValue(key))}`, `cfg:toggle:${key}`);
}

function stepButtons(key, label, step, { digits = 2 } = {}) {
  const value = Number(settingValue(key));
  const shown = Number.isFinite(value) ? value.toFixed(digits).replace(/\.?0+$/, "") : "?";
  return [
    settingButton(`- ${label}`, `cfg:step:${key}:${-step}`),
    settingButton(`${label}: ${shown}`, `cfg:noop`),
    settingButton(`+ ${label}`, `cfg:step:${key}:${step}`),
  ];
}

function inputButton(key, label, { digits = 0 } = {}) {
  const value = settingValue(key);
  const shown = value == null ? "off" : Number.isFinite(Number(value)) ? String(parseFloat(Number(value).toFixed(digits))) : String(value);
  return [settingButton(`${label}: ${shown} ✏`, `cfg:input:${key}`)];
}

function renderSettingsMenu(page = "main") {
  const title = page === "main" ? "Settings menu" : `Settings: ${page}`;
  const summary = [
    title,
    "",
    `Mode: ${config.management.solMode ? "SOL" : "USD"} | Relay: ${config.api.lpAgentRelayEnabled ? "on" : "off"}`,
    `Screening: ${config.screening.source} | GMGN KOL ${config.gmgn.requireKol ? "required" : "preferred"}`,
    `Strategy: ${config.strategy.strategy} | deploy ${config.management.deployAmountSol} SOL | max pos ${config.risk.maxPositions}`,
    `TP/SL: ${config.management.takeProfitPct}% / ${config.management.stopLossPct}% | trailing ${config.management.trailingTakeProfit ? "on" : "off"}`,
    `Indicators: ${config.indicators.enabled ? "on" : "off"} | entry ${config.indicators.entryPreset} | ${fmtSettingValue(config.indicators.intervals)}`,
  ].join("\n");

  const nav = [
    [
      settingButton("Main", "cfg:page:main"),
      settingButton("Risk", "cfg:page:risk"),
      settingButton("Strategy", "cfg:page:strategy"),
    ],
    [
      settingButton("Screen", "cfg:page:screen"),
      settingButton("Indicators", "cfg:page:indicators"),
      settingButton("GMGN", "cfg:page:gmgn"),
      settingButton("KOL", "cfg:page:kol"),
    ],
  ];

  const footer = [
    [
      settingButton("Refresh", `cfg:page:${page}`),
      settingButton("Close", "cfg:close"),
    ],
  ];

  let rows;
  if (page === "risk") {
    rows = [
      inputButton("deployAmountSol", "Deploy SOL", { digits: 2 }),
      inputButton("gasReserve", "Gas reserve", { digits: 2 }),
      inputButton("maxPositions", "Max positions"),
      inputButton("maxDeployAmount", "Max SOL"),
      inputButton("takeProfitPct", "TP %"),
      inputButton("stopLossPct", "SL %"),
      [toggleButton("trailingTakeProfit", "Trailing TP")],
      inputButton("trailingTriggerPct", "Trail trigger", { digits: 1 }),
      inputButton("trailingDropPct", "Trail drop", { digits: 1 }),
      [settingButton("Repeat deploy cooldown legacy keys are deprecated/no-op", "cfg:noop")],
    ];
  } else if (page === "screen") {
    rows = [
      [
        settingButton("Source: Meteora", "cfg:set:screeningSource:meteora"),
        settingButton("Source: GMGN", "cfg:set:screeningSource:gmgn"),
      ],
      [toggleButton("gmgnRequireKol", "GMGN require KOL")],
      [toggleButton("blockPvpSymbols", "PVP hard block")],
      [
        settingButton("5m", "cfg:set:gmgnInterval:5m"),
        settingButton("1h", "cfg:set:gmgnInterval:1h"),
        settingButton("6h", "cfg:set:gmgnInterval:6h"),
        settingButton("24h", "cfg:set:gmgnInterval:24h"),
      ],
      [
        inputButton("gmgnMinVolume", "Min volume")[0],
        inputButton("gmgnMinTokenAgeHours", "Min token age (h)")[0],
      ],
      [
        inputButton("gmgnMaxTokenAgeHours", "Max token age (h)")[0],
        inputButton("gmgnMaxBundlerRate", "Max bundler %")[0],
      ],
      [settingButton("KOL settings", "cfg:page:kol")],
      inputButton("managementIntervalMin", "Manage interval (min)"),
      inputButton("screeningIntervalMin", "Screen interval (min)"),
    ];
  } else if (page === "strategy") {
    rows = [
      [
        settingButton("spot", "cfg:set:strategy:spot"),
        settingButton("bid_ask", "cfg:set:strategy:bid_ask"),
      ],
      inputButton("minBinsBelow", "Min bins"),
      inputButton("maxBinsBelow", "Max bins"),
    ];
  } else if (page === "gmgn") {
    rows = [
      [toggleButton("gmgnIndicatorFilter", "Indicator filter"), toggleButton("gmgnRequireKol", "Require KOL")],
      [
        settingButton("TF: 5m", "cfg:set:gmgnIndicatorInterval:5_MINUTE"),
        settingButton("TF: 15m", "cfg:set:gmgnIndicatorInterval:15_MINUTE"),
        settingButton("TF: 1h", "cfg:set:gmgnIndicatorInterval:1h"),
      ],
      [toggleButton("gmgnRequireBullishSt", "Bullish ST"), toggleButton("gmgnRejectAtBottom", "Reject at bottom"), toggleButton("gmgnRequireAboveSt", "Above ST")],
      inputButton("gmgnMinRsi", "Min RSI"),
      inputButton("gmgnMaxRsi", "Max RSI"),
      inputButton("gmgnMinKolCount", "Min KOL"),
      inputButton("gmgnMinTotalFeeSol", "Min fee SOL"),
      inputButton("gmgnMinHolders", "Min holders"),
      [settingButton("KOL settings", "cfg:page:kol")],
    ];
  } else if (page === "kol") {
    rows = [
      inputButton("gmgnPreferredKolNames", "Preferred KOL (comma-sep)"),
      inputButton("gmgnPreferredKolMinHoldPct", "Preferred KOL min hold %"),
      inputButton("gmgnDumpKolNames", "Dump KOL (comma-sep)"),
      inputButton("gmgnDumpKolMinHoldPct", "Dump KOL min hold %"),
    ];
  } else if (page === "indicators") {
    rows = [
      [toggleButton("chartIndicatorsEnabled", "Chart indicators"), toggleButton("requireAllIntervals", "Require all TF")],
      [
        settingButton("TF: 5m", "cfg:set:indicatorIntervals:5_MINUTE"),
        settingButton("TF: 15m", "cfg:set:indicatorIntervals:15_MINUTE"),
        settingButton("TF: both", "cfg:set:indicatorIntervals:both"),
      ],
      [
        settingButton("Entry: ST", "cfg:set:indicatorEntryPreset:supertrend_break"),
        settingButton("Entry: RSI", "cfg:set:indicatorEntryPreset:rsi_reversal"),
        settingButton("Entry: ST/RSI", "cfg:set:indicatorEntryPreset:supertrend_or_rsi"),
      ],
      [
        settingButton("Exit: ST", "cfg:set:indicatorExitPreset:supertrend_break"),
        settingButton("Exit: RSI", "cfg:set:indicatorExitPreset:rsi_reversal"),
        settingButton("Exit: BB+RSI", "cfg:set:indicatorExitPreset:bb_plus_rsi"),
      ],
      inputButton("rsiLength", "RSI length"),
    ];
  } else {
    rows = [
      [
        settingButton("Source: Meteora", "cfg:set:screeningSource:meteora"),
        settingButton("Source: GMGN", "cfg:set:screeningSource:gmgn"),
      ],
      [toggleButton("solMode", "SOL mode"), toggleButton("lpAgentRelayEnabled", "LPAgent relay")],
      [toggleButton("chartIndicatorsEnabled", "Chart indicators"), toggleButton("trailingTakeProfit", "Trailing TP")],
      [
        settingButton("Risk / deploy", "cfg:page:risk"),
        settingButton("Screening", "cfg:page:screen"),
      ],
      [
        settingButton("Indicators", "cfg:page:indicators"),
        settingButton("Show config", "cfg:show"),
      ],
    ];
  }

  return { text: summary, keyboard: [...nav, ...rows, ...footer] };
}

async function showSettingsMenu({ messageId = null, page = "main" } = {}) {
  const menu = renderSettingsMenu(page);
  if (messageId) {
    await editMessageWithButtons(menu.text, messageId, menu.keyboard);
  } else {
    await sendMessageWithButtons(menu.text, menu.keyboard);
  }
}

function normalizeMenuValue(key, raw) {
  if (key === "indicatorIntervals") {
    if (raw === "both") return ["5_MINUTE", "15_MINUTE"];
    return [raw];
  }
  if (key === "gmgnPreferredKolNames" || key === "gmgnDumpKolNames") {
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return parseConfigValue(raw);
}

async function applySettingsMenuCallback(msg) {
  const data = msg.callbackData || msg.text || "";
  const parts = data.split(":");
  const action = parts[1];
  let page = "main";

  if (action === "noop") {
    await answerCallbackQuery(msg.callbackQueryId);
    return;
  }
  if (action === "input") {
    const inputKey = parts[2];
    const currentVal = settingValue(inputKey);
    const inputPage = ["gmgnPreferredKolNames", "gmgnPreferredKolMinHoldPct", "gmgnDumpKolNames", "gmgnDumpKolMinHoldPct"].includes(inputKey) ? "kol"
      : ["gmgnMinVolume", "gmgnMaxBundlerRate", "gmgnMinTokenAgeHours", "gmgnMaxTokenAgeHours"].includes(inputKey) ? "screen"
      : inputKey.startsWith("gmgn") && inputKey !== "gmgnRequireKol" ? "gmgn"
      : inputKey.startsWith("indicator") || inputKey === "chartIndicatorsEnabled" || inputKey === "rsiLength" || inputKey === "requireAllIntervals" ? "indicators"
      : ["minBinsBelow", "maxBinsBelow"].includes(inputKey) ? "strategy"
      : ["blockPvpSymbols", "managementIntervalMin", "screeningIntervalMin", "screeningSource", "gmgnRequireKol"].includes(inputKey) ? "screen"
      : "risk";
    _pendingInput = { key: inputKey, page: inputPage, menuMsgId: msg.messageId };
    await answerCallbackQuery(msg.callbackQueryId);
    await sendMessage(`Enter new value for ${inputKey} (current: ${currentVal ?? "off"}):\nSend a number, or "off" to clear.`);
    return;
  }
  if (action === "close") {
    await answerCallbackQuery(msg.callbackQueryId, "Closed");
    await editMessage("Settings menu closed.", msg.messageId);
    return;
  }
  if (action === "show") {
    await answerCallbackQuery(msg.callbackQueryId);
    await editMessageWithButtons(formatConfigSnapshot(), msg.messageId, [[settingButton("Back", "cfg:page:main")]]);
    return;
  }
  if (action === "page") {
    page = parts[2] || "main";
    await answerCallbackQuery(msg.callbackQueryId);
    await showSettingsMenu({ messageId: msg.messageId, page });
    return;
  }

  const key = parts[2];
  let value;
  if (action === "toggle") {
    value = !Boolean(settingValue(key));
  } else if (action === "step") {
    const current = Number(settingValue(key));
    const delta = Number(parts[3]);
    if (!Number.isFinite(current) || !Number.isFinite(delta)) {
      await answerCallbackQuery(msg.callbackQueryId, "Invalid setting");
      return;
    }
    value = Number((current + delta).toFixed(4));
    if (key === "maxPositions") value = Math.max(1, Math.round(value));
    if (key === "rsiLength") value = Math.max(2, Math.round(value));
    if (key === "repeatDeployCooldownTriggerCount") value = Math.max(1, Math.round(value));
    if (key === "repeatDeployCooldownHours") value = Math.max(0, Math.round(value));
    if (key === "repeatDeployCooldownMinFeeEarnedPct") value = Math.max(0, value);
    if (["deployAmountSol", "gasReserve", "maxDeployAmount"].includes(key)) value = Math.max(0, value);
  } else if (action === "set") {
    value = normalizeMenuValue(key, parts.slice(3).join(":"));
  } else {
    await answerCallbackQuery(msg.callbackQueryId, "Unknown action");
    return;
  }

  const result = await executeTool("update_config", {
    changes: { [key]: value },
    reason: "Telegram settings menu",
  });
  if (!result?.success) {
    await answerCallbackQuery(msg.callbackQueryId, "Config update failed");
    return;
  }
  page = ["gmgnPreferredKolNames", "gmgnPreferredKolMinHoldPct", "gmgnDumpKolNames", "gmgnDumpKolMinHoldPct"].includes(key) ? "kol"
    : ["gmgnMinVolume", "gmgnMaxBundlerRate", "gmgnMinTokenAgeHours", "gmgnMaxTokenAgeHours"].includes(key) ? "screen"
    : key.startsWith("gmgn") && key !== "gmgnRequireKol"
      ? "gmgn"
      : key.startsWith("indicator") || key === "chartIndicatorsEnabled" || key === "rsiLength" || key === "requireAllIntervals"
        ? "indicators"
        : ["minBinsBelow", "maxBinsBelow"].includes(key)
          ? "strategy"
          : ["blockPvpSymbols", "managementIntervalMin", "screeningIntervalMin", "screeningSource", "gmgnRequireKol"].includes(key)
            ? "screen"
            : "risk";
  await answerCallbackQuery(msg.callbackQueryId, `Updated ${key}`);
  await showSettingsMenu({ messageId: msg.messageId, page });
}

function formatHelpText() {
  return [
    "Telegram commands",
    "",
    "/help — show commands",
    "/status — wallet + positions snapshot",
    "/wallet — wallet, deploy amount, HiveMind status",
    "/positions — list open positions",
    "/pool <n> — detailed info for one open position",
    "/close <n> — close one position by index",
    "/closeall — close all open positions",
    "/set <n> <note> — set note/instruction on position",
    "/config — show important runtime config",
    "/settings — button menu for common config",
    "/setcfg <key> <value> — update persisted config",
    "/screen — refresh deterministic candidate list",
    "/candidates — show latest cached candidates",
    "/refreshwallets [n] — refresh smart wallets (manual)",
    "/refreshwalletsstatus — latest smart-wallet refresh status",
    "/deploy <n> — deploy candidate by cached index",
    "/briefing — morning briefing",
    "/hive — HiveMind sync status",
    "/hive pull — manual HiveMind pull now",
    "/pause — stop cron cycles",
    "/resume — start cron cycles again",
    "/stop — shut down agent",
  ].join("\n");
}

async function runDeterministicScreen(limit = 5) {
  const blackout = checkScreeningBlackout("telegram_screen");
  if (blackout.block) return buildScreeningBlackoutReport(blackout.decision, blackout.block);
  const top = await getTopCandidates({ limit, consumer: "manual" });
  const candidates = (top?.candidates || top?.pools || []).slice(0, limit);
  for (const candidate of candidates) {
    stageFilterSnapshot(candidate.pool, buildFilterSnapshot({
      candidate,
      source: top?.source,
      screeningConfig: config.screening,
      gmgnConfig: config.gmgn,
      capturedAt: new Date().toISOString(),
    }));
  }
  setLatestCandidates(candidates);
  if (candidates.length > 0) {
    const lines = candidates.map((pool, i) => {
      const feeTvl = pool.fee_active_tvl_ratio ?? pool.fee_tvl_ratio ?? "?";
      const vol = pool.volume_window ?? pool.volume_24h ?? "?";
      const source = pool.gmgn ? ` | GMGN smart ${pool.gmgn_smart_wallets ?? "?"}, KOL ${pool.gmgn_kol_wallets ?? "?"}, total fee ${pool.gmgn_total_fee_sol ?? "?"} SOL` : ` | organic ${pool.organic_score ?? "?"}`;
      return `${i + 1}. ${pool.name} | ${pool.pool}\n   fee/aTVL ${feeTvl}% | vol $${vol}${source}`;
    });
    return `Top candidates (${candidates.length})\n\n${lines.join("\n")}`;
  }
  const examples = (top?.filtered_examples || []).slice(0, 3)
    .map((entry) => `- ${entry.name}: ${entry.reason}`)
    .join("\n");
  return examples
    ? `No candidates available.\nFiltered examples:\n${examples}`
    : "No candidates available right now.";
}

async function deployLatestCandidate(index) {
  const candidate = _latestCandidates[index];
  if (!candidate) {
    throw new Error("Invalid candidate index. Run /screen first.");
  }
  const result = await executeTool("deploy_position", {
    pool_address: candidate.pool,
    strategy: config.strategy.strategy,
    bins_above: 0,
    pool_name: candidate.name,
    base_mint: candidate.base?.mint || candidate.base_mint || null,
    bin_step: candidate.bin_step,
    base_fee: candidate.base_fee ?? candidate.fee_pct,
    volatility: candidate.volatility,
    fee_tvl_ratio: candidate.fee_active_tvl_ratio ?? candidate.fee_tvl_ratio,
    organic_score: candidate.organic_score,
    initial_value_usd: candidate.tvl ?? candidate.active_tvl ?? null,
  });
  const deferred = gmgnDeferredStatus(result);
  if (deferred) throw Object.assign(new Error(formatGmgnScreeningStatus(result)), deferred);
  if (result?.blocked === true) {
    const detail = result.error || result.reason || "Deploy blocked";
    throw new Error(`${detail}${result.block_code ? ` [${result.block_code}]` : ""}`);
  }
  if (result?.success === false || result?.error) {
    throw new Error(result.error || "Deploy failed");
  }
  return {
    result,
    candidate,
    deployAmount: result.amount_y ?? result?.sizing?.amount_sol,
    sizing: result.sizing ?? null,
    binsBelow: result?.bin_range?.bins_below ?? result?.would_deploy?.bins_below ?? null,
  };
}

function appendHistory(userMsg, assistantMsg) {
  sessionHistory.push({ role: "user", content: userMsg });
  sessionHistory.push({ role: "assistant", content: assistantMsg });
  // Trim to last MAX_HISTORY messages
  if (sessionHistory.length > MAX_HISTORY) {
    sessionHistory.splice(0, sessionHistory.length - MAX_HISTORY);
  }
}

function refreshPrompt() {
  if (!_ttyInterface) return;
  _ttyInterface.setPrompt(buildPrompt());
  _ttyInterface.prompt(true);
}

async function drainTelegramQueue() {
  while (_telegramQueue.length > 0 && !_managementBusy && !_screeningBusy && !busy) {
    const queued = _telegramQueue.shift();
    await telegramHandler(queued);
  }
}

async function telegramHandler(msg) {
  const text = msg?.text?.trim();
  if (!text) return;

  if (_pendingInput && !msg.isCallback && !text.startsWith("/")) {
    const { key, page, menuMsgId } = _pendingInput;
    _pendingInput = null;
    let value;
    if (text.toLowerCase() === "off" || text.toLowerCase() === "null") {
      value = null;
    } else {
      value = Number(text);
      if (!Number.isFinite(value)) {
        await sendMessage(`Invalid value "${text}" — must be a number or "off".`);
        return;
      }
    }
    const result = await executeTool("update_config", { changes: { [key]: value }, reason: "Telegram input field" });
    if (!result?.success) {
      await sendMessage(`Failed to update ${key}.`);
      return;
    }
    await showSettingsMenu({ messageId: menuMsgId, page });
    return;
  }
  if (msg?.isCallback && text.startsWith("cfg:")) {
    try {
      await applySettingsMenuCallback(msg);
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, e.message).catch(() => {});
    }
    return;
  }
  if (text === "/settings" || text === "/menu" || text === "/configmenu") {
    await showSettingsMenu().catch((e) => sendMessage(`Settings error: ${e.message}`).catch(() => {}));
    return;
  }
  if (_managementBusy || _screeningBusy || busy) {
    if (_telegramQueue.length < 5) {
      _telegramQueue.push(msg);
      sendMessage(`⏳ Queued (${_telegramQueue.length} in queue): "${text.slice(0, 60)}"`).catch(() => {});
    } else {
      sendMessage("Queue is full (5 messages). Wait for the agent to finish.").catch(() => {});
    }
    return;
  }

  if (text === "/briefing") {
    try {
      const briefing = await generateBriefing();
      await sendHTML(briefing);
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/help") {
    await sendMessage(formatHelpText()).catch(() => {});
    return;
  }

  if (text === "/wallet" || text === "/status") {
    try {
      const [wallet, positions] = await Promise.all([getWalletBalances(), getMyPositions({ force: true })]);
      const suffix = text === "/status" && positions.total_positions
        ? `\n\nUse /positions for the numbered list.`
        : "";
      await sendMessage(`${formatWalletStatus(wallet, positions)}${suffix}`).catch(() => {});
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/config") {
    await sendMessage(formatConfigSnapshot()).catch(() => {});
    return;
  }

  if (text === "/positions") {
    try {
      const { positions, total_positions } = await getMyPositions({ force: true });
      if (total_positions === 0) { await sendMessage("No open positions."); return; }
      const cur = config.management.solMode ? "◎" : "$";
      const lines = positions.map((p, i) => {
        const pnl = p.pnl_usd >= 0 ? `+${cur}${p.pnl_usd}` : `-${cur}${Math.abs(p.pnl_usd)}`;
        const age = p.age_minutes != null ? `${p.age_minutes}m` : "?";
        const oor = !p.in_range ? " ⚠️OOR" : "";
        return `${i + 1}. ${p.pair} | ${cur}${p.total_value_usd} | PnL: ${pnl} | fees: ${cur}${p.unclaimed_fees_usd} | ${age}${oor}`;
      });
      await sendMessage(`📊 Open Positions (${total_positions}):\n\n${lines.join("\n")}\n\n/close <n> to close | /set <n> <note> to set instruction`);
    } catch (e) { await sendMessage(`Error: ${e.message}`).catch(() => {}); }
    return;
  }

  const poolMatch = text.match(/^\/pool\s+(\d+)$/i);
  if (poolMatch) {
    try {
      const idx = parseInt(poolMatch[1]) - 1;
      const { positions } = await getMyPositions({ force: true });
      if (idx < 0 || idx >= positions.length) { await sendMessage("Invalid number. Use /positions first."); return; }
      const pos = positions[idx];
      await sendMessage([
        `${idx + 1}. ${pos.pair}`,
        `Pool: ${pos.pool}`,
        `Position: ${pos.position}`,
        `Range: ${pos.lower_bin} → ${pos.upper_bin} | active ${pos.active_bin}`,
        `PnL: ${pos.pnl_pct ?? "?"}% | fees: ${config.management.solMode ? "◎" : "$"}${pos.unclaimed_fees_usd ?? "?"}`,
        `Value: ${config.management.solMode ? "◎" : "$"}${pos.total_value_usd ?? "?"}`,
        `Age: ${pos.age_minutes ?? "?"}m | ${pos.in_range ? "IN RANGE" : `OOR ${pos.minutes_out_of_range ?? 0}m`}`,
        pos.instruction ? `Note: ${pos.instruction}` : null,
      ].filter(Boolean).join("\n"));
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  const closeMatch = text.match(/^\/close\s+(\d+)$/i);
  if (closeMatch) {
    try {
      const idx = parseInt(closeMatch[1]) - 1;
      const { positions } = await getMyPositions({ force: true });
      if (idx < 0 || idx >= positions.length) { await sendMessage("Invalid number. Use /positions first."); return; }
      const pos = positions[idx];
      await sendMessage(`Closing ${pos.pair}...`);
      const result = await executeTool("close_position", { position_address: pos.position, productivity_close_class: "MANUAL", skip_swap: true });
      if (result.success) {
        const closeTxs = result.close_txs?.length ? result.close_txs : result.txs;
        const claimNote = result.claim_txs?.length ? `\nClaim txs: ${result.claim_txs.join(", ")}` : "";
        await sendMessage(`✅ Closed ${pos.pair}\nPnL: $${result.pnl_usd ?? "?"} | close txs: ${closeTxs?.join(", ") || "n/a"}${claimNote}`);
      } else {
        await sendMessage(`❌ Close failed: ${JSON.stringify(result)}`);
      }
    } catch (e) { await sendMessage(`Error: ${e.message}`).catch(() => {}); }
    return;
  }

  if (text === "/closeall") {
    try {
      const { positions } = await getMyPositions({ force: true });
      if (!positions.length) { await sendMessage("No open positions."); return; }
      await sendMessage(`Closing ${positions.length} position(s)...`);
      const results = [];
      for (const pos of positions) {
        try {
          const result = await executeTool("close_position", { position_address: pos.position, productivity_close_class: "MANUAL", skip_swap: true });
          results.push(`${pos.pair}: ${result.success ? "closed" : `failed (${result.error || "unknown"})`}`);
        } catch (error) {
          results.push(`${pos.pair}: failed (${error.message})`);
        }
      }
      await sendMessage(`Close-all finished.\n\n${results.join("\n")}`).catch(() => {});
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  const setMatch = text.match(/^\/set\s+(\d+)\s+(.+)$/i);
  if (setMatch) {
    try {
      const idx = parseInt(setMatch[1]) - 1;
      const rawNote = setMatch[2].trim();
      const note = sanitizeUntrustedPromptText(rawNote, 280); // sanitize to prevent prompt injection
      if (!note) { await sendMessage("Note cannot be empty."); return; }
      const { positions } = await getMyPositions({ force: true });
      if (idx < 0 || idx >= positions.length) { await sendMessage("Invalid number. Use /positions first."); return; }
      const pos = positions[idx];
      setPositionInstruction(pos.position, note);
      await sendMessage(`✅ Note set for ${pos.pair}:\n"${note}"`);
    } catch (e) { await sendMessage(`Error: ${e.message}`).catch(() => {}); }
    return;
  }

  const setCfgMatch = text.match(/^\/setcfg\s+([A-Za-z0-9_]+)\s+(.+)$/i);
  if (setCfgMatch) {
    try {
      const key = setCfgMatch[1];
      const value = parseConfigValue(setCfgMatch[2]);
      const result = await executeTool("update_config", {
        changes: { [key]: value },
        reason: "Telegram slash command /setcfg",
      });
      if (result?.blocked) {
        await sendMessage(`⛔ Config update blocked: ${result.reason}`).catch(() => {});
        return;
      }
      if (!result?.success) {
        await sendMessage(`Config update failed.\nUnknown: ${(result?.unknown || []).join(", ") || "none"}`).catch(() => {});
        return;
      }
      await sendMessage(`✅ Updated ${key} = ${JSON.stringify(value)}`).catch(() => {});
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  const refreshWalletsMatch = text.match(/^\/refreshwallets(?:\s+(\d+))?$/i);
  if (refreshWalletsMatch) {
    try {
      const maxPoolsRaw = refreshWalletsMatch[1];
      const maxPools = maxPoolsRaw ? parseInt(maxPoolsRaw, 10) : null;
      if (maxPoolsRaw && (!Number.isFinite(maxPools) || maxPools <= 0)) {
        await sendMessage("Invalid max pool value. Example: /refreshwallets 12").catch(() => {});
        return;
      }
      await sendMessage(`Starting smart-wallet refresh (${maxPools ?? config.smartWalletRefresh.maxPools} pools max)...`).catch(() => {});
      const report = await runSmartWalletRefresh({ trigger: "manual", maxPools });
      await sendMessage(formatSmartWalletRefreshSummary(report)).catch(() => {});
    } catch (e) {
      await sendMessage(`Smart-wallet refresh error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/refreshwalletsstatus") {
    try {
      const status = getSmartWalletRefreshStatus();
      const lines = [
        "Smart Wallet Refresh Status",
        `Enabled: ${status.config.enabled ? "yes" : "no"}`,
        `Cron: every ${status.config.cronHours}h`,
        `Max pools: ${status.config.maxPools}`,
        `Delay: ${status.config.delayMs}ms`,
        `Min/Max keep: ${status.config.minKeep}/${status.config.maxKeep}`,
        `History file: ${status.history_file}`,
      ];
      if (status.latest) {
        lines.push(
          "",
          `Last run: ${status.latest.ts} (${status.latest.trigger})`,
          `Last final count: ${status.latest.final_count}`,
          `Last rate-limited: ${status.latest.rate_limited}`,
          `Last duration: ${Math.round((status.latest.duration_ms || 0) / 1000)}s`,
        );
      } else {
        lines.push("", "Last run: none yet");
      }
      await sendMessage(lines.join("\n")).catch(() => {});
    } catch (e) {
      await sendMessage(`Status error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/screen") {
    try {
      await sendMessage(await runDeterministicScreen(5)).catch(() => {});
    } catch (e) {
      await sendMessage(formatGmgnScreeningStatus(e) || `Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/candidates") {
    await sendMessage(describeLatestCandidates(5)).catch(() => {});
    return;
  }

  const deployMatch = text.match(/^\/deploy\s+(\d+)$/i);
  if (deployMatch) {
    try {
      const idx = parseInt(deployMatch[1]) - 1;
      const { candidate, result, deployAmount, sizing, binsBelow } = await deployLatestCandidate(idx);
      const coverage = result.range_coverage
        ? `Range: ${fmtPct(result.range_coverage.downside_pct)} downside | ${fmtPct(result.range_coverage.upside_pct)} upside`
        : `Strategy: ${config.strategy.strategy} | binsBelow: ${binsBelow}`;
      await sendMessage([
        `✅ Deployed ${candidate.name}`,
        `Pool: ${candidate.pool}`,
        `Amount: ${deployAmount} SOL`,
        `Sizing mode: ${sizing.status === 'wallet_calendar_allocation' ? 'Wallet Calendar' : sizing.status === "active_position_tier_allocation" ? "active-position tier" : "remaining slots"} (${sizing.allocation_tier}; divisor ${sizing.allocation_divisor})`,
        coverage,
        `Position: ${result.position || "n/a"}`,
        result.txs?.length ? `Tx: ${result.txs[0]}` : null,
      ].filter(Boolean).join("\n")).catch(() => {});
    } catch (e) {
      await sendMessage(formatGmgnScreeningStatus(e) || `Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/pause") {
    stopCronJobs();
    cronStarted = false;
    await sendMessage("⏸ Paused autonomous cycles. Telegram control still works. Use /resume to start again.").catch(() => {});
    return;
  }

  if (text === "/resume") {
    if (!cronStarted) {
      cronStarted = true;
      timers.managementLastRun = Date.now();
      timers.screeningLastRun = Date.now();
      startCronJobs();
      await sendMessage("▶️ Autonomous cycles resumed.").catch(() => {});
    } else {
      await sendMessage("Autonomous cycles are already running.").catch(() => {});
    }
    return;
  }

  if (text === "/hive" || text === "/hive pull") {
    try {
      const enabled = isHiveMindEnabled();
      const agentId = ensureAgentId();
      if (!enabled) {
        await sendMessage(`HiveMind: disabled\nAgent ID: ${agentId}\nSet hiveMindApiKey to connect.`).catch(() => {});
        return;
      }
      const isManualPull = text === "/hive pull";
      const pullMode = getHiveMindPullMode();
      const [registerResult, lessons, presets] = await Promise.all([
        registerHiveMindAgent({ reason: isManualPull ? "telegram_pull" : "telegram_status" }),
        (pullMode === "auto" || isManualPull) ? pullHiveMindLessons(12) : Promise.resolve(null),
        (pullMode === "auto" || isManualPull) ? pullHiveMindPresets() : Promise.resolve(null),
      ]);
      await sendMessage([
        "HiveMind: enabled",
        `Agent ID: ${agentId}`,
        `URL: ${config.hiveMind.url}`,
        `Pull mode: ${pullMode}`,
        `Register: ${registerResult ? "ok" : "warn"}`,
        `Shared lessons: ${Array.isArray(lessons) ? lessons.length : (pullMode === "manual" ? "manual" : 0)}`,
        `Presets: ${Array.isArray(presets) ? presets.length : (pullMode === "manual" ? "manual" : 0)}`,
        isManualPull ? "Manual pull: completed" : null,
      ].join("\n")).catch(() => {});
    } catch (e) {
      await sendMessage(`HiveMind error: ${e.message}`).catch(() => {});
    }
    return;
  }

  busy = true;
  let liveMessage = null;
  try {
    log("telegram", `Incoming: ${text}`);
    const hasCloseIntent = /\bclose\b|\bsell\b|\bexit\b|\bwithdraw\b/i.test(text);
    const isDeployRequest = !hasCloseIntent && /\bdeploy\b|\bopen position\b|\blp into\b|\badd liquidity\b/i.test(text);
    const isScreeningRequest = !hasCloseIntent && /\b(screen|candidate|find (?:a )?(?:good )?pool|search|research|token)\b/i.test(text);
    if (isDeployRequest || isScreeningRequest) {
      const blackout = checkScreeningBlackout("telegram_deploy_intent");
      if (blackout.block) {
        await sendMessage(buildScreeningBlackoutReport(blackout.decision, blackout.block)).catch(() => {});
        return;
      }
    }
    const agentRole = isDeployRequest ? "SCREENER" : "GENERAL";
    const agentModel = agentRole === "SCREENER" ? config.llm.screeningModel : config.llm.generalModel;
    liveMessage = await createLiveMessage("🤖 Live Update", `Request: ${text.slice(0, 240)}`);
    const { content } = await agentLoop(text, config.llm.maxSteps, sessionHistory, agentRole, agentModel, null, {
      interactive: true,
      onToolStart: async ({ name }) => { await liveMessage?.toolStart(name); },
      onToolFinish: async ({ name, result, success }) => { await liveMessage?.toolFinish(name, result, success); },
    });
    appendHistory(text, content);
    if (liveMessage) await liveMessage.finalize(stripThink(content));
    else await sendMessage(stripThink(content));
  } catch (e) {
    if (liveMessage) await liveMessage.fail(e.message).catch(() => {});
    else await sendMessage(`Error: ${e.message}`).catch(() => {});
  } finally {
    busy = false;
    refreshPrompt();
    drainTelegramQueue().catch(() => {});
  }
}

function fmtPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : "?";
}

// Register restarter — when update_config changes intervals, running cron jobs get replaced
registerCronRestarter(() => { if (cronStarted) startCronJobs(); });

if (isMain && isTTY) {
  let startupPositionScan = null;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: buildPrompt(),
  });
  _ttyInterface = rl;

  // Update prompt countdown every 10 seconds
  setInterval(() => {
    if (!busy) {
      rl.setPrompt(buildPrompt());
      rl.prompt(true); // true = preserve current line
    }
  }, 10_000);

  function launchCron() {
    if (!cronStarted) {
      cronStarted = true;
      // Seed timers so countdown starts from now
      timers.managementLastRun = Date.now();
      timers.screeningLastRun = Date.now();
      startCronJobs();
      console.log("Autonomous cycles are now running.\n");
      rl.setPrompt(buildPrompt());
      rl.prompt(true);
    }
  }

  async function runBusy(fn) {
    if (busy) { console.log("Agent is busy, please wait..."); rl.prompt(); return; }
    busy = true; rl.pause();
    try { await fn(); }
    catch (e) { console.error(formatGmgnScreeningStatus(e) || `Error: ${e.message}`); }
    finally { busy = false; rl.setPrompt(buildPrompt()); rl.resume(); rl.prompt(); }
  }

  // ── Startup: show wallet + top candidates ──
  console.log(`
╔═══════════════════════════════════════════╗
║         DLMM LP Agent — Ready             ║
╚═══════════════════════════════════════════╝
`);

  console.log("Fetching wallet and positions...\n");

  busy = true;
  try {
    const [wallet, positions] = await Promise.all([
      getWalletBalances(),
      getMyPositions({ force: true }),
    ]);
    startupPositionScan = positions;

    console.log(`Wallet:    ${wallet.sol} SOL  ($${wallet.sol_usd})  |  SOL price: $${wallet.sol_price}`);
    console.log(`Positions: ${positions.total_positions} open\n`);

    if (positions.total_positions > 0) {
      console.log("Open positions:");
      for (const p of positions.positions) {
        const status = p.in_range ? "in-range ✓" : "OUT OF RANGE ⚠";
        console.log(`  ${p.pair.padEnd(16)} ${status}  fees: $${p.unclaimed_fees_usd}`);
      }
      console.log();
    }

  } catch (e) {
    console.error(`Startup fetch failed: ${e.message}`);
  } finally {
    busy = false;
  }

  void runPendingCloseRecovery("startup_pending_close_reconciliation");
  startPendingCloseRecoveryTimer();

  const exposureAdmission = await reconcileExposureAdmission({ startup: true, positionScan: startupPositionScan });
  if (!exposureAdmission.success) console.error(`Exposure entry admission disabled: ${exposureAdmission.reason}`);

  // Always start autonomous cycles on launch
  launchCron();
  void walletSnapshotTick();
  maybeRunMissedBriefing().catch(() => { });

  startPolling(telegramHandler);

  console.log(`
Commands:
  1 / 2 / 3 ...  Deploy the canonical active-position-tier allocation into that pool
  auto           Let the agent pick and deploy automatically
  /status        Refresh wallet + positions
  /candidates    Refresh top pool list
  /refreshwallets [n]  Refresh smart-wallet list (optional max pools)
  /refreshwalletsstatus Show latest smart-wallet refresh status
  /briefing      Show morning briefing (last 24h)
  /learn         Study top LPers from the best current pool and save lessons
  /learn <addr>  Study top LPers from a specific pool address
  /thresholds    Show current screening thresholds + performance stats
  /stop          Shut down
`);

  rl.prompt();

  rl.on("line", async (line) => {
    const input = line.trim();
    if (!input) { rl.prompt(); return; }

    // ── Number pick: deploy into pool N ─────
    const pick = parseInt(input);
    const latest = getLatestCandidatesMeta().candidates;
    if (!isNaN(pick) && pick >= 1 && pick <= latest.length) {
      await runBusy(async () => {
        const blackout = checkScreeningBlackout("tty_numeric_candidate");
        if (blackout.block) {
          console.log(`\n${buildScreeningBlackoutReport(blackout.decision, blackout.block)}\n`);
          return;
        }
        const pool = latest[pick - 1];
        console.log(`\nDeploying the canonical active-position-tier allocation into ${pool.name}...\n`);
        const { content: reply } = await agentLoop(
          `Deploy into pool ${pool.pool} (${pool.name}) using canonical sizing. Call get_active_bin first, then deploy_position without amount_y/amount_sol. Report result.`,
          config.llm.maxSteps,
          [],
          "SCREENER"
        );
        console.log(`\n${reply}\n`);
        launchCron();
      });
      return;
    }

    // ── auto: agent picks and deploys ───────
    if (input.toLowerCase() === "auto") {
      await runBusy(async () => {
        const blackout = checkScreeningBlackout("tty_auto");
        if (blackout.block) {
          console.log(`\n${buildScreeningBlackoutReport(blackout.decision, blackout.block)}\n`);
          return;
        }
        console.log("\nAgent is screening for a deploy-worthy candidate...\n");
        const { content: reply } = await agentLoop(
          `get_top_candidates and deploy the best candidate using canonical sizing; omit amount_y/amount_sol. If any candidate passed all hard filters and a slot is available, you MUST deploy — pick the one with highest fee/TVL ratio. Never skip just because only one candidate remains. Execute now, don't ask.`,
          config.llm.maxSteps,
          [],
          "SCREENER"
        );
        console.log(`\n${reply}\n`);
        launchCron();
      });
      return;
    }

    // ── go: start cron without deploying ────
    if (input.toLowerCase() === "go") {
      launchCron();
      rl.prompt();
      return;
    }

    // ── Slash commands ───────────────────────
    if (input === "/stop") { await shutdown("user command"); return; }

    if (input === "/status") {
      await runBusy(async () => {
        const [wallet, positions] = await Promise.all([getWalletBalances(), getMyPositions({ force: true })]);
        console.log(`\nWallet: ${wallet.sol} SOL  ($${wallet.sol_usd})`);
        console.log(`Positions: ${positions.total_positions}`);
        for (const p of positions.positions) {
          const status = p.in_range ? "in-range ✓" : "OUT OF RANGE ⚠";
          console.log(`  ${p.pair.padEnd(16)} ${status}  fees: ${config.management.solMode ? "◎" : "$"}${p.unclaimed_fees_usd}`);
        }
        console.log();
      });
      return;
    }

    if (input === "/briefing") {
      await runBusy(async () => {
        const briefing = await generateBriefing();
        console.log(`\n${briefing.replace(/<[^>]*>/g, "")}\n`);
      });
      return;
    }

    if (input === "/candidates") {
      await runBusy(async () => {
        const blackout = checkScreeningBlackout("tty_candidates");
        if (blackout.block) {
          console.log(`\n${buildScreeningBlackoutReport(blackout.decision, blackout.block)}\n`);
          return;
        }
        const { candidates, total_eligible, total_screened } = await getTopCandidates({ limit: 5 });
        setLatestCandidates(candidates);
        console.log(`\nTop pools (${total_eligible} eligible from ${total_screened} screened):\n`);
        console.log(formatCandidates(candidates));
        console.log();
      });
      return;
    }

    if (input.startsWith("/refreshwallets")) {
      await runBusy(async () => {
        const parts = input.split(" ").filter(Boolean);
        const maxPools = parts[1] ? parseInt(parts[1], 10) : null;
        if (parts[1] && (!Number.isFinite(maxPools) || maxPools <= 0)) {
          console.log("\nInvalid max pool value. Example: /refreshwallets 12\n");
          return;
        }
        console.log(`\nRunning smart-wallet refresh (max pools: ${maxPools ?? config.smartWalletRefresh.maxPools})...\n`);
        const report = await runSmartWalletRefresh({ trigger: "manual", maxPools });
        console.log(`${formatSmartWalletRefreshSummary(report)}\n`);
      });
      return;
    }

    if (input === "/refreshwalletsstatus") {
      const status = getSmartWalletRefreshStatus();
      console.log("\nSmart Wallet Refresh Status");
      console.log(`  enabled: ${status.config.enabled ? "yes" : "no"}`);
      console.log(`  cron: every ${status.config.cronHours}h`);
      console.log(`  max pools: ${status.config.maxPools}`);
      console.log(`  delay: ${status.config.delayMs}ms`);
      console.log(`  min/max keep: ${status.config.minKeep}/${status.config.maxKeep}`);
      console.log(`  history file: ${status.history_file}`);
      if (status.latest) {
        console.log(`  last run: ${status.latest.ts} (${status.latest.trigger})`);
        console.log(`  last final count: ${status.latest.final_count}`);
        console.log(`  last rate-limited: ${status.latest.rate_limited}`);
        console.log(`  last duration: ${Math.round((status.latest.duration_ms || 0) / 1000)}s`);
      } else {
        console.log("  last run: none yet");
      }
      console.log();
      rl.prompt();
      return;
    }

    if (input === "/thresholds") {
      const s = config.screening;
      console.log("\nCurrent screening thresholds:");
      console.log(`  minFeeActiveTvlRatio: ${s.minFeeActiveTvlRatio}`);
      console.log(`  minOrganic:           ${s.minOrganic}`);
      console.log(`  minHolders:           ${s.minHolders}`);
      console.log(`  minTvl:               ${s.minTvl}`);
      console.log(`  maxTvl:               ${s.maxTvl}`);
      console.log(`  minVolume:            ${s.minVolume}`);
      console.log(`  minTokenFeesSol:      ${s.minTokenFeesSol}`);
      console.log(`  maxBundlePct:         ${s.maxBundlePct}`);
      console.log(`  maxBotHoldersPct:     ${s.maxBotHoldersPct}`);
      console.log(`  maxTop10Pct:          ${s.maxTop10Pct}`);
      console.log(`  timeframe:            ${s.timeframe}`);
      const perf = getPerformanceSummary();
      if (perf) {
        console.log(`\n  Based on ${perf.total_positions_closed} closed positions`);
        console.log(`  Win rate: ${perf.win_rate_pct}%  |  Avg PnL: ${perf.avg_pnl_pct}%`);
      } else {
        console.log("\n  No closed positions yet — thresholds are preset defaults.");
      }
      console.log();
      rl.prompt();
      return;
    }

    if (input.startsWith("/learn")) {
      await runBusy(async () => {
        const parts = input.split(" ");
        const poolArg = parts[1] || null;

        let poolsToStudy = [];

        if (poolArg) {
          poolsToStudy = [{ pool: poolArg, name: poolArg }];
        } else {
          const blackout = checkScreeningBlackout("tty_learn_candidates");
          if (blackout.block) {
            console.log(`\n${buildScreeningBlackoutReport(blackout.decision, blackout.block)}\n`);
            return;
          }
          // Fetch top 10 candidates across all eligible pools
          console.log("\nFetching top pool candidates to study...\n");
          const { candidates } = await getTopCandidates({ limit: 10 });
          if (!candidates.length) {
            console.log("No eligible pools found to study.\n");
            return;
          }
          poolsToStudy = candidates.map((c) => ({ pool: c.pool, name: c.name }));
        }

        console.log(`\nStudying top LPers across ${poolsToStudy.length} pools...\n`);
        for (const p of poolsToStudy) console.log(`  • ${p.name || p.pool}`);
        console.log();

        const poolList = poolsToStudy
          .map((p, i) => `${i + 1}. ${p.name} (${p.pool})`)
          .join("\n");

        const { content: reply } = await agentLoop(
          `Study top LPers across these ${poolsToStudy.length} pools by calling study_top_lpers for each:

${poolList}

For each pool, call study_top_lpers then move to the next. After studying all pools:
1. Identify patterns that appear across multiple pools (hold time, scalping vs holding, win rates).
2. Note pool-specific patterns where behaviour differs significantly.
3. Derive 4-8 concrete, actionable lessons using add_lesson. Prioritize cross-pool patterns — they're more reliable.
4. Summarize what you learned.

Focus on: hold duration, entry/exit timing, what win rates look like, whether scalpers or holders dominate.`,
          config.llm.maxSteps,
          [],
          "GENERAL"
        );
        console.log(`\n${reply}\n`);
      });
      return;
    }

    // ── Free-form chat ───────────────────────
    await runBusy(async () => {
      log("user", input);
      const hasCloseIntent = /\bclose\b|\bsell\b|\bexit\b|\bwithdraw\b/i.test(input);
      const isDeployRequest = !hasCloseIntent && /\bdeploy\b|\bopen position\b|\blp into\b|\badd liquidity\b/i.test(input);
      const isScreeningRequest = !hasCloseIntent && /\b(screen|candidate|find (?:a )?(?:good )?pool|search|research|token)\b/i.test(input);
      if (isDeployRequest || isScreeningRequest) {
        const blackout = checkScreeningBlackout("tty_deploy_intent");
        if (blackout.block) {
          console.log(`\n${buildScreeningBlackoutReport(blackout.decision, blackout.block)}\n`);
          return;
        }
      }
      const { content } = await agentLoop(input, config.llm.maxSteps, sessionHistory, "GENERAL", config.llm.generalModel, null, { interactive: true });
      appendHistory(input, content);
      console.log(`\n${content}\n`);
    });
  });

  rl.on("close", () => shutdown("stdin closed"));

} else if (isMain) {
  log("startup", "Non-TTY mode - reconciling exposure and pending close accounting before cron startup.");
  const exposureAdmission = await reconcileExposureAdmission({ startup: true });
  if (!exposureAdmission.success) {
    log("startup_warn", `Exposure entry admission disabled: ${exposureAdmission.reason.slice(0, 160)}`);
  }
  // v2.1.15: migrate legacy peaks to unverified state before cron startup
  try {
    const migrationResult = migrateLegacyPeaks();
    if (migrationResult?.migrated > 0) {
      log("startup", `v2.1.15 legacy peak migration: ${migrationResult.migrated} peak(s) marked unverified`);
    }
  } catch (error) {
    log("startup_warn", `v2.1.15 peak migration failed: ${error.message}`);
  }
  void runPendingCloseRecovery("startup_pending_close_reconciliation");
  startPendingCloseRecoveryTimer();
  startCronJobs();
  void walletSnapshotTick();
  maybeRunMissedBriefing().catch(() => { });
  startPolling(telegramHandler);
  // Kick one screening cycle after startup (doc §3.6)
  runScreeningCycle({ caller: "startup_non_tty" }).catch((e) => log("cron_error", `Startup screening failed: ${e.message}`));
}
