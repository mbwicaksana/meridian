# PM2 Recovery

For the staged 2.8.0 release, both processes require Node >=22.13.0. Follow
`prds/meridian-v2.8.0-rollout-record.md` before any restart: observation migration
selection and a fresh empty-position/accounting preflight are required. The
2.8.0 cutover was blocked by an open position and has not been performed.

Status: deployed on 2026-09-14 UTC (2026-09-15 WIB), following operator approval.
Meridian and its dashboard now run directly in the existing shared PM2 daemon.
The old agent and dashboard were stopped gracefully, not force-killed.

## Process Contract

- Fixed names: `meridian` and `meridian-dashboard`. Dashboard lifecycle controls
  target `meridian` through `/home/bayu/.local/bin/pm2`, not tmux.
- Both use one fork instance, repo-root working directory, automatic restart,
  and `/home/bayu/.hermes/node/bin/node`. Build the dashboard separately before
  deployment; its entry point is `dashboard/server/dist/src/index.js`.
- Dashboard binds to `100.106.76.108:3101`; lifecycle control is enabled. Confirm
  that address and the dashboard's access controls before deployment.
- Crash restart delay begins at 1 second and grows exponentially to PM2's
  default 15-second cap. `min_uptime` is 30 seconds and `max_restarts` is 100.
  Repeated unstable starts can eventually enter `errored` and require operator
  intervention. This is not an unlimited-retry guarantee or a health check:
  a hung but living process is not detected. PM2's unstable-restart accounting
  and backoff do not promise exactly 100 lifetime retries.
- Shutdown allows 60 seconds before forced termination. The existing PM2 daemon
  sends SIGINT, which Meridian already handles. `PM2_KILL_SIGNAL=SIGTERM` would
  be a daemon environment change, not an app setting; it is intentionally absent.
- No cron restarts, watch reloads, memory restart triggers, trading `node_args`,
  or credentials are added to the ecosystem. PM2 provides no tmux REPL; use the
  dashboard or existing supported operator controls.

## Routine Controls

After an explicitly approved migration, `./run-meridian.sh start` starts only
`meridian` from the ecosystem; `stop` and `restart` target the verified PM2 ID.
`status` prints only Meridian's allowlisted process metadata, not environments.
The shared helper refuses duplicate registrations, wrong scripts/working
directories, and a second unmanaged agent. `npm start`, `npm stop`, and
`npm restart` use this same adapter rather than launching a separate Node process.
Its exit code is not a Meridian health probe.
Even a PM2 status command may create a daemon if one is absent, so do not run it
as an offline validation step.

`meridian start` delegates to the same adapter and returns after PM2's command,
not after the agent exits. It rejects flags and extra arguments rather than
silently ignoring `--dry-run` or `--silent`. The adapter supplies only fixed
public HOME, PM2_HOME, and PATH values; it does not forward CLI-loaded secrets
or shell trading overrides. Configure the managed application's existing
protected settings before starting. A dry-run flag is not a safe live PM2 test.

An intentional `pm2 stop meridian` suppresses autorestart while the daemon is
running. The adapter never runs `pm2 save`. Without an explicit save of the
desired stopped state, a previously saved online process may return on reboot
or resurrection. Saving affects the entire shared process list, not just
Meridian; persistent-stop policy is an operator/dashboard coordination decision.

## Manual Migration

These are the operator steps for migration or a future reinstall. Do not
validate crash recovery by killing real trading processes.

1. Confirm the dashboard integration and build are ready. Do not use direct
   `node index.js`, tmux, or the old nohup launcher alongside PM2.
2. Identify the actual legacy Meridian launcher and its specific watchdog/cron
   entry. Disable only that verified entry manually, preserving unrelated cron
   jobs. `setup-auto-restart.sh` now prints guidance only; it does not remove any
   existing watchdog. Never perform broad dynamic crontab deletion.
3. Gracefully stop the verified old Meridian process using its existing control
   path. Confirm it has fully exited and cannot be relaunched before starting
   PM2. A stale PID file or detached terminal alone is not proof it is gone.
   Likewise confirm no old dashboard still occupies port 3101.
4. Only then use the fixed adapter for Meridian and, separately,
   `/home/bayu/.local/bin/pm2 start /home/bayu/meridian/ecosystem.config.cjs --only meridian-dashboard`
   for the dashboard, as user `bayu` with `PM2_HOME=/home/bayu/.pm2` and the PATH
   specified in the ecosystem. Do not export credentials into the invoking
   shell; PM2 can persist inherited environment. Use the apps' protected config.
