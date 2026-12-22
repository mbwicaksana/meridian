import fs from "node:fs";
import path from "node:path";
import { needsPriceCheck } from "./post-close-quality.js";

export type Row = Record<string, any>;
export interface Trade {
  position: string; name: string; pool: string; mint: string; outcome: string;
  opened: string; closed: string; pnl: number | null; pnlPct: number | null;
  range: { min: number; max: number }; step: number; amount: number;
}

const outcomes = new Set(["STOP_LOSS", "RECOVERY_GUARD", "STAGNATION"]);
const SOL = "So11111111111111111111111111111111111111112";
const MINUTE = 60_000;
const HORIZON = 120 * MINUTE;
const RETRIES = [15 * MINUTE, 60 * MINUTE, 360 * MINUTE];
const minute = (ms: number) => Math.floor(ms / MINUTE) * 60;

function closedTrade(r: Row): Trade | null {
  if (r.status !== "closed" || typeof r.position !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(r.position) || r.position === "fetch-job") return null;
  const close = r.close;
  let outcome = close?.outcome_code;
  if (!outcome || outcome === "UNKNOWN") {
    if ([close?.close_class, close?.decision_code].some(code => ["STAGNATION", "STAGNATION_CHECK"].includes(code)) ||
        /^stagnation\b/i.test(close?.close_reason ?? "")) outcome = "STAGNATION";
  }
  if (!outcomes.has(outcome)) return null;
  return { position:r.position, name:r.market?.pool_name, pool:r.market?.pool, mint:r.market?.base_mint,
    outcome, opened:r.deploy?.deployed_at, closed:close.recorded_at,
    pnl:close.settlement?.settled_pnl_usd, pnlPct:close.settlement?.settled_pnl_pct,
    range:r.deploy?.bin_range, step:r.deploy?.bin_step, amount:r.deploy?.amount_sol };
}

// The original records carry the bin step, unlike the derived trade index.
// Only parse new or replaced records, including after an interrupted write.
export function tradeReader(root: string) {
  let files = new Map<string, { version:string; trade:Trade | null }>();
  return () => {
    const next = new Map<string, { version:string; trade:Trade | null }>();
    const trades = new Map<string,Trade>();
    function walk(dir: string) {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes:true })) {
        const file = path.join(dir,entry.name);
        if (entry.isDirectory()) { walk(file); continue; }
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        try {
          const st = fs.statSync(file);
          const version = `${st.ino}:${st.mtimeMs}:${st.size}`;
          const old = files.get(file);
          const item = old?.version === version ? old : { version, trade:closedTrade(JSON.parse(fs.readFileSync(file,"utf8"))) };
          next.set(file,item);
          if (item.trade) trades.set(item.trade.position,item.trade);
        } catch { /* Try this record again on the next scan. */ }
      }
    }
    walk(path.join(root,"trade-history/records"));
    files = next;
    return [...trades.values()].sort((a,b) => String(b.closed).localeCompare(String(a.closed)));
  };
}

function validCandle(row: number[]) {
  return Array.isArray(row) && row.length >= 6 && Number.isSafeInteger(row[0]) && row[0] % 60 === 0 &&
    row.slice(1,5).every(n => Number.isFinite(n) && n > 0) && row[2] >= Math.max(row[1],row[4]) &&
    row[3] <= Math.min(row[1],row[4]) && Number.isFinite(row[5]) && row[5] >= 0;
}

// Include the deployment minute, never an unfinished minute or one that
// overlaps the end of the observation period. Count edge gaps as well.
function coverage(trade: Trade, end: number, points: Row[]) {
  const gaps: Row[] = [];
  const start = minute(Date.parse(trade.opened));
  let cursor = start;
  const gap = (until: number) => {
    if (until > cursor) gaps.push({ from:cursor*1000, to:(until-60)*1000, minutes:(until-cursor)/60,
      classification:"missing_candles_unverified_no_trade" });
  };
  for (const point of points) {
    const sec = point.time / 1000;
    gap(sec);
    cursor = sec + 60;
  }
  gap(end);
  return { gaps, expectedMinutes:(end-start)/60, missingMinutes:gaps.reduce((n,g) => n + g.minutes,0) };
}

