import assert from "node:assert/strict";
import test from "node:test";
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Keypair,
  SystemProgram,
  Transaction,
  VersionedTransaction,
  TransactionMessage,
} from "@solana/web3.js";
import {
  applyDeployPriorityFee,
  boundedDeployPriorityFeeObservations,
  broadcastAndConfirmDeployTransaction,
  classifyExpiredUnlandedDeployEvidence,
  deployWritableAccountKeys,
  selectDeployPriorityFeeMicroLamports,
  withDeployRpcTimeout,
} from "../deploy-transaction-reliability.js";

test("priority fee selects bounded p75 and falls back to the floor", () => {
  assert.equal(selectDeployPriorityFeeMicroLamports([
    { prioritizationFee: 1_000 },
    { prioritizationFee: 10_000 },
    { prioritizationFee: 25_000 },
    { prioritizationFee: 500_000 },
  ]), 25_000);
  assert.equal(selectDeployPriorityFeeMicroLamports([]), 5_000);
  assert.equal(selectDeployPriorityFeeMicroLamports([{ prioritizationFee: 1 }]), 5_000);
  assert.equal(selectDeployPriorityFeeMicroLamports([{ prioritizationFee: 500_000 }]), 100_000);
});

test("priority fee observations fall back when estimation exceeds its deadline", async () => {
  assert.deepEqual(await boundedDeployPriorityFeeObservations(() => new Promise(() => {}), { timeoutMs: 1 }), []);
  assert.deepEqual(await boundedDeployPriorityFeeObservations(async () => [{ prioritizationFee: 7_000 }], { timeoutMs: 1_000 }), [{ prioritizationFee: 7_000 }]);
});

test("generic deploy RPC reads fail closed at their deadline", async () => {
  await assert.rejects(() => withDeployRpcTimeout(() => new Promise(() => {}), { timeoutMs: 1, message: "read deadline" }), /read deadline/);
  assert.equal(await withDeployRpcTimeout(async () => 42, { timeoutMs: 1_000 }), 42);
});

test("priority fee preserves the SDK compute limit and adds one price first", () => {
  const payer = Keypair.generate().publicKey;
  const transaction = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
    SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 }),
  );
  applyDeployPriorityFee(transaction, 25_000);
  assert.deepEqual(transaction.instructions.map(instruction => (
    instruction.programId.equals(ComputeBudgetProgram.programId)
      ? ComputeBudgetInstruction.decodeInstructionType(instruction)
      : "normal"
  )), ["SetComputeUnitPrice", "SetComputeUnitLimit", "normal"]);
  assert.equal(ComputeBudgetInstruction.decodeSetComputeUnitPrice(transaction.instructions[0]).microLamports, 25_000n);
  assert.equal(ComputeBudgetInstruction.decodeSetComputeUnitLimit(transaction.instructions[1]).units, 300_000);
  assert.throws(() => applyDeployPriorityFee(transaction, 30_000), /already contains/);
  assert.equal(deployWritableAccountKeys(transaction).length, 2);
});

test("versioned deploy augmentation fails closed", () => {
  const payer = Keypair.generate().publicKey;
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: "11111111111111111111111111111111", instructions: [] }).compileToV0Message();
  assert.throws(() => applyDeployPriorityFee(new VersionedTransaction(message), 5_000), /unsupported/);
});

test("broadcast sends byte-identical data to primary and fallback and confirms once", async () => {
  const raw = Buffer.from("signed-transaction");
  const sends = [];
  let confirmCalls = 0;
  const connection = name => ({
    sendRawTransaction: async (bytes, options) => {
      sends.push({ name, bytes: Buffer.from(bytes), options });
      return "signature-a";
    },
    confirmTransaction: async (strategy, commitment) => {
      confirmCalls++;
      assert.deepEqual(strategy, { signature: "signature-a", blockhash: "blockhash-a", lastValidBlockHeight: 100 });
      assert.equal(commitment, "finalized");
      await new Promise(resolve => setImmediate(resolve));
      return { value: { err: null } };
    },
    getBlockHeight: async () => 99,
  });
  const observations = [];
  const result = await broadcastAndConfirmDeployTransaction({
    connections: [connection("primary"), connection("fallback")],
    rawTransaction: raw,
    signature: "signature-a",
    blockhash: "blockhash-a",
    lastValidBlockHeight: 100,
    delaysMs: [0],
    sendTimeoutMs: 1_000,
    onSendObservation: observation => observations.push(observation),
  });
  assert.deepEqual(result, { value: { err: null } });
  assert.equal(confirmCalls, 2);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0].bytes, raw);
  assert.deepEqual(sends[1].bytes, raw);
  assert.deepEqual(sends.map(send => send.options.maxRetries), [0, 0]);
  assert.deepEqual(sends.map(send => send.options.preflightCommitment), ["confirmed", "confirmed"]);
  assert.deepEqual(observations.map(item => item.outcome), ["accepted", "accepted"]);
});

