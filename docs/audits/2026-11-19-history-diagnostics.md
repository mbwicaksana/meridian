# Historical availability proof and diagnostics

Live checks on 19 November 2026 returned HTTP 200:

| Trade | Close UTC | Included candles | Provider page rows | Internal missing minutes |
| --- | --- | ---: | ---: | ---: |
| TIPPED-SOL / 6pALnH2dno1MV6VNjLAwaRyA3SYxp9L96HTktG5ShNvb | Sep 19 23:14:54 | 123 | 471 | 14 |
| Mimi-SOL / CAVvBMYbQXpwwR2QY6P2Kr6YcRUvqHsrRKrzcUNqCPVH | Oct 19 16:15:44 | 119 | 461 | 32 |
| DCI-SOL / Ek8cHjiUyFsNFSNvXXwVuo6DKCXnbG3gqgT1XA7d9XNh | Nov 18 11:09:53 | 120 | 625 | 6 |

All three reached deployment in one provider page. These observations do not
support a blanket assertion that old trades are unavailable on the free API.
The DCI row is a different, later trade than the original preview position.
Raw TIPPED response: /tmp/opencode/old-trade-provider-proof.json. Versioned
runtime cache retains per-request timestamps, cursor, HTTP status, response ID,
row count and oldest/newest candle timestamps.

Six-page budgets now persist a cursor and accumulated candles and continue in
subsequent batches automatically while the detail remains open. Provider empty
pages retain their complete response. Rate limits and transient network/server
errors retry up to three attempts with backoff; exhausted requests preserve the
checkpoint and offer retry rather than claiming historical exhaustion. Old
cache schema is refetched, avoiding permanently cached partial results.

Internal missing-minute intervals are counted separately from leading truncated
history. They are explicitly unverified no-trade minutes, not proven inactivity.
No claim of swap-level no-trade verification is made. A passing mock integration
test verifies 429 retry, six-page continuation, retained partial data and empty
response evidence. Live provider checks prove availability for the rows above;
they do not exercise real rate-limit or exhaustion conditions.
