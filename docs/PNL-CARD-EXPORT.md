# Browser PNG P&L cards

Use **Preview card** or **Download PNG** on a closed trade, a performance day,
or a captured wallet day. The preview and download share the same 2000×2000
PNG. A changed record, currency or result invalidates an open preview. The
renderer (`PnlCard.tsx`) uses locally bundled fonts and an astronaut illustration
(`PnlArtwork.ts`, `pnl-astronaut.webp`). The header shows Meridian, Solana DLMM
and the WIB date. The image has no promotional footer, external links or QR code.

Trade cards lead with the settled percentage and include realized P&L in the
selected unit, hold duration, exit type and WIB close time. If no percentage
is available the amount is the headline. Both actions are disabled while the
detail is fetching, failed, missing, or mismatched to the requested close attempt.

Performance cards use the selected day's net realized P&L in SOL or USD and the
API summary for closed trades, wins, losses and win rate (wins / closed trades).
The segmented bar shows wins, flat closes and losses, with at most 48 segments.
Incomplete settlements cannot be exported. The renderer does not recalculate P&L.

Wallet export uses the exact daily change displayed by the calendar. Following
operator approval, existing raw `delta_lamports` is supported; deposits and
withdrawals therefore count as balance changes. If the API supplies a valid
`adjusted_delta_lamports`, the calendar and export both use it. No capital-flow
correction is calculated in the renderer. A captured day, previous comparison
and finite daily change are required; baseline and missing days cannot export
a zero result. The image labels this value “Daily wallet change” and includes
the change percentage, report date and WIB capture time. It does not expose the
total wallet balance. SOL amounts use up to nine decimals, USD uses cents, and
very small nonzero amounts keep their sign and significant digits.

For verification, build the client and check all three exports on mobile and
desktop. Confirm positive, negative, flat and very small values, long names,
the win/loss breakdown, and that downloaded PNG bytes match the preview.
