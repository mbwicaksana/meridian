import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { resolveInside } from "./security.js";
import type { AssessmentEvidence } from "./assessment-evidence.js";
import { openReturns, returnsPath } from './returns.js';

export type Currency = 'SOL' | 'USD';

export interface TradeQuery {
  currency?: Currency;
  q?: string;
  outcome?: string;
  strategy?: string;
  settlementStatus?: string;
  from?: string;
  to?: string;
  minPnl?: number;
  maxPnl?: number;
  sort?: "recorded_at" | "pnl_pct" | "pnl_usd" | "pair";
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export interface PerformanceSummary {
  total: number;
  wins: number;
  losses: number;
  win_rate: number;
  net_pnl_usd: number;
  avg_pnl_pct: number;
  snapshot_coverage_pct: number;
  outcomes: Record<string, number>;
  series: Array<{ date: string; pnl_usd: number; cumulative_pnl_usd: number; trades: number }>;
}

interface TradeIndex { generated_at?: string; trades?: Record<string, unknown>[] }

/**
 * v2.6.2: the performance calendar groups by the operator's local day, not UTC.
 *
 * Western Indonesian Time is a fixed UTC+7 offset with no daylight saving, so a
 * plain constant is correct and no timezone database is needed. A trade closed
 * at 23:59 WIB belongs to that day; one closed at 00:15 WIB belongs to the same
 * local day, even though UTC still reads the previous date for both.
 */
export const WIB_OFFSET_MINUTES = 420;
export const WIB_LABEL = "Asia/Jakarta (UTC+7)";
const WIB_MODIFIER = `+${WIB_OFFSET_MINUTES} minutes`;

export interface CalendarDay {
  date: string;
  pnl_usd: number;
  pnl_pct_avg: number | null;
  trades: number;
  wins: number;
  losses: number;
}

export interface CalendarMonth {
  month: string;
  timezone: string;
  offset_minutes: number;
  days: CalendarDay[];
  totals: { pnl_usd: number; trades: number; wins: number; losses: number; active_days: number };
}

export class TradeReadModel {
  private readonly db: Database.Database;
  private readonly indexPath: string;
  private indexMtime = -1;

  constructor(private readonly meridianRoot: string, databasePath: string) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    this.db = new Database(databasePath);
    this.indexPath = resolveInside(meridianRoot, "trade-history/index.json");
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trades (
        position TEXT PRIMARY KEY, pair TEXT, pool TEXT, deployed_at TEXT, recorded_at TEXT,
        outcome_code TEXT, close_reason TEXT, strategy TEXT, amount_sol REAL,
        settlement_status TEXT, settlement_source TEXT, pnl_usd REAL, pnl_pct REAL,
        volatility REAL, fee_tvl_ratio REAL, organic_score REAL, snapshot_status TEXT,
        json_file TEXT NOT NULL, raw_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS trades_recorded_at ON trades(recorded_at);
      CREATE INDEX IF NOT EXISTS trades_outcome ON trades(outcome_code);
      CREATE INDEX IF NOT EXISTS trades_strategy ON trades(strategy);
      CREATE INDEX IF NOT EXISTS trades_pnl_pct ON trades(pnl_pct);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const file = returnsPath(databasePath);
    openReturns(file).close();
    this.db.prepare('ATTACH DATABASE ? AS native').run(file);
    this.db.exec(`CREATE TEMP VIEW ledger AS SELECT t.*, s.initial_sol, s.final_sol, s.fees_sol, s.pnl_sol, s.sol_pct, s.path
      FROM trades t LEFT JOIN native.settlements s ON t.position=s.position AND t.pool=s.pool
      AND t.deployed_at=s.deployed_at AND t.recorded_at=s.recorded_at AND t.pnl_usd=s.pnl_usd
      AND t.settlement_status='authoritative' AND t.settlement_source='meteora_closed_api'
      AND json_extract(t.raw_json,'$.initial_value_usd')=s.initial_usd AND json_extract(t.raw_json,'$.fees_earned_usd')=s.fee_usd`);
    this.ensureFresh();
  }

