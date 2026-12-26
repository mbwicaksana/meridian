# Wallet Calendar

Open `/wallet-calendar` to see the last verified native SOL balance, its
capture time and daily changes. Unconverted tokens and locked rent are not
included. Recorded transfers since the last capture are shown separately.

The all-time **Cumulative P&L** chart starts at zero on the baseline report
and sums the same transfer-adjusted SOL changes as **Total profit**. It plots
only verified captures for the active wallet, by WIB report date. Switching
calendar months does not reset the curve. If an adjusted change is unavailable,
the chart waits for complete data rather than counting raw transfers as P&L.

**Month net** follows the month selected with the arrows. **Week net** uses
Monday–Sunday rows, limited to report dates in that month. Both totals use
transfer-adjusted changes in lamports. A week or month with no comparable
captures shows a dash, while a measured zero is shown as 0 SOL. Performance
uses the same week boundaries for closed-trade P&L in the selected currency.

Meridian captures once when the last position closes, including during an entry
blackout. An empty wallet with no baseline gets its first capture on startup.
Normal position scans and tracked close times identify the next cycle. A saved
balance survives restarts, deposits, withdrawals and midnight without another
balance check while the wallet stays empty. There is no calendar timer after
success. A failed verification retries after 30 seconds while still eligible.
Screening waits for a due capture before sizing. Live funds are checked separately
for eligible candidates and again before signing.

Each capture requires two complete, independent RPC position scans for the
same wallet, one before and one after the finalized native balance read. The
finalized slot must reach the confirmed slot observed after wallet writes finish.
Open positions, pending settlement, unresolved deployment, concurrent wallet
activity, stale slots and unavailable evidence leave the last capture intact.
Exits retain priority. External wallet activity cannot be locked by Meridian.

Only the latest successful observation for each wallet and WIB day is kept
in `wallet-snapshots.json`. The replacement is atomic; repeated captures update
the day's balance and time, not the number of days. Each daily change is relative
to the previous available day's last capture, excluding recorded deposits and
withdrawals in that interval. The first day is the baseline. No backfill is
invented for a day with no new capture. A capture after midnight
belongs to the new WIB day. The dashboard refreshes from this file every 30s.

Legacy records without `report_date` belong to the day before `date` (the old
00:30 WIB schedule). Evening records have an explicit `report_date`.
On the changeover date there can be two captures for different reports. New
records link to the previous balance by `previous_captured_at` and wallet so
transfers between the two observations are counted exactly once.

The dashboard reads the ledger; it does not need to be open for capture. Meridian
must be running. Keep the ledger when moving/restoring this instance.

With [fixed slot allocation](CONFIG-DRIVEN-CAPACITY.md) enabled, the latest
successful native balance also anchors automatic deployment size. The separate
daily loss observer uses the last capture strictly before midnight WIB and sums
verified LP settlements for the day. This is distinct from wallet cash flow,
which can also reflect transfers, rent, transaction fees and swaps.