5. Confirm the intended apps and states without `pm2 describe`, `env`, or raw
   JSON/environment dumps. Review the desired state of the other PM2 apps too.
   Only with approval run `/home/bayu/.local/bin/pm2 save` to capture the complete
   desired boot process list. Protect PM2's saved files; do not publish them.

## Boot Recovery

`ops/pm2-bayu.service` is the user-unit template installed at
`~/.config/systemd/user/pm2-bayu.service`. It uses
`pm2 resurrect` to restore the saved list and `pm2 kill` on service stop.
It supervises the **whole shared PM2 daemon**, including other existing apps.
Do not stop/restart that daemon or enable a competing supervisor to deploy
Meridian. `Restart=on-failure` concerns the daemon, not errored child apps.

Before a separately approved installation, identify any existing PM2 boot unit
and agree on ownership of the already-running daemon. Do not blindly replace a
unit or run `enable --now`. In the approved window, place the reviewed template
at the user-unit path, run `systemctl --user daemon-reload`, and enable the
chosen single unit for future boots only. Running without a login may require
administrator-approved lingering for `bayu`. Resurrection uses the last saved
list, not a fresh evaluation of this ecosystem; changes need an explicit apply
and approved save. A systemd stop can terminate all shared apps, so shutdown
timeout policy must also accommodate the other apps before installing the unit.

## Offline Contract

`test/test-pm2-config.cjs` imports only the inert root CJS ecosystem and Node's
built-in assert/path modules. It does not import applications or contact PM2.
Run `npm run test:pm2` only in the isolated snapshot. The control tests inject a
mock PM2 API; the entrypoint test evaluates the startup guard without importing
the trading application. Shell verification is syntax-only (`bash -n`).
Do not inspect secrets, runtime state, or logs to validate this packaging.

## Deployment Evidence

- Agent cutover: old PID `319818` exited after SIGTERM; no agent remained before
  the dashboard's `POST /api/lifecycle/start` registered PM2 PID `357609`.
- Dashboard cutover: old PID `227936` exited after SIGTERM; PM2 dashboard PID
  `357546` served the new build on the existing Tailscale address and port.
  A dashboard-only restart after the mobile CSS fix changed its PID to `359811`;
  agent PID `357609` remained unchanged.
- Exactly one Meridian agent was verified. Both apps are fork-mode, one instance,
  autorestart enabled, 1-second initial backoff, and 60-second shutdown timeout.
- Other PM2 apps (`charon`, `charon-dashboard`) retained their PIDs and restart
  counts. The shared PM2 daemon was not restarted.
- The old `meridian-dashboard.service` was enabled but inactive. It was disabled
  to prevent a competing dashboard at boot. No user cron jobs were installed.
- The shared process list was saved with all four apps online. The new
  `pm2-bayu.service` is enabled for future boots and lingering is already enabled.
  It was deliberately NOT started against the existing daemon. Its current
  inactive state is expected; a real reboot has not been tested.
- Isolated regression run `/tmp/opencode/meridian-safe-harness-C9gGGV`: all eight
  commands passed, including full `npm test`, 66 dashboard tests, 28 PM2 tests,
  typechecks, and the production dashboard build. An earlier run reproduced the
  already-known flaky lessons-ledger concurrency failure; it remains unresolved.
- Real PM2 smoke tests used only dummy agents in private Bubblewrap namespaces:
  SIGKILL recovery, deliberate stop without respawn, start/restart, concurrent
  start rejection, stop/restart during backoff, unmanaged-process detection,
  and numeric-name collision protection all passed. The live trading agent was
  NOT deliberately crashed or repeatedly restarted for testing.
- The PM2 ESM entrypoint guard was fixed so a process reported online actually
  runs Meridian startup rather than only importing its module.
- Final client build/typechecks passed in isolated snapshot
  `/tmp/opencode/meridian-pm2-final-kOTkFF`. The only source drift from the full
  regression snapshot was the table positioning fix for mobile overflow.
- Browser verification of the deployed build: desktop 1440x1000 and mobile
  390x844 both loaded without horizontal page overflow, console errors, or
  failed requests. PM2 ownership and Start/Stop/Restart button states matched
  the API. No browser mutation was issued during verification.
- PM2 dump and backup permissions were restricted to mode 0600; contents were
  not inspected. Future saves must preserve these permissions.

Process recovery does not fix the unsafe legacy test writes or the state-file
race found during the incident. Do not run the root test suite in the live
checkout. Startup retains the existing exposure/pending-close reconciliation
and non-TTY screening behavior; no trading threshold or exit rule was changed.
