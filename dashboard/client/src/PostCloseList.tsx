import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EChartsOption } from "echarts";
import { api, asRecord, asRows, dateTime, number, price, usd } from "./api";
import { Chart, DataTable, Drawer, ErrorState, LoadingState, Metric, PageHeader, Pagination, Panel } from "./components";

const time = (v: number) => new Date(v).toLocaleString("en-GB", { timeZone: "Asia/Jakarta", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
const outcomes: Record<string,string> = { STOP_LOSS:"Stop Loss", RECOVERY_GUARD:"Recovery Guard", STAGNATION:"Stagnation" };
const histories: Record<string,string> = { pending:"Queued", complete:"Complete", collecting:"Collecting", partial:"Partial", unavailable:"Unavailable" };
const detailPath = (position:string) => `/api/post-close/${encodeURIComponent(position)}`;

function CandleHistory() {
  const client = useQueryClient();
  const batch = useQuery({ queryKey:["post-close-fetch"], queryFn:()=>api("/api/post-close-fetch"),
    refetchInterval:q=>asRecord(q.state.data).status === "running" ? 3000 : 15000 });
  const fetchAll = useMutation({mutationFn:()=>api("/api/post-close-fetch",{method:"POST",body:"{}"}),
    onSuccess:result=>client.setQueryData(["post-close-fetch"],result)});
  const job = asRecord(batch.data), coverage = asRecord(job.coverage);
  const running = job.status === "running";
  const complete = Number(coverage.complete ?? 0), total = Number(job.eligible ?? 0);
  const waiting = Number(coverage.collecting ?? 0);
  const title = job.cooldownUntil ? "Provider cooldown" : running ? "Fetching candles" : job.status === "failed" ? "Fetch interrupted"
    : !total ? "No eligible trades" : complete === total ? "All histories complete" : waiting ? "Waiting for new candles" : "Last scan finished";
  return <Panel title="Candle history" action={<button className="button primary" disabled={!batch.data || running || fetchAll.isPending || complete === total}
    onClick={()=>fetchAll.mutate()}>{running ? "Fetching…" : fetchAll.isPending ? "Starting…" : "Fetch all candles"}</button>}>
    <div className="fetch-progress">
      <p>New trades are picked up within 30 seconds, even when this page is closed. Candles refresh every 10 minutes until two hours after exit, then missing data is retried up to three times.</p>
      <p><strong>Fetch all candles</strong> checks all three outcomes across every page. It skips complete histories and reuses saved candles. Filters only change the list below.</p>
      {batch.isLoading ? <span>Checking saved histories…</span> : batch.isError ? <p className="inline-error">Progress unavailable: {batch.error.message}</p> : <>
        <div aria-live="polite"><strong>{title}</strong><span>{number(complete,0)} / {number(total,0)} complete</span></div>
        <progress aria-label="Complete candle histories" max={Math.max(1,total)} value={complete} />
        <div className="fetch-recent">{["pending","collecting","partial","unavailable"].map(key=><span key={key}>{histories[key]} <strong>{number(coverage[key],0)}</strong></span>)}</div>
        {running && <div><span>{job.source === "manual" ? "Manual" : "Automatic"} run · {number(job.done,0)} / {number(job.total,0)} checks finished</span><span>Now: <strong>{String(asRecord(job.current).name ?? "Preparing")}</strong></span></div>}
        {job.cooldownUntil != null ? <small>Resuming after {dateTime(job.cooldownUntil)}</small> : !running && job.nextCheckAt != null ? <small>Next scheduled check: {dateTime(job.nextCheckAt)}</small> : null}
        {job.error != null && <p className="inline-error">{String(job.error)}</p>}
        <details><summary>Fetch details</summary>
          <p>{number(job.configuredRpm ?? 10,0)} requests/min maximum · {number(job.requests ?? 0,0)} requests this run · {number(job.rateLimits ?? 0,0)} rate limits</p>
          {job.finishedAt != null && <p>Last run finished: {dateTime(job.finishedAt)}</p>}
          {asRows(job.recent).map(r=><p key={String(r.position)}>{String(r.name)} · {number(r.candles,0)} candles · {r.outcome === "available" ? "Complete" : r.outcome === "failed" ? "Unavailable" : histories[String(r.outcome)]}</p>)}
          <small>Request log: {String(job.logPath)}</small>
        </details>
      </>}
      {fetchAll.isError && <p className="inline-error">{fetchAll.error.message}</p>}
    </div>
  </Panel>;
}

export function PostCloseListPage() {
  const client = useQueryClient();
  const [selected, setSelected] = useState("");
  const [showRaw, setShowRaw] = useState(false);
  const [filter, setFilter] = useState("ALL");
  const [offset, setOffset] = useState(0);
  const list = useQuery({ queryKey: ["/api/post-close"], queryFn: () => api("/api/post-close"), refetchInterval: 15000 });
  const detail = useQuery({ queryKey:["post-close",selected],queryFn:()=>api(`${detailPath(selected)}?cached=1`),enabled:!!selected,retry:false,
    refetchInterval:q=>{const d=asRecord(q.state.data);return d.queued ? 5000 : d.complete ? false : 30000;} });
  const refresh = useMutation({mutationFn:(position:string)=>api(detailPath(position)),onSuccess:(result,position)=>{
    client.setQueryData(["post-close",position],result);
    void client.invalidateQueries({queryKey:["/api/post-close"]});
    void client.invalidateQueries({queryKey:["post-close-fetch"]});
  }});
  const rows = asRows(list.data, ["trades"]);
  const filtered = rows.filter(r => filter === "ALL" || r.outcome === filter);
  const pageSize = 20;
  const pageOffset = offset < filtered.length ? offset : 0;
  const data = asRecord(detail.data);
  const diagnostics = asRecord(data.diagnostics);
  const flagged = asRows(diagnostics.flagged);
  const raw = flagged.length > 0 && showRaw;
  const metrics = raw ? asRecord(data.rawMetrics) : data;
  const refreshing = refresh.isPending && refresh.variables === selected;
  const trade = asRecord(data.trade);
  const range = asRecord(trade.range);
  const points = asRows(data.points);
  const series: [number,number|null][] = [];
  const lower = Number(range.min), upper = Number(range.max);
  for (const p of points) {
    const last = series.at(-1);
    if (last && Number(p.time)-last[0] > 60000) series.push([last[0]+60000,null]);
    const close = raw ? asRecord(p.raw).close ?? p.close : p.close;
    series.push([Number(p.time),close == null ? null : Number(close)-lower]);
  }
  const option: EChartsOption = {
    tooltip: { trigger: "axis", confine: true, valueFormatter: v => v == null || !Number.isFinite(Number(v)) ? "No candle data" : `${Number(v).toFixed(2)} bins` },
    grid: { left: 42, right: 16, bottom: 86, top: 40 },
    xAxis: { type: "time", min:Math.floor(Date.parse(String(trade.opened))/60000)*60000, max:Number(data.end)*1000, splitNumber: 4, axisLabel: { hideOverlap: true, fontSize: 10, lineHeight: 14, formatter: (v: number) => time(v).replace(", ", "\n") } },
    yAxis: { type: "value", name: "Bins above lower boundary", scale: true },
    dataZoom: [{ type: "inside" }, { type: "slider", bottom: 5, labelFormatter: (v: number) => time(v) }],
    series: [{ type: "line", name: "Candle close", showSymbol: false, connectNulls: false,
      data: series,
      lineStyle: { width: 2, color: "#2563eb" },
      markArea: { silent: true, itemStyle: { color: "rgba(22,163,74,0.08)" }, data: [[{ yAxis: 0 }, { yAxis: upper - lower }]] },
      markLine: { symbol: "none", label: { show: false }, data: [{ yAxis: 0 }, { yAxis: upper - lower }, { xAxis: Date.parse(String(trade.opened)) }, { xAxis: Date.parse(String(trade.closed)) }] },
    }],
  };
  return <div className="page"><PageHeader eyebrow="Historical replay" title="Post-close Analysis" intro="Review Stop Loss, Recovery Guard and Stagnation exits. Compare the original bin range with one-minute pool prices from deployment to two hours after close. All times WIB." />
    <CandleHistory />
    <Panel title={`Closed trades (${filtered.length})`} action={<select aria-label="Outcome filter" value={filter} onChange={e => { setFilter(e.target.value); setOffset(0); }}><option value="ALL">All outcomes</option>{Object.entries(outcomes).map(([key,label])=><option key={key} value={key}>{label} ({rows.filter(r=>r.outcome===key).length})</option>)}</select>}>
      <Pagination total={filtered.length} offset={pageOffset} size={pageSize} onChange={setOffset} />
      {list.isLoading ? <LoadingState /> : list.isError ? <ErrorState error={list.error} /> : <DataTable layout="post-close" rows={filtered.slice(pageOffset, pageOffset + pageSize)} columns={[
        { header: "Trade", cell: ({ row }) => <button className="text-link" onClick={() => setSelected(String(row.original.position))}>{String(row.original.name)} →</button> },
        { header: "Outcome", accessorKey: "outcome", cell: ({ getValue }) => outcomes[String(getValue())] },
        { header: "Closed · WIB", cell: ({ row }) => dateTime(row.original.closed) },
        { header: "Candles", cell: ({row})=>{const h=asRecord(row.original.history);return <span className="replay-count" data-status={String(h.status)}>{histories[String(h.status)]}{Number(h.count)>0 ? ` · ${number(h.count,0)}` : ""}</span>;} },
        { header: "Deposit", cell: ({ row }) => `${number(row.original.amount, 2)} SOL` },
        { header: "Settled P&L", cell: ({ row }) => usd(row.original.pnl) },
      ]} />}
    </Panel>
    {!selected && <Panel title="Reading a replay"><p>Select a pool to view its saved chart. Collecting means the two-hour window is still open. Partial means some minutes are missing. Unavailable means no usable candles have been saved.</p></Panel>}
    {selected && <Drawer title={`${trade.name ?? rows.find(r => r.position === selected)?.name ?? "Trade"} · Historical detail`} eyebrow="Post-close analysis · WIB" onClose={() => {setSelected("");setShowRaw(false);}}>
      {detail.isLoading ? <LoadingState label="Loading saved candles" /> : detail.isError ? <ErrorState error={detail.error} /> : <>
        <div className="replay-status"><strong>{data.complete ? "Complete history" : data.status === "pending" ? "Queued for automatic fetch" : data.status === "unavailable" ? "History unavailable" : data.completeWindow ? "Partial history" : "Collecting candles"}</strong>
          {data.diagnostics != null && <span> · {points.length} / {String(diagnostics.expectedMinutes)} minutes · {String(diagnostics.missingMinutes)} missing · {data.completeWindow ? "2h window elapsed" : `Window ends ${time(Number(data.targetEnd)*1000)}`}</span>}
          {data.complete !== true && <button className="button secondary" disabled={refreshing} onClick={()=>refresh.mutate(selected)}>{refreshing ? "Fetching…" : data.status === "pending" ? "Fetch now" : "Refresh history"}</button>}
          {data.reason != null && <p>{String(data.reason).replaceAll("_"," ")}</p>}
          {refresh.isError && refresh.variables === selected && <p className="inline-error">{refresh.error.message}</p>}
        </div>
        {flagged.length > 0 && <div className="replay-quality">
          <div><strong>{flagged.length} {flagged.length === 1 ? "minute" : "minutes"} with flagged prices</strong>
            <label><input type="checkbox" checked={raw} onChange={e=>setShowRaw(e.target.checked)} /> Show raw prices</label>
          </div>
          <details><summary>{raw ? "Chart and metrics include flagged prices" : "Flagged prices excluded from chart and metrics"}</summary>
            <p>Isolated moves of 10× or more are flagged unless supported by the same pool’s 5-minute Meteora range. A flagged low does not hide a valid close. No prices are interpolated.</p>
            {flagged.map(item => <p key={Number(item.time)}><strong>{time(Number(item.time))}</strong> · {asRows(item.fields).map(field =>
              `${String(field.field)} ${price(field.price,5)} SOL (${String(field.reason)}; ${field.reference ? "outside Meteora range" : "no 5m confirmation"})`).join(" · ")}</p>)}
          </details>
        </div>}
        <div className="metric-grid">
          <Metric label="Closed · WIB" value={dateTime(trade.closed)} note={outcomes[String(trade.outcome)]} />
          <Metric label="Settled P&L" value={usd(trade.pnl)} />
          <Metric label={raw ? "Deepest after close · Raw" : "Deepest after close"} value={metrics.deepest == null ? "Unavailable" : `${number(Math.max(0, lower - Number(metrics.deepest)), 1)} bins below range`}
            note={metrics.deepestAt == null ? undefined : `Candle at ${time(Number(metrics.deepestAt))} WIB`} />
          <Metric label="First in-range close candle" value={metrics.firstReturn == null ? "Not observed" : time(Number(metrics.firstReturn))} />
        </div>
        {points.length > 0 && <>
        <Chart option={option} ariaLabel="Historical candle close bins from deployment to two hours after exit" />
        <div className="replay-summary"><div><strong>Range</strong> {lower} → {upper} <span>· Step {String(trade.step)}</span></div>
          <div><strong>Period</strong> {points.length ? `${time(Number(points[0].time))} → ${time(Number(points[points.length - 1].time) + 60000)}` : "Unavailable"} WIB</div>
          <div className="replay-footnote">GeckoTerminal · 1m close in SOL · Estimated bins · {number(diagnostics.emptyMinutes ?? 0,0)} zero-volume minutes<br />Gaps are left blank. Post-exit metrics use traded minutes only: lows for depth and closes for range returns. In-range ≠ break-even.</div></div>
        </>}
      </>}
    </Drawer>}
  </div>;
}
