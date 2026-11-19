# Meridian — CLAUDE.md

Autonomous DLMM liquidity provider agent for Meteora pools on Solana.

---

## Architecture Overview

```
index.js            Main entry: REPL + cron orchestration + Telegram bot polling
agent.js            ReAct loop (OpenRouter/OpenAI-compatible): LLM → tool call → repeat
config.js           Runtime config from user-config.json + .env; exposes config object
prompt.js           Builds system prompt per agent role (SCREENER / MANAGER / GENERAL)
state.js            Position registry (state.json): tracks bin ranges, OOR timestamps, notes
lessons.js          Learning engine: records closed-position perf, derives lessons, evolves thresholds
pool-memory.js      Per-pool deploy history + snapshots (pool-memory.json)
briefing.js         Daily Telegram briefing (HTML)
telegram.js         Telegram bot: polling, notifications (deploy/close/swap/OOR)
hivemind.js         Agent Meridian HiveMind sync
smart-wallets.js    KOL/alpha wallet tracker (smart-wallets.json)
token-blacklist.js  Permanent token blacklist (token-blacklist.json)
logger.js           Daily-rotating log files + action audit trail

tools/
  definitions.js    Tool schemas in OpenAI format (what LLM sees)
  executor.js       Tool dispatch: name → fn, safety checks, pre/post hooks
  dlmm.js           Meteora DLMM SDK wrapper (deploy, close, claim, positions, PnL)
  screening.js      Pool discovery from Meteora API
  wallet.js         SOL/token balances (Helius) + Jupiter swap
  token.js          Token info/holders/narrative (Jupiter API)
  study.js          Top LPer study via LPAgent API
```

---

## Agent Roles & Tool Access

Three agent roles filter which tools the LLM can call:

| Role | Purpose | Key Tools |
|------|---------|-----------|
| `SCREENER` | Find and deploy new positions | deploy_position, get_top_candidates, get_token_holders, check_smart_wallets_on_pool |
| `MANAGER` | Manage open positions | close_position, claim_fees, swap_token, get_position_pnl, set_position_note |
| `GENERAL` | Chat / manual commands | All tools |

Sets defined in `agent.js:6-7`. If you add a tool, also add it to the relevant set(s).

---

## Adding a New Tool

1. **`tools/definitions.js`** — Add OpenAI-format schema object to the `tools` array
2. **`tools/executor.js`** — Add `tool_name: functionImpl` to `toolMap`
3. **`agent.js`** — Add tool name to `MANAGER_TOOLS` and/or `SCREENER_TOOLS` if role-restricted
4. If the tool writes on-chain state, add it to `WRITE_TOOLS` in executor.js for safety checks

---

## Config System

`config.js` loads `user-config.json` at startup. Runtime mutations go through `update_config` tool (executor.js) which:
- Updates the live `config` object immediately
- Persists to `user-config.json`
- Restarts cron jobs if intervals changed

**Valid config keys and their sections:**

| Key | Section | Default |
|-----|---------|---------|
| minFeeActiveTvlRatio | screening | 0.10 |
| minTvl / maxTvl | screening | 10k / 150k |
| minVolume | screening | 500 |
| minOrganic | screening | 60 |
| minHolders | screening | 500 |
| minMcap / maxMcap | screening | 150k / 10M |
| minBinStep / maxBinStep | screening | 80 / 125 |
| timeframe | screening | "5m" |
| category | screening | "trending" |
| minTokenFeesSol | screening | 30 |
| maxBundlePct | screening | 30 |
| maxTop10Pct | screening | 60 |
| blockedLaunchpads | screening | [] |
| deployAmountSol | management | 0.5 |
| maxDeployAmount | risk | 50 |
| maxPositions | risk | 4 |
| gasReserve | management | 0.2 |
| positionSizePct | management | 0.35 |
| minSolToOpen | management | 0.55 |
| outOfRangeWaitMinutes | management | 30 |
| stagnationExitEnabled / stagnationPeakPct / stagnationMinAgeMinutes / stagnationMaxAgeMinutes | management (LLM-blocked) | false / 1.5 / 120 / null |
| stopLossSuppressPriceFailure | management (LLM-blocked) | true |
| managementIntervalMin | schedule | 10 |
| screeningIntervalMin | schedule | 30 |
| opportunityEnabled | opportunity | false |
| pnlSanityMaxDiffPct | management | 5 |
| dailyRealizedProfitCapUsd | immutable entry policy | exact numeric 1000 |
| managementModel / screeningModel / generalModel | llm | MiMo-V2.5 fallback |

