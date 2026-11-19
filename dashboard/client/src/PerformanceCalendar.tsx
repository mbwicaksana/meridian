import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, asRecord, asRows, dateTime, humanizeCode, number, numeric, pct, text, usd, type RecordValue } from "./api";
import { EmptyState, ErrorState, LoadingState, Panel } from "./components";
import { DownloadPnlCard, cardNumber } from "./PnlCard";

/**
 * v2.6.2: per-day realized P&L on the operator's local calendar.
 *
 * Days are grouped in WIB (fixed UTC+7) by the server, so a close at 23:59 and
 * one at 00:15 sit on their own local dates rather than being pulled back into
 * the previous UTC day. The grid below only lays out the month; it never
 * re-derives a date from an instant.
 */
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"] as const;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

const currentWibMonth = () => new Date(Date.now() + WIB_OFFSET_MS).toISOString().slice(0, 7);
const monthLabel = (month: string) => {
  const [year, index] = month.split("-").map(Number);
  return Number.isFinite(year) && index >= 1 && index <= 12 ? `${MONTH_NAMES[index - 1]} ${year}` : month;
};
const shiftMonth = (month: string, delta: number) => {
  const [year, index] = month.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, index - 1 + delta, 1));
  return shifted.toISOString().slice(0, 7);
};
/** Day-of-month cells for the grid, Monday-first, with leading blanks. */
function monthCells(month: string) {
  const [year, index] = month.split("-").map(Number);
  if (!Number.isFinite(year) || !(index >= 1 && index <= 12)) return { blanks: 0, days: [] as string[] };
  const first = new Date(Date.UTC(year, index - 1, 1));
  const blanks = (first.getUTCDay() + 6) % 7;
  const total = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return { blanks, days: Array.from({ length: total }, (_, i) =>
    `${month}-${String(i + 1).padStart(2, "0")}`) };
}
const tone = (value: number | null) => value == null ? "flat" : value > 0 ? "gain" : value < 0 ? "loss" : "flat";

export function PerformanceCalendar() {
  const [month, setMonth] = useState(currentWibMonth);
  const [selected, setSelected] = useState<string | null>(null);
  const path = `/api/performance/calendar?month=${encodeURIComponent(month)}`;
  const query = useQuery({ queryKey: [path], queryFn: () => api<RecordValue>(path), refetchInterval: 60_000 });
  const result = query.data ?? {};
  const byDate = useMemo(() => {
    const map = new Map<string, RecordValue>();
    for (const day of asRows(result.days)) map.set(text(day.date), day);
    return map;
  }, [result.days]);
  const { blanks, days } = useMemo(() => monthCells(month), [month]);
  const totals = asRecord(result.totals);
  const thisMonth = currentWibMonth();
  const move = (delta: number) => { setMonth((value) => shiftMonth(value, delta)); setSelected(null); };

  return <Panel title="Daily realized P&L" kicker={`${monthLabel(month)} · ${text(result.timezone, "Asia/Jakarta (UTC+7)")}`}
    action={<div className="button-row">
      <button className="button secondary" onClick={() => move(-1)} aria-label="Previous month">‹ Prev</button>
      <button className="button secondary" disabled={month >= thisMonth} onClick={() => move(1)} aria-label="Next month">Next ›</button>
    </div>}>
    {query.isLoading ? <LoadingState label="Reading the daily ledger" />
      : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} />
        : <>
          <div className="calendar-totals">
            <span>Month net <strong className={`signed ${tone(numeric(totals.pnl_usd))}`}>{usd(totals.pnl_usd)}</strong></span>
            <span>{number(totals.trades, 0)} closes</span>
            <span>{number(totals.wins, 0)} up · {number(totals.losses, 0)} down</span>
            <span>{number(totals.active_days, 0)} active days</span>
          </div>
          <div className="calendar-grid" role="grid" aria-label={`Daily realized P&L for ${monthLabel(month)} in ${text(result.timezone)}`}>
            {WEEKDAYS.map((day) => <div key={day} className="calendar-weekday" role="columnheader">{day}</div>)}
            {Array.from({ length: blanks }, (_, i) => <div key={`blank-${i}`} className="calendar-blank" aria-hidden="true" />)}
            {days.map((date) => {
              const day = byDate.get(date);
              const value = day ? numeric(day.pnl_usd) : null;
              const dayOfMonth = Number(date.slice(-2));
              if (!day) {
                return <div key={date} className="calendar-day empty" role="gridcell" aria-label={`${date}, no closes`}>
                  <span className="calendar-date">{dayOfMonth}</span>
                  <span className="calendar-none">—</span>
                </div>;
              }
              const active = selected === date;
              return <button key={date} type="button" role="gridcell"
                className={`calendar-day ${tone(value)}${active ? " active" : ""}`}
                aria-pressed={active}
                aria-label={`${date}: ${usd(day.pnl_usd)} across ${number(day.trades, 0)} closes`}
                onClick={() => setSelected(active ? null : date)}>
                <span className="calendar-date">{dayOfMonth}</span>
                <span className="calendar-pnl">{usd(day.pnl_usd)}</span>
                <span className="calendar-count">{number(day.trades, 0)} {Number(day.trades) === 1 ? "close" : "closes"}</span>
              </button>;
            })}
          </div>
          {!byDate.size && <EmptyState title="No closes in this month" detail="Pick another month, or check back after the next close." />}
          {selected && <CalendarDayDetail date={selected} onClose={() => setSelected(null)} />}
        </>}
  </Panel>;
}

