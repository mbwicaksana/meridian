# Wallet Calendar

Open `/wallet-calendar` from the dashboard navigation. Styling reuses Performance
calendar cells, panels and gain/loss colors. Native SOL only; deposits and
withdrawals contribute to changes. Values exclude token holdings and locked rent.

Meridian checks scheduling every 30 seconds. Starting November 4, 2026, at 00:30
WIB, it captures once per day only after complete zero-position scans before and
after a finalized native SOL balance read. Entry lock prevents concurrent
ordinary automatic screening deployment during the observation. External/manual
wallet activity cannot be atomically locked with the RPC scans.

Open positions and unavailable evidence retry every ten minutes. Attempt state
and successful captures persist atomically in `wallet-snapshots.json`. No catch-up
balance is assigned to a previous date. If a whole day is missed, the next day's
successful observation is a multi-day change, explicitly labeled with its prior
snapshot date. Different wallets receive separate baselines. The first successful
capture is baseline; November 5 is the first intended daily change. A missed
November 4 baseline delays that comparison rather than inventing a balance.

The dashboard reads the ledger; it does not need to be open for capture. Meridian
must be running. Keep the ledger when moving/restoring this instance.

Verification: scheduler/retry persistence, no duplicate capture, baseline/deltas,
missing-day behavior, wallet identity and invalid balance tests passed. Dashboard
client/server TypeScript and production build passed. Scheduled live capture is
not testable before the first due time without falsifying the production ledger.
