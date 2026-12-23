# Config-driven deployment capacity

## Wallet Calendar allocation

Example `user-config.json` settings for three fixed slots:

```json
{
  "fixedSlotAllocation": {"enabled":true, "baseline":"wallet_calendar"},
  "walletCalendarIntervalMin": 5,
  "activePositionTierSizingEnabled": false,
  "maxPositions": 3,
  "maxDeployAmount": 10,
  "gasReserve": 0.15,
  "deployAmountSol": 0.3,
  "firstExposureSizing": {"enabled":true, "tokenAgeHoursBelow":24, "sizeMultiplier":0.5}
}
```

`wallet_calendar_allocation` uses the latest successful [Wallet Calendar](WALLET-CALENDAR.md)
capture for the signing wallet. Order by actual `captured_at`, including on
restart, and use gross native lamports. Meridian checks every five minutes.
Only a verified zero-position capture updates the calendar and sizing together;
it includes transfers and realized changes reflected in the finalized balance.
While positions remain open, keep the last verified amount. Missing, corrupt, future or conflicting
evidence blocks automatic entry rather than switching sizing modes.

1. Slot = floor to 0.01 SOL of `min(captured SOL / maxPositions, maxDeployAmount)`.
2. Target = floor to 0.01 SOL of `slot × exposure multiplier`.
3. Available = floor to 0.01 SOL of `live SOL − other reservations − gasReserve`.
   Use the smaller of target and available. Reject below the minimum; never round up.

A 30 SOL capture and three slots allow 5, 10 and 10 SOL when only the first
position qualifies for half size. The unallocated 5 SOL stays free before costs.
The gas reserve is enforced against actual funds, not subtracted from the
calendar twice. The executor rechecks the anchor, config and funds before
signing, including reconciled replacements. An authenticated manual amount
uses the explicit override path and still has to fit the hard cap and free SOL.

## Other modes

When `fixedSlotAllocation` is absent or disabled, `activePositionTierSizingEnabled:false`
divides free SOL after gas by remaining slots. `maxPositions` must be a positive
safe integer. Legacy tier sizing (`true`) requires eight positions and cannot
be combined with fixed slots. Reserved deployments consume slots in every mode.
Open positions are not resized.
