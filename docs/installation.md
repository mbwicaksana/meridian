# Install and run Meridian

[English README](../README.md) · [Bahasa Indonesia](installation.id.md) · [Configuration reference](configuration.md)

This guide starts with a clean Linux server and ends with a single PM2 agent and a dashboard on `127.0.0.1:3101`. Use the same non-root Linux account for installation, PM2 and updates. If this wallet already has a Meridian installation, restore its original files first; do not initialize an empty history for it.

## 1. Prepare Linux and Node.js

On Ubuntu or Debian:

```bash
sudo apt-get update
sudo apt-get install -y git curl ca-certificates build-essential python3 util-linux nano
```

Use Node.js **≥22.13.0** with npm. Node 22 is tested; earlier versions may lack `node:sqlite`. If you already have a suitable Node installation, skip the nvm commands. Otherwise, in Bash:

```bash
export NVM_DIR="$HOME/.nvm"
git clone --depth 1 --branch v0.40.3 https://github.com/nvm-sh/nvm.git "$NVM_DIR"
. "$NVM_DIR/nvm.sh"
nvm install 22
nvm alias default 22
```

If you installed nvm this way, add `export NVM_DIR="$HOME/.nvm"` and `. "$NVM_DIR/nvm.sh"` to `~/.bashrc` for new terminals. If nvm already exists, source it instead of cloning it again.

```bash
node -v
npm -v
npm install -g pm2
command -v pm2
command -v flock
```

## 2. Install and initialize

```bash
git clone https://github.com/mbwicaksana/meridian.git
cd meridian
npm ci
npm run init:local
```

Run all remaining server commands from this directory. `npm ci` runs the Anchor/DLMM compatibility patch. `init:local` creates missing files with private permissions and prints `Created` or `Kept`. It prepares `logs/`, `state.json`, `lessons.json` and `trade-history/index.json` so the dashboard can start before the first trade. It never resets an existing file.

| Source | Local file | Purpose |
|---|---|---|
| [user-config.example.json](../user-config.example.json) | `user-config.json` | Strategy, slots, entry rules, exits and schedule |
| [gmgn-config.example.json](../gmgn-config.example.json) | `gmgn-config.json` | GMGN ranking, thresholds, indicators and retry settings |
| [.env.example](../.env.example) | `.env` | Wallet, RPC and credentials |

Both language versions use the same JSON. Edit the **local** files. `npm run setup` is an optional interactive editor after initialization; skip it to keep the supplied strategy. No GMGN CLI or LLM account is needed by the trading loop.

## 3. Configure the wallet and services

```bash
nano .env
```

Fill the existing lines, one value per key. Save with `Ctrl+O`, Enter, `Ctrl+X`. Keep secrets in `.env`, not in JSON, Git, chat or PM2 command arguments.

