# Wallet calendar

Capture native SOL balance daily at 00:30 Asia/Jakarta, starting 2026-11-04.
First successful capture establishes baseline; first change can appear Nov 05.
Retry open positions, incomplete scans and RPC errors every ten minutes, with
durable retry status across restarts. Require complete fresh zero-position scans
before and after balance read. No forced closures. Store integer lamports and
wallet identity; never combine different wallets. Missed historical days are not
backfilled with current balance. Retry within the scheduled day; next day's
schedule supersedes an uncaptured day, which displays as missing.

Calendar uses Performance styling on its own Wallet Calendar page. Show actual
capture time, balance SOL, change since preceding successful snapshot, percent,
and cumulative change. Gaps are explicitly multi-day changes. Deposits and
withdrawals count as change, without adjustment. Native SOL only, excluding
tokens, wrapped SOL and rent locked in accounts. Sampler runs in Meridian;
dashboard need not be open. Restart/offline gaps must be visible.

Verify scheduling boundaries, retries, persistence, missing scans, wallet change,
balance deltas and calendar build. No live transactions in tests.
