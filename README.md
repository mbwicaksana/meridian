# Meridian

**English** · [Bahasa Indonesia](README.id.md) · [Installation](docs/installation.md) · [Documentation](docs/README.md)

Meridian manages liquidity positions in Meteora DLMM pools on Solana. It screens tokens with GMGN, selects pools, allocates SOL, monitors open positions and records settlements. The main trading loop runs deterministic rules and does not require an LLM subscription.

The dashboard shows live positions, trade history, post-close analysis, SOL/USD performance and a transfer-adjusted Wallet Calendar. Telegram can deliver notifications and accept commands from authorized users.

## Start here

Use Linux, Node.js **22.13.0 or newer**, npm and PM2. The [installation guide](docs/installation.md) covers a fresh server, credentials, startup, the dashboard, updates and troubleshooting. [Panduan instalasi Bahasa Indonesia](docs/installation.id.md).

```bash
git clone https://github.com/mbwicaksana/meridian.git
cd meridian
npm ci
npm install -g pm2
npm run init:local
```

Edit `.env` locally. Set `WALLET_PRIVATE_KEY` (Base58), `RPC_URL` (Solana mainnet) and `GMGN_API_KEY`. Configure `JUPITER_API_KEY` for swaps. `npm run init:local` creates the local configuration and empty ledgers without overwriting existing files. It does not start trading.

**The example profile is live.** With `DRY_RUN=false` and `dryRun: false`, starting the agent can submit real transactions immediately. For an initial dry run, set both values to `true` before starting.

```bash
npm run check:config
npm start
bash run-meridian.sh status
```

To add the dashboard, run these commands from the same repository root:

```bash
npm ci --prefix dashboard
npm --prefix dashboard run build
MERIDIAN_PM2_BIN="$(command -v pm2)" pm2 start ecosystem.config.cjs --only meridian-dashboard
curl -fsS http://127.0.0.1:3101/health
```

Open **http://127.0.0.1:3101** on that machine. For a VPS, use the [SSH tunnel instructions](docs/installation.md#5-start-the-dashboard). `npm stop` stops the agent; `npm restart` reloads it. Stopping the agent does not close open LP positions.

## What the examples enable

| Area | Example behavior |
|---|---|
| Screening | GMGN every 5 minutes; bullish 15-minute Supertrend required. New entries pause 21:00–23:00 WIB (UTC+7). |
| Sizing | Three fixed slots from the verified Wallet Calendar balance. Cap 10 SOL per position, reserve 0.15 SOL. The first exposure to a mint under 24 hours uses half size. |
| Management | 10-minute management cycle plus frequent position polling. Stop loss −15%; Recovery Guard arms at −5% and targets 0%. |
| Exits | Trailing activates at 4%, or 3% from minute 60. Stagnation checks for a peak below 2.5% after 60 minutes. Low yield checks start at minute 40. |
| Observations | Early yield at minute 15, daily loss limits, portfolio risk and liquidity metrics are **shadow** observations. They do not submit orders or veto trades. |

Both languages use the same machine-readable templates:

- [user-config.example.json](user-config.example.json) → `user-config.json`: sizing, live guards, exits, schedule and observers.
- [gmgn-config.example.json](gmgn-config.example.json) → `gmgn-config.json`: discovery, token filters and indicators.
- [.env.example](.env.example) → `.env`: private credentials. The agent generates its own ID at first startup.

See [configuration](docs/configuration.md), [entry rules](docs/ENTRY-GUARDS.md), [position sizing](docs/CONFIG-DRIVEN-CAPACITY.md) and [Wallet Calendar](docs/WALLET-CALENDAR.md). **Performance** reports LP settlements; **Wallet Calendar** reports changes in native SOL after recorded deposits and withdrawals. Swaps, fees and locked rent can make them differ.
