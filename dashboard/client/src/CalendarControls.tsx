import type { ReactNode } from "react";

export type CalendarView = "calendar" | "list";

export function CalendarSwitch({ view, onChange }: {
  view: CalendarView;
  onChange: (view: CalendarView) => void;
}) {
  return <div className="pnl-switch" role="group" aria-label="Display mode">
    <button type="button" onClick={() => onChange("calendar")} aria-pressed={view === "calendar"}>Calendar</button>
    <button type="button" onClick={() => onChange("list")} aria-pressed={view === "list"}>List</button>
  </div>;
}

export function MonthNavigation({ label, move, canAdvance, children }: {
  label: string;
  move: (delta: number) => void;
  canAdvance: boolean;
  children?: ReactNode;
}) {
  return <div className="pnl-month">
    <button type="button" className="button secondary" onClick={() => move(-1)} aria-label="Previous month">‹</button>
    <div className="pnl-month-label" aria-live="polite"><strong>{label}</strong>{children}</div>
    <button type="button" className="button secondary" disabled={!canAdvance} onClick={() => move(1)} aria-label="Next month">›</button>
  </div>;
}

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// Both calendars supply one cell per WIB report date. Keep partial weeks
// inside the displayed month, including a Sunday-only first week.
export function calendarWeeks<T>(days: T[], blanks: number) {
  const weeks: T[][] = [];
  for (let i = 0; i < days.length + blanks; i += 7) {
    weeks.push(days.slice(Math.max(0, i - blanks), i + 7 - blanks));
  }
  return weeks;
}

export function CalendarHead({ blanks }: { blanks: number }) {
  return <>
    {weekdays.map(day => <div key={day} className="calendar-weekday" role="columnheader">{day}</div>)}
    <div className="calendar-weekday calendar-week-heading" role="columnheader">Week net</div>
    {Array.from({ length: blanks }, (_, i) => <div key={i} className="calendar-blank" aria-hidden="true" />)}
  </>;
}

export function WeekNet({ first, last, value, format, partial = false, list = false }: {
  first: string; last: string; value: number | null; format: (value: number) => string;
  partial?: boolean; list?: boolean;
}) {
  const from = Number(first.slice(-2));
  const to = Number(last.slice(-2));
  const month = new Date(first).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
  const range = `${from === to ? from : `${from}–${to}`} ${month}`;
  const amount = value == null ? '—' : format(value);
  const tone = !value ? 'flat' : value > 0 ? 'gain' : 'loss';
  return <div className={`calendar-week-net ${tone}`} role={list ? 'group' : 'gridcell'}
    aria-label={`Week net ${range}: ${amount}${partial ? ' (partial)' : ''}`}>
    <span><span className="week-prefix">Week net · </span>{range}{partial ? ' · Partial' : ''}</span>
    <strong>{amount}</strong>
  </div>;
}