**Default deploy sizing:** `resolveDeploySizing()` subtracts `gasReserve` from
authoritative free wallet SOL and, with `activePositionTierSizingEnabled=false`,
divides by the exact remaining slots. `maxPositions` may be `2` (divisors
`2`, `1`), `3` (divisors `3`, `2`, `1`), or `4` (divisors `4`, `3`, `2`, `1`).
This legacy mode does not apply the age-aware first/repeat amount multiplier. If
the toggle is `true`, `maxPositions` must be `8`, divisors are `4` for `0-3`
active positions and `1` for `4-7`, and age-aware sizing remains active. Both
modes cap at `maxDeployAmount`, floor to cents, require wallet identity, finite
SOL, and a complete active-wallet scan. Other toggle/limit pairs fail closed.

---

## Position Lifecycle

1. **Deploy**: `deploy_position` → executor safety checks → `trackPosition()` in state.js → Telegram notify
2. **Monitor**: management cron → `getMyPositions()` → `getPositionPnl()` → OOR detection → pool-memory snapshots
3. **Close**: `close_position` → `recordPerformance()` in lessons.js → auto-swap base token to SOL → Telegram notify
4. **Learn**: `evolveThresholds()` runs on performance data → updates config.screening → persists to user-config.json

---

## Screener Safety Checks (executor.js)

Before `deploy_position` executes:
- daily-cap authorization must allow entry
- fresh wallet identity and finite SOL balance must be valid
- the active-wallet scan must be complete and expose definitive identities
- `bin_step` must be within `[minBinStep, maxBinStep]`
- Position count must be below `maxPositions` (force-fresh scan, no cache)
- No duplicate pool allowed (same pool_address)
- No duplicate base token allowed (same base_mint in another pool)
- standard autonomous deploys are single-side SOL; token-X input is rejected
- SOL balance must cover the authorized amount plus `gasReserve`
- `blockedLaunchpads` enforced in `getTopCandidates()` before LLM sees candidates

---

## bins_below Calculation (SCREENER)

The protected executor maps fresh volatility to target downside coverage, then
converts coverage through the pool's fresh bin step:

```
normalized = clamp((volatility - 1.5) / (10 - 1.5), 0, 1)
target_downside = 30% + normalized * 20%
bins_below = clamp(ceil(-ln(1 - target_downside) / ln(1 + bin_step / 10000)), 35, 69)
```

- The target is 30% at minimum accepted volatility and 50% at maximum.
- The 69-bin ceiling is best effort when small bin steps need a wider range.
- Explicit operator bins or percentage ranges are preserved.

---

## Telegram Commands

Handled directly in `index.js` (bypass LLM):

| Command | Action |
|---------|--------|
| `/positions` | List open positions with progress bar |
| `/close <n>` | Close position by list index |
| `/set <n> <note>` | Set note on position by list index |

Progress bar format: `[████████░░░░░░░░░░░░] 40%` (no bin numbers, no arrows)

---

## Race Condition: Double Deploy

`_screeningLastTriggered` in index.js prevents concurrent screener invocations. Management cycle sets this before triggering screener. Also, `deploy_position` safety check uses `force: true` on `getMyPositions()` for a fresh count.

---

## Bundler Detection (token.js)

