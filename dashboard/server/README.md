# Meridian Dashboard Server

Read-mostly Fastify API for Meridian dashboard data. Runtime files are never modified. The SQLite database is a disposable read model rebuilt from `trade-history/index.json` when its mtime changes.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `DASHBOARD_HOST` | `127.0.0.1` | Listen address |
| `DASHBOARD_PORT` | `3101` | Listen port |
| `MERIDIAN_ROOT` | repository root | Meridian runtime data root |
| `DASHBOARD_DB_PATH` | `dashboard/server/data/read-model.sqlite` | SQLite read model |
| `MERIDIAN_LIFECYCLE_ENABLED` | `false` | Enables lifecycle endpoints only when exactly `true` |
| `MERIDIAN_PM2_BIN` | `pm2` alongside the Node executable | Absolute PM2 executable path used by the fixed control helper |

Runtime status and lifecycle routes use `scripts/pm2-control.cjs` for the fixed
PM2 application `meridian`. The helper verifies the registration's name, script,
working directory, and execution mode. Request data is never used as a command,
executable path, process name, or shell fragment. There is no tmux terminal or
tmux-based runtime detection; live CLI endpoints stream redacted logs only.

`GET /api/status` and `/api/overview` use the controller's PM2 runtime DTO:
`running` (`boolean | null`), `pid`, `source` (`pm2`), `state`, `managed`,
`restarts`, `started_at` (epoch milliseconds), and `warning`. Unavailable metadata
is nullable. Unknown/unavailable status fails closed with `running: null` and
disabled controls; helper failures expose a generic warning, not PM2 internals.
Status remains readable when lifecycle mutations are disabled.

## Lifecycle

- Start is available for `missing`, `stopped`, or `errored` registrations.
- Stop is available for a managed `online`, `launching`, `restarting`, or `stopping` agent, including restart backoff without a running PID.
- Restart is available for a managed `online`, `launching`, `restarting`, or `errored` agent.
- Only `start`, `stop`, and `restart` mutations are accepted. Invalid actions return `400`, disabled controls return `403`, and conflicting state or concurrent mutations return `409`.
- Mutation responses contain `{ action, runtime }`; polling reports subsequent startup or recovery state.

An intentional Stop stays stopped in the current PM2 daemon until explicitly
started. It does not update the saved boot state: the dashboard never invokes
`pm2 save`. Persisting the intended state across reboot/resurrection requires an
explicit operator `pm2 save` after reviewing the entire shared process list.
Without that save, resurrection may start an agent that was stopped at runtime.
The PM2 boot service is shared with other applications and must not be disabled
or stopped to control Meridian alone.

## API

- `GET /health`, `/api/overview`, `/api/status`
- `GET /api/trades`, `/api/trades/:position`
- `GET /api/configuration`, `/api/state`, `/api/positions`
- `GET /api/signal-weights`, `/api/automation`
- `GET /api/decisions`, `/api/actions`, `/api/errors`, `/api/logs`
- `GET /api/logs/live` (server-sent events)
- `POST /api/lifecycle/start|stop|restart` (disabled by default)
