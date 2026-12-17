import { ComputeBudgetProgram, PACKET_DATA_SIZE, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { setTimeout as delay } from 'node:timers/promises';
import { closePriceFloor, closePriorityConfig } from './close-priority.js';
import {
  applyDeployPriorityFee, boundedDeployPriorityFeeObservations, deployWritableAccountKeys,
  selectDeployPriorityFeeMicroLamports, withDeployRpcTimeout,
} from './deploy-transaction-reliability.js';

function fitsPacket(tx) {
  try { return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= PACKET_DATA_SIZE; }
  catch { return false; }
}

// Inspect the actual SDK output. The SDK may narrow a range to nonempty bins
// or split wide positions. Only skip the standalone claim for a complete plan.
export function canCloseAtomically(plan, pool, position, owner, data) {
  const tx = Array.isArray(plan) ? plan.length === 1 && plan[0] : plan;
  if (!(tx instanceof Transaction) || !fitsPacket(tx)) return false;
  try {
    const steps = tx.instructions.filter(i => i.programId.equals(pool.program.programId))
      .map(ix => ({ ix, ...pool.program.coder.instruction.decode(ix.data) }));
    const [remove, claim] = steps, close = steps.at(-1);
    if (remove?.name !== 'removeLiquidityByRange2' || claim?.name !== 'claimFee2' ||
        close?.name !== 'closePositionIfEmpty' || steps.slice(2,-1).some(s => s.name !== 'claimReward2')) return false;
    const { fromBinId: lo, toBinId: hi, bpsToRemove } = remove.data;
    return bpsToRemove === 10000 && Number.isInteger(lo) && Number.isInteger(hi) &&
      lo >= data.lowerBinId && hi <= data.upperBinId && lo <= hi &&
      claim.data.minBinId === lo && claim.data.maxBinId === hi &&
      data.positionBinData.every(bin => String(bin.positionLiquidity) === '0' || (bin.binId >= lo && bin.binId <= hi)) &&
      [remove, claim].every(s => s.ix.keys.some(k => k.pubkey.equals(pool.pubkey))) &&
      steps.every(s => s.ix.keys.some(k => k.isWritable && k.pubkey.equals(position)) &&
        s.ix.keys.some(k => k.isSigner && k.pubkey.equals(owner)));
  } catch { return false; }
}

function rpcFailure(error) {
  const message = String(error?.message ?? '');
  if (/blockhash not found/i.test(message)) return 'blockhash_not_found';
  if (/minimum context slot/i.test(message)) return 'context_slot_behind';
  if (/429|too many requests|rate limit/i.test(message)) return 'rate_limited';
  if (/simulation failed/i.test(message)) return 'simulation_failed';
  if (/timeout|timed out/i.test(message)) return 'timeout';
  if (/already (?:been )?processed/i.test(message)) return 'already_processed';
  return Number.isInteger(error?.code) ? `rpc_${error.code}` : 'transport_error';
}

async function broadcastClose(connection, tx, [wallet], { minContextSlot, assertCurrent = () => {},
  sleep = delay, beforeSend = () => {}, shouldRebroadcast = () => true, microLamports, onEvent = () => {} }) {
  let raw, signature;
  try {
    assertCurrent();
    tx.sign(wallet);
    raw = tx.serialize();
    signature = bs58.encode(tx.signature);
    beforeSend(signature, tx.lastValidBlockHeight, microLamports);
  } catch (error) { throw Object.assign(error, { beforeBroadcast: true }); }
  const options = { skipPreflight: false, preflightCommitment: 'confirmed', minContextSlot, maxRetries: 0 };
  const rpc = request => withDeployRpcTimeout(request, { timeoutMs: 3500, message: 'Close RPC timeout' });
  // A progressing finalized height, not a fixed number of sends, bounds the
  // retry window. If RPC stalls, leave the signed attempt pending for recovery.
  let deadline = Date.now() + 120_000, lastHeight = -1, cancelled = false, sends = 0, slotLag = false;
  const emit = (stage, outcome) => {
    try { onEvent({ stage, outcome, signature, expiry: tx.lastValidBlockHeight, height: lastHeight < 0 ? null : lastHeight, minContextSlot, sends, microLamports }); }
    catch { /* telemetry never authorizes a replacement */ }
  };
  try {
    for (let round = 0; Date.now() < deadline; round++) {
      if (round) {
        await sleep(slotLag && round === 1 ? 250 : round <= 2 ? 700 : round <= 5 ? 1500 : 2500);
        const statuses = await rpc(() => connection.getSignatureStatuses([signature], { searchTransactionHistory: true }))
          .catch(error => { emit('status', rpcFailure(error)); return null; });
        const status = statuses?.value?.[0];
        if (status?.confirmationStatus === 'finalized' || status?.confirmationStatus === 'confirmed') {
          if (status.err === null) { emit('status', status.confirmationStatus); return signature; }
          if (status.confirmationStatus === 'finalized' && status.err) throw new Error(`Close transaction failed: ${JSON.stringify(status.err)}`);
        }
        if (status !== null) continue;
        const height = await rpc(() => connection.getBlockHeight('finalized'))
          .catch(error => { emit('height', rpcFailure(error)); return null; });
        if (!Number.isSafeInteger(height) || height < 0 || height < lastHeight) continue;
        if (height > lastHeight) { lastHeight = height; deadline = Date.now() + 120_000; }
        if (height > tx.lastValidBlockHeight) {
          emit('height','expired');
          throw Object.assign(new Error(`Signature ${signature} has expired: block height exceeded.`), {
            finalizedExpiry: true, microLamports, conditionEnded: cancelled,
          });
        }
        if (cancelled) continue;
        const valid = shouldRebroadcast();
        if (valid === false) { cancelled = true; emit('rebroadcast','condition_ended'); }
        if (valid !== true) continue;
      }
      assertCurrent();
      let accepted;
      sends++;
      try { accepted = await rpc(() => connection.sendRawTransaction(raw, options)); }
      catch (error) {
        const failure = rpcFailure(error);
        emit('send', failure);
        // A lagging preflight bank may not yet know the fresh hash. Keep the
        // same signed bytes and context floor instead of chasing a newer slot.
        slotLag = failure === 'context_slot_behind' || failure === 'blockhash_not_found';
        if (slotLag) continue;
        // Only the first, explicit RPC simulation rejection proves no send.
        if (!round && !error.signature && !error.txid && !error.tx && /transaction simulation failed/i.test(error.message)) {
          throw Object.assign(error, { beforeBroadcast: true });
        }
        continue;
      }
      if (accepted !== signature) { emit('send','signature_mismatch'); throw new Error('Close signature mismatch'); }
      emit('send','accepted');
    }
    throw new Error('Close confirmation deadline exceeded');
  } catch (error) {
    if (!error.beforeBroadcast) error.signature = signature;
    throw error;
  }
}

// Refresh SDK-built transactions immediately before signing. Never re-sign an
// ambiguous submitted transaction: only explicit preflight rejection is retried.
export async function sendFreshCloseTransaction(connection, transaction, wallet, send = broadcastClose, options = {}) {
  let microLamports;
  if (transaction instanceof Transaction && !(options.standaloneClaim && transaction.instructions.some(i =>
    i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 3))) {
    try {
      const policy = closePriorityConfig(options.policy);
      const standalone = options.standaloneClaim === true;
      const fees = await boundedDeployPriorityFeeObservations(() => connection.getRecentPrioritizationFees({
        lockedWritableAccounts: deployWritableAccountKeys(transaction),
      }), { timeoutMs: 500 });
      microLamports = selectDeployPriorityFeeMicroLamports(fees, standalone ? {} : {
        minimum: closePriceFloor(policy, options.kind, options.retry),
        maximum: policy.maxMicroLamports, percentile: policy.percentile,
      });
      // Replace, rather than stack, any SDK-provided price. Keep its CU limit.
      const original = transaction.instructions;
      transaction.instructions = original.filter(i => !i.programId.equals(ComputeBudgetProgram.programId) || i.data[0] !== 3);
      applyDeployPriorityFee(transaction, microLamports);
      if (standalone && !fitsPacket(transaction)) transaction.instructions = original;
    } catch (error) { throw Object.assign(error, { beforeBroadcast:true }); }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const commitment = options.minContextSlot ? { commitment: 'confirmed', minContextSlot: options.minContextSlot } : 'confirmed';
    const contextual = typeof connection.getLatestBlockhashAndContext === 'function';
    const response = await withDeployRpcTimeout(() => contextual ? connection.getLatestBlockhashAndContext(commitment)
      : connection.getLatestBlockhash(commitment))
      .catch(error => { throw Object.assign(error, { beforeBroadcast: true }); });
    const block = contextual ? response?.value : response;
    const minContextSlot = contextual ? response?.context?.slot : options.minContextSlot;
    if ((contextual && (!Number.isSafeInteger(minContextSlot) || minContextSlot < (options.minContextSlot ?? 1))) ||
        !block?.blockhash || !Number.isSafeInteger(block.lastValidBlockHeight) || block.lastValidBlockHeight <= 0) {
      throw Object.assign(new Error('Invalid close blockhash or expiry'), {beforeBroadcast:true});
    }
    transaction.recentBlockhash = block.blockhash;
    transaction.lastValidBlockHeight = block.lastValidBlockHeight;
    transaction.feePayer = wallet.publicKey;
    transaction.signatures = [];
    try {
      return await send(connection, transaction, [wallet], { ...options, minContextSlot, microLamports, commitment: "confirmed", preflightCommitment: "confirmed" });
    } catch (error) {
      const message = String(error?.message || "").toLowerCase();
      if (attempt === 0 && !error.signature && !error.txid && !error.tx &&
          message.includes("transaction simulation failed") && message.includes("blockhash not found")) continue;
      throw error;
    }
  }
}
