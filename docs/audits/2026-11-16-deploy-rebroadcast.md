# Deploy rebroadcast recovery

WIGGLES attempt `913238f48e16f49a8640ddd810ae96ff1b8b379ab46d21f9a8fc1e1d8e09116c`
was accepted by RPC four times, then a fifth broadcast failed with Blockhash not
found. The sender aborted confirmation early, before finalized expiry evidence.

After the first accepted send, subsequent send errors now preserve the bounded
confirmation/expiry wait. Signature mismatches remain fatal. Initial send errors
retain their existing handling. Preflight commitment is explicitly confirmed,
matching blockhash acquisition. Blockhash acquisition has a bounded RPC timeout.

The existing replacement budget is two for standard create-and-add transactions.
Replacement still requires finalized height past expiry, absent signatures and
transactions, absent expected account, and a fresh complete wallet scan without
conflicting exposure. Existing token-age policy, balance and blackout checks run
before signing. A new retry check rejects an active-bin change: a fresh screening
cycle is required rather than reusing a range anchored to a stale price.

This does not add a full re-screen of indicators or all market metrics inside the
replacement loop. No fallback RPC endpoint was added. It also does not resolve
every pre-existing ambiguous ledger attempt; normal reconciliation owns those.

Failed deploy reports normalize their outcome header so PENDING and NO DEPLOY
are not presented together. Tests reproduce accepted-send/rebroadcast-rejected
followed by successful finalization and by finalized expiry. Reliability (14),
report and entry eligibility (5) tests pass.
