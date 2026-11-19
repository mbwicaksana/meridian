import assert from "node:assert/strict";
import { sendFreshCloseTransaction } from "../close-transaction.js";
let reads = 0, sends = 0;
const connection = { getLatestBlockhash: async () => ({ blockhash: `fresh-${++reads}`, lastValidBlockHeight: reads }) };
const tx = { recentBlockhash: "stale", signatures: ["old"] };
const send = async (_c, t) => {
  sends++;
  assert.equal(t.recentBlockhash, `fresh-${sends}`);
  assert.deepEqual(t.signatures, []);
  if (sends === 1) throw new Error("Transaction simulation failed: Blockhash not found");
  return "confirmed";
};
assert.equal(await sendFreshCloseTransaction(connection, tx, { publicKey: "owner" }, send), "confirmed");
assert.equal(sends, 2);
let attempts = 0;
await assert.rejects(sendFreshCloseTransaction(connection, tx, {}, async () => {
  attempts++; throw new Error("confirmation timeout");
}), /timeout/);
assert.equal(attempts, 1);
console.log("Fresh blockhash retry and ambiguous submission protection passed");
