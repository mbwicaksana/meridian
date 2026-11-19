# Archived user configuration reference — legacy v2.3.6

> HISTORICAL ONLY. Not a current settings template. Use root user-config.json,
> config.js and [current configuration guide](../configuration.md).

Comprehensive documentation of all configuration options in `user-config.json`.

This reference distinguishes **compiled defaults**, **product examples**, and
**installed values** observed in the local ignored production configuration on
2026-09-02.
Installed values are point-in-time operational facts, not software defaults. Keep
secrets in environment variables where supported and never publish RPC keys, LLM
keys, HiveMind keys, Telegram chat IDs, or other operator identifiers.

---

## Table of Contents

1. [Connection & API](#connection--api)
2. [Risk Management](#risk-management)
3. [Strategy Settings](#strategy-settings)
4. [Pool Screening Filters](#pool-screening-filters)
5. [Token Age & Launchpad Filters](#token-age--launchpad-filters)
6. [Risk Checks & Safety](#risk-checks--safety)
7. [Position Management](#position-management)
8. [Exit Strategy](#exit-strategy)
9. [Emergency Protection](#emergency-protection)
10. [Smart Wallet Discovery](#smart-wallet-discovery)
11. [Scheduling](#scheduling)
12. [LLM Configuration](#llm-configuration)
13. [Darwin Signal Weighting](#darwin-signal-weighting)
14. [Agent Meridian Integration](#agent-meridian-integration)
15. [Chart Indicators](#chart-indicators)
16. [Advanced Features](#advanced-features)

---

## Connection & API

### preset
- **Type:** String
- **Value:** `"custom"`
- **Description:** Configuration preset identifier. Use "custom" for user-defined settings.

### rpcUrl
- **Type:** String
- **Value:** `"https://your-solana-rpc.example/?api-key=YOUR_RPC_KEY"`
- **Description:** Solana RPC endpoint for on-chain operations. Used for transactions, balance checks, and position queries.

### llmBaseUrl
- **Type:** String
- **Value:** `"http://localhost:20128/v1"`
- **Description:** Base URL for LLM API endpoint. Point to local LLM server (LM Studio, Ollama) or remote API.

### llmApiKey
- **Type:** String
- **Value:** `"YOUR_LLM_API_KEY"`
- **Description:** Authentication key for LLM provider access.

### llmModel
- **Type:** String
- **Value:** `"oc/deepseek-v4-flash-free"`
- **Description:** Default LLM model identifier for agent reasoning and decision-making.

---

## Risk Management

### dailyRealizedProfitCapUsd
- **Type:** Number (USD)
- **Product example:** Not set
- **Current production:** `1000`
- **Description:** Fixed daily realized-profit entry cap. Production authorization requires the exact JSON number `1000`; a missing value, string such as `"1000"`, boolean, or any other number fails closed with `daily_profit_config_invalid`.
- **Scope:** The accounting day is `Asia/Jakarta`. Once a current-day running realized-net prefix reaches `$1000.00` (100000 integer cents), entry and deployment remain blocked until Jakarta midnight. Monitoring, position management, claims, swaps, closes, reconciliation, stop loss, trailing exits, and OOR handling remain active.
- **Mutation policy:** Safety-critical and immutable at runtime. `update_config`, `config set`, LLM tools, Telegram paths, and direct executor calls cannot change it. Change it only through an approved offline atomic rollout and restart.

### maxPositions
- **Type:** Number
- **Product default:** `4`
- **Installed value:** `2`
- **Description:** With `activePositionTierSizingEnabled=false`, accepts `2`, `3`, or `4`. Max 2 allocates deployable free SOL with divisors `2`, then `1`; max 3 uses `3/2/1`; max 4 uses `4/3/2/1`. At the configured maximum, entry is blocked. The separate active-tier mode still requires `true + 8`.

### maxDeployAmount
- **Type:** Number (SOL)
- **Product default:** `50`
- **Installed value (2026-08-09):** `10`
- **Description:** Hard per-position ceiling for canonical automatic sizing and explicit operator amounts.

### fallbackMaxDeployAmount
- **Type:** Number (SOL)
- **Product default:** Uses `maxDeployAmount` when omitted
- **Installed value (2026-08-06):** `0.7`
- **Description:** Legacy static-fallback ceiling retained for configuration compatibility. It does not control automatic canonical sizing in v2.2.3.

### minSolToOpen
- **Type:** Number (SOL)
- **Product default:** `0.55`
- **Installed value (2026-08-06):** `0.6`
- **Description:** Configured funding threshold retained for management compatibility. Authoritative deploy safety separately enforces the selected amount plus `gasReserve`.

### deployAmountSol
- **Type:** Number (SOL)
- **Product default:** `0.5`
- **Installed value (2026-08-06):** `0.5`
- **Description:** Minimum automatic deploy floor (`max(0.1, deployAmountSol)`). It is not the canonical automatic target.

### gasReserve
- **Type:** Number (SOL)
- **Installed value (2026-08-06):** `0.1`
- **Description:** SOL reserve kept in wallet for gas fees and priority fees. Never deployed into positions.

### positionSizePct
- **Type:** Number from `0` through `1`
- **Product default:** `0.35`
- **Installed value (2026-08-06):** `1`
- **Description:** Legacy static-fallback setting retained for configuration compatibility. It does not control automatic canonical sizing in v2.2.3.

### Remaining-slots formula

For default deploys, Meridian uses authoritative native free SOL and the fresh
active-wallet open-position count:

```text
deployableFreeSol = max(0, wallet.sol - gasReserve)
allocationDivisor = maxPositions - activePositions
amount = floor(
  min(deployableFreeSol / allocationDivisor, maxDeployAmount) * 100
) / 100
```

Portfolio valuation, token balances, LP value, fees, PnL, and historical deposits
do not determine spendable SOL. Wallet identity, finite SOL balance, and a fresh
complete scan with unique position, pool, and base-mint identities remain
mandatory. Max 2 uses divisors `2/1`; max 3 uses `3/2/1`; max 4 uses `4/3/2/1`. Remaining-slots
mode does not apply the age-aware amount multiplier. The separate active-tier
mode remains valid only as `activePositionTierSizingEnabled=true` with max 8.

### dryRun
- **Type:** Boolean
- **Value:** `false`
- **Description:** Simulation mode. When `true`, skips all on-chain transactions (no actual deploys/closes). Useful for testing strategy logic.

---

## Strategy Settings

### strategy
- **Type:** String
- **Value:** `"bid_ask"`
- **Description:** DLMM liquidity distribution strategy. "bid_ask" places liquidity symmetrically around current price to capture both buy and sell fees.

### minBinsBelow
- **Type:** Number
- **Value:** `35`
- **Description:** Minimum automatic bins below current price. Must be at least the hard safety floor of 35.

### maxBinsBelow
- **Type:** Number
- **Installed value:** `55`
- **Description:** Maximum automatic bins below current price. The executor maps configured minimum-to-maximum volatility to a 30%-50% downside target, converts that target through fresh pool bin step, and clamps the result to `minBinsBelow`-`maxBinsBelow`. The target is best effort when the maximum prevents full coverage.

Automatic range calibration falls back to volatility endpoints `1.5` and `10`
when the corresponding screening floor or ceiling is disabled.

### minBinStep
- **Type:** Number
- **Value:** `50`
- **Description:** Minimum allowed bin step (price granularity) for DLMM pools. Lower bin step = tighter price ranges, more concentrated liquidity.

### maxBinStep
- **Type:** Number
- **Installed value:** `125`
- **Description:** Maximum allowed bin step. Higher bin step = wider price ranges, more spread-out liquidity.

---

## Pool Screening Filters

### screeningSource
- **Type:** String
- **Value:** `"gmgn"`
- **Description:** Data source for pool screening. Options: "meteora" (Meteora API) or "gmgn" (GMGN smart money data).

### timeframe
- **Type:** String
- **Value:** `"5m"`
- **Description:** Timeframe for volume and metrics calculations. Options: "1m", "5m", "15m", "1h", "4h", "24h".

### category
- **Type:** String
- **Value:** `"trending"`
- **Description:** Meteora pool category filter. "trending" focuses on pools with recent volume spikes.

### minTvl
- **Type:** Number (USD)
- **Value:** `3000`
- **Description:** Minimum Total Value Locked required for pool screening. Filters out low-liquidity pools prone to manipulation.

### maxTvl
- **Type:** Number (USD)
- **Value:** `150000`
- **Description:** Maximum TVL threshold. Rejects pools with excessive liquidity (often overvalued or late-stage tokens).

### minVolume
- **Type:** Number (USD)
- **Installed value:** `1000`
- **Description:** Minimum discovery-window volume. With installed GMGN screening,
  the token rank window is configured separately by GMGN `interval="5m"`; this is
  not inherently a 24-hour threshold.

### minOrganic
- **Type:** Number (%)
- **Value:** `45`
- **Description:** Minimum organic volume percentage (non-wash-trading). Filters out artificial volume pumps.

### minQuoteOrganic
- **Type:** Number (%)
- **Value:** `35`
- **Description:** Minimum organic quote token (SOL) volume percentage. Ensures real buying pressure.

### minHolders
- **Type:** Number
- **Value:** `300`
- **Description:** Minimum number of unique token holders. Filters out low-distribution tokens vulnerable to dumps.

### minMcap
- **Type:** Number (USD)
- **Installed value:** `200000`
- **Description:** Minimum market cap threshold. Avoids micro-cap scams and rug pulls.

### maxMcap
- **Type:** Number (USD)
- **Value:** `7500000`
- **Description:** Maximum market cap threshold. Avoids late-stage tokens with limited upside.

### maxVolatility
- **Type:** Number
- **Installed value:** `10`
- **Description:** Maximum pool volatility score (scale varies by implementation). Rejects high-volatility tokens prone to liquidations.

### minFeeActiveTvlRatio
- **Type:** Number (%)
- **Installed value:** `0.4`
- **Description:** Minimum fee/active-TVL ratio expressed in percentage points;
  `0.4` means `0.4%`, not `40%`. The effective metric window/source must match
  the discovery and executor preflight documentation.

### maxFeeActiveTvlRatio
- **Type:** Number or null
- **Installed value:** `5` (5%)
- **Description:** Maximum fee/TVL ratio ceiling to reject over-pumped pools. `null` disables upper limit.

### minTokenFeesSol
- **Type:** Number (SOL)
- **Value:** `8`
- **Description:** Minimum total on-chain fees paid by token (priority fees + Jito tips). Anti-bundled/scam filter - real tokens pay substantial network fees.

### excludeHighSupplyConcentration
- **Type:** Boolean
- **Value:** `true`
- **Description:** Reject tokens with high supply concentration in top holders (centralization risk).

---

## Token Age & Launchpad Filters

### minTokenAgeHours
- **Type:** Number (hours)
- **Value:** `6`
- **Description:** Minimum token age before deployment eligibility. Avoids brand-new tokens prone to instant dumps.

### maxTokenAgeHours
- **Type:** Number (hours)
- **Value:** `720` (30 days)
- **Description:** Maximum token age for deployment. Focuses on fresh opportunities rather than established tokens.

### athFilterPct
- **Type:** Number (%) or null
- **Value:** `-10`
- **Description:** All-Time High filter - only deploy if current price is at least this % below ATH. Example: `-10` means deploy only if price is ≥10% below ATH. `null` disables filter.

### allowedLaunchpads
- **Type:** Array of strings
- **Value:** `["pump.fun", "moonshot", "met-dbc", "believe", "boop", "raydium", "meteora", "bonk", "bags", "surge", "heaven", "sugar", "tokenmill", "launchlab", "orca"]`
- **Description:** Whitelist of allowed launchpad platforms. Empty array `[]` means no whitelist (all launchpads allowed).

### blockedLaunchpads
- **Type:** Array of strings
- **Value:** `["letsbonk.fun"]`
- **Description:** Hard-block tokens from these launchpad platforms regardless of other metrics.

---

## Risk Checks & Safety

### requireOkxRiskCheck
- **Type:** Boolean
- **Value:** `true`
- **Description:** Require OKX risk check API validation before deployment. Leverages OKX's rugpull detection database.

### blockOkxRugpull
- **Type:** Boolean
- **Value:** `true`
- **Description:** Automatically block tokens flagged as rugpulls by OKX risk check.

### maxBundlePct
- **Type:** Number (%)
- **Value:** `40`
- **Description:** Maximum bundle holding percentage from OKX advanced-info. Detects coordinated insider wallets.

### maxBotHoldersPct
- **Type:** Number (%)
- **Value:** `50`
- **Description:** Maximum bot holder addresses percentage from Jupiter audit data. Filters heavily botted tokens.

### maxTop10Pct
- **Type:** Number (%)
- **Value:** `60`
- **Description:** Maximum top 10 holders concentration. Prevents deploying into centralized supply distributions.

### avoidPvpSymbols
- **Type:** Boolean
- **Value:** `true`
- **Description:** Avoid tokens with exact-symbol rivals that have active real pools (ticker name conflicts). Soft filter - warns LLM but doesn't hard-block.

### blockPvpSymbols
- **Type:** Boolean
- **Value:** `false`
- **Description:** Hard-filter PVP rival symbols before LLM screening. More aggressive than `avoidPvpSymbols`.

### requireLpAgentStudy
> Retired on 2026-11-19: this LP study setting and the six study thresholds below are historical only; runtime does not enforce them.
- **Type:** Boolean
- **Value:** `true`
- **Description:** Require LP agent profitability study before deployment. Analyzes existing LPs' performance on the pool.

### lpAgentStudyLimit
- **Type:** Number
- **Value:** `4`
- **Description:** Maximum number of LP agents to study per pool during screening.

### minLpAgentOwnerCount
- **Type:** Number
- **Value:** `5`
- **Description:** Minimum unique owner count in LP agent study. Ensures multiple independent LPs are active.

### minLpAgentTopLperCount
- **Type:** Number
- **Value:** `1`
- **Description:** Minimum top LPer count required in LP agent study.

### minLpAgentActivePositionCount
- **Type:** Number
- **Value:** `1`
- **Description:** Minimum active positions required in LP agent study.

### minLpAgentAvgOpenPnlPct
- **Type:** Number (%)
- **Value:** `0`
- **Description:** Minimum average open PnL % across studied LP agents. Ensures existing LPs are profitable.

### minLpAgentAvgFeePercent
- **Type:** Number (%)
- **Value:** `2`
- **Description:** Minimum average fee percentage earned by LP agents. Filters pools with poor fee generation.

---

## Position Management

### minClaimAmount
- **Type:** Number (USD)
- **Installed value:** `100`
- **Description:** Minimum accumulated fee value required to trigger automatic claim operation. Avoids claiming dust amounts that waste gas.

### autoSwapAfterClaim
- **Type:** Boolean
- **Value:** `false`
- **Description:** Automatically swap claimed fees to base token (SOL) after claiming. `false` keeps fees in original quote/base token pair.

### minVolumeToRebalance
- **Type:** Number (USD)
- **Value:** `1000`
- **Description:** Minimum 24h volume required before considering rebalance operations. Prevents rebalancing low-activity pools.

### outOfRangeBinsToClose
- **Type:** Number (bins)
- **Value:** `25`
- **Description:** Number of bins out-of-range (price moved away from liquidity) required before triggering position closure.

### outOfRangeWaitMinutes
- **Type:** Number (minutes)
- **Installed value:** `90`
- **Description:** Time to wait before closing an OOR-above position. Generic
  OOR-below timeout was removed; below-range handling uses other exit policies.

### oorCooldownTriggerCount
- **Type:** Number
- **Value:** `3`
- **Description:** Number of out-of-range closures within cooldown window to trigger extended cooldown for same token.

### oorCooldownHours
- **Type:** Number (hours)
- **Value:** `6`
- **Description:** Cooldown period after out-of-range position closure. Prevents immediate re-deployment to same token/pool.

### failedOorCooldownHours
- **Status:** Legacy/inert example key
- **Description:** Retained in existing JSON for compatibility, but `config.js`
  does not map it into active runtime management policy. Do not rely on it as a
  close or cooldown authority.

### repeatDeployCooldownEnabled
- **Type:** Boolean
- **Value:** `false`
- **Description:** Enable cooldown after repeated deployments to same token/pool. Prevents over-trading same opportunity.

### repeatDeployCooldownHours
- **Type:** Number (hours)
- **Installed value:** `6`
- **Description:** Duration of repeat deploy cooldown.

### repeatDeployCooldownTriggerCount
- **Type:** Number
- **Installed value:** `3`
- **Description:** Number of deploys to same token within window to trigger repeat deploy cooldown.

### minFeePerTvl24h
- **Type:** Number (%)
- **Installed value:** `5`
- **Description:** Minimum 24h fee APR required to keep position open. Yield gate - closes low-earning positions.

### minAgeBeforeYieldCheck
- **Type:** Number (minutes)
- **Installed value:** `60`
- **Description:** Minimum position age before yield checks (`minFeePerTvl24h`) can trigger closure. Gives new positions time to accumulate fees.

---

## Exit Strategy

### stopLossPct
- **Type:** Number (%)
- **Product example:** `-12`
- **Current production:** `-20`
- **Description:** Stop-loss threshold. It forms one atomic alias pair with `emergencyPriceDropPct`; production should persist both as finite JSON numbers with exactly equal values. Startup can normalize one legacy alias when only one is present, but an unequal or otherwise invalid candidate is rejected; reload requires the complete valid pair and retains the last valid value on rejection. A live automatic stop-loss close also requires two distinct ordered source observations and a fresh authoritative executor preflight with finite PnL at or below the threshold.

### takeProfitPct
- **Type:** Number (%)
- **Installed value:** `100`
- **Description:** Direct take-profit threshold. Submission also requires the
  v2.1.15 positive-exit structural, cross-source, freshness, and confirmation
  authority contract.

### trailingTakeProfit
- **Type:** Boolean
- **Value:** `true`
- **Description:** Enable trailing take-profit. Once PnL reaches trigger, follows price upward and closes on pullback.

### trailingTriggerPct
- **Type:** Number (%)
- **Installed value:** `1`
- **Description:** PnL % threshold to activate trailing take-profit tracking. Position must reach this profit before trailing begins.

### trailingDropPct
- **Type:** Number (%)
- **Installed base value:** `0.5` percentage points
- **Description:** Effective v2.3.3 drop is `0.5 pp` for confirmed peaks below
  `5%`, `2 pp` for peaks from `5%` to below `10%`, and `2.5 pp` at `>=10%`.
  The persisted stop floor is monotonic: crossing into a wider tier never lowers
  profit already locked by an earlier floor.

### pnlSanityMaxDiffPct
- **Type:** Number (percentage points)
- **Installed value:** `5`
- **Description:** Maximum absolute difference between positive RPC-derived PnL
  and positive Meteora-reported PnL for v2.1.15 positive-exit authority. Missing,
  non-finite, non-positive, or more divergent evidence fails closed for peak
  mutation, trailing activation/drop confirmation, and direct TP. Stop loss is
  intentionally independent.

### solMode
- **Type:** Boolean
- **Value:** `false`
- **Description:** Report positions, PnL, and balances in SOL instead of USD. Useful for SOL-native accounting.

---

## Emergency Protection

### emergencyPriceDropPct
- **Type:** Number (%)
- **Product example:** `-12`
- **Current production:** `-20`
- **Description:** Legacy alias retained as part of the atomic stop-loss pair. It must exactly equal `stopLossPct`; do not treat it as an independent emergency threshold.

---

## Smart Wallet Discovery

### smartWalletRefreshEnabled
- **Type:** Boolean
- **Value:** `true`
- **Description:** Enable automatic smart wallet discovery and refresh pipeline. Periodically updates database of profitable LP wallets.

### smartWalletRefreshCronHours
- **Type:** Number (hours)
- **Value:** `6`
- **Description:** Interval for automatic smart wallet discovery refresh cycles.

### smartWalletRefreshMaxPools
- **Type:** Number
- **Value:** `12`
- **Description:** Maximum pools to process per smart wallet refresh cycle. Limits API usage.

### smartWalletRefreshDelayMs
- **Type:** Number (milliseconds)
- **Value:** `2500`
- **Description:** Delay between sequential smart-wallet pool studies, including the bounded failed-pool second pass, to reduce upstream rate limiting.

### smartWalletRefreshMinKeep
- **Type:** Number
- **Value:** `20`
- **Description:** Minimum smart wallets to retain in database after cleanup/pruning.

### smartWalletRefreshMaxKeep
- **Type:** Number
- **Value:** `30`
- **Description:** Maximum smart wallets to keep in active rotation. Prunes lowest-performing wallets beyond this limit.

---

## Scheduling

### Opportunity Poller scoring (v2.1.13; installed disabled)

The installed configuration has `opportunityEnabled=false`, so no opportunity
polling cycle performs discovery. Its timer/score settings are inert. If enabled
in a future approved configuration, the poller uses `opportunityScoreMode="shadow"`
by default. Shadow mode
computes and logs the revised score but cannot trigger screening. The score uses
30-minute normalized percentage points and these operator-owned targets:

```json
{
  "opportunityTargetVolumeActiveTvlPct": 200,
  "opportunityTargetLpCount30m": 40,
  "opportunityTargetFeeActiveTvlPct30m": 0.3,
  "opportunityTargetActiveLiquidityUsd": 20000
}
```

`active` mode requires the complete set as finite positive JSON numbers. Legacy
keys are not reinterpreted or rewritten. Score mode and targets are unavailable
to the LLM `update_config` tool during calibration.

### managementIntervalMin
- **Type:** Number (minutes)
- **Installed value:** `10`
- **Description:** Interval for position management cycles (PnL checks, exit conditions, rebalancing).

### screeningIntervalMin
- **Type:** Number (minutes)
- **Value:** `5`
- **Description:** Interval for pool screening cycles. Must be an integer divisor of 60.

### screeningOffsetMin
- **Type:** Number (minutes)
- **Value:** `0`
- **Description:** Minute offset within each screening interval. Meridian runs at `:00, :05, :10, :15, :20, :25, :30, :35, :40, :45, :50, :55`.

### healthCheckIntervalMin
- **Type:** Number (minutes)
- **Value:** `60`
- **Description:** Interval for system health checks (wallet balance, RPC connectivity, database status).

---

## LLM Configuration

### temperature
- **Type:** Number
- **Value:** `0.15`
- **Description:** LLM sampling temperature. Lower = more deterministic/conservative, higher = more creative/risky. Range: 0.0-2.0.

### maxTokens
- **Type:** Number
- **Value:** `4096`
- **Description:** Maximum output tokens per LLM response. Controls response length and cost.

### maxSteps
- **Type:** Number
- **Value:** `20`
- **Description:** Maximum reasoning steps for agentic LLM workflows. Prevents infinite loops.

### managementModel
- **Type:** String
- **Value:** `"oc/deepseek-v4-flash-free"`
- **Description:** LLM model for position management agent (exit decisions, rebalancing).

### screeningModel
- **Type:** String
- **Value:** `"oc/deepseek-v4-flash-free"`
- **Description:** LLM model for screening agent (pool selection, entry decisions).

### generalModel
- **Type:** String
- **Value:** `"oc/deepseek-v4-flash-free"`
- **Description:** LLM model for general operations and fallback tasks.

---

## Darwin Signal Weighting

Adaptive signal weighting system that learns from historical performance.

### darwinEnabled
- **Type:** Boolean
- **Value:** `true`
- **Description:** Enable Darwinian signal weighting. Automatically adjusts screening threshold weights based on closed position outcomes.

### darwinWindowDays
- **Type:** Number (days)
- **Value:** `60`
- **Description:** Lookback window for performance sampling. Only considers closed positions within this window.

### darwinRecalcEvery
- **Type:** Number (closes)
- **Value:** `5`
- **Description:** Recalculate signal weights every N position closures.

### darwinBoost
- **Type:** Number
- **Value:** `1.05`
- **Description:** Weight boost multiplier for signals correlated with successful trades (5% increase per recalc).

### darwinDecay
- **Type:** Number
- **Value:** `0.95`
- **Description:** Weight decay multiplier for signals correlated with failed trades (5% decrease per recalc).

### darwinFloor
- **Type:** Number
- **Value:** `0.3`
- **Description:** Minimum signal weight floor (30% of base). Prevents complete signal elimination.

### darwinCeiling
- **Type:** Number
- **Value:** `2.5`
- **Description:** Maximum signal weight ceiling (250% of base). Prevents over-amplification.

### darwinMinSamples
- **Type:** Number
- **Value:** `10`
- **Description:** Minimum closed positions required before applying Darwin adjustments. Ensures statistical significance.

---

## Agent Meridian Integration

### agentId
- **Type:** String
- **Value:** `"YOUR_AGENT_ID"`
- **Description:** Unique agent identifier for HiveMind collective intelligence network.

### publicApiKey
- **Type:** String
- **Value:** `"YOUR_PUBLIC_API_KEY"`
- **Description:** API key for Agent Meridian public infrastructure access.

### agentMeridianApiUrl
- **Type:** String
- **Value:** `"https://api.agentmeridian.xyz/api"`
- **Description:** Base URL for Agent Meridian API endpoints.

### hiveMindUrl
- **Type:** String
- **Value:** `"https://api.agentmeridian.xyz"`
- **Description:** HiveMind collective intelligence server URL.

### hiveMindApiKey
- **Type:** String
- **Value:** `"YOUR_HIVEMIND_API_KEY"`
- **Description:** Authentication key for HiveMind network access.

### hiveMindPullMode
- **Type:** String
- **Value:** `"auto"`
- **Description:** HiveMind data sync mode. Options: "auto" (automatic sync), "manual" (explicit pull), "disabled".

### lpAgentRelayEnabled
- **Type:** Boolean
- **Value:** `false`
- **Description:** Enable LP agent data relay to Agent Meridian API (legacy setting).

### lpAgentDataRelayEnabled
> Retired on 2026-11-19. Historical field; use the separate active `lpAgentRelayEnabled` setting where applicable.
- **Type:** Boolean
- **Value:** `true`
- **Description:** Enable LP agent data relay (position data, performance metrics).

### lpAgentExecutionRelayEnabled
> Retired on 2026-11-19. Historical field; no runtime effect.
- **Type:** Boolean
- **Value:** `true`
- **Description:** Enable LP agent execution relay (deploy/close actions logged to API).

### telegramChatId
- **Type:** String
- **Value:** `"YOUR_TELEGRAM_CHAT_ID"`
- **Description:** Telegram chat ID for notifications (position opens, closes, alerts).

---

## Chart Indicators

Technical indicator filters for entry/exit signals.

### chartIndicators.enabled
- **Type:** Boolean
- **Installed value:** `true`
- **Description:** Enable chart indicator filters. When `true`, requires technical signal confirmation before deploying.

### chartIndicators.entryPreset
- **Type:** String
- **Value:** `"supertrend_break"`
- **Description:** Entry signal preset. Options: "supertrend_break", "rsi_oversold", "bb_lower", etc.

### chartIndicators.exitPreset
- **Type:** String
- **Value:** `"supertrend_break"`
- **Description:** Exit signal preset for indicator-based position closure.

### chartIndicators.rsiLength
- **Type:** Number
- **Value:** `2`
- **Description:** RSI indicator period length. Lower = more sensitive to recent price changes.

### chartIndicators.intervals
- **Type:** Array of strings
- **Value:** `["5_MINUTE"]`
- **Description:** Timeframes for indicator calculations. Options: "1_MINUTE", "5_MINUTE", "15_MINUTE", "1_HOUR", "4_HOUR", "1_DAY".

### chartIndicators.candles
- **Type:** Number
- **Value:** `298`
- **Description:** Number of historical candles to fetch for indicator calculations.

### chartIndicators.rsiOversold
- **Type:** Number
- **Value:** `30`
- **Description:** RSI oversold threshold (buy signal when RSI < this value).

### chartIndicators.rsiOverbought
- **Type:** Number
- **Value:** `80`
- **Description:** RSI overbought threshold (sell signal when RSI > this value).

### chartIndicators.requireAllIntervals
- **Type:** Boolean
- **Value:** `false`
- **Description:** Require indicator signal confirmation across all specified intervals. `false` = any interval confirms signal.

---

## Advanced Features

### _lastAgentTune
- **Type:** ISO timestamp string
- **Value:** `"2026-06-18T10:37:23.389Z"`
- **Description:** Internal timestamp of last automated agent parameter tuning.

### _lastEvolved
- **Type:** ISO timestamp string
- **Value:** `"2026-06-07T15:19:29.664Z"`
- **Description:** Internal timestamp of last Darwin threshold evolution.

### _positionsAtEvolution
- **Type:** Number
- **Value:** `50`
- **Description:** Internal counter - number of closed positions when Darwin last evolved thresholds.

---

## Configuration Reload

The bot supports scoped runtime reloads and approved `update_config` mutations,
but not every field is reloadable. The stop-loss aliases are validated as one
atomic pair; an invalid pair does not partially apply. Safety-critical fields,
including `dailyRealizedProfitCapUsd`, cannot be changed through runtime config
tools. Changes to RPC, wallet, LLM endpoints, or other startup-only settings
require a controlled restart.

For implementation details, see `config.js:reloadScreeningThresholds()`,
`config.js:reloadManagementConfig()`, and the `update_config` guard in
`tools/executor.js`.
