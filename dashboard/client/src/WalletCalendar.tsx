import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, asRows, number, pct, text, type RecordValue } from "./api";
import { Panel, PageHeader, LoadingState, ErrorState } from "./components";
import { DownloadPnlCard, cardNumber, cardTime } from "./PnlCard";

const localDate = () => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const reportDate = (value: unknown) => {
  const timestamp = Date.parse(`${String(value)}T00:00:00Z`);
  return Number.isFinite(timestamp) ? new Date(timestamp - 86400000).toISOString().slice(0, 10) : "";
};
const sol = (value: unknown) => value == null ? "—" : `${number(Number(value) / 1e9, 6)} SOL`;
const time = (value: unknown) => value ? new Date(String(value)).toLocaleString("en-GB", { timeZone: "Asia/Jakarta" }) + " WIB" : "—";
export function WalletCalendar() {
  const [month, setMonth] = useState(reportDate(localDate()).slice(0, 7));
  const [selected, setSelected] = useState<string | null>(null);
  const [signature, setSignature] = useState("");
  const [saving, setSaving] = useState(false);
  const [flowMessage, setFlowMessage] = useState("");
  const [showFlows, setShowFlows] = useState(false);
  async function addFlow() {
    setSaving(true); setFlowMessage("");
    try {
      const response = await fetch("/api/wallet-calendar/flows", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ signature: signature.trim() }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.error || "Could not record transfer.");
      setSignature(""); setFlowMessage("Verified transfer recorded. Calendar updated."); await query.refetch();
    } catch (e) { setFlowMessage(e instanceof Error ? e.message : "Could not record transfer."); }
    finally { setSaving(false); }
  }
  const query = useQuery({ queryKey: ["/api/wallet-calendar"], queryFn: () => api<RecordValue>("/api/wallet-calendar"), refetchInterval: 30000 });
  const rows: RecordValue[] = asRows(query.data?.days).map(row => ({ ...row, snapshot_date: row.date, date: reportDate(row.date),
    delta_lamports: cardNumber(row.adjusted_delta_lamports) == null ? row.delta_lamports : row.adjusted_delta_lamports,
    delta_pct: cardNumber(row.adjusted_delta_lamports) == null ? row.delta_pct : row.adjusted_delta_pct ?? null,
  }));
  const [year, m] = month.split("-").map(Number);
  const blanks = (new Date(Date.UTC(year, m - 1, 1)).getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(year, m, 0)).getUTCDate();
  const chosen = rows.find(d => d.date === selected);
  const dailyChange = cardNumber(chosen?.delta_lamports);
  const allCaptures = rows.filter(d => d.status === "captured").sort((a, b) => String(a.captured_at).localeCompare(String(b.captured_at)));
  const last = allCaptures.at(-1);
  const captures = allCaptures.filter(d => d.wallet === last?.wallet);
  const first = captures[0];
  const profitDays = captures.filter(d => !!d.previous_date);
  const totalProfit = profitDays.length && profitDays.every(d => cardNumber(d.adjusted_delta_lamports) !== null)
    ? profitDays.reduce((sum, d) => sum + Number(d.adjusted_delta_lamports), 0) : null;
  const totalWithdrawn = first ? asRows(query.data?.capital_flows)
    .filter(f => f.wallet === last?.wallet && Date.parse(String(f.occurred_at)) > Date.parse(String(first.captured_at)) && cardNumber(f.lamports) !== null && Number(f.lamports) < 0)
    .reduce((sum, f) => sum - Number(f.lamports), 0) : null;
  const remainingProfit = totalProfit !== null && totalWithdrawn !== null ? totalProfit - totalWithdrawn : null;
  const snapshotBalance = cardNumber(last?.lamports);
  const snapshotTime = Date.parse(String(last?.captured_at ?? ""));
  const currentBalance = snapshotBalance !== null && Number.isFinite(snapshotTime)
    ? snapshotBalance + asRows(query.data?.capital_flows)
      .filter(f => f.wallet === last?.wallet && Date.parse(String(f.occurred_at)) > snapshotTime && cardNumber(f.lamports) !== null)
      .reduce((sum, f) => sum + Number(f.lamports), 0)
    : null;
  const totalDeposits = last ? asRows(query.data?.capital_flows)
    .filter(f => f.wallet === last.wallet && cardNumber(f.lamports) !== null && Number(f.lamports) > 0)
    .reduce((sum, f) => sum + Number(f.lamports), 0) : null;
  const move = (n: number) => { setMonth(new Date(Date.UTC(year, m - 1 + n, 1)).toISOString().slice(0, 7)); setSelected(null); };
  return <div className="page"><PageHeader eyebrow="Wallet" title="Wallet Calendar" intro="Daily SOL balance changes · WIB" actions={<button className="button secondary" aria-expanded={showFlows} aria-controls="wallet-flows" onClick={() => setShowFlows(!showFlows)}>{showFlows ? "Hide transfers" : "Deposits & withdrawals"}</button>} />
    {showFlows && <section id="wallet-flows"><Panel title="Deposits & withdrawals" kicker="Keep your daily change accurate">
      <div className="wallet-flow-layout"><form className="wallet-flow-form" onSubmit={e => { e.preventDefault(); if (!saving && signature.trim()) void addFlow(); }}>
        <p className="muted">Record an external SOL transfer. We verify its amount, direction and time on-chain.</p>
        <label htmlFor="wallet-transfer-signature">Transaction signature</label>
        <input id="wallet-transfer-signature" value={signature} onChange={e => setSignature(e.target.value)} placeholder="Paste transaction signature" autoComplete="off" spellCheck={false} disabled={saving} aria-describedby="wallet-transfer-help" />
        <small id="wallet-transfer-help" className="muted">Direct SOL transfers only. Swap and LP transactions are excluded.</small>
        <button className="button secondary" disabled={saving || !signature.trim()} type="submit">{saving ? "Verifying…" : "Verify & record"}</button>
        {flowMessage && <p role="status" className="wallet-flow-message">{flowMessage}</p>}
      </form><div className="wallet-flow-history"><h3>Recorded transfers</h3>
        {!asRows(query.data?.capital_flows).length ? <p className="muted">No transfers recorded yet.</p> : <ul>{[...asRows(query.data?.capital_flows)].sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at))).map(f => <li key={String(f.signature)}><div><strong>{Number(f.lamports) > 0 ? "Deposit" : "Withdrawal"}</strong><time>{time(f.occurred_at)}</time></div><strong>{Number(f.lamports) > 0 ? "+" : "−"}{sol(Math.abs(Number(f.lamports)))}</strong></li>)}</ul>}
      </div></div>
    </Panel></section>}
    <Panel title={new Date(Date.UTC(year, m - 1, 1)).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })} action={<div className="button-row"><button className="button secondary" onClick={() => move(-1)}>‹ Prev</button><button className="button secondary" onClick={() => move(1)}>Next ›</button></div>}>
      <div className="calendar-totals"><span title="Latest snapshot balance plus recorded deposits minus recorded withdrawals after that snapshot; not a live RPC balance">Current Balance <strong>{sol(currentBalance)}</strong><small className="muted">Snapshot + recorded transfers</small></span><span title="All verified deposits recorded for this wallet, across all months">Total Deposits <strong>{sol(totalDeposits)}</strong></span><span title="Capital-flow-adjusted change through the latest snapshot">Total Profit <strong>{sol(totalProfit)}</strong></span><span title="Verified withdrawals recorded since this wallet's baseline, including after the latest snapshot">Total Withdrawn <strong>{sol(totalWithdrawn)}</strong></span><span title="Total Profit minus Total Withdrawn">Remaining Profit <strong>{sol(remainingProfit)}</strong></span></div>
      {query.isLoading ? <LoadingState /> : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} /> : <div className="calendar-grid" role="grid" aria-label="Daily SOL wallet balance">
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(d => <div className="calendar-weekday" key={d}>{d}</div>)}
        {Array.from({ length: blanks }, (_, i) => <div className="calendar-blank" key={`b${i}`} />)}
        {Array.from({ length: days }, (_, i) => {
          const date = `${month}-${String(i + 1).padStart(2, "0")}`;
          const row = rows.find(d => d.date === date);
          const delta = Number(row?.delta_lamports ?? 0);
          const status = row?.status === "captured" ? (row.delta_lamports == null ? "Baseline" : `${delta > 0 ? "+" : ""}${sol(row.delta_lamports)}`) : date < "2026-11-03" || date >= localDate() ? "—" : date < reportDate(localDate()) ? "No snapshot" : row?.status === "open_positions" ? "Waiting" : "Pending";
          return <button key={date} className={`calendar-day ${delta > 0 ? "gain" : delta < 0 ? "loss" : "flat"}${selected === date ? " active" : ""}`} onClick={() => setSelected(selected === date ? null : date)} aria-pressed={selected === date}><span className="calendar-date">{i + 1}</span><span className="calendar-pnl">{status}</span></button>;
        })}
      </div>}
      {selected && <section className="calendar-detail wallet-day-detail"><header><div><h3>{selected}</h3><span className="muted">Report date · snapshot scheduled the following day (WIB)</span></div><div className="button-row">
        {chosen?.status === "captured" && !!chosen.previous_date && dailyChange !== null && <DownloadPnlCard data={{ title: "Daily wallet change", date: `Report ${selected} · Snapshot ${cardTime(chosen.captured_at)}`, value: dailyChange / 1e9, unit: "SOL", filename: `meridian-wallet-${selected}.png` }} disabledReason={query.isError ? "Snapshot could not be refreshed." : undefined} />}
        <button className="button secondary" onClick={() => setSelected(null)}>Close</button></div></header>
        <dl className="definition-list"><div><dt>Balance</dt><dd>{sol(chosen?.lamports)}</dd></div><div><dt>Change since {text(chosen?.previous_date, "baseline")}</dt><dd>{sol(chosen?.delta_lamports)} · {pct(chosen?.delta_pct)}</dd></div><div><dt>Captured</dt><dd>{time(chosen?.captured_at)}</dd></div>{chosen?.status === "open_positions" && <div><dt>Status</dt><dd>Waiting for positions to close</dd></div>}
        {chosen?.status === "captured" && !!chosen.previous_date && <><div><dt>Recorded deposits</dt><dd>{sol(chosen.deposits_lamports)}</dd></div><div><dt>Recorded withdrawals</dt><dd>{sol(chosen.withdrawals_lamports)}</dd></div></>}</dl></section>}
      <details><summary>How it works</summary><p>Daily changes exclude recorded external deposits and withdrawals. Unrecorded transfers still affect the result. Network fees remain included. This is wallet balance change, not settled trading profit. Snapshots start at 00:30 WIB and retry every 10 minutes until positions are empty. Missing days are not backfilled; corrections apply between actual snapshot timestamps.</p><p>Initial balance: {sol(first?.lamports)}. Total Profit sums adjusted changes through the latest snapshot, across all months for this wallet. Total Withdrawn includes all verified withdrawals recorded since its baseline, including transfers after the latest snapshot. Remaining Profit is Total Profit minus Total Withdrawn and can be negative if withdrawals include original capital.</p></details>
    </Panel></div>;
}
