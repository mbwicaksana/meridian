# Archived README — legacy v2.3.6

> HISTORICAL ONLY. Superseded for setup by [documentation index](../README.md).
> Versions, credentials, sizing, blackout, profit-cap and LLM instructions below
> are historical and must not be applied to the current deterministic runtime.

**Autonomous Meteora DLMM liquidity management agent for Solana.**

Meridian screens pools, opens guarded LP positions, monitors live position PnL
and range state, and deterministically claims or closes positions when configured
rules fire. LLMs assist screening and operator chat, but transaction authority is
bounded by JavaScript safety checks and fresh on-chain preflight data.

- [Historical technical documentation](./legacy-codebase-reference.md)
- [Historical human operator runbook](./legacy-operator-runbook.md)
- [Historical configuration details](./legacy-user-config-reference.md)
- [Historical GMGN configuration details](./legacy-gmgn-config-reference.md)
- [Changelog](../CHANGELOG.md)

---

## Current behavior

- **Tiered trailing take profit** activates at a confirmed `+1%` peak, uses a
  `0.5 pp` drop through peaks below `5%`, `2.0 pp` from `5%` to `<10%`, and
  `2.5 pp` at `>=10%`. Persisted floors only
  ratchet upward. Once trailing is armed, a reliable signed PnL observation may
  confirm a floor breach even after PnL crosses below zero.

- **Pool screening** uses either Meteora discovery or the configured GMGN funnel,
  then applies liquidity, fee, token-risk, holder, launchpad, volatility, and
  strategy checks.
- **Position management** combines a fast RPC-native PnL poller with scheduled
  management. Stop loss, take profit, trailing take profit, range, yield, claim,
  close, and swap paths are guarded independently of LLM output.
- **Exit valuation integrity** keeps peak confirmation and direct TP positive-only,
  while an already-armed trailing floor accepts signed PnL. All paths still
  require complete valuation, cross-source sanity, and coherent evidence.
  Evidence must be structurally complete, no more than 15 seconds old, and
  supported by finite positive RPC-derived and Meteora-reported PnL whose
  absolute difference does not exceed `pnlSanityMaxDiffPct`. Missing, stale,
  suspicious, incomparable, or divergent evidence fails closed for positive
  exits; stop loss and unrelated management remain independent.
- **Daily entry circuit breaker** stops every new deployment after the current
  `Asia/Jakarta` day's cumulative realized net PnL first reaches `$1000.00`.
  Activation is sticky until the next Jakarta midnight, even if later closes
  reduce the day's net below `$1000.00`.
- **Screening blackout** blocks entry-oriented discovery, screener LLM work, and
  deployment from `01:00` through `03:59 Asia/Jakarta`; management, PnL polling,
  claims, swaps, and all automatic or manual close paths remain active.
- **Remaining-slots sizing** currently uses two positions. It subtracts the SOL
  reserve, then divides authoritative free wallet SOL by the exact remaining
  slots using divisors `2` and `1`; the third position is blocked. The
  canonical amount is capped by `maxDeployAmount` and does not use age-aware
  multipliers. Max four remains a supported alternative; active-tier sizing is a
  separate `true + maxPositions=8` mode.
- **Exposure integrity** carries base-mint identity through final authorization
  and reconciles a durable wallet-scoped exposure ledger before allowing another
  deployment.
  Ambiguous transaction finality retains exposure protection until definitive
  reconciliation.
- **First-exposure sizing shadow** records hypothetical `25%`, `50%`, and `75%`
  nominal sizes for each new exact base mint without changing the actual deploy.
  Authoritative closes linearly scale settled PnL for analysis; the report stays
  insufficient until 30 closes and locks the earliest 50 as its decision cohort.
- **Strict close accounting** stores durable pending markers before close
  submission. Missing, malformed, duplicate, unresolved, or non-cent accounting
  fails closed for new entries without disabling management of open positions.
- **Operator interfaces** include the daemon REPL, explicitly authorized
  Telegram control, and the JSON-output `cli.js` commands documented below.
- **Performance records and memory** retain close outcomes, attribution, pool
  history, and lessons for later agent context and audit. The current runtime does
  not expose supported CLI commands for manually adding lessons or evolving
  thresholds.

### Daily realized profit cap

The production safety policy is
`DAILY_REALIZED_PROFIT_CAP_USD_1000_ASIA_JAKARTA_V3`:

