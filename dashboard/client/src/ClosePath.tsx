import { asRecord, number, numeric, type RecordValue } from "./api";
import { returnPct, type Currency } from './ReportingCurrency';
import { EmptyState } from "./components";

const minutes = (value: unknown) => {
  const total = numeric(value);
  if (!Number.isFinite(total)) return "—";
  if (total < 60) return `${number(total, total < 10 ? 1 : 0)}m`;
  return `${Math.floor(total / 60)}h ${Math.round(total % 60)}m`;
};

export function ClosePathSection({ observed, settlement, unit, deployedAt }: {
  observed: RecordValue; settlement: RecordValue; unit: Currency; deployedAt: unknown;
}) {
  const peak = asRecord(observed.peak), low = asRecord(observed.lowest);
  const atMinute = (point: RecordValue) => number((numeric(point.at) - Date.parse(String(deployedAt))) / 60000, 1);
  return <section className="close-path">
    <h3>Close path · {unit}</h3>
    {!observed.count
      ? <EmptyState title="Path summary unavailable for this trade" detail="No verified observations are available in this currency." />
      : <>
        <p className="close-path-story">Observed range: {returnPct(low.pct)} to {returnPct(peak.pct)} before settlement.</p>
        <dl className="definition-list">
          <div><dt>Peak reached</dt><dd>{returnPct(peak.pct)} at minute {atMinute(peak)}</dd></div>
          <div><dt>Trough reached</dt><dd>{returnPct(low.pct)} at minute {atMinute(low)}</dd></div>
          <div><dt>Time below −5%</dt><dd>{minutes(observed.below5)}</dd></div>
          <div><dt>Time below −10%</dt><dd>{minutes(observed.below10)}</dd></div>
          <div><dt>Sharpest 5 minute fall</dt><dd>{number(observed.drop,4)}pp</dd></div>
          <div><dt>Recovered from trough</dt><dd>{number(observed.recovery,4)}pp</dd></div>
        </dl>
        <PathSparkline observed={observed} />
      </>}
    <h3>Time out of range</h3>
    {settlement.range_time_source !== 'accumulated'
      ? <p className="muted">Not reliably measured for this trade. The legacy timer could miss earlier excursions.</p>
      : <dl className="definition-list">
          <div><dt>Total outside range</dt><dd>{minutes(settlement.out_of_range_minutes_total)}</dd></div>
          <div><dt>Excursions</dt><dd>{number(settlement.out_of_range_excursions, 0)}</dd></div>
          <div><dt>Held</dt><dd>{minutes(settlement.minutes_held)}</dd></div>
        </dl>}
  </section>;
}

function PathSparkline({ observed }: { observed: RecordValue }) {
  const points = observed.points as [number,number][];
  if (points.length < 2) return null;
  const values = points.map(([,value]) => value);
  const min = Math.min(...values,0), max = Math.max(...values,0);
  const y = (value:number) => 32 - (value-min)/(max-min || 1)*32;
  const duration = Math.max(1, points.at(-1)![0]-points[0][0]);
  const line = points.map(([at,value]) => `${(at-points[0][0])/duration*100},${y(value)}`).join(' ');
  return <figure className="path-sparkline">
    <svg viewBox="0 0 100 32" preserveAspectRatio="none" role="img" aria-label={`Profit and loss path across ${points.length} samples`}>
      <line x1="0" y1={y(0)} x2="100" y2={y(0)} className="path-zero" />
      <polyline points={line} className="path-line" />
    </svg>
    <figcaption className="muted">{number(observed.count, 0)} observations, shown as {points.length} points.</figcaption>
  </figure>;
}

/** Live out-of-range time for an open position, shown where the book is read. */
export function LiveRangeBadge({ position }: { position: RecordValue }) {
  const inRange = position.in_range;
  const open = numeric(position.minutes_out_of_range);
  if (inRange === true) return <span className="range-badge in">In range</span>;
  if (inRange === false) {
    return <span className="range-badge out">
      Out of range{Number.isFinite(open) && open > 0 ? ` · ${minutes(open)}` : ""}
    </span>;
  }
  return <span className="range-badge unknown">Range unknown</span>;
}
