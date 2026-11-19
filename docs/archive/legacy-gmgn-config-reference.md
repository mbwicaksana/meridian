# Archived GMGN configuration reference — legacy v2.3.6

> HISTORICAL ONLY. Use root gmgn-config.json, config.js and the
> [current configuration guide](../configuration.md). Example values below are historical.

Comprehensive documentation of GMGN (GotMoneyGotNext) API configuration in `gmgn-config.json`.

GMGN provides smart money tracking, KOL (Key Opinion Leader) activity monitoring, and advanced on-chain analytics for Solana tokens.

---

## Table of Contents

1. [API Connection](#api-connection)
2. [Screening Parameters](#screening-parameters)
3. [Token Filters](#token-filters)
4. [Holder Analytics](#holder-analytics)
5. [KOL Tracking](#kol-tracking)
6. [Volume & Price Analysis](#volume--price-analysis)
7. [Technical Indicators](#technical-indicators)
8. [Upstream Safety Contract](#upstream-safety-contract)

---

## API Connection

### GMGN_API_KEY (.env only)
- **Type:** String
- **Value:** `"YOUR_GMGN_API_KEY"`
- **Description:** GMGN API authentication key. Required for accessing premium features like holder analytics and KOL tracking.

### baseUrl
- **Type:** String
- **Value:** `"https://openapi.gmgn.ai"`
- **Description:** Base URL for GMGN API endpoints.

### requestDelayMs
- **Type:** Number (milliseconds)
- **Value:** `2500`
- **Description:** Delay between consecutive GMGN API requests for rate limiting. Prevents API throttling/blocking.

### maxRetries
- **Type:** Number
- **Value:** `2`
- **Description:** Maximum retries after the initial attempt. Total attempt budget is `1 + maxRetries`; only the transient classes documented below retry.

---

## Screening Parameters

### interval
- **Type:** String
- **Value:** `"5m"`
- **Description:** Timeframe for metrics aggregation. Options: "1m", "5m", "15m", "30m", "1h", "4h", "24h".

### orderBy
- **Type:** String
- **Value:** `"default"`
- **Description:** Sort order for token results. Options: "default" (GMGN's smart ranking), "volume", "mcap", "holders", "price_change".

### direction
- **Type:** String
- **Value:** `"desc"`
- **Description:** Sort direction. "desc" = descending (highest first), "asc" = ascending (lowest first).

### limit
- **Type:** Number
- **Value:** `200`
- **Description:** Maximum tokens to fetch per API request. Higher limit = more data but slower response.

### enrichLimit
- **Type:** Number
- **Value:** `20`
- **Description:** Maximum tokens to enrich with detailed analytics (holder data, KOL tracking, risk scores). Limits API usage on expensive endpoints.

---

## Token Filters

### filters
- **Type:** Array of strings
- **Value:** `["renounced", "frozen", "not_wash_trading"]`
- **Description:** Token safety filters applied by GMGN.
  - `"renounced"` = mint authority renounced (immutable supply)
  - `"frozen"` = freeze authority renounced (can't freeze wallets)
  - `"not_wash_trading"` = excludes wash-trading detection flags

### platforms
- **Type:** Array of strings
- **Value:** `["Pump.fun", "meteora_virtual_curve", "pool_meteora"]`
- **Description:** Allowed launchpad/DEX platforms.
  - `"Pump.fun"` = pump.fun launchpad
  - `"meteora_virtual_curve"` = Meteora virtual curve pools
  - `"pool_meteora"` = standard Meteora DLMM pools

### minMcap
- **Type:** Number (USD)
- **Value:** `200000`
- **Description:** Minimum market cap threshold. Filters out micro-cap tokens.

### maxMcap
- **Type:** Number (USD)
- **Value:** `7500000`
- **Description:** Maximum market cap threshold. Focuses on early-mid stage opportunities.

### minVolume
- **Type:** Number (USD)
- **Value:** `1000`
- **Description:** Minimum token volume in the configured GMGN ranking interval.
  With installed `interval="5m"`, this is a 5-minute threshold, not 24-hour volume.

### minHolders
- **Type:** Number
- **Value:** `300`
- **Description:** Minimum unique holder count. Filters low-distribution tokens.

### minTokenAgeHours
- **Type:** Number (hours)
- **Value:** `6`
- **Description:** Minimum token age since deployment. Avoids brand-new launches prone to instant rugs.

### maxTokenAgeHours
- **Type:** Number (hours)
- **Value:** `720` (30 days)
- **Description:** Maximum token age. Focuses on fresh opportunities rather than established tokens.

### athFilterPct
- **Type:** Number (%) or null
- **Installed value:** `-10`
- **Description:** All-Time High filter - only include tokens trading at least this % below ATH. Example: `-20` = must be ≥20% below ATH. `null` disables filter.

---

## Holder Analytics

### holdersLimit
- **Type:** Number
- **Value:** `100`
- **Description:** Maximum holder records to fetch per token for detailed analysis. Higher = more comprehensive but slower.

### maxTop10HolderRate
- **Type:** Number (ratio)
- **Value:** `0.6` (60%)
- **Description:** Maximum top 10 holder concentration. Rejects tokens with excessive centralization.

### maxBundlerRate
- **Type:** Number (ratio)
- **Value:** `0.4` (40%)
- **Description:** Maximum bundler wallet concentration. Detects coordinated insider wallets from same deployer.

### maxRatTraderRate
- **Type:** Number (ratio)
- **Value:** `0.2` (20%)
- **Description:** Maximum rat trader (known dumpers) concentration. Filters tokens held by wallets with dump history.

### maxFreshWalletRate
- **Type:** Number (ratio)
- **Value:** `0.30` (30%)
- **Description:** Maximum fresh wallet (newly created) concentration. Detects sybil attacks and fake holder counts.

### maxDevTeamHoldRate
- **Type:** Number (ratio)
- **Value:** `0.05` (5%)
- **Description:** Maximum dev/team wallet holdings. Prevents deploying into tokens with excessive insider control.

### maxBotDegenRate
- **Type:** Number (ratio)
- **Installed value:** `0.7` (70%)
- **Description:** Maximum bot degen (automated trading bots) concentration. High bot activity can indicate artificial interest.

### maxSniperCount
- **Type:** Number
- **Value:** `20`
- **Description:** Sniper-count threshold evaluated according to
  `sniperCountMode`. With production shadow mode, a count above 20 is recorded as
  would-reject evidence but does not block the token.

### sniperCountMode
- **Type:** String
- **Installed value:** `"shadow"`
- **Values:** `"off"`, `"shadow"`, or `"live"`
- **Description:** `off` disables evaluation, `shadow` records/logs whether the
  threshold would reject without blocking, and `live` enforces
  `maxSniperCount` as a hard filter.

### lowFeeLowVolumeShadowEnabled
- **Type:** Boolean
- **Installed value:** `true`
- **Description:** Records a shadow-only composite signal for weak pool economics.
  This setting never rejects a candidate.

### lowFeeLowVolumeFeeThreshold
- **Type:** Number (percentage points)
- **Installed value:** `0.45`
- **Description:** Fee/active-TVL side of the shadow composite. The fee condition
  is true only when the observed value is strictly below `0.45%`.

### lowFeeLowVolumeVolumeThresholdUsd
- **Type:** Number (USD)
- **Installed value:** `500`
- **Description:** Pool-window volume side of the shadow composite. A candidate
  is recorded as `would_reject` only when both fee/active-TVL is below `0.45%`
  and pool-window volume is below `$500`. Missing values remain unavailable and
  never become would-reject evidence.

### maxSniperHoldRate
- **Type:** Number (ratio)
- **Value:** `0.3` (30%)
- **Description:** Maximum supply held by sniper wallets. High sniper holdings = likely coordinated dump incoming.

### maxRugRatio
- **Type:** Number (ratio)
- **Value:** `0.3` (30%)
- **Description:** Maximum rug risk ratio from GMGN's rugpull detection model. Higher = more suspicious on-chain patterns.

---

## KOL Tracking

GMGN tracks influential wallets (KOLs = Key Opinion Leaders) and their trading activity.

### minSmartDegenCount
- **Type:** Number
- **Value:** `1`
- **Description:** Minimum smart degen (profitable trader) wallets holding the token. Ensures at least some smart money interest.

### requireKol
- **Type:** Boolean
- **Value:** `false`
- **Description:** Require KOL (Key Opinion Leader) involvement before deployment. When `true`, only deploys to tokens with tracked KOL holders.

### minKolCount
- **Type:** Number
- **Value:** `0`
- **Description:** Minimum KOL holder count. Works with `requireKol`. Value `0` with `requireKol: false` = no KOL requirement.

### preferredKolNames
- **Type:** Array of strings
- **Value:** `["OGAntD", "Lopier", "Cooker.h"]`
- **Description:** List of trusted KOL wallet names. Tokens held by these wallets get priority/boost in screening.

### preferredKolMinHoldPct
- **Type:** Number (%)
- **Value:** `1`
- **Description:** Minimum holding percentage required from preferred KOLs to count as significant. Filters dust holdings.

### dumpKolNames
- **Type:** Array of strings
- **Value:** `["MarcellxMarcell", "Yenni", "Decu"]`
- **Description:** List of known dumper KOL names. Tokens held by these wallets get penalized or blocked.

### dumpKolMinHoldPct
- **Type:** Number (%)
- **Value:** `0.5`
- **Description:** Minimum holding percentage from dump KOLs to trigger warning/block. Ignores insignificant positions.

---

## Volume & Price Analysis

### minTotalFeeSol
- **Type:** Number (SOL)
- **Value:** `8`
- **Description:** Minimum total on-chain fees paid by token (priority fees + Jito tips). Real tokens generate substantial network activity; bundled scams pay minimal fees.

### klineResolution
- **Type:** String
- **Value:** `"5m"`
- **Description:** Candlestick resolution for price/volume analysis. Options: "1m", "5m", "15m", "1h", "4h", "1d".

### klineLookbackMinutes
- **Type:** Number (minutes)
- **Value:** `60`
- **Description:** Historical window for kline (candlestick) data fetching. Used for volume distribution analysis.

### rejectSingleVolumeSpike
> Retired on 2026-11-19 together with `maxSingleCandleVolumeShare`; these historical fields were not enforced by runtime.
- **Type:** Boolean
- **Value:** `true`
- **Description:** Reject tokens where majority of volume comes from single candle (pump & dump pattern).

### maxSingleCandleVolumeShare
- **Type:** Number (ratio)
- **Value:** `0.7` (70%)
- **Description:** Maximum volume share allowed in single candle. Detects artificial pump events.

---

## Technical Indicators

GMGN provides pre-calculated technical indicators (Supertrend, RSI, Bollinger Bands) based on their price data.

### indicatorFilter
- **Type:** Boolean
- **Installed value:** `true`
- **Description:** Enable technical indicator filtering. When `true`, requires indicator signal confirmation before deployment.

### indicatorInterval
- **Type:** String
- **Value:** `"15_MINUTE"`
- **Description:** Timeframe for indicator calculations. Options: "1_MINUTE", "5_MINUTE", "15_MINUTE", "1_HOUR", "4_HOUR", "1_DAY".

### indicatorRules
- **Type:** Object
- **Description:** Technical indicator filter rules.

#### indicatorRules.requireBullishSupertrend
- **Type:** Boolean
- **Value:** `true`
- **Description:** Require Supertrend indicator to be bullish (price above Supertrend line). Filters downtrending tokens.

#### indicatorRules.rejectAlreadyAtBottom
- **Type:** Boolean
- **Value:** `true`
- **Description:** Reject tokens already at price bottom (RSI oversold + below lower Bollinger Band). Avoids catching falling knives.

#### indicatorRules.requireAboveSupertrend
- **Type:** Boolean
- **Value:** `false`
- **Description:** Strict requirement for price to be above Supertrend line at entry. More conservative than `requireBullishSupertrend`.

#### indicatorRules.minRsi
- **Type:** Number or null
- **Value:** `null`
- **Description:** Minimum RSI value required for entry. Example: `30` = only enter when RSI ≥ 30 (not extremely oversold). `null` = no minimum.

#### indicatorRules.maxRsi
- **Type:** Number or null
- **Value:** `null`
- **Description:** Maximum RSI value allowed for entry. Example: `70` = only enter when RSI ≤ 70 (not overbought). `null` = no maximum.

#### indicatorRules.requireBbPosition
- **Type:** String or null
- **Value:** `null`
- **Description:** Required Bollinger Band position. Options: "lower" (near lower band = oversold), "middle", "upper" (near upper band = overbought), `null` (any position).

---

## Upstream Safety Contract

The v2.1.15 runtime retains v2.1.3 upstream hardening and adds fresh timestamp,
rate-limit coordination, and serial Stage 3 behavior:

- Every attempt has a fixed 30-second timeout.
- A successful HTTP response is accepted only when its body parses as a non-null JSON object or array. Empty, HTML, plain-text, and malformed `2xx` bodies are failures and are never cached as successful data.
- Retryable failures are HTTP `408`, `425`, `429`, `500`, `502`, `503`, and `504`; invalid/non-JSON `2xx`; network failures; timeouts; and `401` responses explicitly identified as `timestamp expired`.
- Ordinary non-transient `4xx` responses do not retry.
- Every attempt constructs a new URL and fresh Unix-seconds timestamp after request pacing. Retries never reuse an aged timestamp.
- HTTP `429` honors a valid `Retry-After` header. Ordinary transient failures use bounded exponential delays of 3, 6, 12, 24, then at most 30 seconds. A recognized temporary ban is surfaced immediately to the shared discovery layer, which activates a 60-second discovery backoff and may serve eligible stale cache data.
- The request budget remains bounded to `1 + maxRetries`; changing `requestDelayMs` or `maxRetries` does not remove the 30-second per-attempt timeout.
- Upstream body text is not forwarded verbatim. Endpoint-aware errors are normalized to one line; unsafe HTML, credential-bearing URLs, configured API keys, and control characters are omitted. Filtered names are bounded to 80 characters and reasons to 240 characters before logs or LLM prompts receive them.
- Stage 3 is intentionally serial: tokens are processed one at a time, and each
  holders request completes before the corresponding traders request.
- Ordinary non-rate-limit Stage 2, 3, and 5 failures are isolated per token. A
  recognized Stage 2/3 rate-limit condition aborts the fresh discovery pass so
  shared backoff can stop further pressure. Stage 1 exhaustion rejects the pass.

---

## Usage Notes

### GMGN vs Meteora Source

When `user-config.json` has `"screeningSource": "gmgn"`, the bot uses GMGN API as primary screening source instead of Meteora's trending pools API. GMGN provides:
- Smart money tracking (KOL wallets, profitable traders)
- Advanced holder analytics (bundlers, bots, snipers)
- Pre-calculated technical indicators
- Comprehensive rugpull risk scoring

### API Key Requirement

When `screeningSource` is `"gmgn"`, the GMGN client requires `GMGN_API_KEY` in
the environment, loaded from `.env`. JSON credentials are ignored. A missing key fails the
GMGN request explicitly; the client does not silently downgrade to unauthenticated
public GMGN endpoints. The separate token-fee gate may fall back from a missing
GMGN fee value to Jupiter, but that does not replace GMGN discovery authentication.

### Rate Limiting

GMGN enforces rate limits. The `requestDelayMs` setting prevents hitting limits:
- `2500ms` = ~24 requests/minute
- Adjust based on your API tier
- Retryable failures retry up to `maxRetries` after the initial attempt
- See [Upstream Safety Contract](#upstream-safety-contract) for exact retry classes, timeout, and backoff behavior

### Fee Source Integration

When GMGN is screening source, the bot uses GMGN's `total_fee` field (from token metadata) to satisfy `minTokenFeesSol` filter instead of Jupiter API. More accurate since GMGN indexes all on-chain activity.

### Filter Precedence

GMGN filters are applied in stages:
1. Basic filters (mcap, volume, holders, age) → pre-filter large dataset
2. Platform/launchpad filters → ensure compatible pools
3. Holder analytics (bundlers, bots, snipers) → risk screening
4. KOL tracking (preferred/dump lists) → signal boost/penalty
5. Technical indicators (optional) → entry timing
6. LLM final review → qualitative assessment

---

## Example Workflow

1. **GMGN API fetches** 200 tokens matching basic filters (mcap, volume, age)
2. **Platform filter** reduces to ~100 tokens from allowed launchpads
3. **Holder analytics** enriches top 20 tokens with detailed data
4. **KOL filter** boosts tokens held by preferred KOLs, penalizes dump KOLs
5. **Volume spike check** rejects pump & dump patterns
6. **Indicator filter** (if enabled) confirms bullish Supertrend
7. **LLM screening agent** reviews final ~5-10 candidates
8. **Deployment** to top 1-2 opportunities per cycle

This multi-stage funnel ensures only high-quality, low-risk opportunities reach deployment stage.

---

## Configuration Reload

`gmgn-config.json` is read when `config.js` initializes. Editing that file alone
does not cause `reloadScreeningThresholds()` to reread it. Apply supported live
changes through approved `update_config` keys (prefixed `gmgn`, such as
`gmgnRequestDelayMs`) or use a controlled restart after changing the file. Keep
`apiKey` out of logs and documentation examples.

For implementation details, see `tools/gmgn.js`, `config.js`, and the
`update_config` map and safety guard in `tools/executor.js`.