- `user-config.json` must contain the exact finite numeric value
  `"dailyRealizedProfitCapUsd": 1000`. A string such as `"1000"`, a missing key, or
  any other value blocks entry.
- The cap uses `lessons.json.performance[].pnl_usd`, keyed by `recorded_at`, over
  the Jakarta calendar-day half-open interval. It excludes open/trigger PnL,
  wallet balance changes, and separate fee addition because recorded `pnl_usd`
  already includes recorded LP fees.
- Every current-day `pnl_usd` must be exactly cent-valued. Policy arithmetic and
  the `>= 100000` comparison use safe integer cents, not floating-point totals.
- Every authorization freshly reads the canonical config and complete ledger.
  Screening checks before discovery or LLM work; executor and low-level deploy
  boundaries independently check again before transaction side effects.
- The safety-critical cap is not runtime mutable. `config set`, `update_config`,
  prompts, deploy arguments, roles, and manual requests cannot change or bypass
  it. Changing it requires a separately approved offline config rollout.
- Reaching the cap blocks only new `deploy_position` operations. PnL polling,
  claims, closes, stop loss, swaps, state synchronization, reconciliation, and
  notifications continue for existing positions.
- `--dry-run` suppresses on-chain writes; it does not bypass entry policy. A
  dry-run deployment is still rejected when the cap, config, or accounting
  blocks entry.

The cap is observed after a settled close is durably recorded. It may overshoot
`$1000.00`, and positions opened before activation can later close at a loss. It is
an entry circuit breaker, not an exact portfolio take-profit.

### Close accounting

Before an on-chain close can be submitted, Meridian writes one unresolved entry
to `lessons.json.performance_pending` containing `close_attempt_id`, `position`,
and `created_at`. Close retries for the same position reuse the active attempt
identity.

A matching valid performance record and marker removal are committed in one
serialized ledger mutation. A definitive non-submission can also resolve its
marker. Ambiguous submissions, suspicious or incomplete settlement, persistence
failure, `already_closed` without matching performance, and externally observed
closes remain pending until definitively reconciled. Pending markers never count
as zero PnL and are never deleted merely because they are old.

All ledger mutations use a bounded cross-process lock and durable same-directory
atomic writes. A complete authoritative on-chain scan may mark an absent tracked
position externally closed only after creating or preserving accounting evidence;
failed, stale, malformed, or incomplete scans are not proof of closure.

---

## Data sources

- **Meteora DLMM SDK and Solana RPC**: open positions, pool/bin state,
  transaction construction, submission, and RPC-native live position valuation.
- **Meteora APIs**: pool discovery when `screeningSource` is `meteora` and
  historical deposit/withdrawal inputs used by position accounting.
- **GMGN OpenAPI**: optional token ranking, security, holder, KOL/degen, fee, and
  price-action funnel before matching tokens to Meteora DLMM pools.
- **Jupiter APIs**: token metadata/audit and prices, plus post-close or explicit
  token swaps.
- **Helius/Solana RPC**: wallet SOL and token balances and on-chain account data.
- **Agent Meridian API**: optional enrichment, smart-wallet refresh, LP study,
  and HiveMind data where those features are configured.

---

## Requirements

- Node.js 18+
- Solana wallet private key
- Solana RPC endpoint; Helius is recommended
- OpenRouter key or another OpenAI-compatible LLM endpoint
- GMGN API key when GMGN screening/enrichment is enabled
- Telegram bot token, explicit chat ID, and controller IDs when Telegram is used

---

## Setup

### 1. Install

```bash
git clone https://github.com/yunus-0x/meridian
cd meridian
npm install
```

### 2. Configure

Run the setup wizard:

```bash
npm run setup
```

For manual environment setup:

```bash
cp .env.example .env
```

Use `npm run setup` to create the active JSON configuration files. The wizard's
internal defaults are stored in `defaults/`.

Core environment variables:

```env
WALLET_PRIVATE_KEY=
RPC_URL=
RPC_URL_FALLBACK=
LLM_BASE_URL=
LLM_API_KEY=
LLM_MODEL=cbcn/glm-5.2
LLM_FALLBACK_MODEL=deepseek-v4-flash
LLM_TOOL_FALLBACK_MODEL=gpt-5.4
LLM_FALLBACK_BASE_URL=https://api.inferhub.dev/v1
LLM_FALLBACK_API_KEY=
LPAGENT_API_KEY=
OPENROUTER_API_KEY=
DRY_RUN=false
```

