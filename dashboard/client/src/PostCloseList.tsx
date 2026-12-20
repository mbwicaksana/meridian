import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EChartsOption } from "echarts";
import { api, asRecord, asRows, dateTime, number, usd } from "./api";
import { Chart, DataTable, Drawer, ErrorState, LoadingState, Metric, PageHeader, Pagination, Panel } from "./components";

const time = (v: number) => new Date(v).toLocaleString("en-GB", { timeZone: "Asia/Jakarta", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
export function PostCloseListPage() {
  const client = useQueryClient();
  const batch = useQuery({ queryKey: ["post-close-fetch"], queryFn: () => api("/api/post-close-fetch"), refetchInterval: 2000 });
  const fetchAll = useMutation({ mutationFn: () => api("/api/post-close-fetch", { method: "POST", body: "{}" }), onSuccess: () => { void client.invalidateQueries({ queryKey: ["post-close-fetch"] }); } });
  const job = asRecord(batch.data);
  const running = job.status === "running";
  const [selected, setSelected] = useState("");
  const [filter, setFilter] = useState("ALL");
  const [offset, setOffset] = useState(0);
  const list = useQuery({ queryKey: ["/api/post-close"], queryFn: () => api("/api/post-close"), refetchInterval: 60000 });
  const detail = useQuery({ queryKey: ["post-close", selected], queryFn: () => api(`/api/post-close/${encodeURIComponent(selected)}`), enabled: !!selected, retry: false, staleTime: 300000 });
  const rows = asRows(list.data, ["trades"]);
  const filtered = rows.filter(r => filter === "ALL" || r.outcome === filter);
  const pageSize = 20;
  const pageOffset = offset < filtered.length ? offset : 0;
  const data = asRecord(detail.data);
  const diagnostics = asRecord(data.diagnostics);
  useEffect(() => {
    if (diagnostics.stopReason !== "request_limit_reached" || detail.isFetching) return;
    const timer = setTimeout(() => { void detail.refetch(); }, 4000);
    return () => clearTimeout(timer);
  }, [detail.dataUpdatedAt, detail.isFetching, diagnostics.stopReason, selected]);
  const trade = asRecord(data.trade);
  const range = asRecord(trade.range);
  const points = asRows(data.points);
  const lower = Number(range.min), upper = Number(range.max);
  const option: EChartsOption = {
    tooltip: { trigger: "axis", confine: true, valueFormatter: v => v == null || !Number.isFinite(Number(v)) ? "No candle data" : `${Number(v).toFixed(2)} bins` },
    grid: { left: 42, right: 16, bottom: 86, top: 40 },
    xAxis: { type: "time", splitNumber: 4, axisLabel: { hideOverlap: true, fontSize: 10, lineHeight: 14, formatter: (v: number) => time(v).replace(", ", "\n") } },
    yAxis: { type: "value", name: "Bins above lower boundary", scale: true },
    dataZoom: [{ type: "inside" }, { type: "slider", bottom: 5, labelFormatter: (v: number) => time(v) }],
    series: [{ type: "line", name: "Candle close", showSymbol: false, connectNulls: true,
      data: points.map(p => [Number(p.time), Number(p.close) - lower]),
      lineStyle: { width: 2, color: "#2563eb" },
      markArea: { silent: true, itemStyle: { color: "rgba(22,163,74,0.08)" }, data: [[{ yAxis: 0 }, { yAxis: upper - lower }]] },
      markLine: { symbol: "none", label: { show: false }, data: [{ yAxis: 0 }, { yAxis: upper - lower }, { xAxis: Date.parse(String(trade.opened)) }, { xAxis: Date.parse(String(trade.closed)) }] },
    }],
  };
  return <div className="page"><PageHeader eyebrow="Historical replay" title="Post-close Analysis" intro="All closed Stop Loss and Recovery Guard trades. Select a trade to reconstruct deployment through two hours after close. All times WIB." />
    <Panel title="Candle history" action={<button className="button primary" disabled={running || fetchAll.isPending} onClick={() => fetchAll.mutate()}>{running ? "Fetching…" : fetchAll.isPending ? "Starting…" : "Fetch all candles"}</button>}>
      <div className="fetch-progress"><div><strong>{running ? "Fetching in background" : job.status === "completed" ? "Fetch completed" : job.status === "interrupted" ? "Interrupted — click to resume from cache" : job.status === "failed" ? "Fetch stopped — retry available" : "Ready to fetch"}</strong><span>{number(job.configuredRpm ?? 10, 0)} requests/min max · Cached data reused</span></div>
        <progress aria-label="Candle fetch progress" max={Math.max(1, Number(job.total) || 1)} value={Number(job.done) || 0} />
        <div><span>{number(job.done ?? 0, 0)} / {number(job.total ?? rows.length, 0)} trades</span><span>{number(job.available ?? 0, 0)} available · {number(job.partial ?? 0, 0)} partial · {number(job.failed ?? 0, 0)} unavailable</span></div>
        {running && <p>Now: <strong>{String(asRecord(job.current).name ?? "Preparing")}</strong></p>}
        <small>{number(job.requests ?? 0, 0)} API attempts · {number(job.rateLimits ?? 0, 0)} rate-limit responses · Auto slowdown on 429. RPM is a conservative starting limit, not a verified provider ceiling.</small>
        {asRows(job.recent).length > 0 && <div className="fetch-recent">{asRows(job.recent).map(r => <span key={String(r.position)}>{String(r.name)} · {String(r.outcome)} · {number(r.candles, 0)} candles</span>)}</div>}
        <small>Request log: dashboard/data/post-close/requests.jsonl</small>
        {fetchAll.isError && <p className="inline-error">{fetchAll.error.message}</p>}{batch.isError && <p className="inline-error">Progress unavailable: {batch.error.message}</p>}
      </div>
    </Panel>
    <Panel title={`Closed trades (${filtered.length})`} action={<select aria-label="Outcome filter" value={filter} onChange={e => { setFilter(e.target.value); setOffset(0); }}><option value="ALL">All outcomes</option><option value="STOP_LOSS">Stop Loss</option><option value="RECOVERY_GUARD">Recovery Guard</option></select>}>
      <Pagination total={filtered.length} offset={pageOffset} size={pageSize} onChange={setOffset} />
      {list.isLoading ? <LoadingState /> : list.isError ? <ErrorState error={list.error} /> : <DataTable layout="post-close" rows={filtered.slice(pageOffset, pageOffset + pageSize)} columns={[
        { header: "Trade", cell: ({ row }) => <button className="text-link" onClick={() => setSelected(String(row.original.position))}>{String(row.original.name)} →</button> },
        { header: "Outcome", accessorKey: "outcome", cell: ({ getValue }) => String(getValue() ?? "—").replaceAll("_", " ") },
        { header: "Closed · WIB", cell: ({ row }) => dateTime(row.original.closed) },
        { header: "Deposit", cell: ({ row }) => `${number(row.original.amount, 2)} SOL` },
        { header: "Settled P&L", cell: ({ row }) => usd(row.original.pnl) },
      ]} />}
    </Panel>
    {!selected && <Panel title="Select a trade"><p>Click a pool name above to open its historical chart in a detail panel. History is fetched on demand and cached locally. Older pool history may be partial or unavailable.</p></Panel>}
    {selected && <Drawer title={`${trade.name ?? rows.find(r => r.position === selected)?.name ?? "Trade"} · Historical detail`} eyebrow="Post-close analysis · WIB" onClose={() => setSelected("")}>
      {data.diagnostics != null && <div className="replay-status"><strong>{data.reachedStart ? "From entry" : diagnostics.stopReason === "request_limit_reached" ? "Loading older candles" : "Partial history"}</strong><span> · {String(diagnostics.missingMinutes ?? 0)} missing min · {data.completeWindow ? "2h window elapsed" : "2h window in progress"}</span>
        {data.canContinue === true && <button className="text-link" disabled={detail.isFetching} onClick={() => detail.refetch()}>Retry / continue</button>}</div>}
      {detail.isFetching ? <LoadingState label="Loading historical candles — first fetch can take up to a few minutes" /> : detail.isError ? <ErrorState error={detail.error} /> : data.status !== "available" ? <><p>{String(data.reason ?? "No historical candles are available for this pool and period.")}</p><button className="button secondary" onClick={() => detail.refetch()}>Retry history</button></> : <>
        <div className="metric-grid"><Metric label="Closed · WIB" value={dateTime(trade.closed)} note={String(trade.outcome)} /><Metric label="Settled P&L" value={usd(trade.pnl)} /><Metric label="Deepest after close" value={data.deepest == null ? "Unavailable" : `${number(Math.max(0, lower - Number(data.deepest)), 1)} bins below range`} /><Metric label="First in-range close candle" value={data.firstReturn == null ? "Not observed" : time(Number(data.firstReturn))} /></div>
        <Chart option={option} ariaLabel="Historical candle close bins from deployment to two hours after exit" />
        <div className="replay-summary"><div><strong>Range</strong> {lower} → {upper} <span>· Step {String(trade.step)}</span></div>
          <div><strong>Period</strong> {points.length ? `${time(Number(points[0].time))} → ${time(Number(points[points.length - 1].time) + 60000)}` : "Unavailable"} WIB</div>
          <div className="replay-footnote">GeckoTerminal · 1m close · {points.length} candles · Estimated bins<br />Gaps connected; deepest drop uses lows. In-range ≠ break-even.</div></div>
      </>}
    </Drawer>}
  </div>;
}