test("rebroadcast rounds are bounded while confirmation remains pending", async () => {
  let sends = 0;
  const expiry = new Error("Signature signature-a has expired: block height exceeded.");
  await assert.rejects(() => broadcastAndConfirmDeployTransaction({
    connections: [{
      sendRawTransaction: async () => { sends++; return "signature-a"; },
      confirmTransaction: async () => { await new Promise(resolve => setImmediate(resolve)); throw expiry; },
      getBlockHeight: async () => 101,
    }],
    rawTransaction: Buffer.from("tx"),
    signature: "signature-a",
    blockhash: "blockhash-a",
    lastValidBlockHeight: 100,
    delaysMs: [0, 1, 1],
    sleep: async () => {},
    sendTimeoutMs: 1_000,
  }), /block height exceeded/);
  assert.ok(sends >= 1 && sends <= 3);
});

test("broadcast rejects an RPC signature mismatch", async () => {
  await assert.rejects(() => broadcastAndConfirmDeployTransaction({
    connections: [{
      sendRawTransaction: async () => "wrong-signature",
      confirmTransaction: async () => { throw new Error("confirmation must not start after signature mismatch"); },
      getBlockHeight: async () => 99,
    }],
    rawTransaction: Buffer.from("tx"),
    signature: "signature-a",
    blockhash: "blockhash-a",
    lastValidBlockHeight: 100,
    delaysMs: [0],
    sendTimeoutMs: 1_000,
  }), /differs from the journaled transaction/);
});

test("all RPC send errors fail immediately instead of becoming an expiry rebuild", async () => {
  let confirmationCalls = 0;
  await assert.rejects(() => broadcastAndConfirmDeployTransaction({
    connections: [{
      sendRawTransaction: async () => { throw new Error("preflight simulation failed"); },
      confirmTransaction: async () => { confirmationCalls++; },
      getBlockHeight: async () => 99,
    }],
    rawTransaction: Buffer.from("tx"),
    signature: "signature-a",
    blockhash: "blockhash-a",
    lastValidBlockHeight: 100,
    delaysMs: [0, 1],
    sendTimeoutMs: 1_000,
  }), /preflight simulation failed/);
  assert.equal(confirmationCalls, 0);
});

test("finalized expiry wins when another confirmation provider hangs", async () => {
  const primaryExpiry = new Error("Signature signature-a has expired: block height exceeded.");
  await assert.rejects(() => broadcastAndConfirmDeployTransaction({
    connections: [{
      sendRawTransaction: async () => "signature-a",
      confirmTransaction: async () => { throw primaryExpiry; },
      getBlockHeight: async () => 101,
    }, {
      sendRawTransaction: async () => "signature-a",
      confirmTransaction: async () => new Promise(() => {}),
    }],
    rawTransaction: Buffer.from("tx"), signature: "signature-a", blockhash: "blockhash-a",
    lastValidBlockHeight: 100, delaysMs: [0], sleep: async () => {}, sendTimeoutMs: 1_000,
    confirmationTimeoutMs: 1_000,
  }), /block height exceeded/);
});

test("hard confirmation deadline releases a fully stalled confirmation path", async () => {
  await assert.rejects(() => broadcastAndConfirmDeployTransaction({
    connections: [{
      sendRawTransaction: async () => "signature-a",
      confirmTransaction: async () => new Promise(() => {}),
      getBlockHeight: async () => new Promise(() => {}),
    }],
    rawTransaction: Buffer.from("tx"), signature: "signature-a", blockhash: "blockhash-a",
    lastValidBlockHeight: 100, delaysMs: [0], confirmationTimeoutMs: 1, sendTimeoutMs: 1_000,
  }), /confirmation deadline exceeded/);
});