  ensureFresh(): boolean {
    const stat = fs.statSync(this.indexPath);
    if (stat.mtimeMs === this.indexMtime) return false;
    const index = JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as TradeIndex;
    const trades = Array.isArray(index.trades) ? index.trades : [];
    const insert = this.db.prepare(`INSERT INTO trades VALUES (
      @position,@pair,@pool,@deployed_at,@recorded_at,@outcome_code,@close_reason,@strategy,@amount_sol,
      @settlement_status,@settlement_source,@pnl_usd,@pnl_pct,@volatility,@fee_tvl_ratio,@organic_score,
      @snapshot_status,@json_file,@raw_json)`);
    const rebuild = this.db.transaction(() => {
      this.db.prepare("DELETE FROM trades").run();
      for (const trade of trades) {
        if (typeof trade.position !== "string" || typeof trade.json_file !== "string") continue;
        // Keep immutable records and their cent-rounded compatibility fields.
        // Both SQL aggregates and per-day JSON read the same precise settlement.
        const settled = trade.settlement_status === 'authoritative' && trade.settlement_source === 'meteora_closed_api';
        if (settled && Number.isFinite(trade.settled_pnl_usd)) trade.pnl_usd = trade.settled_pnl_usd;
        if (settled && Number.isFinite(trade.settled_pnl_pct)) trade.pnl_pct = trade.settled_pnl_pct;
        insert.run({
          position: trade.position, pair: trade.pair ?? null, pool: trade.pool ?? null,
          deployed_at: trade.deployed_at ?? null, recorded_at: trade.recorded_at ?? null,
          outcome_code: trade.outcome_code ?? null, close_reason: trade.close_reason ?? null,
          strategy: trade.strategy ?? null, amount_sol: trade.amount_sol ?? null,
          settlement_status: trade.settlement_status ?? null, settlement_source: trade.settlement_source ?? null,
          pnl_usd: trade.pnl_usd ?? null, pnl_pct: trade.pnl_pct ?? null, volatility: trade.volatility ?? null,
          fee_tvl_ratio: trade.fee_tvl_ratio ?? null, organic_score: trade.organic_score ?? null,
          snapshot_status: trade.snapshot_status ?? null, json_file: trade.json_file,
          raw_json: JSON.stringify(trade),
        });
      }
      this.db.prepare("INSERT OR REPLACE INTO metadata VALUES ('generated_at', ?)").run(index.generated_at ?? "");
      this.db.prepare("INSERT OR REPLACE INTO metadata VALUES ('index_mtime_ms', ?)").run(String(stat.mtimeMs));
    });
    rebuild();
    this.indexMtime = stat.mtimeMs;
    return true;
  }

  count(): number {
    return (this.db.prepare("SELECT count(*) AS count FROM trades").get() as { count: number }).count;
  }

  query(input: TradeQuery): { items: unknown[]; total: number; limit: number; offset: number } {
    this.ensureFresh();
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (input.q) { clauses.push("(pair LIKE @q ESCAPE '\\' OR pool LIKE @q ESCAPE '\\' OR position LIKE @q ESCAPE '\\' OR close_reason LIKE @q ESCAPE '\\')"); params.q = `%${input.q.replace(/[\\%_]/g, "\\$&")}%`; }
    if (input.outcome) { clauses.push("outcome_code = @outcome"); params.outcome = input.outcome; }
    if (input.strategy) { clauses.push("strategy = @strategy"); params.strategy = input.strategy; }
    if (input.settlementStatus) { clauses.push("settlement_status = @settlementStatus"); params.settlementStatus = input.settlementStatus; }
    if (input.from) { clauses.push("recorded_at >= @from"); params.from = input.from; }
    // v2.4.0: `to` is an inclusive day bound. `recorded_at` is a full ISO
    // instant, so comparing it against a bare `YYYY-MM-DD` excluded the whole
    // of the selected day. Appending an upper sentinel makes the filter mean
    // what the date input implies.
    if (input.to) { clauses.push("recorded_at <= @to"); params.to = /^\d{4}-\d{2}-\d{2}$/.test(input.to) ? `${input.to}T23:59:59.999Z` : input.to; }
    const pctField = input.currency==='SOL' ? 'sol_pct' : 'pnl_pct';
    if (input.minPnl !== undefined) { clauses.push(`${pctField} >= @minPnl`); params.minPnl = input.minPnl; }
    if (input.maxPnl !== undefined) { clauses.push(`${pctField} <= @maxPnl`); params.maxPnl = input.maxPnl; }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const allowedSort = ["recorded_at", "pnl_pct", "pnl_usd", "pair"] as const;
    const sort = allowedSort.includes(input.sort as typeof allowedSort[number]) ? input.sort! : "recorded_at";
    const order = input.order === "asc" ? "asc" : "desc";
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const offset = Math.max(input.offset ?? 0, 0);
    const sortKey = sort==='pnl_pct' ? pctField : sort==='pnl_usd' && input.currency==='SOL' ? 'pnl_sol' : sort;
    const rows = this.db.prepare(`SELECT raw_json, json_file, pnl_sol, sol_pct, fees_sol, path FROM ledger${where}
      ORDER BY ${sortKey} ${order} NULLS LAST, position LIMIT @limit OFFSET @offset`).all({ ...params, limit, offset }) as LedgerRow[];
    const total = (this.db.prepare(`SELECT count(*) AS count FROM ledger${where}`).get(params) as { count: number }).count;
    const items = rows.map(row => {
      if (!input.currency) return JSON.parse(row.raw_json);
      const item = displayRow(row,input.currency);
      // Close reasons contain the original trigger percentages. A change of
      // reporting currency must never relabel them, including on historical rows.
      if (item.outcome_code === 'TRAILING_TP') {
        const record = this.readRecord(row.json_file);
        if (record?.position === item.position && record?.close?.recorded_at === item.recorded_at) {
          item.trigger_pnl_currency = record.close.trigger_pnl_currency ?? null;
        }
      }
      return item;
    });
    return { items, total, limit, offset };
  }

