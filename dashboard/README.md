# Meridian Dashboard

[Install from scratch](../docs/installation.md) · [Panduan instalasi](../docs/installation.id.md) · [Server API](server/README.md)

Local-first operations dashboard for Meridian. It indexes immutable trade history into SQLite, reads redacted runtime ledgers, streams the current agent log over SSE, and provides allowlisted PM2 status and lifecycle control.

## Stack

- React 19, TypeScript, Vite
- TanStack Query, Router, and Table
- Apache ECharts
- Fastify and `better-sqlite3`
- Server-Sent Events for one-way live logs
- PM2 as the agent's runtime and lifecycle authority

The production agent is the fixed PM2 application `meridian`. Dashboard lifecycle
controls and runtime status use that application as their sole authority.
Do not start a second Meridian process through tmux, npm, cron, or another supervisor.

## Safety Boundary

- The server binds to `127.0.0.1` by default.
- Lifecycle controls are disabled by default.
- When controls are explicitly enabled, only `start`, `stop`, and `restart` are
  accepted, and only for the fixed PM2 application `meridian`.
- Unknown or unavailable PM2 status disables all lifecycle controls.
- No endpoint accepts shell commands, tmux keys, paths, or process names from browser input.
- Configuration and logs pass through a recursive secret redaction layer.
- The dashboard process does not require `WALLET_PRIVATE_KEY` or Meridian API credentials.
- The current positions endpoint reflects persisted state. It does not claim to be an authoritative on-chain scan.
- Remote access should use an SSH tunnel or authenticated Tailscale/reverse-proxy boundary. Do not expose port `3101` publicly.

## Development

From a new checkout, run `npm ci` and `npm run init:local` in the repository
root first. The dashboard needs the local JSON files and trade index, even
before the first close. From the root, run `npm ci --prefix dashboard` and
then use separate terminals for `npm --prefix dashboard run dev:server` and
`npm --prefix dashboard run dev:client`. Stop any production dashboard on
the same port before starting the development server.

Open `http://127.0.0.1:5173`. Vite proxies `/api` to `http://127.0.0.1:3101`.

## Production Build

```bash
npm ci --prefix dashboard
npm --prefix dashboard run build
MERIDIAN_PM2_BIN="$(command -v pm2)" pm2 start ecosystem.config.cjs --only meridian-dashboard
curl -fsS http://127.0.0.1:3101/health
```

Run these commands from the initialized repository root. Fastify serves the
client and API on `http://127.0.0.1:3101` by default. Use the SSH tunnel in
the installation guide for remote access. Pass any overrides from
[`dashboard/.env.example`](.env.example) to the dashboard process explicitly.
After rebuilding, run `pm2 restart meridian-dashboard` to register the new assets.

## Lifecycle Ownership

Lifecycle controls are safe only while PM2 is the sole Meridian process owner.
The repository's `ecosystem.config.cjs` defines `meridian` and the separate
`meridian-dashboard` application. The dashboard helper verifies the agent's
registration and targets only `meridian`, never the dashboard or other PM2 apps.
Set `MERIDIAN_LIFECYCLE_ENABLED=true` only after that ownership is established;
`MERIDIAN_PM2_BIN` selects the absolute PM2 executable path on the server.

Start is available for missing, stopped, or errored registrations. Stop remains
available during restart backoff, so an operator can cancel recovery even when
there is no running PID. Restart is available for a managed online, launching,
restarting, or errored agent. Mutations are serialized; conflicting requests
return `409`. Status and overview report PM2 state, not tmux session presence.

An intentional Stop remains stopped in the current PM2 daemon until explicitly
started; PM2 autorestart does not undo it. The dashboard never runs `pm2 save`.
To persist an intended process state across reboot/resurrection, an operator must
review the entire shared PM2 process list and explicitly run `pm2 save`. Until
then, resurrection uses the previously saved state and may start a stopped agent.

The PM2 boot service is shared with other applications: it restores the saved
PM2 process list, not just Meridian. Do not stop or disable that shared service
to stop the agent. The dashboard does not manage boot services, and the legacy
per-agent systemd templates must not be enabled alongside PM2 ownership.

## Data Coverage

Trade History and Performance share a browser preference for SOL or USD. The
initial preference follows `solMode`. USD reads the original settlement. SOL
uses Meteora's closed-position SOL withdrawals plus fees minus deposits,
checked against native P&L and return. These are LP returns, not changes in
wallet balance after transaction costs and subsequent swaps. Missing native
settlements are excluded from SOL statistics and counted separately.

The dashboard maintains a private `<databasePath>.returns.sqlite` cache. The
server checks the last 48 hours every minute. To populate historical settlements
and observed paths on a new installation or retry older gaps, run
`node server/dist/src/sync-returns.js` from `dashboard/` after building, with
the same root and database environment as the server. This reads the local
ledger, retained snapshot logs and the public Meteora closed-position API.
Peak and lowest use available pre-close ticks, not settlement or exit triggers.
For older records without SOL ticks, reconstruction uses the price at each
observation and requires the balances and fees to reconcile with the deposit.

- `trade-history/index.json` supplies the indexed trade ledger.
- Individual records supply deploy snapshots, close triggers, and final settlement evidence.
- Legacy trades may have `snapshot_status=unavailable_legacy`; the UI exposes snapshot coverage explicitly.
- Screening currently exposes durable screener decisions. Meridian does not yet persist every rejected candidate as a normalized event.
- Error history is derived from structured daily agent log lines.
- Live CLI is a redacted log stream, not a tmux terminal, raw scrollback, or an interactive shell.

### Post-close Analysis

`/post-close` lists closed Stop Loss, Recovery Guard and Stagnation records.
The dashboard server checks the trade records on startup and every 30 seconds,
independently of browser sessions. Newest closes take priority between jobs.
It backfills missing histories, updates an open observation window every ten
minutes, and checks again at close + 2h. If coverage is still incomplete, the
next three attempts are spaced by 15 minutes, 1 hour and 6 hours. Restarting
resumes from the saved windows and retry times in `dashboard/data/post-close/`.

**Fetch all candles** checks every eligible trade regardless of pagination or
filter. It skips complete histories and retries partial or unavailable data,
including histories that exhausted automatic retries. Opening a chart reads
the local cache; **Fetch now** or **Refresh history** requests one trade. One
shared queue limits outbound calls to 10/minute and slows down on HTTP 429.
The progress bar measures complete histories, separately from jobs processed.

The replay uses GeckoTerminal 1m pool OHLCV quoted in SOL and verified mint
decimals. Only candles ending by the cutoff are included. Extra provider
context can expose empty intervals but cannot extend a chart beyond close +
2h. Zero-volume intervals count towards coverage, not post-exit lows or range
returns. Missing minutes remain gaps. Bin estimates are not LP settlements.

The default chart and post-exit metrics exclude isolated price anomalies. A
wick must extend at least 10× beyond both open and close. A suspect close must
be at least 10× away from the open and both adjacent traded closes, which must
agree within a factor of two and be no more than 15 minutes away on either
side. At the first traded minute the open supplies the earlier reference.
An extreme last close or a sustained decline is not an isolated reversal.
The same anomalous close can propagate into zero-volume minutes and the next
traded candle's open. Only affected fields are withheld; gaps are not filled.

For finished windows, the server compares suspect values to completed 5m
Meteora OHLCV for the same pool. Values inside the reported low–high range
with a factor-of-two tolerance are retained. Missing confirmation leaves the
local anomaly flag in effect. **Show raw prices** restores the original values
and derived metrics. The chart explains each flag separately from data
coverage. This retrospective check does not participate in entry or exit logic.
