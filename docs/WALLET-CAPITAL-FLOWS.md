# Wallet capital flows

Use Wallet Calendar → Record deposit / withdrawal to submit a finalized direct
SOL transfer signature. RPC verifies amount, direction, wallet and block time.
Only system transfers plus optional compute-budget and durable nonce advancement instructions are accepted;
inner instructions, swaps and LP transactions are rejected. Each signature can be
recorded once. This is operator-classified external capital, not automatic discovery.
Batch payouts are supported: transfers unrelated to the snapshot wallet are ignored.
Only the snapshot wallet's net transferred SOL is recorded; nonce withdrawals and
other balance-changing system instructions remain rejected.
All external transfers must be recorded for accurate corrections.

The API subtracts recorded deposits and adds recorded withdrawals over
`(previous captured_at, current captured_at]`, scoped to the snapshot wallet.
This supports delayed snapshots and multi-day gaps. Fees remain wallet expenses.
Snapshots and trading ledgers are untouched. Calendar and PNG share the API's
adjusted daily change; baseline remains unavailable. Raw total is explicitly labeled.
Entries persist atomically in ignored `wallet-capital-flows.json` (mode 0600).
There is no edit/delete UI in this release; back up this file before operator
correction of a misclassified external transfer. No automatic transfers or trades
are submitted by this feature.

Validation: dashboard build/typecheck, interval and verification tests, diff check.
Browser visual and real RPC transfer submission remain untested without a supplied
external transfer signature. Unit tests use fixtures and do not write the live ledger.