The complete shipped contract, including Telegram authorization, self-update,
logging, and Jupiter referral keys, is in `.env.example`. Use either the advanced
`GMGN_API_KEY` override or the protected `apiKey` field in `gmgn-config.json`; do
not commit either. Wallet keys, RPC credentials, LLM/API
keys, GMGN credentials, Telegram tokens, and encrypted-environment keys are
secrets. Keep them out of documentation, logs, chat, and version control.

Optional encrypted `.env` flow:

```bash
cp .env .env.raw
printf "replace-with-a-long-local-key\n" > .envrypt
npm run env:encrypt
```

`.env`, `.env.raw`, `.envrypt`, `user-config.json`, and `gmgn-config.json` are
local operator files. Verify their permissions and git-ignore status.

### 3. Set the production safety policy

Live entry authorization retains the v2.1.4 daily-cap contract and requires this
exact value in
`user-config.json`:

```json
{
  "dailyRealizedProfitCapUsd": 1000
}
```

Do not use `node cli.js config set` for this key; runtime mutation is rejected.
Legacy ledgers also require an approved quiesced migration that initializes
`performance_pending` before live use.

### 4. Run

```bash
npm run dev    # DRY_RUN=true; policy checks still apply
npm start      # uses configured live/dry-run mode
```

> **Warning:** Run exactly one supervisor/runtime for a wallet and data directory; overlapping `npm`, tmux, systemd, cron, or container supervisors can duplicate cycles even though ledger writes are serialized.

> **Installed deployment note (verified 2026-08-06):** the Meridian agent is
> owned by the user-level `meridian.service`. Dashboard lifecycle controls target
> that same unit. Do not run a parallel tmux, npm, cron, or container-owned process.

---

## Runtime interfaces

### Daemon and REPL

`npm start` starts cron-based screening and management, the fast PnL poller,
optional opportunity and smart-wallet refresh schedules, Telegram polling, and
an interactive REPL when a TTY is attached.

Current direct REPL controls include `/status`, `/briefing`, `/candidates`,
`/refreshwallets`, `/refreshwalletsstatus`, `/thresholds`, `/learn`,
and `/stop`; other text is routed as general agent chat. The REPL learning
commands are not equivalent to unsupported `cli.js lessons` or `cli.js evolve`
subcommands.

### Telegram

Telegram does not auto-register the first chat. Configure the target explicitly:

```env
TELEGRAM_BOT_TOKEN=<bot token>
TELEGRAM_CHAT_ID=<exact target chat id>
TELEGRAM_ALLOWED_USER_IDS=<comma-separated controller user ids>
```

- Without `TELEGRAM_CHAT_ID`, inbound Telegram control is ignored.
- In a group or supergroup, an empty `TELEGRAM_ALLOWED_USER_IDS` disables inbound
  control. Explicit allowed user IDs are also the safest configuration for
  private chats.
- Notifications go only to the configured target; command/control authorization
  is checked separately.
- The direct router supports `/help`, `/status`, `/wallet`, `/config`,
  `/positions`, `/pool <n>`, `/close <n>`, `/closeall`, `/set <n> <note>`,
  `/settings`, `/setcfg`, `/screen`, `/candidates`, `/deploy <n>`, `/briefing`,
  smart-wallet refresh/status, pause/resume, and HiveMind commands.
- Free-form authorized messages use the general agent interface and remain
  subject to executor, close-preflight, and daily-entry guards.

### CLI

Install the local executable with `npm install -g .`, or invoke it as
`node cli.js`. These are the commands currently implemented by `cli.js` in
v2.1.15:

```bash
node cli.js balance
node cli.js positions
node cli.js pnl <position_address>
node cli.js candidates [--limit 5]

node cli.js deploy --pool <addr> --amount <sol> [--bins-below 69] [--bins-above 0] [--strategy bid_ask|spot] [--dry-run]
node cli.js claim --position <addr>
node cli.js close --position <addr> [--skip-swap] [--dry-run]
node cli.js swap --from <mint> --to <mint> --amount <n> [--dry-run]

node cli.js screen [--dry-run] [--silent]
node cli.js manage [--dry-run] [--silent]
node cli.js start [--dry-run]

node cli.js refresh-smart-wallets [--max-pools 12]
node cli.js refresh-smart-wallets-status

node cli.js config get
node cli.js config set <key> <value>
```

All commands emit JSON except `start` runtime output and help text. `config set`
accepts only executor-approved mutable keys; it cannot mutate
`dailyRealizedProfitCapUsd` or other protected safety controls.

---

