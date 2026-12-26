import { Fragment, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, asRows, number, pct, text, type RecordValue } from "./api";
import { Panel, PageHeader, LoadingState, ErrorState } from "./components";
import { DownloadPnlCard, cardNumber } from "./PnlCard";
import { CalendarHead, CalendarSwitch, calendarWeeks, MonthNavigation, WeekNet, type CalendarView } from "./CalendarControls";
import { CumulativePnl, type PnlPoint } from "./CumulativePnl";

const localDate = () => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const legacyReportDate = (value: unknown) => {
  const timestamp = Date.parse(`${String(value)}T00:00:00Z`);
  return Number.isFinite(timestamp) ? new Date(timestamp - 86400000).toISOString().slice(0, 10) : "";
};
const sol = (value: unknown) => value == null ? "—" : `${number(Number(value) / 1e9, 6)} SOL`;
const time = (value: unknown) => value ? new Date(String(value)).toLocaleString("en-GB", { timeZone: "Asia/Jakarta" }) + " WIB" : "—";
const tone = (value: number | null) => !value ? "flat" : value > 0 ? "gain" : "loss";
const signedSol = (value: number) => `${value > 0 ? "+" : ""}${sol(value)}`;
const periodSol = (lamports: number) => `${lamports > 0 ? '+' : ''}${number(lamports / 1e9, Math.abs(lamports) < 1000 ? 9 : 6)} SOL`;

function periodProfit(days: { row?: RecordValue }[]) {
  let total: number | null = null;
  for (const { row } of days) {
    if (row?.status !== 'captured' || !row.previous_date) continue;
    const delta = cardNumber(row.adjusted_delta_lamports);
    if (delta === null) return null;
    total = (total ?? 0) + delta;
  }
  return total;
}

const largeAmount = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 0 });
function compactSol(lamports: number) {
  if (lamports === 0) return "0";
  const amount = Math.abs(lamports) / 1e9;
  const sign = lamports > 0 ? "+" : "−";
  if (amount < .001) return `${sign}<.01`;
  if (amount < .01) return sign + amount.toFixed(3).slice(1);
  if (amount >= 99.95) return sign + largeAmount.format(amount);
  return sign + amount.toFixed(amount >= 9.995 ? 1 : 2);
}

function walletProfit(captures: RecordValue[]) {
  // Keep the chart and Total profit on the same transfer-adjusted lamport sum.
  const points: PnlPoint[] = [];
  let total = 0;
  for (const day of captures) {
    if (day.previous_date) {
      const change = cardNumber(day.adjusted_delta_lamports);
      if (change === null) return { totalProfit: null, points: [], incomplete: true };
      total += change;
    } else if (points.length) continue;
    points.push({ date: text(day.date), value: total / 1e9 });
  }
  if (!captures.some(day => day.previous_date)) return { totalProfit: null, points: [], incomplete: false };
  return { totalProfit: total, points, incomplete: false };
}