| Variable | What to enter |
|---|---|
| `WALLET_PRIVATE_KEY` | Base58 encoding of a **64-byte Solana keypair** for the trading wallet. A public address, seed phrase or JSON array will not work. |
| `RPC_URL` | Solana **mainnet** HTTP(S) RPC with program-account reads and transaction history, e.g. a [Helius](https://dashboard.helius.dev/) endpoint. Include its API key if required. |
| `GMGN_API_KEY` | [GMGN](https://gmgn.ai/ai) API key with access to the ranking, token and market data used for screening. |
| `JUPITER_API_KEY` | Supply your [Jupiter](https://portal.jup.ag/) key for price and swap API access, including conversion back to SOL after a close. |
| `RPC_URL_FALLBACK`, `PNL_RPC_URL` | Optional secondary RPC and separate P&L endpoint. Leave blank to use the primary RPC. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_ALLOWED_USER_IDS` | Optional. Create a bot with [BotFather](https://t.me/BotFather), message it, then enter the target chat ID and comma-separated numeric user IDs. Groups require an explicit allowlist. |
| `PUBLIC_API_KEY`, `HIVEMIND_API_KEY`, `LPAGENT_API_KEY` | Supply your own keys when using protected Meridian endpoints, HiveMind sync or LPAgent. Leave unused integrations empty. |
| `HELIUS_PROJECT_ID`, `HELIUS_API_KEY` | Optional quota panel. The key can also be read from the Helius RPC URL. |

### Choose the execution mode

**The examples are live.** PM2 can screen immediately at startup. To run without on-chain submissions first, edit both files as follows. The individual guard modes stay the same in both cases.

| Intended mode | `.env` | `user-config.json` |
|---|---|---|
| Live, as supplied | `DRY_RUN=false` | `"dryRun": false` |
| Dry run | `DRY_RUN=true` | `"dryRun": true` |

`DRY_RUN` controls execution; the dashboard displays `dryRun` from JSON. Do not rely on `DRY_RUN=true npm start`: the managed launcher strips shell overrides. A dry run still reads RPC and market data but does not capture a new fixed-slot wallet baseline. For live use, fund the wallet with native SOL before its first flat balance capture.

### Check the strategy

The profile uses **three fixed slots**. At a 6 SOL baseline, one slot targets 2 SOL; a qualifying first entry under 24 hours targets 1 SOL. `deployAmountSol: 0.3` is the minimum, **not** a fixed order size. `maxDeployAmount: 10` caps a position and `gasReserve: 0.15` is reserved from live funds. See [sizing](CONFIG-DRIVEN-CAPACITY.md).

The live guards are `entryRiskGuard`, `weakFeeOrganicGuard`, `repeatLowYieldGuard`, `youngLowMarketCapGuard` and `youngRepeatExposureCap`. `ageBasedTrailing` and `gradualBidAskFlip` are also live. Recovery Guard uses `enforce`. The 15-minute early-yield check, loss and risk observers, depth, repeat sizing, participation, concentration, volume ratios and price-provider comparisons remain `shadow`. `sniperCountMode` is `off`; the separate sniper holding limit still applies. See [entry guards](ENTRY-GUARDS.md).

```bash
npm run check:config
```

Expect `Configuration OK · LIVE · gmgn · 3 slots · 10 SOL cap` or the corresponding `DRY RUN` line. This checks local settings and key format offline. A successful check does not verify RPC access, provider permissions or funds.

## 4. Start and verify the agent

```bash
npm start
bash run-meridian.sh status
pm2 logs meridian --lines 50 --nostream
```

Look for `state: online`, `Mode: LIVE` or `Mode: DRY RUN`, `invalid=false` in the volume-policy line and `Cycles started`. The first startup generates a local `agentId`. In live mode, an empty position scan and finalized SOL balance are required for the first Wallet Calendar baseline. New entries are paused from 21:00 to 23:00 WIB; management continues. No eligible pool is a normal result.

`npm start` manages only **meridian**. Do not start another copy with `node index.js`, `npm run dev`, cron or a second PM2 account. Use `npm restart` after changing credentials or strategy. `npm stop` stops monitoring and leaves open positions on-chain.

## 5. Start the dashboard

```bash
npm ci --prefix dashboard
npm --prefix dashboard run build
MERIDIAN_PM2_BIN="$(command -v pm2)" pm2 start ecosystem.config.cjs --only meridian-dashboard
pm2 list
curl -fsS http://127.0.0.1:3101/health
curl -fsS http://127.0.0.1:3101/api/status
```

Wait for `{"ok":true}` and verify that `/api/status` reports `running` for the agent. The dashboard has a separate process and serves both the UI and API. It listens on localhost with start/stop controls disabled by default. For a VPS, run this on **your computer**, substituting your SSH login and host:

```bash
ssh -N -L 3101:127.0.0.1:3101 user@server
```

Keep the tunnel open and visit [http://127.0.0.1:3101](http://127.0.0.1:3101). Use a private connection; the dashboard does not provide a public login page. Optional settings are listed in [dashboard/.env.example](../dashboard/.env.example). Pass them in the dashboard process environment; the server does not automatically load `dashboard/.env`. To enable lifecycle controls on a private dashboard, set `MERIDIAN_LIFECYCLE_ENABLED=true` on the dashboard PM2 command, using the same user and default `~/.pm2` as the agent.

## 6. Operations and updates

| Command | Operation |
|---|---|
| `pm2 logs meridian-dashboard --lines 50 --nostream` | Show dashboard logs |
| `npm stop` | Stop the agent |
| `npm start` | Start an agent that is not already running |
| `npm restart` | Restart the agent |

To restore PM2 processes on reboot, review `pm2 list`, run `pm2 startup`, execute the system-specific command it prints, then `pm2 save`. Saving applies to **all** processes in that user's daemon. A later `npm stop` does not update the saved list.

For an update, first back up `.env`, both local configs, `state.json`, `lessons.json`, `base-mint-exposures.json`, `trade-history/`, wallet and guard ledgers, and logs. Choose a maintenance window with no positions to monitor. From the repository root:

```bash
npm stop
pm2 stop meridian-dashboard
git pull --ff-only
npm ci
npm ci --prefix dashboard
npm --prefix dashboard run build
npm run check:config
npm start
pm2 restart meridian-dashboard
```

Compare new examples with your settings; updates do not merge strategy changes automatically. On a fresh machine, restore private files before starting. Never use an empty ledger to resolve an accounting error.

## Troubleshooting

| Symptom | Check |
|---|---|
| `node:sqlite` unavailable or native module fails | Check `node -v`, install the build tools above, then repeat both `npm ci` commands under the same Node version. |
| Anchor or DLMM import error | Run `node scripts/patch-anchor.js` after the root install. Do not skip the root postinstall. |
| Missing JSON, `trade-history/index.json` or `performance_pending` | On a brand-new install run `npm run init:local`. On an existing deployment restore the missing history; see [credentials](ENV-CREDENTIALS.md) for older configurations. |
| PM2 `409` / `503` | Check `command -v pm2`, `command -v flock`, the Linux user, and `pm2 list`. A duplicate agent, wrong directory or inaccessible PM2 registry can prevent startup. |
| Exposure admission disabled / no baseline | Check the signing key, RPC quota and complete position scan. A dry run or pending settlement can prevent a new capture. Check `logs/agent-YYYY-MM-DD.log`. |
| GMGN 401, 403 or 429 | Check the key, plan and IP rules; wait out any rate-limit cooldown. GMGN ranking uses its own filters in `gmgn-config.json`. |
| Browser cannot connect | Check `/health` on the server, the built dashboard, PM2 logs, port 3101 and the SSH tunnel. |