## Risk configuration

Configuration is split between `user-config.json`, `gmgn-config.json`, and
environment variables. The setup wizard and linked configuration references
cover the full surface. Safety-sensitive highlights:

| Control | Product/compiled default | Installed production | Behavior |
|---|---:|---:|---|
| `stopLossPct` / `emergencyPriceDropPct` | `-12` / `-12` | `-20` / `-20` | Atomic equal pair; a reload with unequal or invalid values is rejected and the last valid pair remains effective |
| `dailyRealizedProfitCapUsd` | none | numeric `1000` | Exact fixed release contract; safety-critical and not runtime mutable |
| `continuingDeteriorationMode` | `off` | `shadow` | No live close authority; records hypothetical deterioration exits only |
| `maxPositions` | `4` | `2` | Remaining-slots mode accepts `2`, `3`, or `4`: production uses divisors `2/1` |
| `maxDeployAmount` | `50` | `10` | Hard ceiling for canonical automatic sizing and explicit deploys |
| `fallbackMaxDeployAmount` | same as `maxDeployAmount` when omitted | `0.7` | Legacy setting retained in configuration; not an automatic sizing authority in v2.2.3 |
| `gasReserve` | `0.2` | `0.1` | Native SOL retained outside the deploy amount |
| `minClaimAmount` | `100 USD` | `100 USD` | Automatic and manual standalone claims require at least this known claimable fee value |
| `maxDownsideCoveragePct` | `null` | operator-owned | Optional cap for final selected single-side SOL `bid_ask` downside coverage |
| `minBinsBelow` / `maxBinsBelow` | `35` / `69` | `35` / `55` | Automatic deploys target 30%-50% downside from fresh volatility, convert through fresh `bin_step`, then clamp to these bounds |
| `minFeeActiveTvlRatio` | `0.10` | `0.45` | Entry fee/active-TVL floor in percentage points; `0.45` means `0.45%` |
| Low-fee/low-volume composite | shadow only | `<0.45%` and `<$500` | Emits replayable `would_reject` telemetry but never blocks admission |
| Low-yield threshold/age | `7` / `45m` | `5` / `60m` | Close when position-level fee/TVL remains below the threshold after the age gate |
| Trailing trigger/base drop | `3` / `1.5 pp` | `1` / `0.5 pp` | Effective production drops are `0.5 pp` below 5% peak, `2 pp` at 5%-<10%, and `2.5 pp` at >=10%, with a monotonic floor |

The safe example now mirrors the installed `-20/-20` stop-loss pair. The compiled
fallback remains `-12/-12`; production uses the validated `-20/-20` atomic pair.
Automatic stop-loss close additionally requires two
distinct ordered source observations and a fresh complete executor preflight
with finite PnL.

### Remaining-slots sizing

Default autonomous, cached-candidate, and REPL deploys omit the amount. The
lowest shared DLMM boundary then recalculates from a fresh wallet balance and a
definitive active-wallet position scan:

```text
deployableFreeSol = max(0, freeSol - gasReserve)
activePositions = definitiveOpenPositions + liveReservedPositionSlots
allocationDivisor = maxPositions - activePositions
canonicalSol = floor(
  min(deployableFreeSol / allocationDivisor, maxDeployAmount) * 100
) / 100
```

With `activePositionTierSizingEnabled=false`, `maxPositions` may be `2`, `3`, or `4`.
Max 2 uses divisors `2/1`; max 3 uses `3/2/1`; max 4 uses `4/3/2/1`; entry blocks at the selected
maximum. The divisor is recalculated on every final authorization. Canonical
amount must meet the configured minimum. This remaining-slots mode does not apply
the age-aware amount multiplier. The separate active-tier mode remains available
only as `true + maxPositions=8`.

Existing positions are not topped up or rebalanced. Incomplete scan, wallet
mismatch, missing exposure identity, full position slots, duplicate pool/token,
canonical amount below minimum, daily-cap block, or another safety rejection
fails closed rather than activating a fallback.
An amount supplied explicitly by the operator overrides target selection only;
all identity, count, duplicate, minimum, ceiling, reserve, range, and policy
guards still apply. A fresh valid active-wallet balance is checked immediately
before every initial or retried transaction submission.

The analysis-only report is:

```bash
npm run report:first-base-mint-shadow-sizing
```

It has no deploy, admission, transaction, close, learning, or daily-cap authority.
The outcome model assumes linear scaling and does not replay freed-capital
redeployment, fee-share changes, slippage, price impact, or transaction costs.

