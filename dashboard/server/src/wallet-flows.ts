import fs from "node:fs";
import { parseEnv } from "node:util";

type Day = { date: string; wallet: string; status: string; captured_at: string; previous_date: string | null; lamports: number; delta_lamports: number | null; [key: string]: unknown };
type Flow = { signature: string; wallet: string; lamports: number; occurred_at: string; recorded_at: string };
const fail = (message: string): never => { throw Object.assign(new Error(message), { statusCode: 400 }); };
export function verifyTransfer(tx: any, wallet: string): { lamports: number; occurred_at: string } {
  if (!tx || !tx.meta || tx.meta.err || !Number.isFinite(tx.blockTime)) return fail("A successful finalized transaction with a timestamp is required.");
  const instructions = tx.transaction?.message?.instructions;
  if (!Array.isArray(instructions) || tx.meta.innerInstructions?.some((i: any) => i.instructions?.length)) return fail("Only direct external SOL transfers are supported.");
  let amount = 0;
  for (const i of instructions) {
    if (i.programId === "ComputeBudget111111111111111111111111111111") continue;
    if (i.program !== "system" || i.programId !== "11111111111111111111111111111111") return fail("Swap, LP and other non-transfer transactions cannot be recorded as capital flows.");
    // Advancing a durable nonce changes transaction state, not SOL balances.
    if (i.parsed?.type === "advanceNonce") continue;
    if (i.parsed?.type !== "transfer") return fail("Swap, LP and other non-transfer transactions cannot be recorded as capital flows.");
    const p = i.parsed.info;
    if (!p || !Number.isSafeInteger(p.lamports) || p.lamports <= 0 || typeof p.source !== "string" || typeof p.destination !== "string") return fail("Invalid SOL transfer data.");
    // Batched payouts may include other recipients; count only this wallet's flow.
    if (p.source === p.destination || (p.source !== wallet && p.destination !== wallet)) continue;
    amount += p.destination === wallet ? p.lamports : -p.lamports;
  }
  if (!Number.isSafeInteger(amount) || amount === 0) return fail("No nonzero external SOL transfer found.");
  return { lamports: amount, occurred_at: new Date(tx.blockTime * 1000).toISOString() };
}
export function adjustedDays(days: Day[], flows: Flow[]) {
  return days.map(day => {
    // The cutover day can contain both a legacy morning and an evening balance.
    const prev = days.find(p => p.wallet === day.wallet && p.status === "captured" &&
      (day.previous_captured_at != null ? p.captured_at === day.previous_captured_at : p.date === day.previous_date));
    if (day.status !== "captured" || !prev || !Number.isSafeInteger(day.delta_lamports) || !(Date.parse(day.captured_at) > Date.parse(prev.captured_at))) return { ...day, adjusted_delta_lamports: null };
    const interval = flows.filter(f => f.wallet === day.wallet && Date.parse(f.occurred_at) > Date.parse(prev.captured_at) && Date.parse(f.occurred_at) <= Date.parse(day.captured_at));
    const deposits = interval.filter(f => f.lamports > 0).reduce((s, f) => s + f.lamports, 0);
    const withdrawals = -interval.filter(f => f.lamports < 0).reduce((s, f) => s + f.lamports, 0);
    const adjusted = day.delta_lamports! - deposits + withdrawals;
    return { ...day, adjusted_delta_lamports: adjusted, adjusted_delta_pct: prev.lamports > 0 ? adjusted / prev.lamports * 100 : null, deposits_lamports: deposits, withdrawals_lamports: withdrawals };
  });
}
export function walletFlows(root: string) {
  const file = `${root}/wallet-capital-flows.json`;
  const load = (): Flow[] => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  const snapshots = () => fs.existsSync(`${root}/wallet-snapshots.json`) ? JSON.parse(fs.readFileSync(`${root}/wallet-snapshots.json`, "utf8")) : { version: 1, days: [] };
  return {
    read() { const data = snapshots(); const flows = load(); return { ...data, days: adjustedDays(data.days, flows), capital_flows: flows }; },
    async add(signature: unknown) {
      if (typeof signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) return fail("Enter a valid transaction signature.");
      const days: Day[] = snapshots().days;
      const wallet = [...days].reverse().find(d => d.status === "captured")?.wallet;
      if (!wallet) return fail("A captured wallet baseline is required.");
      const env = parseEnv(fs.readFileSync(`${root}/.env`, "utf8"));
      const rpc = env.RPC_URL || process.env.RPC_URL;
      if (!rpc) return fail("RPC is not configured.");
      let tx: any;
      try {
        const response = await fetch(rpc, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 }] }), signal: AbortSignal.timeout(15000) });
        const body = await response.json(); if (!response.ok || body.error) return fail("RPC could not verify this transaction."); tx = body.result;
      } catch { return fail("RPC verification failed. Please retry."); }
      const verified = verifyTransfer(tx, wallet);
      if (!tx.transaction.signatures?.includes(signature)) return fail("Transaction signature does not match.");
      const flows = load(); // Re-read after network I/O to preserve concurrent additions.
      if (flows.some(f => f.signature === signature)) return fail("This transaction is already recorded.");
      const entry = { signature, wallet, ...verified, recorded_at: new Date().toISOString() };
      flows.push(entry); fs.writeFileSync(`${file}.tmp`, JSON.stringify(flows, null, 2), { mode: 0o600 }); fs.renameSync(`${file}.tmp`, file);
      return entry;
    },
  };
}
