# Entry tightening

Live settings: user-config.json minOrganic=60, minPoolVolume=500,
stopLossCooldownMinutes=60; gmgn-config.json maxBotDegenRate=0.75.
minVolume remains the existing 3000 setting; minPoolVolume is a separate pool
window USD floor, applied to the source's selected window (not a 24h volume).

Shortlist admission checks organic and pool volume. Fresh executor preflight
rechecks pool volume and the token cooldown. Cooldown uses recorded_at of any
STOP_LOSS for the same base mint in durable trade-history/index.json, including
other pools; UNKNOWN is not treated as SL. History read failure blocks entry
when cooldown is enabled. A completed accounting record is required to recognize
a historical SL. Defaults for the two new settings are zero (disabled).

Screening reload supports the new settings; restart loads the GMGN config.
Organic is checked using the normalized candidate score, not a missing raw
pool field. Filter snapshots include both new settings for future analysis.
