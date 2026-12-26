import { Fragment, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, asRecord, asRows, dateTime, humanizeCode, number, numeric, text, type RecordValue } from "./api";
import { Coverage, money, returnPct, type Currency } from './ReportingCurrency';
import { EmptyState, ErrorState, LoadingState, Panel } from "./components";
import { DownloadPnlCard, cardNumber } from "./PnlCard";
import { CalendarHead, CalendarSwitch, calendarWeeks, MonthNavigation, WeekNet, type CalendarView } from "./CalendarControls";

/**
 * v2.6.2: per-day realized P&L on the operator's local calendar.
 *
 * Days are grouped in WIB (fixed UTC+7) by the server, so a close at 23:59 and
 * one at 00:15 sit on their own local dates rather than being pulled back into
 * the previous UTC day. The grid below only lays out the month; it never
 * re-derives a date from an instant.
 */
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
const compactAmount = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 0, signDisplay: "exceptZero" });
function gridAmount(value: number,unit:Currency) {
  if (!Number.isFinite(value)) return "—";
  const amount = Math.abs(value);
  if (unit==='SOL' && amount>0 && amount<10) return (value>0?'+':'−')+(amount<.01?'<.01':amount.toFixed(amount<1?2:1).replace(/^0\./,'.'));
  if (amount > 0 && amount < 1) return (value > 0 ? "+" : "−") + (amount < .1 ? "<.1" : amount.toFixed(1));
  return compactAmount.format(value);
}

export function PerformanceCalendar({unit}:{unit:Currency}) {
  const key=unit==='SOL'?'pnl_sol':'pnl_usd';
  const [month, setMonth] = useState(currentWibMonth);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<CalendarView>("calendar");
  const path = `/api/performance/calendar?month=${encodeURIComponent(month)}&currency=${unit}`;
  const query = useQuery({ queryKey: [path], queryFn: () => api<RecordValue>(path), refetchInterval: 60_000 });
  const result = query.data ?? {};
  const byDate = useMemo(() => {
    const map = new Map<string, RecordValue>();
    for (const day of asRows(result.days)) map.set(text(day.date), day);
    return map;
  }, [result.days]);
  const { blanks, days } = useMemo(() => monthCells(month), [month]);
  const weeks = calendarWeeks(days, blanks).map(dates => {
    const reports = dates.map(date => byDate.get(date)).filter(day => day !== undefined);
    const values = reports.map(day => numeric(day[key])).filter(Number.isFinite);
    const partial = reports.some(day => Number(day.missing) > 0) || values.length !== reports.length;
    const value = values.length ? values.reduce((a, b) => a + b, 0) : null;
    const net = <WeekNet first={dates[0]} last={dates[dates.length - 1]} value={value} partial={partial}
      format={n => `${n > 0 ? '+' : ''}${money(n, unit, true)}${unit === 'SOL' ? ' SOL' : ''}`} list={view === 'list'} />;
    return { dates, net, hasReports: reports.length > 0 };
  });
  const totals = asRecord(result.totals);
  const selectedDay = selected ? byDate.get(selected) : undefined;
  const thisMonth = currentWibMonth();
  const move = (delta: number) => { setMonth((value) => shiftMonth(value, delta)); setSelected(null); };
  const toggle = (date: string) => setSelected(active => active === date ? null : date);

  return <Panel title="Daily realized P&L" kicker={`${unit} · WIB (UTC+7)`}
    action={<CalendarSwitch view={view} onChange={setView} />}>
    <MonthNavigation label={monthLabel(month)} move={move} canAdvance={month < thisMonth} />
    {query.isLoading ? <LoadingState label="Reading the daily ledger" />
      : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} />
        : <>
          <Coverage missing={totals.missing}/>
          <dl className="pnl-month-summary">
            <div><dt>Month net · {unit}</dt><dd className={tone(numeric(totals[key]))}>{money(totals[key],unit,true)}</dd></div>
            <div><dt>Closed trades</dt><dd>{number(totals.trades, 0)}</dd></div>
            <div><dt>Wins / losses</dt><dd>{number(totals.wins, 0)} / {number(totals.losses, 0)}</dd></div>
            <div><dt>Active days</dt><dd>{number(totals.active_days, 0)}</dd></div>
          </dl>
          {view === "calendar" ? <>
          <div className="calendar-grid" role="grid" aria-label={`Daily realized P&L for ${monthLabel(month)} in ${text(result.timezone)}`}>
            <CalendarHead blanks={blanks} />
            {weeks.map(({ dates, net }) => <Fragment key={dates[0]}>
            {dates.map((date) => {
              const day = byDate.get(date);
              const value = numeric(day?.[key]);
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
                aria-label={`${date}: ${money(day[key],unit)} across ${number(day.trades, 0)} closes`}
                title={`${date}: ${money(day[key],unit)}`} onClick={() => toggle(date)}>
                <span className="calendar-date">{dayOfMonth}</span>
                <span className="calendar-pnl"><span className="pnl-exact">{money(day[key],unit,true)}</span><span className="pnl-compact">{gridAmount(value,unit)}</span></span>
                <span className="calendar-count">{number(day.trades, 0)} {Number(day.trades) === 1 ? "close" : "closes"}</span>
              </button>;
            })}
            {net}
            </Fragment>)}
          </div>
          {byDate.size > 0 && <p className="pnl-hint" aria-live="polite">
            {selected && selectedDay
              ? <>{Number(selected.slice(-2))} {monthLabel(month)} · <strong>{money(selectedDay[key],unit)}</strong> · {number(selectedDay.trades, 0)} {Number(selectedDay.trades) === 1 ? "close" : "closes"}</>
              : `Rounded ${unit} · Tap a day for exact P&L and trades.`}
          </p>}
          {selected && <CalendarDayDetail unit={unit} date={selected} onClose={() => setSelected(null)} />}
          </> : <div className="pnl-day-list">
            {weeks.slice().reverse().map(({ dates, net, hasReports }) => hasReports && <Fragment key={dates[0]}>
            {net}
            {dates.slice().reverse().map(date => {
              const day = byDate.get(date);
              if (!day) return null;
              return <div key={date}>
                <button type="button" aria-expanded={selected === date} onClick={() => toggle(date)}>
                  <time dateTime={date}>{Number(date.slice(-2))} {MONTH_NAMES[Number(date.slice(5, 7)) - 1].slice(0, 3)}</time>
                  <span>{number(day.trades, 0)} {Number(day.trades) === 1 ? "close" : "closes"}</span>
                  <strong className={tone(numeric(day[key]))}>{money(day[key],unit,true)}</strong>
                  <span aria-hidden="true">{selected === date ? "−" : "+"}</span>
                </button>
                {selected === date && <CalendarDayDetail unit={unit} date={date} onClose={() => setSelected(null)} />}
              </div>;
            })}
            </Fragment>)}
          </div>}
          {!byDate.size && <EmptyState title="No closes in this month" detail="Pick another month, or check back after the next close." />}
        </>}
  </Panel>;
}