---

## Block codes and troubleshooting

Blocked deployments return `success: false`, `blocked: true`, a concise `reason`,
and one of these machine-readable codes:

| `block_code` | Meaning | Operator action |
|---|---|---|
| `daily_realized_profit_cap_reached` | A current-day running prefix reached at least 100000 cents | No entry is allowed until the next Jakarta midnight; continue managing open positions |
| `daily_profit_config_invalid` | The canonical config is missing exact numeric `dailyRealizedProfitCapUsd: 1000` | Stop entry attempts and correct the file through an approved offline atomic rollout |
| `daily_profit_accounting_invalid` | Ledger read/shape/timestamps/current-day cents/identities are invalid, or unresolved pending accounting exists | Inspect the canonical ledger and close lifecycle; do not delete records or markers to force entry |

For an accounting block:

1. Inspect logs for `DAILY_PROFIT_ACCOUNTING_BLOCKED` and the caller, day, and
   block code. Telemetry intentionally does not dump the ledger.
2. Validate that `lessons.json` is valid JSON with arrays named `performance` and
   `performance_pending`.
3. Treat each `performance_pending` item as unresolved close evidence. Reconcile
   it by the exact `(close_attempt_id, position)` identity and definitive on-chain
   outcome; never clear it by age, pool name, timestamp proximity, or guesswork.
4. Check for duplicate current-day positions, invalid RFC 3339 `recorded_at`
   values, and non-numeric, non-finite, or sub-cent `pnl_usd` values.
5. Do not use performance deletion as recovery. Runtime performance clearing is
   disabled because it would erase sticky activation evidence.

Unexpected `already_closed` or external/manual closes can legitimately leave a
pending marker until settlement is reconstructed. An incomplete RPC scan should
leave both local open state and pending accounting unresolved rather than assume
the position closed.

---

## Architecture

```text
index.js
  daemon orchestration, REPL, Telegram routing, screening/management cycles,
  PnL and opportunity pollers, early daily-entry enforcement

agent.js / prompt.js
  role-scoped ReAct loops and prompt construction

daily-realized-profit-cap.js
  strict RFC 3339/Jakarta-day accounting, exact-cent sticky cap evaluation,
  bounded block results, and transition telemetry

tools/executor.js
  tool dispatch, deploy/close preflight, entry serialization, protected config
  mutation, action hooks

tools/dlmm.js
  Meteora SDK/RPC position operations, authoritative deploy sizing/preflight,
  per-attempt balance guard, close submission, settlement and pending accounting

deploy-sizing.js / portfolio-report.js
  active-position-tier free-SOL deploy sizing, portfolio reporting, stable
  sizing statuses and block codes

tools/pnl.js
  RPC-native live PnL observations and accounting inputs

tools/screening.js / tools/gmgn.js / tools/token.js
  Meteora or GMGN discovery, staged filtering, token/audit enrichment

lessons.js
  canonical performance ledger, cross-process serialized durable mutations,
  pending markers, close performance, and lesson storage

state.js / pool-memory.js
  tracked open-position state, authoritative external-close synchronization,
  snapshots, close history, and cooldown memory

logger.js / decision-log.js
  action, policy-transition, decision, and per-tick telemetry

telegram.js / cli.js
  explicitly authorized operator messaging and direct JSON CLI
```

The screening precheck is an optimization. Final entry authority lives at the
executor and lowest shared deploy boundary, each using fresh policy and position
data; the DLMM boundary owns the final default amount.
Ledger serialization prevents lost accounting writes, but it is not a distributed
transaction between a close record and a Solana deploy submission; the guard is
placed at the latest side-effect-free deploy boundaries to minimize that residual
race.

---

## Verification

```bash
npm test
node test/test-deploy-sizing.js
node test/test-daily-realized-profit-cap-replay.js
git diff --check
```

The frozen v2.1.4 acceptance replay covers the complete successful deployment
stream for the reviewed era. At a `$30` cap it reports 31 historical deployments
after activation, split `8/12/11` across Jakarta 19/20/23 July. This supersedes
the incomplete earlier count of 23 and is observed-ledger evidence, not a claim
about path-dependent counterfactual wallet profit.

---

## Disclaimer

This software is provided as-is, without warranty. Autonomous trading and
liquidity provision can lose funds. Start with dry run to inspect behavior, while
remembering that dry run still enforces entry policy. Never deploy more capital
than you can afford to lose. This is not financial advice.