test("rebroadcast blockhash rejection preserves later finalized success", async () => {
  let sends = 0;
  let finish;
  const confirmed = new Promise(resolve => { finish = resolve; });
  const result = await broadcastAndConfirmDeployTransaction({
    connections: [{
      sendRawTransaction: async () => {
        if (++sends === 1) return "signature-a";
        setImmediate(() => finish({ value: { err: null } }));
        throw new Error("Transaction simulation failed: Blockhash not found");
      },
      confirmTransaction: () => confirmed,
      getBlockHeight: async () => 99,
    }],
    rawTransaction: Buffer.from("tx"), signature: "signature-a", blockhash: "blockhash-a",
    lastValidBlockHeight: 100, delaysMs: [0, 1], confirmationTimeoutMs: 500,
  });
  assert.deepEqual(result, { value: { err: null } });
  assert.equal(sends, 2);
});

test("rebroadcast rejection waits for finalized expiry instead of returning send error", async () => {
  let sends = 0;
  await assert.rejects(() => broadcastAndConfirmDeployTransaction({
    connections: [{
      sendRawTransaction: async () => {
        if (++sends === 1) return "signature-a";
        throw new Error("Transaction simulation failed: Blockhash not found");
      },
      confirmTransaction: () => new Promise(() => {}),
      getBlockHeight: async () => sends > 1 ? 101 : 99,
    }],
    rawTransaction: Buffer.from("tx"), signature: "signature-a", blockhash: "blockhash-a",
    lastValidBlockHeight: 100, delaysMs: [0, 1], confirmationTimeoutMs: 2000,
  }), /block height exceeded/);
  assert.equal(sends, 2);
});

function evidence(overrides = {}) {
  const observedAt = "2026-09-03T00:00:00.000Z";
  return {
    transactions: [{ signature: "signature-a", lastValidBlockHeight: 100 }],
    statuses: [null],
    finalizedTransactions: [null],
    finalizedBlockHeight: 101,
    expectedPositionAccount: null,
    walletScan: {
      wallet: "wallet-a", source: "rpc", positions: [], complete: true, partial: false,
      scan_complete: true, source_observed_at: "2026-09-03T00:00:01.000Z", total_positions: 0,
      error: null, scan_error: null,
    },
    wallet: "wallet-a",
    poolAddress: "pool-a",
    baseMint: "mint-a",
    positionAddress: "position-a",
    evidenceObservedAt: observedAt,
    ...overrides,
  };
}

test("expired-unlanded evidence allows only strict finalized absence", () => {
  assert.deepEqual(classifyExpiredUnlandedDeployEvidence(evidence()), { retry: true, reason: "expired_unlanded" });
  assert.equal(classifyExpiredUnlandedDeployEvidence(evidence({ finalizedBlockHeight: 100 })).retry, false);
  assert.equal(classifyExpiredUnlandedDeployEvidence(evidence({ statuses: [{ confirmationStatus: "processed", err: null }] })).retry, false);
  assert.equal(classifyExpiredUnlandedDeployEvidence(evidence({ finalizedTransactions: [{ meta: { err: null } }] })).retry, false);
  assert.equal(classifyExpiredUnlandedDeployEvidence(evidence({ expectedPositionAccount: {} })).retry, false);
  assert.equal(classifyExpiredUnlandedDeployEvidence(evidence({
    walletScan: { ...evidence().walletScan, source_observed_at: "2026-09-02T23:59:59.000Z" },
  })).retry, false);
  assert.equal(classifyExpiredUnlandedDeployEvidence(evidence({
    walletScan: { ...evidence().walletScan, positions: [{ position: "position-a", pool: "pool-a", base_mint: "mint-a" }] },
  })).retry, false);
  assert.equal(classifyExpiredUnlandedDeployEvidence(evidence({ finalizedTransactions: [undefined] })).retry, false);
  assert.equal(classifyExpiredUnlandedDeployEvidence(evidence({ evidenceObservedAt: "invalid" })).retry, false);
  assert.equal(classifyExpiredUnlandedDeployEvidence(evidence({ walletScan: { ...evidence().walletScan, positions: undefined } })).retry, false);
});

test('a replacement must still fit a slot and have no conflicting pool or mint after expiry',()=>{
  const other={position:'new',pool:'other-pool',base_mint:'other-mint'};
  const retry=(pos,remainingCapacity=2)=>classifyExpiredUnlandedDeployEvidence(evidence({remainingCapacity,
    walletScan:{...evidence().walletScan,total_positions:1,positions:[pos]}})).retry;
  assert.equal(retry(other),true);
  assert.equal(retry(other,1),false);
  for (const patch of [{position:'position-a'},{pool:'pool-a'},{base_mint:'mint-a'},{base_mint:null}]) {
    assert.equal(retry({...other,...patch}),false);
  }
});
