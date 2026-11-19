import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, asRecord, asRows, number, numeric, pct, text, usd, type RecordValue } from "./api";
import { EmptyState, ErrorState, LoadingState } from "./components";

/**
 * v2.7.0: the shape of a closed position, stated in one sentence.
 *
 * The record already carried how far a position travelled. It did not carry
 * when, for how long, or whether it recovered, so answering that for a single
 * trade meant replaying gigabytes of snapshot logs. This reads the persisted
 * summary and, for the sparkline, one bounded series.
 */

const known = (value: unknown) => Number.isFinite(numeric(value));
const minutes = (value: unknown) => {
  if (!known(value)) return "—";
  const total = numeric(value);
  if (total < 60) return `${number(total, total < 10 ? 1 : 0)}m`;
  return `${Math.floor(total / 60)}h ${Math.round(total % 60)}m`;
};

/** One plain sentence describing the path, or null when nothing is known. */
function narrative(summary: RecordValue, settledPct: unknown): string | null {
  const trough = numeric(summary.trough_pct);
  const troughAt = numeric(summary.trough_at_minute);
  const recovery = numeric(summary.recovery_from_trough_pp);
  if (!Number.isFinite(trough)) return null;
  const where = Number.isFinite(troughAt) ? ` at minute ${Math.round(troughAt)}` : "";
  const base = `Fell to ${pct(trough)}${where}`;
  if (Number.isFinite(recovery) && recovery > 0.05) {
    return `${base}, then recovered ${number(recovery, 1)}pp before closing at ${pct(settledPct)}.`;
  }
  return `${base} and did not recover before closing at ${pct(settledPct)}.`;
}

export function ClosePathSection({ position, settlement, settledPct }: {
  position: string; settlement: RecordValue; settledPct: unknown;
}) {
  const summary = asRecord(settlement.path_summary);
  const hasSummary = Object.keys(summary).length > 0;
  const rangeSource = text(settlement.range_time_source, "legacy_single_timestamp");
  const legacyRange = rangeSource !== "accumulated";
  const oorTotal = settlement.out_of_range_minutes_total;
  const enriched = { ...summary, trough_pct: settlement.lowest_pnl_pct };
  const sentence = hasSummary ? narrative(enriched, settledPct) : null;

  return <section className="close-path">
    <h3>Close path</h3>
    {!hasSummary
      ? <EmptyState title="Path summary unavailable for this trade"
          detail="This position closed before path recording, so its shape was never measured." />
      : <>
        {sentence && <p className="close-path-story">{sentence}</p>}
        <dl className="definition-list">
          <div><dt>Peak reached</dt><dd>{pct(settlement.peak_pnl_pct)} at minute {known(summary.peak_at_minute) ? number(summary.peak_at_minute, 0) : "—"}</dd></div>
          <div><dt>Trough reached</dt><dd>{pct(settlement.lowest_pnl_pct)} at minute {known(summary.trough_at_minute) ? number(summary.trough_at_minute, 0) : "—"}</dd></div>
          <div><dt>Time below −5%</dt><dd>{minutes(summary.minutes_below_5pct)}</dd></div>
          <div><dt>Time below −10%</dt><dd>{minutes(summary.minutes_below_10pct)}</dd></div>
          <div><dt>Sharpest 5 minute fall</dt><dd>{known(summary.max_drop_5min_pp) ? `${number(summary.max_drop_5min_pp, 1)}pp` : "—"}</dd></div>
          <div><dt>Recovered from trough</dt><dd>{known(summary.recovery_from_trough_pp) ? `${number(summary.recovery_from_trough_pp, 1)}pp` : "—"}</dd></div>
        </dl>
        <p className="muted">
          Measured from {number(summary.ticks_observed, 0)} observations
          {numeric(summary.ticks_rejected_suspicious) > 0
            ? `, with ${number(summary.ticks_rejected_suspicious, 0)} rejected as unreliable price readings` : ""}.
        </p>
      </>}

    <h3>Time out of range</h3>
    {legacyRange
      ? <p className="muted">
          Not reliably measured for this trade. Out-of-range time was derived from a single
          timestamp, so an excursion that ended before close was recorded as zero.
        </p>
      : <dl className="definition-list">
          <div><dt>Total outside range</dt><dd>{minutes(oorTotal)}</dd></div>
          <div><dt>Excursions</dt><dd>{number(settlement.out_of_range_excursions, 0)}</dd></div>
          <div><dt>Held</dt><dd>{minutes(settlement.minutes_held)}</dd></div>
        </dl>}

    <PathSparkline position={position} />
  </section>;
}

function PathSparkline({ position }: { position: string }) {
  const path = `/api/trades/${encodeURIComponent(position)}/path`;
  const query = useQuery({ queryKey: [path], queryFn: () => api<RecordValue>(path), retry: false });
  const result = query.data ?? {};
  const points = asRows(result.points);
  const geometry = useMemo(() => {
    const values = points.map((p) => numeric(p.pct)).filter(Number.isFinite);
    if (values.length < 2) return null;
    const min = Math.min(...values, 0);
    const max = Math.max(...values, 0);
    const span = max - min || 1;
    const width = 100, height = 32;
    const line = values.map((value, index) =>
      `${(index / (values.length - 1)) * width},${height - ((value - min) / span) * height}`).join(" ");
    const zero = height - ((0 - min) / span) * height;
    return { line, zero, min, max, count: values.length };
  }, [points]);

  if (query.isLoading) return <LoadingState label="Reading the price path" />;
  if (query.isError) return <ErrorState error={query.error} retry={() => query.refetch()} />;
  if (!geometry) {
    return <p className="muted">
      Price path unavailable{result.reason ? `: ${text(result.reason).replace(/_/g, " ")}` : ""}.
      Snapshot logs are not retained indefinitely.
    </p>;
  }
  return <figure className="path-sparkline">
    <svg viewBox="0 0 100 32" preserveAspectRatio="none" role="img"
      aria-label={`Profit and loss path across ${geometry.count} samples, from ${pct(geometry.max)} at best to ${pct(geometry.min)} at worst`}>
      <line x1="0" y1={geometry.zero} x2="100" y2={geometry.zero} className="path-zero" />
      <polyline points={geometry.line} className="path-line" />
    </svg>
    <figcaption className="muted">
      {number(result.total_ticks, 0)} observations
      {result.downsampled === true ? `, shown as ${geometry.count} points` : ""}
      {numeric(result.rejected_suspicious) > 0
        ? `, ${number(result.rejected_suspicious, 0)} rejected as unreliable` : ""}
      {result.status === "partial" ? ". Partial scan." : "."}
    </figcaption>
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
