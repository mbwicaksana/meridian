import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import type { EChartsOption } from "echarts";
import { api, asRecord, asRows, dateTime, timeOnly, humanizeCode, number, numeric, pct, queryString, ratePct, text, usd, type RecordValue } from "./api";
import { Chart, DataTable, Drawer, EmptyState, ErrorState, JsonEvidence, LoadingState, Metric, PageHeader, Panel, Signed, StatusBadge, type SortDirection } from "./components";
import { PerformanceCalendar } from "./PerformanceCalendar";
import { Coverage, money, returnPct, useReportingCurrency, type Currency } from './ReportingCurrency';
import { ClosePathSection, LiveRangeBadge } from "./ClosePath";
import { HeliusQuota } from "./HeliusQuota";
import { InventoryGuardStatus } from "./InventoryGuardStatus";
import { DownloadPnlCard, cardNumber, safeCardId } from "./PnlCard";

function useApi(path: string, keys: string[] = [], refetchInterval?: number) {
  return useQuery({ queryKey: [path], queryFn: () => api(path), enabled: Boolean(path), refetchInterval, select: (value) => ({ raw: value, rows: asRows(value, keys), record: asRecord(value) }) });
}

const find = (record: RecordValue, ...keys: string[]) => keys.map((key) => record[key]).find((value) => value !== undefined);
const pnlValue = (row: RecordValue) => find(row, "pnl_pct", "pnlPct", "net_pnl_pct", "return_pct");
const pairValue = (row: RecordValue) => text(find(row, "pool_name", "pair", "name", "symbol"), "Unnamed pool");
const nestedFind = (value: unknown, ...keys: string[]): unknown => {
  const record = asRecord(value);
  const direct = find(record, ...keys);
  if (direct !== undefined) return direct;
  for (const child of Object.values(record)) {
    if (child && typeof child === "object") {
      const nested = nestedFind(child, ...keys);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
};
const operationalText = (value: unknown) => text(value, "—")
  .replace(/\s+(S2 info:|S3 pool:|S4 indicators?:|Final:)/g, "\n$1")
  .replace(/\s*•\s*/g, "\n• ")
  .trim();
const screeningMetric = (row: RecordValue, keys: string[], pattern: RegExp): unknown => {
  const direct = nestedFind(row, ...keys);
  if (direct !== undefined) return direct;
  const evidence = [...(Array.isArray(row.risks) ? row.risks : []), text(row.reason, "")].join(" ");
  const match = evidence.match(pattern);
  return match?.[1] === undefined ? undefined : Number(match[1]);
};
const humanKey = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
const sol = (value: unknown) => {
  if (value === null || value === undefined || value === "") return "—";
  const formatted = number(value, 4);
  return formatted === "—" ? formatted : `${formatted} SOL`;
};
// v2.4.0: the dashboard performs no financial derivation. `peak_pnl_usd` and
// `lowest_pnl_usd` are derived server-side by `withPnlExtrema`, so this cell
// only formats what the API returned.
const extremaCell = (row: RecordValue, prefix: "peak" | "lowest") => {
  const percentage = row[`${prefix}_pnl_pct`] ?? undefined;
  return <div className="cell-stack"><Signed value={percentage}><strong>{pct(percentage)}</strong></Signed><span>{usd(row[`${prefix}_pnl_usd`])}</span></div>;
};

function LifecycleControls({ state }: { state: RecordValue }) {
  const client = useQueryClient();
  const [pending, setPending] = useState<string | null>(null);
  const actionMutation = useMutation({
    mutationFn: (action: string) => api(`/api/lifecycle/${action}`, { method: "POST", body: "{}" }),
    onSuccess: () => { setPending(null); void client.invalidateQueries({ queryKey: ["/api/status"] }); },
    onError: () => { void client.invalidateQueries({ queryKey: ["/api/status"] }); },
  });
  const controls = asRecord(state.controls);
  const actions = ["start", "stop", "restart"];
  const tooltips: Record<string, string> = {
    start: "Start Meridian through PM2 with automatic crash recovery",
    stop: "Stop Meridian in PM2; positions stay on-chain and are not managed while stopped",
    restart: "Gracefully restart the Meridian process through PM2",
  };
  return <div className="lifecycle"><div className="button-row">{actions.map((action) => {
    const config = asRecord(controls[action]);
    const allowed = config.enabled === true;
    const reason = text(config.reason ?? config.disabled_reason, "Unavailable in the current process state");
    return <span className="control-wrap" key={action}><button className={action === "stop" ? "button danger" : action === "start" || action === "resume" ? "button primary" : "button secondary"} disabled={!allowed || actionMutation.isPending} onClick={() => setPending(action)}><span className="btn-label">{action}</span><span className="btn-tooltip">{tooltips[action] ?? ""}</span></button>{!allowed && <span className="disabled-reason">{reason}</span>}</span>;
  })}</div>{actionMutation.isError && <p className="inline-error">{actionMutation.error.message}</p>}{pending && <div className="confirm"><div><strong>Confirm {pending}</strong><p>This changes the autonomous process lifecycle. Existing on-chain positions are not hidden or discarded.</p></div><div className="button-row"><button className="button secondary" onClick={() => setPending(null)}>Cancel</button><button className="button primary" onClick={() => actionMutation.mutate(pending)}>Confirm {pending}</button></div></div>}</div>;
}

export function OverviewPage() {
  const status = useApi("/api/status", [], 5_000);
  const positions = useApi("/api/positions?open=true&limit=5", ["positions"], 5_000);
  const performance = useApi("/api/performance/summary");
  if (status.isLoading) return <LoadingState label="Opening the operations desk" />;
  const state = status.data?.record ?? {};
  const perf = performance.data?.record ?? {};
  const live = positions.data?.rows ?? [];
  const runtime = asRecord(state.runtime);
  const mandate = asRecord(state.mandate);
  return <div className="page"><PageHeader eyebrow="Operations, at a glance" title="The desk is listening." intro="A live editorial view of capital, agent cadence, and the evidence behind every deployment." actions={<StatusBadge value={find(state, "status", "state", "lifecycle") ?? (status.isError ? "offline" : "unknown")} />} />
    {status.isError && <ErrorState error={status.error} retry={() => status.refetch()} />}
    <div className="metric-grid"><Metric label="Open positions" value={text(find(state, "open_positions", "openPositions") ?? live.filter((item) => item.closed !== true).length)} note="Persisted position registry" /><Metric label="Indexed trades" value={number(find(asRecord(state.tradeIndex), "count"), 0)} note="Closed-trade read model" /><Metric label="Realized P&L" value={usd(find(perf, "realized_pnl_usd", "realizedPnlUsd", "net_pnl_usd"))} tone={Number(find(perf, "realized_pnl_usd", "net_pnl_usd")) >= 0 ? "positive" : "negative"} /><Metric label="Runtime PID" value={text(find(runtime, "pid"))} note={text(find(runtime, "source"), "Runtime detector")} /></div>
    <HeliusQuota />
    <div className="split wide-left"><Panel title="Process control" kicker="Lifecycle"><LifecycleControls state={state} /></Panel><Panel title="Current mandate" kicker="Agent state" dark><dl className="definition-list"><div><dt>Mode</dt><dd>{text(find(mandate, "mode"), "Unknown")}</dd></div><div><dt>Runtime</dt><dd>{text(find(state, "status"), "unknown")}</dd></div><div><dt>Owner source</dt><dd>{text(find(mandate, "runtime_owner") ?? find(runtime, "source"), "Unknown")}</dd></div><div><dt>Warning</dt><dd>{text(find(runtime, "warning"), "None")}</dd></div></dl></Panel></div>
    <Panel title="Live book" kicker="Active deployments only" action={<a className="text-link" href="/positions">Open live book →</a>}><PositionTable rows={live} /></Panel>
  </div>;
}

const positionColumns: ColumnDef<RecordValue>[] = [
  { id: "pool", header: "Pool", cell: ({ row }) => <strong>{pairValue(row.original)}</strong> },
  { id: "state", header: "State", cell: ({ row }) => typeof row.original.in_range === "boolean"
    ? <LiveRangeBadge position={row.original} />
    : <div className="cell-stack"><StatusBadge value={find(row.original, "status", "range_status", "state") ?? "open"} /><LiveRangeBadge position={row.original} /></div> },
  { id: "bins", header: "Bins", cell: ({ row }) => {
    const range = asRecord(row.original.bin_range);
    const below = range.bins_below;
    return typeof below === "number" ? number(below, 0) : "—";
  } },
  { id: "pnl", header: "Unrealized P&L", cell: ({ row }) => <div className={`cell-stack ${Number(pnlValue(row.original)) >= 0 ? "positive" : "negative"}`}><strong>{pct(pnlValue(row.original))}</strong><span>{usd(find(row.original, "pnl_true_usd", "pnl_usd", "net_pnl_usd"))}</span></div> },
  { id: "peak", header: "Peak P&L", cell: ({ row }) => extremaCell(row.original, "peak") },
  { id: "lowest", header: "Lowest P&L", cell: ({ row }) => extremaCell(row.original, "lowest") },
  { id: "yield", header: "Live yield", cell: ({ row }) => pct(find(row.original, "fee_per_tvl_24h")) },
  { id: "deposit", header: "Deposit", cell: ({ row }) => sol(Number(row.original.amount_sol) > 0 ? row.original.amount_sol : find(row.original, "deposit_sol")) },
  { id: "deployed", header: "Deployed", cell: ({ row }) => timeOnly(find(row.original, "deployed_at", "opened_at")) },
];

const positionHeaderHints: Record<string, string> = {
  pool: "Pool pair name",
  state: "In-range or out-of-range status",
  value: "Current position value in USD",
  pnl: "Unrealized profit/loss percentage and USD",
  peak: "Highest confirmed P&L since deploy",
  lowest: "Lowest confirmed P&L since deploy",
  fees: "Unclaimed swap fees in USD",
  yield: "Fee/TVL ratio — daily yield estimate",
  bins: "Number of bins below the active bin at deploy",
  deposit: "SOL deposited at deploy",
  deployed: "Deployment timestamp",
};

function PositionTable({ rows, onRowClick }: { rows: RecordValue[]; onRowClick?: (row: RecordValue) => void }) {
  return <DataTable layout="positions" rows={rows} columns={positionColumns} onRowClick={onRowClick} empty={onRowClick ? "The live book is clear" : "No live positions"} headerHints={positionHeaderHints} />;
}

export function PositionsPage() {
  const query = useApi("/api/positions?open=true&limit=200", ["positions"], 5_000);
  const [selected, setSelected] = useState<RecordValue | null>(null);
  const summary = asRecord(query.data?.record.summary);
  const totalUnrealized = find(summary, "total_unrealized_pnl_usd");
  const totalPeak = find(summary, "total_peak_unrealized_pnl_usd");
  const totalLowest = find(summary, "total_lowest_unrealized_pnl_usd");
  return <div className="page"><PageHeader eyebrow="Capital in motion" title="Live positions" intro="Range health, accrued fees, and the precise persisted state of every open deployment." /><InventoryGuardStatus />{query.isLoading ? <LoadingState /> : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} /> : <><div className="position-metric-grid"><Metric label="Total Unrealized P&L" value={usd(totalUnrealized)} tone={Number(totalUnrealized) >= 0 ? "positive" : "negative"} note="Current P&L across open positions" /><Metric label="Total Peak Unrealized P&L" value={usd(totalPeak)} tone={Number(totalPeak) >= 0 ? "positive" : "negative"} note="Sum of each position's confirmed peak" /><Metric label="Total Lowest Unrealized P&L" value={usd(totalLowest)} tone={Number(totalLowest) >= 0 ? "positive" : "negative"} note="Sum of each position's confirmed low" /></div><Panel title={`${query.data?.rows.length ?? 0} active deployments`} kicker="Persisted registry"><PositionTable rows={query.data?.rows ?? []} onRowClick={setSelected} /></Panel></>}{selected && <Drawer title={pairValue(selected)} eyebrow="Position detail" onClose={() => setSelected(null)}><DetailList record={selected} /><h3>Range and guard evidence</h3><JsonEvidence value={find(selected, "guard", "range", "bin_range", "evidence") ?? selected} /></Drawer>}</div>;
}

function ledgerTime(value: unknown) {
  const formatted = dateTime(value);
  const [day, clock] = formatted.split(", ");
  return clock ? <div className="ledger-time"><span>{day}</span><span>{clock}</span></div> : formatted;
}

function closeLabel(row: RecordValue) {
  const reason = humanizeCode(find(row, "close_reason", "close_trigger", "decision_code"));
  const trigger = row.trigger_pnl_currency;
  return row.outcome_code === 'TRAILING_TP' && (trigger === 'SOL' || trigger === 'USD')
    ? reason.replace(/^Trailing TP:/i, `Trailing TP (${trigger}):`) : reason;
}

export function TradesPage() {
  const { unit, selector, ready } = useReportingCurrency();
  const [filters, setFilters] = useState({ search: "", outcome: "", from: "", to: "" });
  const [sort, setSort] = useState<{ column: string; direction: SortDirection }>({ column: "recorded_at", direction: "desc" });
  const [offset, setOffset] = useState(0);
  const limit = 50;
  const path = `/api/trades${queryString({ ...filters, currency:unit, sort: sort.column, order: sort.direction, limit, offset })}`;
  const query = useApi(ready ? path : '', ["trades", "history"], 60_000);
  // v2.4.0: outcome options are derived from the real distribution instead of a
  // hardcoded list that omitted roughly half of the ledger.
  const performance = useApi("/api/performance", []);
  const outcomes = Object.entries(asRecord(asRecord(performance.data?.record).outcomes))
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  const [selected, setSelected] = useState<RecordValue | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("position") ? { position: params.get("position"), close_attempt_id: params.get("close_attempt_id") } : null;
  });
  const total = Number(query.data?.record.total ?? 0);
  useEffect(() => setOffset(0), [filters, sort, unit]);
  const resultCell = (amount:unknown, percent:unknown) => <div className="cell-stack" title={money(amount,unit)}>
    <Signed value={percent}><strong>{returnPct(percent)}</strong></Signed><span>{money(amount,unit,true)}</span>
  </div>;
  const observed = (value:unknown) => resultCell(asRecord(value).amount,asRecord(value).pct);
  const columns: ColumnDef<RecordValue>[] = [
    { id: "deployed_at", header: "Deployed", cell: ({ row }) => ledgerTime(find(row.original, "deployed_at", "opened_at")) },
    { id: "recorded_at", header: "Closed", cell: ({ row }) => ledgerTime(find(row.original, "recorded_at", "closed_at", "settled_at", "timestamp")) },
    { id: "hold", header: "Hold", cell: ({ row }) => { const minutes = Number(nestedFind(row.original, "minutes_held")); if (Number.isFinite(minutes)) return text(minutes >= 60 ? `${Math.floor(minutes / 60)}h ${Math.round(minutes % 60)}m` : `${Math.round(minutes)}m`); const d = new Date(String(find(row.original, "deployed_at", "opened_at") ?? "")).getTime(); const c = new Date(String(find(row.original, "recorded_at", "closed_at", "settled_at", "timestamp") ?? "")).getTime(); if (!Number.isFinite(d) || !Number.isFinite(c) || c < d) return text(null); const mins = Math.round((c - d) / 60000); return text(mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`); } },
    { id: "pair", header: "Pool", cell: ({ row }) => <strong>{pairValue(row.original)}</strong> },
    { id: "pnl_pct", header: "Result", cell: ({ row }) => resultCell(row.original.result,row.original.result_pct) },
    { id: "peak", header: "Peak P&L", cell: ({ row }) => observed(row.original.observed_peak) },
    { id: "lowest", header: "Lowest P&L", cell: ({ row }) => observed(row.original.observed_lowest) },
    { id: "fees", header: "Fees", cell: ({ row }) => <span title={money(row.original.fees,unit)}>{money(row.original.fees,unit,true)}</span> },
    { id: "close", header: "Close", cell: ({ row }) => <span className="truncate">{closeLabel(row.original)}</span> },
  ];
  const headerHints: Record<string, string> = {
    pnl_pct: "Authoritative settled result for the closed position.",
    peak: `Highest observed ${unit} return before settlement.`,
    lowest: `Lowest observed ${unit} return before settlement.`,
    hold: "Time between deploy and close.",
  };
  return <div className="page"><PageHeader eyebrow="Auditable execution" title="Trade history" actions={selector} intro={`Results and fees in ${unit}. Peak and lowest reflect observations before settlement. A dash means no verified data.`} />
    <Panel title="Find a trade" kicker="Rich filters"><div className="filters trade-filters"><label><span>Pool or position</span><input value={filters.search} onChange={(e) => setFilters({ ...filters, search: e.target.value })} placeholder="Name or address" title="Search by pool name or position address" /></label><label><span>Outcome</span><select value={filters.outcome} onChange={(e) => setFilters({ ...filters, outcome: e.target.value })} title="Filter by close outcome"><option value="">All outcomes</option>{outcomes.map(([code, count]) => <option key={code} value={code}>{humanizeCode(code)} ({number(count, 0)})</option>)}</select></label><label><span>From</span><input type="date" value={filters.from} onChange={(e) => setFilters({ ...filters, from: e.target.value })} title="Start date, inclusive" /></label><label><span>To</span><input type="date" value={filters.to} onChange={(e) => setFilters({ ...filters, to: e.target.value })} title="End date, inclusive" /></label></div></Panel>
    {query.isLoading ? <LoadingState /> : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} /> : <Panel title={`${total.toLocaleString()} ledger entries`} kicker={total ? `Showing ${offset + 1}-${Math.min(offset + limit, total)}` : "No matching records"} action={<div className="button-row"><button className="button secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>Previous</button><button className="button secondary" disabled={offset + limit >= total} onClick={() => setOffset(offset + limit)}>Next</button></div>}>
      <div className="trade-ledger" data-currency={unit}>
        <DataTable rows={query.data?.rows ?? []} columns={columns} onRowClick={setSelected} empty="No trades match these filters" headerHints={headerHints} caption="Settled trade ledger" serverSort={{ sortable: ["recorded_at", "pnl_pct", "pnl_usd", "pair"], active: sort.column, direction: sort.direction, onChange: (column, direction) => setSort({ column, direction }) }} />
      </div>
    </Panel>}
    {selected && <TradeDrawer trade={selected} unit={unit} onClose={() => setSelected(null)} />}</div>;
}

function TradeDrawer({ trade, unit, onClose }: { trade: RecordValue; unit:Currency; onClose: () => void }) {
  const id = text(find(trade, "id", "position", "position_address"), "");
  const detail = useApi(id ? `/api/trades/${encodeURIComponent(id)}?currency=${unit}` : "", ["trade"]);
  const envelope = detail.data?.record ?? {};
  const record = Object.keys(asRecord(envelope.record)).length ? asRecord(envelope.record) : trade;
  const deployment = find(record, "deploy", "deployment", "deploy_evidence", "filter_snapshot", "config_evidence");
  const close = asRecord(record.close);
  const settlement = find(close, "settlement", "close_settlement", "reconciliation") ?? find(record, "settlement", "close_settlement", "reconciliation");
  const summary = asRecord(envelope.summary);
  const settledPct = summary.result_pct;
  const result = summary.result;
  const basis = unit==='SOL' ? summary.initial_sol : summary.initial_value_usd;
  // Legacy triggers did not identify their unit. Their "USD" field may be SOL.
  const triggerUnit = close.trigger_pnl_currency==='SOL' || close.trigger_pnl_currency==='USD' ? close.trigger_pnl_currency : null;
  const triggerPct = triggerUnit ? close.trigger_pnl_pct : null;
  const triggerLabel = triggerPct==null ? 'Return unavailable' : `${returnPct(triggerPct)} (recorded)`;
  const requestedAttempt = trade.close_attempt_id;
  const attemptMismatch = requestedAttempt != null && requestedAttempt !== (record.close_attempt_id ?? asRecord(envelope.summary).close_attempt_id);
  const held = cardNumber(nestedFind(record, 'minutes_held') ?? nestedFind(trade, 'minutes_held'));
  const exit = find(close, 'outcome_code', 'decision_code') ?? summary.outcome_code ?? trade.outcome_code;
  const pair = text(find(asRecord(record.market), 'pool_name', 'pair'), pairValue(trade));
  return <Drawer title={pair} eyebrow="Trade evidence" onClose={onClose}>
    {detail.isLoading && <LoadingState label="Loading complete evidence" />}
    {detail.isError && <ErrorState error={detail.error} retry={() => detail.refetch()} />}
    {attemptMismatch && <p className="inline-error">This ledger record does not match the linked close attempt. Its settlement must not be used for that productivity comparison.</p>}
    <DownloadPnlCard disabledReason={detail.isLoading || detail.isFetching ? "Loading trade detail…" : detail.isError ? "Trade detail could not be loaded." : attemptMismatch ? "Close-attempt identity does not match." : cardNumber(result)==null ? `${unit} settlement unavailable.` : !Object.keys(asRecord(envelope.record)).length ? "Complete trade detail is unavailable." : undefined} data={{
      kind: 'trade', title: pair, date: text(close.recorded_at),
      value: cardNumber(result), returnPct: cardNumber(settledPct), unit,
      filename: `meridian-trade-${safeCardId(id)}-${safeCardId(record.close_attempt_id ?? summary.close_attempt_id)}-${unit}.png`,
      duration: held == null ? '—' : `${number(held, 0)}m`,
      exit: humanizeCode(exit === 'UNKNOWN' || !exit ? close.close_reason : String(exit).toLowerCase()).replace(/\btp\b/i, 'TP'),
    }} />
    <div className="result-callout"><span>Settled result · {unit}{attemptMismatch ? " (different or unknown attempt)" : ""}</span><Signed value={settledPct}><strong>{returnPct(settledPct)}</strong></Signed><small>{money(result,unit)}</small></div>
    <dl className="definition-list">{Object.entries({Deposits:basis,Withdrawals:unit==='SOL'?summary.final_sol:asRecord(settlement).final_value_usd,Fees:summary.fees,Peak:asRecord(summary.observed_peak).amount,Lowest:asRecord(summary.observed_lowest).amount}).map(([label,value])=><div key={label}><dt>{label}</dt><dd>{money(value,unit)}</dd></div>)}</dl>
    <h3>Close trigger vs settlement</h3><div className="comparison"><div><span>Agent trigger{triggerUnit && ` · ${triggerUnit}`}</span><strong>{humanizeCode(find(close, "close_reason", "decision_code"))}</strong><p>{triggerLabel} at {dateTime(find(close, "trigger_time", "triggered_at"))}</p></div><div><span>Meteora settlement · {unit}</span><strong>{result==null?'Unavailable':humanizeCode(summary.settlement_status)}</strong><p>{returnPct(settledPct)} recorded {dateTime(close.recorded_at)}</p></div></div>
    <ClosePathSection settlement={asRecord(settlement)} observed={asRecord(summary.observed_path)} unit={unit} deployedAt={summary.deployed_at} />
    <h3>Deployment filter and config evidence</h3>{deployment ? <JsonEvidence value={deployment} /> : <EmptyState title="No deployment evidence attached" detail="This trade predates evidence capture or the API omitted the snapshot." />}
    <h3>Original record · USD settlement</h3><JsonEvidence value={record} />
  </Drawer>;
}

const curveDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", day: "numeric", month: "short" });
const curveAmount = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export function PerformancePage() {
  const {unit, selector, ready} = useReportingCurrency();
  const query = useApi(ready ? `/api/performance?currency=${unit}` : '', ["series", "trades", "points"],60_000);
  const rows = query.data?.rows ?? [];
  const summary = query.data?.record ?? {};
  const option = useMemo<EChartsOption>(() => ({
    animation: false,
    grid: { left: 2, right: 6, top: 10, bottom: 4, outerBoundsMode: "same" },
    tooltip: { trigger: "axis", confine: true, valueFormatter: value => money(value,unit) },
    xAxis: {
      type: "category", boundaryGap: false,
      data: rows.map(row => text(find(row, "date", "timestamp", "closed_at"))),
      axisLabel: { color: "#8e8b82", fontSize: 10, hideOverlap: true, margin: 12,
        formatter: value => Number.isFinite(Date.parse(value)) ? curveDate.format(new Date(value)) : "—" },
      axisTick: { show: false }, axisLine: { onZero: false, lineStyle: { color: "rgba(142,139,130,.45)" } },
    },
    yAxis: {
      type: "value", splitNumber: 4,
      axisLabel: { color: "#8e8b82", fontSize: 10, formatter: value => unit==='SOL' ? number(value,3) : curveAmount.format(value) },
      splitLine: { lineStyle: { color: "rgba(142,139,130,.18)" } },
    },
    series: [{ type: "line", name: "Realized P&L", smooth: false, showSymbol: false,
      lineStyle: { color: "#cc785c", width: 2.5 }, areaStyle: { color: "rgba(204,120,92,.12)" },
      data: rows.map(row => numeric(row[unit==='SOL'?'cumulative_pnl_sol':'cumulative_pnl_usd'])),
    }],
  }), [rows,unit]);
  return <div className="page performance-page">
    <PageHeader eyebrow="Closed trades" title="Performance" actions={selector} intro={`Realized P&L and win rate based on ${unit} settlements. Times are shown in WIB.`} />
    {!ready || query.isLoading ? <LoadingState /> : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} /> : <>
      <Coverage missing={summary.missing}/>
      <div className="metric-grid">
        <Metric label={`Net realized · ${unit}`} value={money(summary[unit==='SOL'?'net_pnl_sol':'net_pnl_usd'],unit,true)} />
        <Metric label="Win rate" value={pct(find(summary, "win_rate", "winRate"))} />
        <Metric label="Closed trades" value={number(find(summary, "total"), 0)} />
        <Metric label="Snapshot coverage" value={pct(find(summary, "snapshot_coverage_pct"))} />
      </div>
      <Panel title="Cumulative P&L" kicker={`All time · ${unit} · WIB (UTC+7)`}>
        {rows.length ? <Chart option={option} ariaLabel="Cumulative realized return chart" /> : <EmptyState title="No performance series yet" />}
      </Panel>
      <PerformanceCalendar unit={unit} />
      <div className="split">
        <Panel title="Outcome distribution" kicker="Quality"><dl className="definition-list">{Object.entries(asRecord(find(summary, "outcomes", "distribution"))).sort((a, b) => Number(b[1]) - Number(a[1])).map(([code, count]) => <div key={code}><dt>{humanizeCode(code)}</dt><dd>{number(count, 0)}</dd></div>)}</dl></Panel>
        <Panel title="Ledger quality" kicker="Coverage"><dl className="definition-list"><div><dt>Wins</dt><dd>{number(find(summary, "wins"), 0)}</dd></div><div><dt>Losses</dt><dd>{number(find(summary, "losses"), 0)}</dd></div><div><dt>Average P&amp;L</dt><dd>{returnPct(summary.avg_pnl_pct)}</dd></div><div><dt>Snapshot coverage</dt><dd>{pct(find(summary, "snapshot_coverage_pct"))}</dd></div></dl></Panel>
      </div>
    </>}
  </div>;
}

function DetailList({ record }: { record: RecordValue }) {
  const entries = Object.entries(record).filter(([, value]) => typeof value !== "object").slice(0, 18);
  if (!entries.length) return <EmptyState title="No summary fields available" />;
  const lists = Object.entries(record).filter(([, value]) => Array.isArray(value) && value.length);
  return <><dl className="definition-list">{entries.map(([key, value]) => <div key={key}><dt>{humanKey(key)}</dt><dd className={key === "reason" || key === "summary" ? "formatted-text" : undefined}>{typeof value === "boolean" ? (value ? "Yes" : "No") : key === "reason" ? operationalText(value) : text(value)}</dd></div>)}</dl>{lists.map(([key, value]) => <section className="detail-list-block" key={key}><strong>{humanKey(key)}</strong><ul>{(value as unknown[]).map((item, index) => <li key={`${key}-${index}`}>{operationalText(item)}</li>)}</ul></section>)}</>;
}

function ConfigurationView({ value }: { value: unknown }) {
  const files = asRecord(value);
  const groups = Object.entries(files).flatMap(([file, contents]) => {
    const record = asRecord(contents);
    const sections: Array<[string, RecordValue]> = [[file.replace(".json", ""), record]];
    for (const [key, nested] of Object.entries(record)) {
      if (nested && typeof nested === "object" && !Array.isArray(nested)) sections.push([`${file.replace(".json", "")} · ${key}`, asRecord(nested)]);
    }
    return sections;
  });
  if (!groups.length) return <EmptyState title="No active configuration" />;
  return <div className="config-groups">{groups.map(([name, settings]) => <section className="config-group" key={name}><h3>{humanKey(name)}</h3><dl>{Object.entries(settings).filter(([, value]) => value === null || typeof value !== "object").map(([key, value]) => <div key={key}><dt>{humanKey(key)}</dt><dd>{value === "[REDACTED]" ? <span className="redacted-value">Protected</span> : typeof value === "boolean" ? (value ? "Enabled" : "Disabled") : text(value)}</dd></div>)}</dl>{Object.entries(settings).filter(([, value]) => Array.isArray(value)).map(([key, value]) => <div className="config-array" key={key}><strong>{humanKey(key)}</strong><p>{(value as unknown[]).map((item) => text(item)).join(", ") || "None"}</p></div>)}</section>)}</div>;
}

export function ScreeningPage() {
  const query = useApi("/api/screening", ["candidates", "pools"]);
  const config = useApi("/api/config");
  const columns: ColumnDef<RecordValue>[] = [
    { header: "Candidate", cell: ({ row }) => <div className="candidate-cell"><strong>{text(find(row.original, "pool_name", "pair", "name", "symbol", "summary"), "Screening cycle")}</strong><span>{text(find(row.original, "pool", "position", "actor"), "No pool selected")}</span></div> },
    { header: "Verdict", cell: ({ row }) => <StatusBadge value={find(row.original, "status", "verdict", "outcome", "type") ?? "screened"} /> },
    { header: "Fee / TVL", cell: ({ row }) => number(screeningMetric(row.original, ["fee_tvl_ratio", "feeActiveTvlRatio", "fee_per_tvl", "fee_tvl"], /fee\s*\/\s*TVL\s+([+-]?[\d.]+)/i), 4) },
    { header: "Organic", cell: ({ row }) => number(screeningMetric(row.original, ["organic_score", "organic"], /organic(?:\s+score)?\s+([+-]?[\d.]+)/i)) },
    { header: "Volatility", cell: ({ row }) => number(screeningMetric(row.original, ["volatility"], /volatility\s+([+-]?[\d.]+)/i)) },
    { header: "Reason", cell: ({ row }) => <div className="reason-wrap">{row.original.reason_truncated_at_source === true && <span className="source-warning">Historical source truncated at 500 characters; continuation was not persisted.</span>}<span className="formatted-text reason-cell" tabIndex={0}>{operationalText(find(row.original, "reason", "rejection_reason", "summary"))}</span></div> },
  ];
  return <div className="page"><PageHeader eyebrow="Before capital moves" title="Screening & configuration" intro="Inspect durable screening outcomes beside the exact thresholds and risk mandate currently governing deployment." /><div className="screening-layout"><Panel title="Latest screening pass" kicker="Candidate and cycle decisions">{query.isLoading ? <LoadingState /> : query.isError ? <ErrorState error={query.error} /> : <div className="screening-scroll"><DataTable rows={query.data?.rows ?? []} columns={columns} empty="No screening decisions returned" /></div>}</Panel><Panel title="Active configuration" kicker="Protected runtime mandate">{config.isLoading ? <LoadingState /> : config.isError ? <ErrorState error={config.error} /> : <div className="configuration-scroll"><ConfigurationView value={config.data?.raw ?? {}} /></div>}</Panel></div></div>;
}

export function CliPage() {
  const [lines, setLines] = useState<string[]>([]);
  const [state, setState] = useState<"connecting" | "live" | "offline">("connecting");
  const terminal = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let mounted = true;
    void api<{ lines?: string[] }>("/api/logs?limit=120").then((payload) => {
      if (mounted && Array.isArray(payload.lines)) setLines(payload.lines.slice(-500));
    }).catch(() => {});
    const source = new EventSource("/api/cli/stream");
    source.onopen = () => setState("live");
    source.onmessage = (event) => {
      let line = event.data;
      try { line = JSON.parse(event.data) as string; } catch { /* plain SSE payload */ }
      setLines((current) => [...current.slice(-499), line]);
    };
    source.onerror = () => setState("offline");
    return () => { mounted = false; source.close(); };
  }, []);
  useEffect(() => { if (terminal.current) terminal.current.scrollTop = terminal.current.scrollHeight; }, [lines]);
  return <div className="page"><PageHeader eyebrow="The agent, verbatim" title="Live CLI" intro="A direct server-sent stream of Meridian’s running dialogue, tool calls, and operational output." actions={<StatusBadge value={state} />} />    <Panel title="meridian / autonomous session" kicker={`${lines.length} buffered lines · SSE stream`} dark action={<button className="button dark-button" onClick={() => setLines([])} title="Clear all buffered log lines">Clear</button>}><div className="terminal-legend" aria-label="Log color legend"><span className="legend-info">Routine</span><span className="legend-success">Success</span><span className="legend-decision">Decision</span><span className="legend-warning">Warning</span><span className="legend-error">Error</span></div><div ref={terminal} className="terminal" aria-live="polite">{lines.length ? lines.map((line, index) => <CliLine key={`${index}-${line.slice(0, 24)}`} line={line} index={index} />) : <div className="terminal-row tone-info"><span className="line-number">001</span><span className="log-message">{state === "connecting" ? "Connecting to /api/cli/stream…" : "No live output. The stream may be idle or unavailable."}</span></div>}</div></Panel></div>;
}

function CliLine({ line, index }: { line: string; index: number }) {
  const match = line.match(/^\[([^\]]+)] \[([^\]]+)]\s*(.*)$/);
  const timestamp = match?.[1] ?? null;
  const category = match?.[2] ?? "OUTPUT";
  const message = match?.[3] ?? line;
  const searchable = `${category} ${message}`.toLowerCase();
  const tone = /fatal|error|failed|failure|exception|safety_block/.test(searchable) ? "error"
    : /warn|blocked|reject|oor|out.of.range|degrad|retry/.test(searchable) ? "warning"
    : /deploy|close|screen|decision|candidate|profit|pnl|position/.test(searchable) ? "decision"
    : /pass|success|started|active|healthy|confirmed|persisted/.test(searchable) ? "success" : "info";
  const fragments = message.split(/(\$[+-]?[\d,.]+|[+-]?\d+(?:\.\d+)?%|\b(?:PASS|REJECT|BLOCKED|CLOSE|DEPLOY|LIVE|DRY_RUN|SUCCESS|FAILED|ERROR|WARNING|CONFIRMED|RUNNING|STOPPED)\b)/gi);
  const localTime = timestamp ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(timestamp)) : null;
  return <div className={`terminal-row tone-${tone}`}><span className="line-number">{String(index + 1).padStart(3, "0")}</span><span className="log-content">{localTime && <time>{localTime} WIB</time>}<span className="log-category">{category}</span><span className="log-message">{fragments.map((fragment, part) => {
    const important = /^(\$[+-]?[\d,.]+|[+-]?\d+(?:\.\d+)?%|PASS|REJECT|BLOCKED|CLOSE|DEPLOY|LIVE|DRY_RUN|SUCCESS|FAILED|ERROR|WARNING|CONFIRMED|RUNNING|STOPPED)$/i.test(fragment);
    return <Fragment key={`${part}-${fragment}`}><span className={important ? "log-focus" : undefined}>{fragment}</span></Fragment>;
  })}</span></span></div>;
}

type CollectionDefinition = { eyebrow: string; title: string; intro: string; path: string; keys: string[]; primary: string[]; secondary: string[]; status: string[]; time: string[]; empty: string };

export function CollectionPage({ definition }: { definition: CollectionDefinition }) {
  const query = useApi(definition.path, definition.keys);
  const [selected, setSelected] = useState<RecordValue | null>(null);
  const columns: ColumnDef<RecordValue>[] = [
    { header: definition.title.replace(" history", ""), cell: ({ row }) => <div className="cell-stack collection-summary"><strong>{text(find(row.original, ...definition.primary), "Untitled record")}</strong><span className="formatted-text">{operationalText(find(row.original, ...definition.secondary))}</span></div> },
    { header: "State", cell: ({ row }) => <StatusBadge value={find(row.original, ...definition.status)} /> },
    { header: "Recorded", cell: ({ row }) => dateTime(find(row.original, ...definition.time)) },
    { header: "Reference", cell: ({ row }) => <span className="mono truncate">{text(find(row.original, "id", "position", "pool", "address"))}</span> },
  ];
  return <div className="page"><PageHeader eyebrow={definition.eyebrow} title={definition.title} intro={definition.intro} />{query.isLoading ? <LoadingState /> : query.isError ? <ErrorState error={query.error} retry={() => query.refetch()} /> : <Panel title={`${query.data?.rows.length ?? 0} records`} kicker="Operational archive"><DataTable layout="records" rows={query.data?.rows ?? []} columns={columns} onRowClick={setSelected} empty={definition.empty} /></Panel>}{selected && <Drawer eyebrow={definition.title} title={text(find(selected, ...definition.secondary), "Record detail")} onClose={() => setSelected(null)}><DetailList record={selected} /><h3>Source evidence</h3><JsonEvidence value={selected} /></Drawer>}</div>;
}

export const collectionDefinitions: Record<string, CollectionDefinition> = {
  errors: { eyebrow: "Faults without fog", title: "Error history", intro: "Trace failures, upstream degradation, and recovery evidence without losing the surrounding operational context.", path: "/api/errors", keys: ["errors"], primary: ["message", "summary", "error"], secondary: ["source", "component", "stack"], status: ["severity", "level", "status"], time: ["timestamp", "ts", "created_at"], empty: "No errors have been recorded" },
  decisions: { eyebrow: "Why the agent acted", title: "Decisions & actions", intro: "A chronological editorial ledger of deploys, skips, closes, claims, swaps, and their stated rationale.", path: "/api/decisions", keys: ["decisions", "actions"], primary: ["summary", "type", "action"], secondary: ["reason", "actor"], status: ["type", "status", "outcome"], time: ["ts", "timestamp", "created_at"], empty: "No decisions are available" },
  automation: { eyebrow: "Cadence and resilience", title: "Automation & dependencies", intro: "Cron schedules, external services, model providers, health checks, and restart policy in one operational register.", path: "/api/automation", keys: ["jobs", "dependencies", "services"], primary: ["name", "job", "service"], secondary: ["schedule", "description", "endpoint"], status: ["status", "health", "enabled"], time: ["last_run_at", "checked_at", "updated_at"], empty: "No automation metadata returned" },
};
