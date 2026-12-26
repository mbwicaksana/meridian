import { useMemo } from "react";
import type { EChartsOption } from "echarts";
import { number } from "./api";
import { Chart, EmptyState, Panel } from "./components";
import { money, type Currency } from "./ReportingCurrency";

const curveDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", day: "numeric", month: "short" });
const curveAmount = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export type PnlPoint = { date: string; value: number };

export function CumulativePnl({ points, unit, wallet = false, emptyTitle }: {
  points: PnlPoint[]; unit: Currency; wallet?: boolean; emptyTitle: string;
}) {
  const option = useMemo<EChartsOption>(() => ({
    animation: false,
    grid: { left: 2, right: 6, top: 10, bottom: 4, outerBoundsMode: "same" },
    tooltip: { trigger: "axis", confine: true, valueFormatter: value => money(value, unit) },
    xAxis: {
      type: "category", boundaryGap: false,
      data: points.map(point => point.date),
      axisLabel: { color: "#8e8b82", fontSize: 10, hideOverlap: true, margin: 12,
        formatter: value => Number.isFinite(Date.parse(value)) ? curveDate.format(new Date(value)) : "—" },
      axisTick: { show: false }, axisLine: { onZero: false, lineStyle: { color: "rgba(142,139,130,.45)" } },
    },
    yAxis: {
      type: "value", splitNumber: 4,
      axisLabel: { color: "#8e8b82", fontSize: 10, formatter: value => unit === 'SOL' ? number(value, 3) : curveAmount.format(value) },
      splitLine: { lineStyle: { color: "rgba(142,139,130,.18)" } },
    },
    series: [{ type: "line", name: wallet ? "Wallet P&L" : "Realized P&L", smooth: false, showSymbol: points.length === 1,
      lineStyle: { color: "#cc785c", width: 2.5 }, areaStyle: { color: "rgba(204,120,92,.12)" },
      data: points.map(point => point.value),
    }],
  }), [points, unit, wallet]);
  return <Panel title="Cumulative P&L" kicker={`All time · ${unit} · WIB (UTC+7)`}>
    {points.length ? <Chart option={option} ariaLabel={wallet ? "Cumulative wallet P&L chart" : "Cumulative realized return chart"} />
      : <EmptyState title={emptyTitle} />}
  </Panel>;
}