Two signals used in `getTokenHolders()`:
- `common_funder` — multiple wallets funded by same source
- `funded_same_window` — multiple wallets funded in same time window

**Thresholds in config**: `maxBundlePct` (default 30%), `maxTop10Pct` (default 60%)
Jupiter audit API: `botHoldersPercentage` (5–25% is normal for legitimate tokens)

---

## Base Fee Calculation (dlmm.js)

Read from pool object at deploy time:
```js
const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
const actualBaseFee = baseFactor > 0
  ? parseFloat((baseFactor * actualBinStep / 1e6).toFixed(4))
  : null;
```

---

## Model Configuration

- Default model: per-role config, then `process.env.LLM_MODEL`, then `MiMo-V2.5`
- Fallback on 502/503/529: `stepfun/step-3.5-flash:free` (2nd attempt), then retry
- Per-role models: `managementModel`, `screeningModel`, `generalModel` in user-config.json
- LM Studio: set `LLM_BASE_URL=http://localhost:1234/v1` and `LLM_API_KEY=lm-studio`
- `maxOutputTokens` minimum: 2048 (free models may have lower limits causing empty responses)

---

## Lessons System

`lessons.js` records closed position performance and auto-derives lessons. Key points:
- `getLessonsForPrompt({ agentType })` — injects relevant lessons into system prompt
- `evolveThresholds()` — bidirectional bucket-based threshold adjustment (window=50 recent trades, min 3 samples per bucket). Evolves `maxVolatility` and `minOrganic`; `minFeeActiveTvlRatio` is manually locked.
- Performance recorded via `recordPerformance()` called from executor.js after `close_position`

---

## HiveMind

Agent Meridian HiveMind sync is handled by `hivemind.js`. It uses built-in Agent Meridian defaults unless overridden by config or env.

---

## Environment Variables

The shipped contract is `.env.example`; advanced code-supported overrides may
exist outside that template.

| Var | Required | Purpose |
|-----|----------|---------|
| `WALLET_PRIVATE_KEY` | Yes | Base58 or JSON array private key |
| `RPC_URL` | Yes | Solana RPC endpoint |
| `RPC_URL_FALLBACK` | No | Fallback Solana RPC endpoint |
| `OPENROUTER_API_KEY` | Provider-dependent | OpenRouter LLM key |
| `LPAGENT_API_KEY` | No | LPAgent API key |
| `TELEGRAM_BOT_TOKEN` | No | Telegram notifications |
| `TELEGRAM_CHAT_ID` | No | Telegram chat target |
| `TELEGRAM_ALLOWED_USER_IDS` | No | Authorized Telegram control users |
| `LLM_BASE_URL` | No | Override for local LLM (e.g. LM Studio) |
| `LLM_API_KEY` | Provider-dependent | Primary OpenAI-compatible key |
| `LLM_MODEL` | No | Override default model |
| `LLM_FALLBACK_MODEL` / `LLM_TOOL_FALLBACK_MODEL` | No | Secondary and tool-capable fallback models |
| `LLM_FALLBACK_BASE_URL` / `LLM_FALLBACK_API_KEY` | No | Secondary provider endpoint/key |
| `DRY_RUN` | No | Skip all on-chain transactions |
| `ALLOW_SELF_UPDATE` | No | Enable dangerous self-update actions |
| `LOG_LEVEL` | No | Logger level |
| `JUPITER_REFERRAL_ACCOUNT` / `JUPITER_REFERRAL_FEE_BPS` | No | Optional referral configuration |

---

## Known Issues / Tech Debt

- `get_wallet_positions` tool (dlmm.js) is in definitions.js but not in MANAGER_TOOLS or SCREENER_TOOLS — only available in GENERAL role.

---

## User Preferences (for AI assistants)

- When presenting multiple options/recommendations: write the recommendation AFTER elaborating all options, not before. Never label an option "recommended" inline — state your pick at the end with reasoning.
