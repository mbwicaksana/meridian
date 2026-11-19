# Meridian v2.3.4 Deploy Inclusion Reliability PRD

## Status

- Release: v2.3.4 reliability patch
- Decision date: 2026-09-03
- Config migration: none
- Persistent schema migration: none

## Problem

On 2026-09-02, 14 of 35 transactions that reached the deploy submission path
expired without landing. Five consecutive GPRO-SOL transactions were accepted
by the primary RPC, remained absent from transaction history, and crossed their
last valid block height before a sixth transaction finalized. The successful
transaction paid only the 10,000-lamport base fee for two signatures and had no
compute-unit price instruction.

The existing deploy path obtains a `finalized` blockhash, delegates a bounded
resend to one RPC, and has no deploy-specific rebuild retry. The LLM session lock
correctly blocks a second call on the same pool, but that also means transaction
infrastructure cannot recover within the call after an expired transaction is
proved unlanded.

## Goals

1. Increase the probability that a valid deploy transaction reaches a leader.
2. Use a fresh `confirmed` blockhash while retaining finalized settlement
   authority.
3. Broadcast identical signed bytes through independent configured RPC paths.
4. Rebuild a standard deploy only after the prior signature is definitively
   expired and absent.
5. Keep retries deterministic, bounded, journaled, and internal to the
   transaction layer.

## Non-Goals

1. Guaranteeing that every Solana transaction lands.
2. Removing or weakening the LLM session-level duplicate-pool lock.
3. Retrying ordinary timeouts, send errors, or unresolved submissions with a
   new signature.
4. Rebuilding wide-range multi-transaction deploy phases after expiry.
5. Changing screening, sizing, range, risk, or exit policy.
6. Adding operator configuration or changing persistent ledger schemas.

## Policy

### Priority Fee

For each newly built deploy transaction:

1. Query recent prioritization fees from the primary RPC.
2. Select the nearest-rank 75th percentile of valid non-negative observations.
3. Clamp the compute-unit price to 5,000-100,000 micro-lamports per compute unit.
4. Use 5,000 micro-lamports when estimation is unavailable.
5. Preserve an SDK-provided compute-unit limit and add exactly one
   `SetComputeUnitPrice` instruction before normal instructions.
6. Fail closed if a deploy transaction already contains a compute-unit price or
   is a versioned transaction that cannot be safely augmented.

The maximum additional fee remains bounded by the transaction compute limit.
At the observed GPRO limit of 262,641 compute units, the maximum is approximately
26,265 lamports, or 0.000026265 SOL.

### Blockhash and Confirmation

Acquire each new blockhash with `confirmed` commitment. Sign and journal the
exact blockhash and last-valid block height. Confirmation and position-state
authority remain `finalized`.

### Same-Signature Broadcast

After durable journaling, broadcast the same serialized transaction through the
primary RPC and optional `RPC_URL_FALLBACK`. Continue bounded rebroadcast rounds
while confirmation remains pending and the blockhash remains valid. Every RPC
must receive byte-identical data and return either the locally derived signature
or an error. A mismatched signature is a hard failure.

The application owns rebroadcast timing; RPC-internal `maxRetries` is zero.
Rebroadcast does not create a new signature, attempt, position, or policy
authorization.

### Rebuild Retry

Standard `create_and_add_liquidity` deploys may create at most two replacement
signatures inside the same `deploy_position` call. Before each replacement:

1. Every prior signature for the phase must have null historical status.
2. Finalized block height must be strictly greater than each signature's last
   valid block height.
3. Finalized transaction-history lookup for each signature must be null.
4. The expected position account must be absent at finalized commitment.
5. A fresh definitive RPC wallet scan, observed after transaction evidence,
   must not contain the expected position.
6. Blackout, daily-cap, wallet balance, sizing-config, and token-age policy
   checks must run again.

Any RPC error, malformed evidence, present position, non-null signature status,
non-null transaction, stale/incomplete scan, or policy change blocks rebuild and
leaves the submission ambiguous.

Wide-range `create_position` and `add_liquidity` phases do not rebuild after
expiry in this patch because the v1 exposure ledger does not persist chunk
identity. They still receive priority fees, confirmed blockhashes, and
same-signature multi-RPC rebroadcast.

## Safety Invariants

1. A signature, blockhash, validity height, role, and expected position are
   durably journaled before any RPC send.
2. No new signature is created while a prior signature can still land.
3. Replacements retain the same exposure attempt, expected position keypair,
   signer set, role, amount, and wallet deployment lease.
4. Every replacement receives fresh pre-sign policy and balance authorization.
5. A successful or potentially successful prior signature permanently prevents
   rebuilding that phase.
6. Finalized nonzero position evidence remains required before exposure
   confirmation.
7. Same-signature rebroadcast is idempotent and bounded.
8. Priority fee selection is deterministic and bounded.
9. The LLM still receives one tool result and cannot bypass its per-pool lock.
10. Logs never expose RPC URLs or credentials.

## Implementation Scope

1. Add a pure deploy transaction helper for fee selection, compute-budget
   augmentation, same-signature broadcasting, and strict expired-unlanded
   evidence classification.
2. Integrate the helper into `tools/dlmm.js` without changing deploy admission or
   finalized exposure confirmation.
3. Add one focused network-free test suite and update existing source-order
   integration assertions.
4. Add changelog and rollout records for this reliability patch.

## Test Matrix

1. Priority percentile, floor, cap, fallback, and malformed observations.
2. Existing compute-unit limit is preserved; one price instruction is prepended.
3. Duplicate price instruction and versioned augmentation fail closed.
4. Primary and fallback receive byte-identical signed bytes.
5. Signature mismatch fails immediately.
6. Rebroadcast rounds are bounded and stop on confirmation.
7. Confirmed blockhash acquisition and finalized confirmation remain distinct.
8. Height equal to last-valid height is not expired.
9. Null status plus exceeded finalized height, null transaction, absent account,
   and fresh complete wallet scan allows standard rebuild.
10. Any ambiguous or present evidence refuses rebuild.
11. Standard deploy permits at most two replacement signatures.
12. Wide-range deploy never performs a rebuild retry.
13. Journal-before-send and finalized nonzero-liquidity contracts remain green.

## Acceptance Criteria

1. Focused and full tests pass.
2. `git diff --check` passes.
3. Review confirms no unresolved double-deploy or partial-wide-range path.
4. Runtime restarts under the existing `meridian:0.0` tmux owner.
5. Post-restart logs show live startup, pollers, and schedules without startup
   errors.
6. Subsequent monitoring records deploy inclusion and expiry outcomes; no claim
   of guaranteed zero failure is made.
