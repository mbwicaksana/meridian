import { ComputeBudgetProgram, PACKET_DATA_SIZE, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { setTimeout as delay } from 'node:timers/promises';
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

async function broadcastClose(connection, tx, [wallet], { minContextSlot, assertCurrent = () => {},
  sleep = delay, beforeSend = () => {} }) {
  let raw, signature;
  try {
    assertCurrent();
    tx.sign(wallet);
    raw = tx.serialize();
    signature = bs58.encode(tx.signature);
    beforeSend(signature, tx.lastValidBlockHeight);
  } catch (error) { throw Object.assign(error, { beforeBroadcast: true }); }
  const options = { skipPreflight: false, preflightCommitment: 'confirmed', minContextSlot, maxRetries: 0 };
  const rpc = request => withDeployRpcTimeout(request, { timeoutMs: 3500, message: 'Close RPC timeout' });
  const deadline = Date.now() + 120_000;
  try {
    for (let round = 0; Date.now() < deadline; round++) {
      if (round) {
        await sleep(round < 5 ? 700 : 1500);
        const statuses = await rpc(() => connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).catch(() => null);
        const status = statuses?.value?.[0];
        if (status?.confirmationStatus === 'finalized' || status?.confirmationStatus === 'confirmed') {
          if (status.err === null) return signature;
          if (status.confirmationStatus === 'finalized' && status.err) throw new Error(`Close transaction failed: ${JSON.stringify(status.err)}`);
        }
        if (status !== null) continue;
        const height = await rpc(() => connection.getBlockHeight('finalized')).catch(() => null);
        if (!Number.isSafeInteger(height)) continue;
        if (height > tx.lastValidBlockHeight) {
          throw Object.assign(new Error(`Signature ${signature} has expired: block height exceeded.`), { finalizedExpiry: true });
        }
        if (![1, 2, 4, 7, 12].includes(round)) continue;
      }
      assertCurrent();
      let accepted;
      try { accepted = await rpc(() => connection.sendRawTransaction(raw, options)); }
      catch (error) {
        // Only the first, explicit RPC simulation rejection proves no send.
        if (!round && !error.signature && !error.txid && !error.tx && /transaction simulation failed/i.test(error.message)) {
          throw Object.assign(error, { beforeBroadcast: true });
        }
        continue;
      }
      if (accepted !== signature) throw new Error('Close signature mismatch');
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
  if (transaction instanceof Transaction && !transaction.instructions.some(i => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 3)) {
    const fees = await boundedDeployPriorityFeeObservations(() => connection.getRecentPrioritizationFees({
      lockedWritableAccounts: deployWritableAccountKeys(transaction),
    }), { timeoutMs: 500 });
    const original = transaction.instructions;
    applyDeployPriorityFee(transaction, selectDeployPriorityFeeMicroLamports(fees));
    if (!fitsPacket(transaction)) transaction.instructions = original;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const block = await withDeployRpcTimeout(() => connection.getLatestBlockhash(options.minContextSlot ?
      { commitment: 'confirmed', minContextSlot: options.minContextSlot } : 'confirmed'))
      .catch(error => { throw Object.assign(error, { beforeBroadcast: true }); });
    transaction.recentBlockhash = block.blockhash;
    transaction.lastValidBlockHeight = block.lastValidBlockHeight;
    transaction.feePayer = wallet.publicKey;
    transaction.signatures = [];
    try {
      return await send(connection, transaction, [wallet], { ...options, commitment: "confirmed", preflightCommitment: "confirmed" });
    } catch (error) {
      const message = String(error?.message || "").toLowerCase();
      if (attempt === 0 && !error.signature && !error.txid && !error.tx &&
          message.includes("transaction simulation failed") && message.includes("blockhash not found")) continue;
      throw error;
    }
  }
}
