import { sendAndConfirmTransaction } from "@solana/web3.js";

// Refresh SDK-built transactions immediately before signing. Never re-sign an
// ambiguous submitted transaction: only explicit preflight rejection is retried.
export async function sendFreshCloseTransaction(connection, transaction, wallet, send = sendAndConfirmTransaction) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const block = await connection.getLatestBlockhash("confirmed");
    transaction.recentBlockhash = block.blockhash;
    transaction.lastValidBlockHeight = block.lastValidBlockHeight;
    transaction.feePayer = wallet.publicKey;
    transaction.signatures = [];
    try {
      return await send(connection, transaction, [wallet], { commitment: "confirmed", preflightCommitment: "confirmed" });
    } catch (error) {
      const message = String(error?.message || "").toLowerCase();
      if (attempt === 0 && !error.signature && !error.txid && !error.tx &&
          message.includes("transaction simulation failed") && message.includes("blockhash not found")) continue;
      throw error;
    }
  }
}
