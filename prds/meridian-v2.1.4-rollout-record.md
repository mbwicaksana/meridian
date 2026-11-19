# Meridian v2.1.4 Rollout Record

## Status

Production rollout completed on 2026-07-26 UTC with one graceful stop and one
restart of the existing Meridian tmux runtime.

## Pre-Rollout

- tmux target: `meridian:0.0`
- prior runtime PID: `3936884`
- prior command chain: `npm start` -> `sh -c node index.js` -> `node index.js`
- open positions: `0`
- cron watchdog: not installed (`crontab -l` reported no crontab)
- `self_update`: remained protected by its existing local opt-in policy
- production ledger records: `2440`
- production lessons: `1604`
- current Jakarta day: `2026-07-26`
- pre-migration current realized net: `-$28.71`
- pre-migration peak running net: `$7.50`
- pre-migration paused state: `false`

Pre-migration checksums:

```text
user-config.json  1447a91fb53c65bee12eb49505372e67cb38e02f1cb61461ec5a1424d1c04250
lessons.json      1a01022a4f4946d866068b5ec021c6e600b342c6c050903080f2e264a8603594
state.json        730e613ee27a6a26b079de0fd7baa83dcba88c679031d18b5defbd7f6a0cd729
package.json      48662fda157da3b354b621ed55d1b02a6919321a808dbfa085101ba4b58e35c8
```

Offline pre-migration backups were written outside the repository:

```text
/tmp/opencode/meridian-v214-user-config.pre.json
/tmp/opencode/meridian-v214-lessons.pre.json
```

## Migration

The runtime was stopped gracefully before either production file was changed.
No Meridian, npm, or `node index.js` writer process remained.

The complete ledger was parsed and strictly evaluated with the proposed schema
before mutation. Migration then used the shared durable atomic JSON writer:

1. initialized top-level `performance_pending` to `[]`;
2. re-read and verified the migrated ledger;
3. added numeric `dailyRealizedProfitCapUsd: 30` to `user-config.json`;
4. re-read and verified the exact numeric value;
5. ran strict production authorization before restart.

Post-migration, pre-restart checksums:

```text
user-config.json  f848fa8926fff80074c37217c82b5886d2df82c3859dbbb33521d76cbac093a1
lessons.json      a6931c7a31673186c6b4f47c741ae6eaa694418e9c12806332b1cf6469062e47
package.json      48662fda157da3b354b621ed55d1b02a6919321a808dbfa085101ba4b58e35c8
```

## Restart

- restart command: `tmux new-session -d -s meridian -c /home/bayu/meridian 'npm start'`
- restart count during this rollout: `1`
- post-restart verification time: 2026-07-26 rollout session, approximately
  `00:17-00:20 UTC`
- observed runtime PID in that process namespace: `382`
- observed process count: exactly one `node index.js`
- runtime version: `2.1.4`
- mode: `LIVE`
- model: `cbcn/glm-5.2`

PIDs are ephemeral and can differ across hosts or PID namespaces. The tmux pane,
`npm`, shell wrapper, and Node child also have different PIDs. Future checks must
verify command identity and process count instead of trusting this historical
number. This runtime was tmux-managed; a PID file from `run-meridian.sh` would not
authoritatively describe it.

Startup evidence:

- wallet initialized;
- RPC PnL engine returned zero open positions;
- PnL poller started at the configured 3-second interval;
- management, screening, and smart-wallet refresh schedules started;
- Telegram polling started;
- startup pruning removed 21 closed state records older than seven days;
- no open position was removed or changed by pruning.

## Policy Verification

Strict post-restart authorization returned:

```text
policy_id:                 DAILY_REALIZED_PROFIT_CAP_USD_30_ASIA_JAKARTA_V1
timezone:                  Asia/Jakarta
day_key:                   2026-07-26
cap_usd:                   30
cap_cents:                 3000
current_realized_net_usd: -28.71
peak_running_net_usd:       7.50
record_count:              13
performance_pending:        0
paused:                     false
allow_entry:                true
block_code:                 null
resumes/day end:            2026-07-26T17:00:00.000Z
```

The first post-restart screening path passed the daily-cap guard and entered the
normal GMGN discovery/enrichment pipeline. The opportunity poller subsequently
reused the discovery cache. No accounting/config block or daily-cap entry block
was emitted because the current day has not reached the cap.

## Final State

- exactly one LIVE Meridian runtime was observed in `meridian:0.0` at rollout
  verification time;
- observed Node PID in that namespace: `382`;
- open positions: `0`;
- unresolved performance markers: `0`;
- `dailyRealizedProfitCapUsd`: numeric `30`;
- production ledger/config checksums remain equal to their verified
  post-migration values;
- no on-chain transaction was submitted as part of rollout verification;
- no synthetic deployment was attempted.
