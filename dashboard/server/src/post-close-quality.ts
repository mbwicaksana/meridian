import type { Row } from "./post-close-history.js";

// Compare ratios in SOL, not bin distances: the same price move spans a
// different number of bins in each pool. This is a retrospective display rule.
const EXTREME = 10;
const MAX_NEIGHBOUR_AGE = 15 * 60;
const bucket = (seconds:number) => Math.floor(seconds / 300) * 300;
type Field = "low" | "high" | "close";
type Flag = { time:number; field:Field; price:number; reason:string; referenceTime:number };

function suspects(replay:Row) {
  const rows:number[][] = replay.candles.map(([,v]:[number,number[]])=>v).sort((a:number[],b:number[])=>a[0]-b[0]);
  const flags:Flag[] = [];
  const traded = rows.flatMap((v,i)=>v[5]>0 ? [i] : []);
  for (const [k,i] of traded.entries()) {
    const [ts,open,high,low,close] = rows[i];
    const flag = (field:Field,price:number,reason:string,at=ts) => {
      flags.push({time:at*1000,field,price,reason,referenceTime:bucket(at)});
    };
    // A wick can be corrupt while its close is perfectly usable.
    if (low*EXTREME <= Math.min(open,close)) flag("low",low,"isolated wick");
    if (high >= Math.max(open,close)*EXTREME) flag("high",high,"isolated wick");

    const prev = rows[traded[k-1]], next = rows[traded[k+1]];
    if (!next || next[0]-ts>MAX_NEIGHBOUR_AGE || (prev && ts-prev[0]>MAX_NEIGHBOUR_AGE)) continue;
    // At the deployment boundary the first candle's own open is still known.
    const prior = prev?.[4] ?? open;
    const left = Math.min(prior,open,next[4]), right = Math.max(prior,open,next[4]);
    if (right > 2*left) continue;
    const side = close*EXTREME <= left ? "low" : close >= right*EXTREME ? "high" : null;
    if (!side) continue; // A sustained move or an unbounded last print stays visible.
    flag("close",close,"isolated close");
    const field = side === "low" ? 3 : 2;
    flag(side,rows[i][field],"isolated close");
    // A bad close is also the next candle's open and frequently its low/high.
    // Follow only that exact price, never discard the recovery close.
    for (let j=i+1; j<=traded[k+1]; j++) {
      const row = rows[j];
      if (row[1] !== close || (row[5] === 0 && row[4] !== close)) break;
      if (row[5] === 0 && row[4] === close) flag("close",close,"carried close",row[0]);
      if (side === "low" ? row[field]*EXTREME <= left : row[field] >= right*EXTREME) {
        flag(side,row[field],"carried open",row[0]);
      }
    }
  }
  return flags;
}

interface Range { timestamp:number; low:number; high:number }
function checkTimes(replay:Row) {
  const times = new Set<number>();
  if (!replay.completeWindow) return times;
  for (const f of suspects(replay)) if (f.referenceTime+300 <= replay.end) times.add(f.referenceTime);
  return times;
}

export function needsPriceCheck(replay:Row) {
  if (replay.priceCheck?.pool === replay.trade.pool && Array.isArray(replay.priceCheck?.ranges)) return false;
  return checkTimes(replay).size > 0;
}

// Only consult the same pool for suspect prints. A completed, traded 5m
// candle may corroborate an extreme; it never supplies a made-up 1m price.
export async function checkReplayPrices(replay:Row, remote:(url:string)=>Promise<Row>) {
  const times = checkTimes(replay);
  if (!times.size) return;
  const from = Math.min(...times), to = Math.max(...times)+300;
  const pool = replay.trade.pool;
  const check = { pool, checkedAt:new Date().toISOString(), status:"unavailable", ranges:[] as Range[] };
  try {
    const response = await remote(`https://dlmm.datapi.meteora.ag/pools/${encodeURIComponent(pool)}/ohlcv?timeframe=5m&start_time=${from}&end_time=${to}`);
    if (response.timeframe === "5m" && (response.pool_address == null || response.pool_address === pool) && Array.isArray(response.data)) {
      for (const r of response.data) {
        if (!r || !times.has(r.timestamp) || ![r.low,r.high,r.open,r.close,r.volume].every((n:number)=>Number.isFinite(n) && n>0) ||
            r.low>Math.min(r.open,r.close) || r.high<Math.max(r.open,r.close)) continue;
        check.ranges.push({timestamp:r.timestamp,low:r.low,high:r.high});
      }
      if (check.ranges.length) check.status = "available";
    }
  } catch { /* An optional comparison cannot invalidate a saved replay. */ }
  replay.priceCheck = check;
}

function metrics(points:Row[], trade:Row) {
  const closed = Date.parse(trade.closed);
  const post = points.filter(p=>p.time>=closed && !p.empty);
  const lows = post.filter(p=>Number.isFinite(p.low));
  const deepest = lows.reduce<Row | null>((min,p)=>!min || p.low < min.low ? p : min,null);
  const first = post.find(p=>Number.isFinite(p.close) && p.close>=trade.range.min && p.close<=trade.range.max);
  return {deepest:deepest?.low ?? null,deepestAt:deepest?.time ?? null,firstReturn:first?.time ?? null};
}

// Project on read for both legacy and new caches. Persisted OHLCV and raw
// points remain untouched, including minutes withheld from the default view.
export function projectReplay(replay:Row):Row {
  const ranges = new Map<number,Range>();
  if (replay.priceCheck?.pool === replay.trade.pool && Array.isArray(replay.priceCheck?.ranges)) {
    for (const r of replay.priceCheck.ranges) {
      if (r?.timestamp+300<=replay.end && Number.isFinite(r.low) && Number.isFinite(r.high) && r.low>0 && r.high>=r.low) ranges.set(r.timestamp,r);
    }
  }
  const rejected = new Map<number,Map<Field,Row>>();
  for (const f of suspects(replay)) {
    const ref = ranges.get(f.referenceTime);
    if (ref && f.price >= ref.low/2 && f.price <= ref.high*2) continue;
    const fields = rejected.get(f.time) ?? new Map<Field,Row>();
    fields.set(f.field,{field:f.field,price:f.price,reason:f.reason,reference:ref ?? null});
    rejected.set(f.time,fields);
  }
  const raw = metrics(replay.points,replay.trade);
  const points = replay.points.map((point:Row)=>{
    const fields = rejected.get(point.time);
    if (!fields) return point;
    const safe = {...point};
    for (const field of fields.keys()) safe[field] = null;
    return {...safe,raw:{close:point.close,low:point.low,high:point.high}};
  });
  const flagged = [...rejected].map(([time,fields])=>({time,fields:[...fields.values()]})).sort((a,b)=>a.time-b.time);
  return {...replay,points,...metrics(points,replay.trade),rawMetrics:raw,diagnostics:{...replay.diagnostics,flagged}};
}
