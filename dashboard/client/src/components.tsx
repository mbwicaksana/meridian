import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Outlet, useRouterState } from "@tanstack/react-router";
import { flexRender, getCoreRowModel, getSortedRowModel, useReactTable, type ColumnDef, type SortingState } from "@tanstack/react-table";
import * as echarts from "echarts/core";
import { BarChart, CandlestickChart, LineChart } from "echarts/charts";
import { DataZoomComponent, GridComponent, MarkAreaComponent, MarkLineComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsOption } from "echarts";
import { api, numeric, text, type RecordValue } from "./api";

echarts.use([BarChart, CandlestickChart, LineChart, DataZoomComponent, GridComponent, MarkAreaComponent, MarkLineComponent, TooltipComponent, CanvasRenderer]);

export const navigation = [
  { label: "Overview", to: "/", hint: "Capital, agent status, and lifecycle controls" },
  { label: "Live positions", to: "/positions", hint: "Open LP positions with range health and fees" },
  { label: "Trade history", to: "/trades", hint: "Settled trades with deployment evidence" },
  { label: "Post-close Analysis", to: "/post-close", hint: "Historical bin movement after exit" },
  { label: "Performance", to: "/performance", hint: "Cumulative P&L curve and win rate" },
  { label: "Wallet Calendar", to: "/wallet-calendar", hint: "Daily zero-position SOL balance" },
  { label: "Position Journey", to: "/jupiter", hint: "Jupiter snapshots from deployment to close" },
  { label: "Live CLI", to: "/cli", hint: "Real-time agent log stream" },
  { label: "Error history", to: "/errors", hint: "Failures and recovery evidence" },
] as const;

function Mark() {
  return <img className="mark" src="/meridian.svg" width="36" height="36" alt="" />;
}

