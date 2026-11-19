# Browser PNG P&L cards

The dashboard uses one local Canvas renderer (`PnlCard.tsx`) for 1080×1080
cards. Performance uses the selected day's API summary. Its win rate is
wins / closed trades, matching the performance read model; no P&L is recalculated.
Trade cards use the same settlement fields as the drawer and block while detail
is fetching, failed, missing, or mismatched to the requested close attempt.
Missing numeric values remain unavailable. Downloads revoke their object URLs.

Wallet export uses the exact daily change displayed by the calendar. Following
operator approval, existing raw `delta_lamports` is supported; deposits and
withdrawals therefore count as balance changes. If the API supplies a valid
`adjusted_delta_lamports`, the calendar and export both use it. No capital-flow
correction is calculated in the renderer. A captured day, previous comparison
and finite daily change are required; baseline and missing days cannot export
a zero result. The image labels this value “Daily wallet change”, not realized
ledger profit. SOL is rounded to three decimals for the image only.

Build/typecheck and diff whitespace checks are required. No browser runner is
installed in the current environment; actual download and visual validation
(profit/loss, long labels and large values) remain to be performed in a browser.