function CalendarDayDetail({ date, onClose }: { date: string; onClose: () => void }) {
  const path = `/api/performance/calendar/${encodeURIComponent(date)}`;
  const query = useQuery({ queryKey: [path], queryFn: () => api<RecordValue>(path) });
  const result = query.data ?? {};
  const summary = asRecord(result.summary);
  const items = asRows(result.items);
  return <section className="calendar-detail" aria-label={`Closes on ${date}`}>
    <header>
      <div>
        <strong>{date}</strong>
        <span className="muted"> · {text(result.timezone, "Asia/Jakarta (UTC+7)")}</span>
      </div>
      <button className="button secondary" onClick={onClose}>Close</button>
    </header>
    {query.isLoading ? <LoadingState label="Reading the day" />
      : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} />
        : items.length === 0 ? <EmptyState title="No closes on this day" />
          : <>
            <dl className="calendar-detail-summary">
              <div><dt>Day net</dt><dd className={`signed ${tone(numeric(summary.pnl_usd))}`}>{usd(summary.pnl_usd)}</dd></div>
              <div><dt>Closes</dt><dd>{number(summary.trades, 0)}</dd></div>
              <div><dt>Up / down</dt><dd>{number(summary.wins, 0)} / {number(summary.losses, 0)}</dd></div>
              <div><dt>Average result</dt><dd>{summary.pnl_pct_avg == null ? "—" : pct(summary.pnl_pct_avg)}</dd></div>
            </dl>
            <DownloadPnlCard data={{ title: "Daily realized P&L", date: `${date} WIB`, value: cardNumber(summary.pnl_usd), unit: "USD", filename: `meridian-performance-${date}.png`, details: [["Closed trades", number(summary.trades, 0)], ["Win rate", cardNumber(summary.wins) != null && Number(summary.trades) > 0 ? pct(Number(summary.wins) / Number(summary.trades) * 100) : "—"], ["Wins / losses", `${number(summary.wins, 0)} / ${number(summary.losses, 0)}`]] }} />
            <ul className="calendar-closes">
              {items.map((item) => <li key={text(item.position)}>
                <div className="calendar-close-head">
                  <strong>{text(item.pair, "Unnamed pool")}</strong>
                  <span className={`signed ${tone(numeric(item.pnl_usd))}`}>{usd(item.pnl_usd)}</span>
                </div>
                <div className="calendar-close-meta">
                  <span>{pct(item.pnl_pct)}</span>
                  <span>{humanizeCode(item.outcome_code)}</span>
                  <time title={text(item.recorded_at)}>{dateTime(item.recorded_at)}</time>
                </div>
              </li>)}
            </ul>
          </>}
  </section>;
}