export function WalletCalendar() {
  const today = localDate();
  const [month, setMonth] = useState(today.slice(0, 7));
  const [view, setView] = useState<CalendarView>("calendar");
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
  const { rows, first, last, totalProfit, points, incomplete } = useMemo(() => {
    const history = asRows(query.data?.days);
    const activeWallet = [...history].reverse().find(row => row.status === 'captured')?.wallet;
    const rows: RecordValue[] = history.filter(row => !row.wallet || row.wallet === activeWallet).map(row => ({ ...row, snapshot_date: row.date, date: row.report_date ?? legacyReportDate(row.date),
      delta_lamports: cardNumber(row.adjusted_delta_lamports) == null ? row.delta_lamports : row.adjusted_delta_lamports,
      delta_pct: cardNumber(row.adjusted_delta_lamports) == null ? row.delta_pct : row.adjusted_delta_pct ?? null,
    }));
    const captures = rows.filter(day => day.status === 'captured' && day.wallet === activeWallet)
      .sort((a, b) => String(a.captured_at).localeCompare(String(b.captured_at)));
    return { rows, first: captures[0], last: captures.at(-1), ...walletProfit(captures) };
  }, [query.data?.days]);
  const [year, m] = month.split("-").map(Number);
  const blanks = (new Date(Date.UTC(year, m - 1, 1)).getUTCDay() + 6) % 7;
  const monthDate = new Date(Date.UTC(year, m - 1, 1));
  const monthLabel = monthDate.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const monthShort = monthDate.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" });
  const days = Array.from({ length: new Date(Date.UTC(year, m, 0)).getUTCDate() }, (_, i) => {
    const date = `${month}-${String(i + 1).padStart(2, "0")}`;
    const row = rows.find(d => d.date === date);
    const delta = row?.status === "captured" ? cardNumber(row.delta_lamports) : null;
    const waiting = row?.report_date && ["open_positions", "unavailable", "checking"].includes(String(row.status));
    const status = row?.status === "captured" ? "Baseline" : date < "2026-11-03" || date > today ? "—"
      : waiting ? "Waiting" : date < today ? "No snapshot" : "Pending";
    const label = delta === null ? status : signedSol(delta);
    const compact = delta !== null ? compactSol(delta) : status === "Baseline" ? "Base" : status === "No snapshot" ? "N/A" : status === "—" ? "—" : "…";
    return { date, day: i + 1, delta, label, compact, row };
  });
  const monthProfit = periodProfit(days);
  const weeks = calendarWeeks(days, blanks).map(week => ({
    week,
    net: <WeekNet first={week[0].date} last={week[week.length - 1].date} value={periodProfit(week)}
      format={periodSol} list={view === 'list'} />,
  }));
  const chosen = rows.find(d => d.date === selected);
  const dailyChange = cardNumber(chosen?.delta_lamports);
  const totalWithdrawn = first ? asRows(query.data?.capital_flows)
    .filter(f => f.wallet === last?.wallet && Date.parse(String(f.occurred_at)) > Date.parse(String(first.captured_at)) && cardNumber(f.lamports) !== null && Number(f.lamports) < 0)
    .reduce((sum, f) => sum - Number(f.lamports), 0) : null;
  const remainingProfit = totalProfit !== null && totalWithdrawn !== null ? totalProfit - totalWithdrawn : null;
  const snapshotBalance = cardNumber(last?.lamports);
  const snapshotTime = Date.parse(String(last?.captured_at ?? ""));
  const pendingTransfers = snapshotBalance !== null && Number.isFinite(snapshotTime)
    ? asRows(query.data?.capital_flows)
      .filter(f => f.wallet === last?.wallet && Date.parse(String(f.occurred_at)) > snapshotTime && cardNumber(f.lamports) !== null)
      .reduce((sum, f) => sum + Number(f.lamports), 0)
    : null;
  const totalDeposits = last ? asRows(query.data?.capital_flows)
    .filter(f => f.wallet === last.wallet && cardNumber(f.lamports) !== null && Number(f.lamports) > 0)
    .reduce((sum, f) => sum + Number(f.lamports), 0) : null;
  const move = (n: number) => { setMonth(new Date(Date.UTC(year, m - 1 + n, 1)).toISOString().slice(0, 7)); setSelected(null); };
  const toggle = (date: string) => setSelected(current => current === date ? null : date);
  const detail = selected && <section className="calendar-detail wallet-day-detail" aria-label={`Wallet report for ${selected}`}>
    <header>
      <div><strong>{selected}</strong><span className="muted">Report date · WIB</span></div>
      <button className="button secondary" onClick={() => setSelected(null)}>Close</button>
    </header>
    <dl className="definition-list">
      <div><dt>Balance</dt><dd>{sol(chosen?.lamports)}</dd></div>
      {dailyChange !== null && <div><dt>Daily change</dt><dd className={tone(dailyChange)}>{signedSol(dailyChange)} · {pct(chosen?.delta_pct)}</dd></div>}
      <div><dt>Captured</dt><dd>{time(chosen?.captured_at)}</dd></div>
      {dailyChange === null && <div><dt>Status</dt><dd>{chosen?.status === "open_positions" ? "Waiting for positions to close" : days.find(d => d.date === selected)?.label}</dd></div>}
      {!!chosen?.report_date && !!chosen.next_attempt_at && <div><dt>Next attempt</dt><dd>{time(chosen.next_attempt_at)}</dd></div>}
      {chosen?.status === "captured" && !!chosen.previous_date && <>
        <div><dt>Previous snapshot</dt><dd>{chosen.previous_captured_at ? time(chosen.previous_captured_at) : text(chosen.previous_date)}</dd></div>
        <div><dt>Recorded deposits</dt><dd>{sol(chosen.deposits_lamports)}</dd></div>
        <div><dt>Recorded withdrawals</dt><dd>{sol(chosen.withdrawals_lamports)}</dd></div>
      </>}
    </dl>
    {chosen?.status === "captured" && !!chosen.previous_date && dailyChange !== null && <DownloadPnlCard data={{
      kind: 'wallet', title: 'Daily wallet change', date: selected,
      value: dailyChange / 1e9, unit: 'SOL', filename: `meridian-wallet-${selected}.png`,
      returnPct: cardNumber(chosen.delta_pct), capturedAt: text(chosen.captured_at),
    }} disabledReason={query.isError ? "Snapshot could not be refreshed." : undefined} />}
  </section>;
  return <div className="page wallet-page"><PageHeader eyebrow="Wallet" title="Wallet Calendar" intro="Daily SOL balance changes · WIB" actions={<button className="button secondary" aria-expanded={showFlows} aria-controls="wallet-flows" onClick={() => setShowFlows(!showFlows)}>{showFlows ? "Hide transfers" : "Deposits & withdrawals"}</button>} />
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
    {query.isLoading ? <LoadingState /> : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} /> : <>
    <section className="panel wallet-summary" aria-label="All-time wallet summary">
      <p className="eyebrow">Verified balance · Deploy baseline</p>
      <strong className="wallet-balance">{sol(snapshotBalance)}</strong>
      <p className="muted">{last ? `Last captured ${time(last.captured_at)}` : 'Waiting for the first verified balance'} · Updates once after the last position closes.</p>
      {snapshotBalance !== null && pendingTransfers !== null && pendingTransfers !== 0 &&
        <p className="muted">Snapshot + recorded transfers: {sol(snapshotBalance + pendingTransfers)}. The baseline updates at the next verified capture.</p>}
      <dl className="pnl-month-summary">
        <div><dt>Total deposits</dt><dd>{sol(totalDeposits)}</dd></div>
        <div><dt>Total withdrawn</dt><dd>{sol(totalWithdrawn)}</dd></div>
        <div><dt>Total profit</dt><dd className={tone(totalProfit)}>{sol(totalProfit)}</dd></div>
        <div><dt>Remaining profit</dt><dd className={tone(remainingProfit)}>{sol(remainingProfit)}</dd></div>
      </dl>
    </section>
    <CumulativePnl points={points} unit="SOL" wallet emptyTitle={incomplete ? "Adjusted wallet changes unavailable" : "Waiting for two verified wallet snapshots"} />
    <Panel title="Daily change" kicker="SOL · WIB (UTC+7)" action={<CalendarSwitch view={view} onChange={setView} />}>
      <MonthNavigation label={monthLabel} move={move} canAdvance={month < today.slice(0, 7)}>
        <span className="wallet-month-net">Month net · <strong className={tone(monthProfit)}>{monthProfit === null ? '—' : periodSol(monthProfit)}</strong></span>
      </MonthNavigation>
      {view === "calendar" ? <>
        <div className="calendar-grid" role="grid" aria-label={`Daily SOL changes for ${monthLabel}`}>
          <CalendarHead blanks={blanks} />
          {weeks.map(({ week, net }) => <Fragment key={week[0].date}>
          {week.map(({ date, day, delta, label, compact }) => (
            <button key={date} type="button" role="gridcell" disabled={label === "—"}
              className={`calendar-day ${tone(delta)}${selected === date ? " active" : ""}${label === "—" ? " empty" : ""}`}
              onClick={() => toggle(date)} aria-pressed={selected === date} aria-label={`${date}: ${label}`} title={`${date}: ${label}`}>
              <span className="calendar-date">{day}</span>
              <span className="calendar-pnl"><span className="pnl-exact">{label}</span><span className="pnl-compact">{compact}</span></span>
            </button>
          ))}
          {net}
          </Fragment>)}
        </div>
        <p className="pnl-hint" aria-live="polite">{selected ? `${selected} · ${days.find(d => d.date === selected)?.label}` : "Rounded SOL · Tap a day for the full amount."}</p>
        {detail}
      </> : <div className="pnl-day-list">
        {days.every(day => day.label === "—") && <p className="muted">No wallet reports for this month.</p>}
        {weeks.slice().reverse().map(({ week, net }) => week.some(d => d.label !== '—') && <Fragment key={week[0].date}>
        {net}
        {week.slice().reverse().map(({ date, day, label, delta, row }) => label !== "—" && <div key={date}>
          <button type="button" aria-expanded={selected === date} onClick={() => toggle(date)}>
            <time dateTime={date}>{day} {monthShort}</time>
            <span>{delta === null ? "" : pct(row?.delta_pct)}</span>
            <strong className={tone(delta)}>{label}</strong>
            <span aria-hidden="true">{selected === date ? "−" : "+"}</span>
          </button>
          {selected === date && detail}
        </div>)}
        </Fragment>)}
      </div>}
      <details><summary>How it works</summary><p>After the last position closes and settlement completes, Meridian saves the verified SOL balance for today and uses it as the deploy baseline. It waits for another position to open and close before updating again. Each day compares its last capture with the previous available day in WIB.</p><p>Daily changes exclude recorded external transfers. Unrecorded transfers and network fees affect the result. Wallet balance changes differ from settled trading profit.</p><p>Initial balance: {sol(first?.lamports)}. Total Profit sums adjusted changes through the latest snapshot, across all months for this wallet. Total Withdrawn includes all verified withdrawals recorded since its baseline, including transfers after the latest snapshot. Remaining Profit is Total Profit minus Total Withdrawn and can be negative if withdrawals include original capital.</p></details>
    </Panel></>}
  </div>;
}