function CalendarDayDetail({ date, onClose, unit }: { date: string; onClose: () => void; unit:Currency }) {
  const key=unit==='SOL'?'pnl_sol':'pnl_usd';
  const path = `/api/performance/calendar/${encodeURIComponent(date)}?currency=${unit}`;
  const query = useQuery({ queryKey: [path], queryFn: () => api<RecordValue>(path),refetchInterval:60_000 });
  const result = query.data ?? {};
  const summary = asRecord(result.summary);
  const items = asRows(result.items);
  return <section className="calendar-detail" aria-label={`Closes on ${date}`}>
    <header>
      <div>
        <strong>{date}</strong>
        <span className="muted">{text(result.timezone, "Asia/Jakarta (UTC+7)")}</span>
      </div>
      <button className="button secondary" onClick={onClose}>Close</button>
    </header>
    {query.isLoading ? <LoadingState label="Reading the day" />
      : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} />
        : items.length === 0 ? <EmptyState title="No closes on this day" />
          : <>
            <Coverage missing={summary.missing}/>
            <dl className="calendar-detail-summary">
              <div><dt>Day net</dt><dd className={`signed ${tone(numeric(summary[key]))}`}>{money(summary[key],unit)}</dd></div>
              <div><dt>Closes</dt><dd>{number(summary.trades, 0)}</dd></div>
              <div><dt>Up / down</dt><dd>{number(summary.wins, 0)} / {number(summary.losses, 0)}</dd></div>
              <div><dt>Average result</dt><dd>{returnPct(summary.pnl_pct_avg)}</dd></div>
            </dl>
            <DownloadPnlCard disabledReason={Number(summary.missing)>0?'Waiting for complete settlements.':undefined} data={{
              kind: 'performance', title: 'Daily realized P&L', date,
              value: cardNumber(summary[key]), unit, filename: `meridian-performance-${date}-${unit}.png`,
              trades: cardNumber(summary.trades), wins: cardNumber(summary.wins), losses: cardNumber(summary.losses),
            }} />
            <ul className="calendar-closes">
              {items.map((item) => <li key={text(item.position)}>
                <div className="calendar-close-head">
                  <strong>{text(item.pair, "Unnamed pool")}</strong>
                  <span className={`signed ${tone(numeric(item[key]))}`}>{money(item[key],unit)}</span>
                </div>
                <div className="calendar-close-meta">
                  <span>{returnPct(item.pnl_pct)}</span>
                  <span>{humanizeCode(item.outcome_code)}</span>
                  <time title={text(item.recorded_at)}>{dateTime(item.recorded_at)}</time>
                </div>
              </li>)}
            </ul>
          </>}
  </section>;
}
