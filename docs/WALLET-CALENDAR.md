# Wallet Calendar

Open `/wallet-calendar` from the dashboard navigation. Styling reuses Performance
calendar cells, panels and gain/loss colors. Native SOL only; deposits and
withdrawals contribute to changes. Values exclude token holdings and locked rent.

Meridian checks scheduling every 30 seconds. At 21:00 WIB on each report date,
it captures once per report only after complete zero-position scans before and
after a finalized native SOL balance read. Entry lock prevents concurrent
ordinary automatic screening deployment during the observation. External/manual
wallet activity cannot be atomically locked with the RPC scans.

Open positions and unavailable evidence retry every ten minutes until successful,
including after midnight and across restarts. Attempt state and successful captures
persist atomically in `wallet-snapshots.json`. An unfinished report keeps its original
`report_date`; `date` and `captured_at` reflect the actual observation. Only one
report is pending at a time. If it spans another 21:00 boundary, the same balance
is not reused for a second report. If a whole day is missed, the next day's
successful observation is a multi-day change, explicitly labeled with its prior
snapshot date. Different wallets receive separate baselines. The first successful
capture is baseline; November 5 is the first intended daily change. A missed
November 4 baseline delays that comparison rather than inventing a balance.

Legacy records without `report_date` belong to the day before `date` (the old
00:30 WIB schedule). Evening records have an explicit `report_date`.
On the changeover date there can be two captures for different reports. New
records link to the previous balance by `previous_captured_at` and wallet so
transfers between the two observations are counted exactly once.

The dashboard reads the ledger; it does not need to be open for capture. Meridian
must be running. Keep the ledger when moving/restoring this instance.

With [fixed slot allocation](CONFIG-DRIVEN-CAPACITY.md) enabled, the latest
successful native balance also anchors automatic deployment size. The separate
daily loss observer uses the last capture available at midnight WIB and sums
verified LP settlements for the day. This is distinct from wallet cash flow,
which can also reflect transfers, rent, transaction fees and swaps.