export function AppShell() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(() => document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const active = navigation.find((item) => item.to === pathname)?.label ?? "Operations";
  const meta = useQuery({ queryKey: ["/api/meta"], queryFn: () => api<{ meridianVersion: string; dashboardVersion: string }>("/api/meta"), staleTime: 60_000 });

  useEffect(() => setMenuOpen(false), [pathname]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("meridian-theme", theme);
    document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#141310" : "#faf9f5");
    window.dispatchEvent(new CustomEvent("meridian-theme-change", { detail: theme }));
  }, [theme]);

  return (
    <div className="app-shell">
      <aside className={menuOpen ? "sidebar open" : "sidebar"}>
        <a className="brand" href="/"><Mark /><div><strong>Meridian</strong><span>Editorial operations · v{meta.data?.dashboardVersion ?? "…"}</span></div></a>
        <nav aria-label="Primary navigation">
          {navigation.map((item, index) => (
            <a key={item.to} href={item.to} className={item.to === pathname ? "active" : undefined} title={item.hint}>
              <span className="nav-index">{String(index + 1).padStart(2, "0")}</span>{item.label}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot"><span className="pulse" />Meridian v{meta.data?.meridianVersion ?? "…"} · Dashboard v{meta.data?.dashboardVersion ?? "…"}</div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div className="mobile-brand">
            <button className="menu-button" onClick={() => setMenuOpen((value) => !value)} aria-label="Toggle navigation" aria-expanded={menuOpen}>
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="M2 5h16M2 10h16M2 15h16" /></svg>
            </button>
            <a href="/" aria-label="Meridian overview"><Mark />Meridian</a>
          </div>
          <span className="crumb">Meridian / <strong>{active}</strong></span>
          <div className="topbar-end"><div className="topbar-meta"><span>Meridian v{meta.data?.meridianVersion ?? "…"}</span><span className="network">SOL</span></div><div className="theme-switch" role="group" aria-label="Color theme"><button className={theme === "light" ? "active" : undefined} aria-pressed={theme === "light"} onClick={() => setTheme("light")}><span aria-hidden="true">☼</span> Light</button><button className={theme === "dark" ? "active" : undefined} aria-pressed={theme === "dark"} onClick={() => setTheme("dark")}><span aria-hidden="true">◐</span> Dark</button></div></div>
        </header>
        <main><Outlet /></main>
      </div>
      {menuOpen && <button className="scrim" aria-label="Close navigation" onClick={() => setMenuOpen(false)} />}
    </div>
  );
}

export function PageHeader({ eyebrow, title, intro, actions }: { eyebrow: string; title: string; intro: string; actions?: ReactNode }) {
  return <header className="page-header"><div><p className="eyebrow">{eyebrow}</p><h1>{title}</h1><p className="lede">{intro}</p></div>{actions && <div className="page-actions">{actions}</div>}</header>;
}

export function Panel({ title, kicker, children, dark = false, action }: { title: string; kicker?: string; children: ReactNode; dark?: boolean; action?: ReactNode }) {
  return <section className={dark ? "panel dark" : "panel"}><header className="panel-head"><div>{kicker && <p className="eyebrow">{kicker}</p>}<h2>{title}</h2></div>{action}</header>{children}</section>;
}

export function StatusBadge({ value }: { value: unknown }) {
  const label = text(value, "unknown");
  const normalized = label.toLowerCase();
  const tone = /active|running|success|good|open|online|healthy|passed/.test(normalized) ? "good" : /error|failed|bad|critical|blocked/.test(normalized) ? "bad" : /warn|pause|pending|oor|degrad/.test(normalized) ? "warn" : "neutral";
  return <span className={`badge ${tone}`}><i />{label}</span>;
}

export function Metric({ label, value, note, tone, hint }: { label: string; value: ReactNode; note?: string; tone?: "positive" | "negative"; hint?: string }) {
  return <article className="metric" title={hint}><span>{label}</span><strong className={tone ?? ""}>{value}</strong>{note && <small>{note}</small>}{hint && <span className="sr-only">{hint}</span>}</article>;
}

/**
 * v2.4.0: gain and loss must not be conveyed by colour alone. The glyph carries
 * the direction for anyone who cannot distinguish the palette, and the
 * screen-reader text names it explicitly.
 */
export function Signed({ value, children }: { value: unknown; children: ReactNode }) {
  const parsed = numeric(value);
  if (!Number.isFinite(parsed) || parsed === 0) return <span className="signed">{children}</span>;
  const positive = parsed > 0;
  return (
    <span className={positive ? "signed positive" : "signed negative"}>
      <span aria-hidden="true" className="signed-mark">{positive ? "▲" : "▼"}</span>
      {children}
      <span className="sr-only"> {positive ? "gain" : "loss"}</span>
    </span>
  );
}

/**
 * v2.4.0: an estimate must never be styled as an authoritative settlement.
 * `presentation` comes from the agent: `presentable` means the horizon's
 * backtest passed, `research_only` means it did not.
 */
export function EvidenceBadge({ presentation }: { presentation: unknown }) {
  const value = typeof presentation === "string" ? presentation : null;
  if (value === "presentable") return <span className="evidence-badge backed" title="Backtest passed for this horizon">est. · backtested</span>;
  if (value === "research_only") return <span className="evidence-badge research" title="Backtest has not passed for this horizon; treat as research only">est. · research only</span>;
  return <span className="evidence-badge unknown" title="No backtest verdict is available for this horizon">est. · unverified</span>;
}

/**
 * v2.6.0: the producer's hold-versus-close verdict, translated once.
 *
 * `supports_close` is green because the agent did the right thing.
 * `supports_hold` is amber, never red: a missed gain is not a loss and not a
 * fault. Colour is never the only signal; every state carries a glyph and text.
 */
export const VERDICT_LABELS = {
  supports_close: { label: "Closing was right", glyph: "✓", tone: "right" },
  supports_hold: { label: "Holding would likely have paid", glyph: "↗", tone: "early" },
  inconclusive: { label: "Too close to call", glyph: "~", tone: "close" },
} as const;

export function VerdictBadge({ verdict }: { verdict: unknown }) {
  const key = typeof verdict === "string" && verdict in VERDICT_LABELS ? verdict as keyof typeof VERDICT_LABELS : null;
  if (!key) return <span className="verdict-badge unknown"><i aria-hidden="true">·</i>Not assessed</span>;
  const { label, glyph, tone } = VERDICT_LABELS[key];
  return <span className={`verdict-badge ${tone}`}><i aria-hidden="true">{glyph}</i>{label}</span>;
}

export function LoadingState({ label = "Loading operational record" }: { label?: string }) {  return <div className="state-box"><span className="loader" /><strong>{label}</strong><p>Waiting for the Meridian API.</p></div>;
}

export function EmptyState({ title = "No records found", detail = "The API returned no entries for this view." }: { title?: string; detail?: string }) {
  return <div className="state-box"><Mark /><strong>{title}</strong><p>{detail}</p></div>;
}

export function ErrorState({ error, retry }: { error: Error; retry?: () => void }) {
  return <div className="state-box error-state"><span className="state-code">API</span><strong>Unable to load this ledger</strong><p>{error.message}</p>{retry && <button className="button secondary" onClick={retry}>Try again</button>}</div>;
}

export type SortDirection = "asc" | "desc";

export function Pagination({ offset, total, size, onChange }: {
  offset: number; total: number; size: number; onChange: (offset: number) => void;
}) {
  if (total <= size) return null;
  return <div className="pagination">
    <button className="button secondary" disabled={!offset} onClick={() => onChange(Math.max(0, offset - size))}>Previous</button>
    <span aria-live="polite">{offset + 1}–{Math.min(offset + size, total)} of {total.toLocaleString()}</span>
    <button className="button secondary" disabled={offset + size >= total} onClick={() => onChange(offset + size)}>Next</button>
  </div>;
}

export interface ServerSort {
  /** Column ids the server can order by. */
  sortable: readonly string[];
  active: string;
  direction: SortDirection;
  onChange: (column: string, direction: SortDirection) => void;
}

/**
 * v2.4.0: rows are keyboard operable and headers are sortable.
 *
 * Previously `<tr onClick>` carried no `tabIndex`, `role`, or key handler, which
 * made every drawer-only detail surface unreachable by keyboard and by screen
 * reader. Sorting was also unreachable even though the server accepts
 * `sort` and `order`, so the ledger was permanently `recorded_at desc`.
 *
 * `serverSort` drives server-side ordering; `clientSort` enables local ordering
 * for views whose data is not paginated by the server.
 */
export function DataTable({ rows, columns, onRowClick, empty, headerHints, caption, serverSort, clientSort = false, layout }: {
  layout?: "positions" | "journeys" | "post-close" | "records";
  rows: RecordValue[];
  columns: ColumnDef<RecordValue>[];
  onRowClick?: (row: RecordValue) => void;
  empty?: string;
  headerHints?: Record<string, string>;
  caption?: string;
  serverSort?: ServerSort;
  clientSort?: boolean;
}) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const table = useReactTable({
    data: rows,
    columns,
    state: clientSort ? { sorting } : undefined,
    onSortingChange: clientSort ? setSorting : undefined,
    getCoreRowModel: getCoreRowModel(),
    ...(clientSort ? { getSortedRowModel: getSortedRowModel() } : {}),
  });
  if (!rows.length) return <EmptyState title={empty} />;
  const ariaSortFor = (columnId: string): "ascending" | "descending" | "none" | undefined => {
    if (serverSort?.sortable.includes(columnId)) {
      if (serverSort.active !== columnId) return "none";
      return serverSort.direction === "asc" ? "ascending" : "descending";
    }
    if (!clientSort) return undefined;
    const direction = table.getColumn(columnId)?.getIsSorted();
    if (direction === false || direction === undefined) return "none";
    return direction === "asc" ? "ascending" : "descending";
  };
  const toggle = (columnId: string) => {
    if (serverSort?.sortable.includes(columnId)) {
      const next: SortDirection = serverSort.active === columnId && serverSort.direction === "desc" ? "asc" : "desc";
      serverSort.onChange(columnId, next);
      return;
    }
    if (clientSort) table.getColumn(columnId)?.toggleSorting();
  };
  return (
    <div className="table-scroll" data-layout={layout}>
      <table>
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const sortState = ariaSortFor(header.column.id);
                const interactive = sortState !== undefined && (serverSort?.sortable.includes(header.column.id) || clientSort);
                const hint = headerHints?.[header.column.id];
                const label = header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext());
                return (
                  <th key={header.id} scope="col" data-column={header.column.id} title={hint} aria-sort={interactive ? sortState : undefined}>
                    {interactive
                      ? <button type="button" className="th-sort" onClick={() => toggle(header.column.id)}>{label}<span aria-hidden="true" className="th-sort-mark">{sortState === "ascending" ? "▲" : sortState === "descending" ? "▼" : "↕"}</span></button>
                      : label}
                    {hint && <span className="sr-only"> — {hint}</span>}
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr
              key={row.id}
              className={onRowClick ? "clickable" : ""}
              onClick={onRowClick ? () => onRowClick(row.original) : undefined}
              onKeyDown={onRowClick ? (event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                onRowClick(row.original);
              } : undefined}
              tabIndex={onRowClick ? 0 : undefined}
              role={onRowClick ? "button" : undefined}
            >
              {row.getVisibleCells().map((cell) => (
                <td key={cell.id} data-column={cell.column.id}
                  data-label={typeof cell.column.columnDef.header === "string" ? cell.column.columnDef.header : undefined}>
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Chart({ option, ariaLabel }: { option: EChartsOption; ariaLabel: string }) {
  const element = useRef<HTMLDivElement>(null);
  const instance=useRef<ReturnType<typeof echarts.init> | null>(null);
  const [theme, setTheme] = useState(document.documentElement.dataset.theme ?? "light");
  useEffect(() => {
    const update = (event: Event) => setTheme((event as CustomEvent<string>).detail);
    window.addEventListener("meridian-theme-change", update);
    return () => window.removeEventListener("meridian-theme-change", update);
  }, []);
  useEffect(() => {
    if (!element.current) return;
    const dark = theme === "dark";
    const chart = echarts.init(element.current, dark ? "dark" : undefined);
    instance.current=chart;
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(element.current);
    return () => { observer.disconnect(); chart.dispose(); instance.current=null; };
  }, [theme]);
  useEffect(()=>{instance.current?.setOption({...option,textStyle:{color:theme==='dark'?'#cfc8be':'#3d3d3a'},backgroundColor:'transparent'}, {replaceMerge:['series']});},[option,theme]);
  return <div ref={element} className="chart" role="img" aria-label={ariaLabel} />;
}

/**
 * v2.4.0: a conformant modal dialog.
 *
 * Previously this was a bare `<aside>` with no `role`, no `aria-modal`, no
 * label, no focus movement, no focus trap, and no focus restoration, and the
 * scrim was a full-viewport focusable button placed *before* the panel in DOM
 * order, so it became the first tab stop and focus escaped to the page behind
 * the overlay. The drawer is the only path to full post-close evidence, so this
 * made that evidence unreachable without a mouse.
 */
export function Drawer({ title, eyebrow, children, onClose }: { title: string; eyebrow: string; children: ReactNode; onClose: () => void }) {
  const panel = useRef<HTMLElement>(null);
  const heading = useId();
  const restoreTo = useRef<HTMLElement | null>(null);

  const focusable = useCallback(() => {
    if (!panel.current) return [] as HTMLElement[];
    return Array.from(panel.current.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
    )).filter((element) => element.offsetParent !== null || element === document.activeElement);
  }, []);

  useEffect(() => {
    restoreTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = focusable()[0] ?? panel.current;
    first?.focus();
    return () => restoreTo.current?.focus();
  }, [focusable]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { onClose(); return; }
      if (event.key !== "Tab") return;
      const elements = focusable();
      if (!elements.length) { event.preventDefault(); panel.current?.focus(); return; }
      const first = elements[0];
      const last = elements[elements.length - 1];
      const active = document.activeElement;
      if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && (active === first || active === panel.current)) { event.preventDefault(); last.focus(); }
      else if (active instanceof Node && panel.current && !panel.current.contains(active)) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, focusable]);

  return (
    <>
      <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby={heading} ref={panel} tabIndex={-1}>
        <header>
          <div><p className="eyebrow">{eyebrow}</p><h2 id={heading}>{title}</h2></div>
          <button className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </header>
        <div className="drawer-body">{children}</div>
      </aside>
      <button className="drawer-scrim" aria-label="Close detail" tabIndex={-1} onClick={onClose} />
    </>
  );
}

export function JsonEvidence({ value }: { value: unknown }) {
  return <pre className="evidence">{JSON.stringify(value ?? {}, null, 2)}</pre>;
}