  private readRecord(relative: string) {
    try {
      const file = resolveInside(path.join(this.meridianRoot, 'trade-history'), relative);
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { return null; }
  }

  detail(position: string, currency?:Currency): unknown | null {
    this.ensureFresh();
    const row = this.db.prepare("SELECT raw_json, json_file, pnl_sol, sol_pct, initial_sol, final_sol, fees_sol, path FROM ledger WHERE position = ?").get(position) as (LedgerRow & {initial_sol:number|null;final_sol:number|null}) | undefined;
    if (!row) return null;
    const summary = currency ? {...displayRow(row,currency), initial_sol:row.initial_sol, final_sol:row.final_sol,
      observed_path: row.path ? JSON.parse(row.path)[currency] : null} : JSON.parse(row.raw_json);
    return { summary, record: this.readRecord(row.json_file) };
  }

  /** Snapshot enrichment never rebuilds SQLite or checks index freshness per row. */
  async assessmentTrades(evidence: AssessmentEvidence) {
    const loaded = await evidence.read("trade-history/index.json");
    const trades = Array.isArray(loaded.value.trades) ? loaded.value.trades as Record<string, unknown>[] : [];
    const indexed = new Map(trades.filter((row) => typeof row.position === "string").map((row) => [String(row.position), row]));
    const records = new Map<string, Promise<unknown>>();
    return (position: string): Promise<unknown> => {
      const summary = indexed.get(position);
      if (!summary || typeof summary.json_file !== "string") return Promise.resolve(null);
      if (!records.has(position)) {
        records.set(position, (async () => {
          const file = resolveInside(path.join(this.meridianRoot, "trade-history"), String(summary.json_file));
          const loaded = await evidence.read(path.relative(this.meridianRoot, file));
          return { summary, record: loaded.status === "available" ? loaded.value : null };
        })());
      }
      return records.get(position)!;
    };
  }

  pair(position: string): string | null {
    this.ensureFresh();
    const row = this.db.prepare("SELECT pair FROM trades WHERE position = ?").get(position) as { pair: string | null } | undefined;
    return row?.pair ?? null;
  }

  overview(): Record<string, unknown> {
    this.ensureFresh();
    return this.db.prepare(`SELECT count(*) AS total,
      sum(CASE WHEN pnl_pct > 0 THEN 1 ELSE 0 END) AS wins,
      round(avg(pnl_pct), 4) AS avg_pnl_pct, round(sum(pnl_usd), 4) AS total_pnl_usd,
      min(recorded_at) AS first_trade_at, max(recorded_at) AS last_trade_at FROM trades`).get() as Record<string, unknown>;
  }

  // A missing native settlement is never a flat trade or a loss. Keep the full
  // trade count visible separately from the population used for each statistic.
  nativeReport(period = '') {
    this.ensureFresh();
    const rows = this.db.prepare(`SELECT pair,position,recorded_at,outcome_code,snapshot_status,pnl_sol,sol_pct,
      strftime('%Y-%m-%d',recorded_at,@offset) AS date FROM ledger
      WHERE strftime('%Y-%m-%d',recorded_at,@offset) LIKE @period ORDER BY recorded_at DESC`)
      .all({offset:WIB_MODIFIER,period:`${period}%`}) as Array<{pair:string;position:string;recorded_at:string;date:string;outcome_code:string;snapshot_status:string;pnl_sol:number|null;sol_pct:number|null}>;
    const groups=new Map<string,typeof rows>();
    const outcomes:Record<string,number>={};
    let snapshots=0;
    for (const row of rows) {
      if (!groups.has(row.date)) groups.set(row.date,[]);
      groups.get(row.date)!.push(row);
      if (row.pnl_sol===null) continue;
      const code=row.outcome_code??'UNKNOWN';
      outcomes[code]=(outcomes[code]??0)+1;
      if (row.snapshot_status==='available') snapshots++;
    }
    function summarize(items:typeof rows) {
      let pnl=0,pct=0,wins=0,losses=0,trades=0;
      for (const r of items) {
        if (r.pnl_sol===null || r.sol_pct===null) continue;
        trades++; pnl+=r.pnl_sol; pct+=r.sol_pct;
        if (r.pnl_sol>0) wins++; else if (r.pnl_sol<0) losses++;
      }
      return {trades,missing:items.length-trades,wins,losses,pnl_sol:trades?pnl:null,pnl_pct_avg:trades?pct/trades:null};
    }
    const totals=summarize(rows);
    const base={currency:'SOL',timezone:WIB_LABEL,offset_minutes:WIB_OFFSET_MINUTES};
    if (period.length===10) return {...base,date:period,summary:totals,total:rows.length,items:rows.map(r=>({...r,pnl_pct:r.sol_pct}))};
    const days=[...groups].reverse().map(([date,items])=>({date,...summarize(items)}));
    if (period) return {...base,month:period,days,totals:{...totals,active_days:days.filter(d=>d.trades).length}};
    let cumulative=0;
    return {...base,...totals,total:totals.trades,net_pnl_sol:totals.pnl_sol,avg_pnl_pct:totals.pnl_pct_avg,
      win_rate:totals.trades?100*totals.wins/totals.trades:null,snapshot_coverage_pct:totals.trades?100*snapshots/totals.trades:null,
      outcomes,series:days.filter(d=>d.trades).map(d=>({...d,cumulative_pnl_sol:cumulative+=d.pnl_sol!}))};
  }

  performance(): PerformanceSummary {
    this.ensureFresh();
    const totals = this.db.prepare(`SELECT
      count(*) AS total,
      sum(CASE WHEN pnl_usd > 0 THEN 1 ELSE 0 END) AS wins,
      sum(CASE WHEN pnl_usd < 0 THEN 1 ELSE 0 END) AS losses,
      coalesce(sum(pnl_usd), 0) AS net_pnl_usd,
      coalesce(avg(pnl_pct), 0) AS avg_pnl_pct,
      sum(CASE WHEN snapshot_status = 'available' THEN 1 ELSE 0 END) AS snapshots
      FROM trades`).get() as { total: number; wins: number; losses: number; net_pnl_usd: number; avg_pnl_pct: number; snapshots: number };
    const outcomes = this.db.prepare(`SELECT coalesce(outcome_code, 'UNKNOWN') AS outcome, count(*) AS count
      FROM trades GROUP BY outcome_code ORDER BY count DESC`).all() as Array<{ outcome: string; count: number }>;
    const daily = this.db.prepare(`SELECT strftime('%Y-%m-%d', recorded_at, @offset) AS date,
      coalesce(sum(pnl_usd), 0) AS pnl_usd, count(*) AS trades
      FROM trades WHERE recorded_at IS NOT NULL GROUP BY date ORDER BY date`).all({ offset: WIB_MODIFIER }) as Array<{ date: string; pnl_usd: number; trades: number }>;
    let cumulative = 0;
    return {
      total: totals.total,
      wins: totals.wins,
      losses: totals.losses,
      win_rate: totals.total ? (totals.wins / totals.total) * 100 : 0,
      net_pnl_usd: totals.net_pnl_usd,
      avg_pnl_pct: totals.avg_pnl_pct,
      snapshot_coverage_pct: totals.total ? (totals.snapshots / totals.total) * 100 : 0,
      outcomes: Object.fromEntries(outcomes.map((row) => [row.outcome, row.count])),
      series: daily.map((row) => ({ ...row, cumulative_pnl_usd: cumulative += row.pnl_usd })),
    };
  }

  /**
   * Per-local-day P&L for one WIB month. `month` is validated by the caller and
   * must be `YYYY-MM`. Only days with at least one close are returned; the client
   * renders the empty days of the grid itself.
   */
  calendar(month: string): CalendarMonth {
    this.ensureFresh();
    const rows = this.db.prepare(`SELECT
        strftime('%Y-%m-%d', recorded_at, @offset) AS date,
        coalesce(sum(pnl_usd), 0) AS pnl_usd,
        round(avg(pnl_pct), 4) AS pnl_pct_avg,
        count(*) AS trades,
        sum(CASE WHEN pnl_usd > 0 THEN 1 ELSE 0 END) AS wins,
        sum(CASE WHEN pnl_usd < 0 THEN 1 ELSE 0 END) AS losses
      FROM trades
      WHERE recorded_at IS NOT NULL
        AND strftime('%Y-%m', recorded_at, @offset) = @month
      GROUP BY date ORDER BY date`).all({ offset: WIB_MODIFIER, month }) as CalendarDay[];
    const totals = rows.reduce((sum, day) => ({
      pnl_usd: sum.pnl_usd + Number(day.pnl_usd ?? 0),
      trades: sum.trades + Number(day.trades ?? 0),
      wins: sum.wins + Number(day.wins ?? 0),
      losses: sum.losses + Number(day.losses ?? 0),
      active_days: sum.active_days + 1,
    }), { pnl_usd: 0, trades: 0, wins: 0, losses: 0, active_days: 0 });
    return { month, timezone: WIB_LABEL, offset_minutes: WIB_OFFSET_MINUTES, days: rows,
      totals };
  }

  /** Every close in one local day, newest first, for the calendar day panel. */
  calendarDay(date: string): { date: string; timezone: string; items: unknown[]; total: number; summary: Omit<CalendarDay, "date"> } {
    this.ensureFresh();
    const rows = this.db.prepare(`SELECT raw_json FROM trades
      WHERE recorded_at IS NOT NULL AND strftime('%Y-%m-%d', recorded_at, @offset) = @date
      ORDER BY recorded_at DESC`).all({ offset: WIB_MODIFIER, date }) as { raw_json: string }[];
    const items = rows.map((row) => JSON.parse(row.raw_json));
    const usd = items.map((item) => Number((item as { pnl_usd?: number }).pnl_usd)).filter((value) => Number.isFinite(value));
    const pct = items.map((item) => Number((item as { pnl_pct?: number }).pnl_pct)).filter((value) => Number.isFinite(value));
    const pnl = usd.reduce((sum, value) => sum + value, 0);
    const pctAvg = pct.length ? pct.reduce((a, b) => a + b, 0) / pct.length : null;
    return { date, timezone: WIB_LABEL, items, total: items.length,
      // Wins and losses count USD outcomes, matching `performance()` and `calendar()`.
      summary: { pnl_usd: pnl, pnl_pct_avg: pctAvg == null ? null : Number(pctAvg.toFixed(4)),
        trades: items.length, wins: usd.filter((value) => value > 0).length, losses: usd.filter((value) => value < 0).length } };
  }

  close(): void { this.db.close(); }
}

type LedgerRow = {raw_json:string;json_file:string;pnl_sol:number|null;sol_pct:number|null;fees_sol:number|null;path:string|null};
function displayRow(row:LedgerRow,currency:Currency) {
  const t=JSON.parse(row.raw_json);
  const path=row.path ? JSON.parse(row.path)[currency] : null;
  const sol=currency==='SOL';
  return {...t,currency,result:sol?row.pnl_sol:t.pnl_usd,result_pct:sol?row.sol_pct:t.pnl_pct,
    fees:sol?row.fees_sol:t.fees_earned_usd,observed_peak:path?.peak??null,observed_lowest:path?.lowest??null};
}
