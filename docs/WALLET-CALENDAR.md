# Wallet Calendar

Open `/wallet-calendar` to see the last verified native SOL balance, its
capture time and daily changes. Unconverted tokens and locked rent are not
included. Recorded transfers since the last capture are shown separately.

Meridian checks every five minutes around the clock, including during entry
blackout. `walletCalendarIntervalMin` defaults to 5 and accepts positive whole
divisors of 60. Restart after editing it. A 30-second heartbeat and screening
share one check per interval. On startup, sizing first reads the last saved
balance. Screening waits for a due check before calculating its next slot.

Each capture requires two complete, independent RPC position scans for the
same wallet, one before and one after the finalized native balance read.
Open positions, pending settlement, unresolved deployment, concurrent wallet
activity, stale slots and unavailable evidence leave the last capture intact.
Exits retain priority. External wallet activity cannot be locked by Meridian.

Only the latest successful observation for each wallet and WIB day is kept
in `wallet-snapshots.json`. The replacement is atomic; repeated captures update
the day's balance and time, not the number of days. Each daily change is relative
to the previous available day's last capture, excluding recorded deposits and
withdrawals in that interval. The first day is the baseline. No backfill is
invented if the wallet never becomes flat during a day. A capture after midnight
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
