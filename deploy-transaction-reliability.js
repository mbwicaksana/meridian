import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";

export const DEPLOY_PRIORITY_FEE_MIN_MICRO_LAMPORTS = 5_000;
export const DEPLOY_PRIORITY_FEE_MAX_MICRO_LAMPORTS = 100_000;
export const DEPLOY_PRIORITY_FEE_PERCENTILE = 75;
export const DEPLOY_REBROADCAST_DELAYS_MS = Object.freeze([0, 2_000, 4_000, 8_000, 16_000]);
export const DEPLOY_RPC_SEND_TIMEOUT_MS = 5_000;
export const DEPLOY_FEE_ESTIMATE_TIMEOUT_MS = 2_000;
export const DEPLOY_RPC_READ_TIMEOUT_MS = 10_000;
export const DEPLOY_CONFIRMATION_TIMEOUT_MS = 120_000;
export const DEPLOY_STANDARD_MAX_REPLACEMENTS = 2;

export async function withDeployRpcTimeout(request, {
  timeoutMs = DEPLOY_RPC_READ_TIMEOUT_MS,
  message = "Deploy RPC request timed out",
} = {}) {
  let timeout;
  const operation = Promise.resolve().then(request);
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

export async function boundedDeployPriorityFeeObservations(request, {
  timeoutMs = DEPLOY_FEE_ESTIMATE_TIMEOUT_MS,
} = {}) {
  let timeout;
  try {
    return await Promise.race([
      Promise.resolve().then(request).catch(() => []),
      new Promise(resolve => { timeout = setTimeout(() => resolve([]), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

export function selectDeployPriorityFeeMicroLamports(observations, {
  percentile = DEPLOY_PRIORITY_FEE_PERCENTILE,
  minimum = DEPLOY_PRIORITY_FEE_MIN_MICRO_LAMPORTS,
  maximum = DEPLOY_PRIORITY_FEE_MAX_MICRO_LAMPORTS,
} = {}) {
  const fees = Array.isArray(observations)
    ? observations.map(item => Number(item?.prioritizationFee)).filter(Number.isSafeInteger).filter(value => value >= 0).sort((a, b) => a - b)
    : [];
  const selected = fees.length === 0
    ? minimum
    : fees[Math.ceil((percentile / 100) * fees.length) - 1];
  return Math.min(maximum, Math.max(minimum, selected));
}

export function applyDeployPriorityFee(transaction, microLamports) {
  if (transaction instanceof VersionedTransaction) {
    throw new Error("Versioned deploy priority-fee augmentation is unsupported.");
  }
  if (!(transaction instanceof Transaction)) {
    throw new Error("Deploy transaction must be a legacy Transaction.");
  }
  const computeInstructions = transaction.instructions.filter(instruction => instruction.programId.equals(ComputeBudgetProgram.programId));
  const types = computeInstructions.map(instruction => ComputeBudgetInstruction.decodeInstructionType(instruction));
  if (types.includes("SetComputeUnitPrice")) {
    throw new Error("Deploy transaction already contains a compute-unit price instruction.");
  }
  transaction.instructions = [
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
    ...transaction.instructions,
  ];
  return transaction;
}

export function deployWritableAccountKeys(transaction) {
  if (!(transaction instanceof Transaction)) return [];
  const keys = new Map();
  for (const instruction of transaction.instructions) {
    for (const key of instruction.keys) {
      if (key.isWritable) keys.set(key.pubkey.toString(), key.pubkey);
    }
  }
  return [...keys.values()].slice(0, 128);
}

export async function broadcastAndConfirmDeployTransaction({
  connections,
  rawTransaction,
  signature,
  blockhash,
  lastValidBlockHeight,
  delaysMs = DEPLOY_REBROADCAST_DELAYS_MS,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  sendTimeoutMs = DEPLOY_RPC_SEND_TIMEOUT_MS,
  confirmationTimeoutMs = DEPLOY_CONFIRMATION_TIMEOUT_MS,
  onSendObservation = () => {},
}) {
  if (!Array.isArray(connections) || connections.length === 0) throw new Error("At least one deploy RPC connection is required.");
  const sendRound = async round => {
    const sends = await Promise.all(connections.map(async (connection, rpcIndex) => {
      let timeout;
      const send = connection.sendRawTransaction(rawTransaction, { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 0 })
        .then(async returnedSignature => {
          if (returnedSignature !== signature) throw new Error("RPC returned a signature that differs from the journaled transaction");
          try { await onSendObservation({ rpcIndex, round, outcome: "accepted" }); } catch { /* telemetry only */ }
          return { accepted: true, error: null };
        })
        .catch(async error => {
          const message = String(error?.message || error || "");
          if (/already been processed|already confirmed/i.test(message)) {
            try { await onSendObservation({ rpcIndex, round, outcome: "accepted", detail: "already_processed" }); } catch { /* telemetry only */ }
            return { accepted: true, error: null };
          }
          try { await onSendObservation({ rpcIndex, round, outcome: "send_error", detail: message.slice(0, 160) }); } catch { /* preserve send failure */ }
          return { accepted: false, error };
        });
      const timedOut = new Promise(resolve => {
        timeout = setTimeout(async () => {
          const error = new Error(`Deploy RPC send timed out after ${sendTimeoutMs}ms`);
          try { await onSendObservation({ rpcIndex, round, outcome: "send_error", detail: error.message }); } catch { /* telemetry only */ }
          resolve({ accepted: false, error });
        }, sendTimeoutMs);
      });
      const result = await Promise.race([send, timedOut]);
      clearTimeout(timeout);
      return result;
    }));
    if (sends.some(item => String(item.error?.message).includes("differs from the journaled transaction"))) {
      throw sends.find(item => String(item.error?.message).includes("differs from the journaled transaction")).error;
    }
    if (!sends.some(item => item.accepted)) {
      const error = sends.find(item => item.error)?.error || new Error("All deploy RPC sends failed.");
      // Only the first broadcast, rejected explicitly by EVERY RPC, proves no
      // submission. A timeout or rejection after an accepted round is ambiguous.
      if (round === 0 && sends.every(item => item.error &&
          /transaction simulation failed/i.test(String(item.error.message)) &&
          !item.error.signature && !item.error.txid && !item.error.tx)) {
        error.definitePreflightRejection = true;
      }
      // Once a previous round was accepted, a rebroadcast rejection cannot
      // establish that the original transaction failed. Keep waiting for the
      // authoritative confirmation, finalized expiry, or bounded deadline.
      if (round === 0) throw error;
    }
  };

  await sendRound(0);
  const confirmation = Promise.any(connections.map(connection => (
    connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "finalized")
  ))).then(value => ({ state: "fulfilled", value }), error => ({ state: "rejected", error: error?.errors?.[0] || error }));
  let completed = false;
  const expiry = (async () => {
    while (!completed) {
      await sleep(1_000);
      if (completed) return { state: "cancelled" };
      try {
        if (await withDeployRpcTimeout(() => connections[0].getBlockHeight("finalized")) > lastValidBlockHeight) {
          return { state: "rejected", error: new Error(`Signature ${signature} has expired: block height exceeded.`) };
        }
      } catch { /* confirmation remains authoritative while height is unavailable */ }
    }
    return { state: "cancelled" };
  })();
  let deadlineTimer;
  const deadline = new Promise(resolve => {
    deadlineTimer = setTimeout(() => resolve({ state: "rejected", error: new Error("Deploy confirmation deadline exceeded.") }), confirmationTimeoutMs);
  });
  const completion = Promise.race([confirmation, expiry, deadline]).finally(() => {
    completed = true;
    clearTimeout(deadlineTimer);
  });
  for (let round = 1; round < delaysMs.length; round++) {
    const gate = await Promise.race([
      completion,
      sleep(delaysMs[round]).then(() => ({ state: "delay" })),
    ]);
    if (gate.state === "fulfilled") return gate.value;
    if (gate.state === "rejected") throw gate.error;
    await sendRound(round);
  }

  const result = await completion;
  if (result.state === "rejected") throw result.error;
  return result.value;
}

export function classifyExpiredUnlandedDeployEvidence({
  transactions,
  statuses,
  finalizedTransactions,
  finalizedBlockHeight,
  expectedPositionAccount,
  walletScan,
  wallet,
  poolAddress,
  baseMint,
  positionAddress,
  evidenceObservedAt,
  remainingCapacity,
}) {
  if (!Array.isArray(transactions) || transactions.length === 0 || transactions.some(tx => (
    typeof tx?.signature !== "string" || !Number.isSafeInteger(tx?.lastValidBlockHeight) || tx.lastValidBlockHeight < 0
  ))) return { retry: false, reason: "missing_or_invalid_transactions" };
  if (!Array.isArray(statuses) || statuses.length !== transactions.length || statuses.some(status => status !== null)) {
    return { retry: false, reason: "signature_status_not_absent" };
  }
  if (!Number.isSafeInteger(finalizedBlockHeight) || transactions.some(tx => finalizedBlockHeight <= tx.lastValidBlockHeight)) {
    return { retry: false, reason: "blockhash_not_expired" };
  }
  if (!Array.isArray(finalizedTransactions) || finalizedTransactions.length !== transactions.length || finalizedTransactions.some(value => value !== null)) {
    return { retry: false, reason: "finalized_transaction_not_absent" };
  }
  if (expectedPositionAccount !== null) return { retry: false, reason: "expected_position_present_or_unverifiable" };
  const evidenceTime = Date.parse(evidenceObservedAt);
  const scanObservedAt = Date.parse(walletScan?.source_observed_at || walletScan?.observed_at || "");
  if (walletScan?.complete !== true || walletScan.partial !== false || walletScan.scan_complete !== true || walletScan.source !== "rpc" || walletScan.wallet !== wallet
      || walletScan.protection_only === true || walletScan._wideRangeIncomplete === true
      || walletScan.error != null || walletScan.scan_error != null || !Array.isArray(walletScan.positions)
      || walletScan.total_positions !== walletScan.positions.length || !Number.isFinite(evidenceTime)
      || !Number.isFinite(scanObservedAt) || scanObservedAt < evidenceTime) {
    return { retry: false, reason: "wallet_scan_not_fresh_and_definitive" };
  }
  if (remainingCapacity !== undefined && (!Number.isSafeInteger(remainingCapacity) || walletScan.total_positions>=remainingCapacity)) {
    return { retry: false, reason: 'no_position_capacity' };
  }
  const seen=new Set();
  for (const pos of walletScan.positions) {
    if (![pos?.position,pos?.pool,pos?.base_mint ?? pos?.baseMint].every(id=>typeof id==='string' && id.trim()) || seen.has(pos.position)) {
      return {retry:false,reason:'incomplete_exposure_identity'};
    }
    seen.add(pos.position);
  }
  const conflict = walletScan.positions.some(position => position.position === positionAddress
    || position.pool === poolAddress || (position.base_mint ?? position.baseMint) === baseMint);
  return conflict
    ? { retry: false, reason: "expected_exposure_present" }
    : { retry: true, reason: "expired_unlanded" };
}
