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

export function MonthNavigation({ label, move, canAdvance }: {
  label: string;
  move: (delta: number) => void;
  canAdvance: boolean;
}) {
  return <div className="pnl-month">
    <button type="button" className="button secondary" onClick={() => move(-1)} aria-label="Previous month">‹</button>
    <strong aria-live="polite">{label}</strong>
    <button type="button" className="button secondary" disabled={!canAdvance} onClick={() => move(1)} aria-label="Next month">›</button>
  </div>;
}