export function readReplay(file:string, trade:Trade): Row | undefined {
  try {
    const saved = JSON.parse(fs.readFileSync(file,"utf8"));
    const t = saved.trade;
    if (![2,3].includes(saved.schema) || t?.position !== trade.position || t.pool !== trade.pool ||
        (saved.schema === 3 && t.mint !== trade.mint) || t.opened !== trade.opened || t.closed !== trade.closed ||
        t.step !== trade.step || t.range?.min !== trade.range?.min || t.range?.max !== trade.range?.max ||
        !Array.isArray(saved.candles) || !Array.isArray(saved.points) || !Number.isFinite(saved.end)) return;
    const start = minute(Date.parse(trade.opened));
    const end = minute(saved.end*1000);
    if (end < start || end > minute(Date.parse(trade.closed)+HORIZON) || end > minute(Date.now()) ||
        (saved.decimals != null && (!Number.isInteger(saved.decimals) || saved.decimals < 0 || saved.decimals > 255)) ||
        saved.candles.length !== saved.points.length || saved.candles.some(([ts,v]:[number,number[]]) =>
          !validCandle(v) || v[0] !== ts || ts < start || ts >= end)) return;
    const times = new Set(saved.candles.map(([ts]:[number]) => ts*1000));
    if (times.size !== saved.points.length || saved.points.some((p:Row,i:number) =>
        !times.has(p.time) || (i && p.time <= saved.points[i-1].time) || ![p.close,p.low,p.high].every(Number.isFinite))) return;
    // Re-evaluate legacy 'complete' flags. They meant elapsed time, not coverage.
    const diagnostics = { ...saved.diagnostics,...coverage(trade,end,saved.points) };
    const completeWindow = saved.completeWindow === true && Date.now() >= Date.parse(trade.closed)+HORIZON &&
      end === minute(Date.parse(trade.closed)+HORIZON);
    return { ...saved, trade, end, diagnostics, completeWindow,
      complete:completeWindow && diagnostics.missingMinutes === 0 && saved.points.length > 0 };
  } catch { return; }
}

export function replayState(saved?: Row) {
  if (!saved) return { status:"pending", count:0, nextAt:0, missing:null };
  const count = saved.points.length;
  const status = saved.complete ? "complete" : !count ? "unavailable" : !saved.completeWindow ? "collecting" : "partial";
  const nextAt = saved.complete ? null : saved.schema === 2 || saved.diagnostics.stopReason === "request_limit_reached"
    ? 0 : saved.nextCheckAt ?? null;
  return { status,count,nextAt,missing:saved.diagnostics.missingMinutes,checkPrices:saved.complete && needsPriceCheck(saved) };
}

type Provider = (url:string, init?:RequestInit) => Promise<Row>;
export async function fetchReplay(trade:Trade, saved:Row | undefined, decimalsFor:(mint:string)=>Promise<number>, remote:Provider): Promise<Row> {
  const start = minute(Date.parse(trade.opened));
  const closed = Date.parse(trade.closed);
  const target = closed + HORIZON;
  const now = Date.now();
  const end = minute(Math.min(target,now));
  if (!trade.mint || !trade.pool || ![start,closed,trade.range?.min,trade.range?.max,trade.step].every(Number.isFinite) ||
      trade.step <= 0 || trade.range.min > trade.range.max || Date.parse(trade.opened) > closed || closed > now) {
    throw Error("Trade identity, range or timestamps unavailable.");
  }
  const candles = new Map<number,number[]>(saved?.candles ?? []);
  // Fetch only the span still missing. A refresh of a growing chart normally
  // needs the last ten minutes, not the entire position again.
  let from = start;
  while (from < end && candles.has(from)) from += 60;
  let until = end;
  while (until > from && candles.has(until-60)) until -= 60;
  const resume = saved?.diagnostics.stopReason === "request_limit_reached" && Number.isFinite(saved.nextBefore) && saved.nextBefore >= from;
  // With sparse activity Gecko can omit trailing empty minutes until the next
  // trade. Allow context beyond the endpoint, but never add it to the replay.
  const context = until-from < 600*60 ? Math.min(minute(now)-until, 6*3600) : 0;
  let before = resume ? saved!.nextBefore : until + context - 1;
  const pages: Row[] = resume ? [...saved!.diagnostics.pages] : [];
  let stopReason = from === until ? "cached_window" : "request_limit_reached";
  let failure: string | undefined;
  let decimals = saved?.decimals;
  try {
    if (!Number.isInteger(decimals)) decimals = await decimalsFor(trade.mint);
    for (let page = 0; page < 6 && from < until; page++) {
      const limit = Math.min(1000,Math.max(1,Math.ceil((before+1-from)/60)+1));
      const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(trade.pool)}/ohlcv/minute?aggregate=1&limit=${limit}&currency=token&token=base&before_timestamp=${before}&include_empty_intervals=true`;
      const payload = await remote(url);
      if (payload.meta?.base?.address !== trade.mint || payload.meta?.quote?.address !== SOL ||
          (payload.meta?.pool?.address != null && payload.meta.pool.address !== trade.pool)) {
        throw Object.assign(Error("Historical pool token/SOL identity could not be verified."),{code:"identity_mismatch"});
      }
      const rows = payload.data?.attributes?.ohlcv_list;
      if (!Array.isArray(rows) || !rows.every(validCandle)) throw Object.assign(Error("Invalid pool candle data."),{code:"invalid_response"});
      const times = rows.map((v:number[])=>v[0]);
      const earliest = Math.min(...times);
      pages.push({before,checkedAt:new Date().toISOString(),httpStatus:200,responseId:payload.data.id,count:rows.length,
        oldest:rows.length ? earliest : null,newest:rows.length ? Math.max(...times) : null,...(!rows.length && {response:payload})});
      if (!rows.length) { stopReason = "provider_no_older_candles"; break; }
      for (const row of rows) {
        if (row[0] < from || row[0]+60 > until) continue;
        // Never overwrite a previously observed trade with an empty interval.
        if (row[5] > 0 || !candles.has(row[0])) candles.set(row[0],row);
      }
      if (earliest <= from) { stopReason = "start_reached"; break; }
      if (earliest >= before) { stopReason = "pagination_stalled"; break; }
      before = earliest-1;
    }
  } catch (error) {
    const e = error as Row;
    stopReason = e.code ?? "api_error";
    failure = e.message ?? "Provider unavailable";
    pages.push({before,checkedAt:new Date().toISOString(),httpStatus:e.httpStatus ?? null,error:failure});
  }
  const entries = [...candles].sort(([a],[b]) => a-b);
  const toBin = (p:number) => Math.log(p * 10 ** (9-decimals)) / Math.log(1+trade.step/10000);
  const points = Number.isInteger(decimals) ? entries.map(([ts,v]) => ({ time:ts*1000,close:toBin(v[4]),low:toBin(v[3]),high:toBin(v[2]),empty:v[5]===0 }))
    : saved?.points ?? [];
  const diagnostics = {stopReason,pages,...coverage(trade,end,points),emptyMinutes:entries.filter(([,row])=>row[5]===0).length};
  const completeWindow = now >= target;
  const complete = completeWindow && diagnostics.missingMinutes === 0 && points.length > 0;
  const retries = saved?.schema === 3 && saved.completeWindow && !resume ? (saved.retries ?? 0)+1 : 0;
  const nextCheckAt = complete ? null : !completeWindow ? Math.min(target,now+10*MINUTE)
    : retries < RETRIES.length ? now+RETRIES[retries] : null;
  return {schema:3, trade,decimals,end,targetEnd:target/1000,completeWindow,complete,diagnostics,nextBefore:before,
    candles:entries,points,reachedStart:candles.has(start),canContinue:!complete,nextCheckAt,retries,
    reason:failure ?? (points.length ? undefined : stopReason),status:points.length ? "available" : "unavailable",
    fetchedAt:new Date().toISOString(),source:"GeckoTerminal · 1-minute token prices in SOL"};
}
