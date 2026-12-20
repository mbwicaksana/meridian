import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { rejectedValuation, snapshotLines } from './snapshot-stream.js';

// A rebuildable dashboard cache. The trading ledger and its USD totals are immutable.
export type Trade = {
  position: string; pool: string; base_mint: string; deployed_at: string; recorded_at: string;
  initial_value_usd: number; settled_pnl_usd: number; fees_earned_usd: number;
  settlement_status: string; settlement_source: string;
  amount_sol:number; bin_range?:{min:number;max:number};
};
export const returnsPath = (database: string) => `${database}.returns.sqlite`;
export function openReturns(file: string): Database.Database {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS settlements (
    position TEXT PRIMARY KEY, pool TEXT, deployed_at TEXT, recorded_at TEXT,
    initial_usd REAL, pnl_usd REAL, fee_usd REAL, initial_sol REAL, final_sol REAL, fees_sol REAL,
    pnl_sol REAL, sol_pct REAL, closed_at INTEGER, path TEXT
  )`);
  return db;
}

function amount(raw: unknown) {
  if (typeof raw === 'number') return raw;
  return typeof raw === 'string' && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(raw) ? Number(raw) : NaN;
}
type Amounts = { total?: { usd?: unknown; sol?: unknown }; tokenY?:{amount?:unknown} };
type Closed = {
  positionAddress?: string; isClosed?: boolean; createdAt?: number; closedAt?: number;
  allTimeDeposits?: Amounts; allTimeWithdrawals?: Amounts; allTimeFees?: Amounts;
  pnlSol?: unknown; pnlSolPctChange?: unknown; pnlUsd?: unknown;
  owner?: string; poolAddress?: string;
  lowerBinId?:number; upperBinId?:number;
};
const matches = (a: number, b: number, tol: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= tol;
export function verifyReturn(t: Trade, row: Closed, wallet: string) {
  if (t.settlement_status !== 'authoritative' || t.settlement_source !== 'meteora_closed_api' ||
      row.positionAddress !== t.position || row.isClosed !== true || (row.owner != null && row.owner !== wallet) ||
      (row.poolAddress != null && row.poolAddress !== t.pool) || !Number.isSafeInteger(row.createdAt) || !Number.isSafeInteger(row.closedAt) ||
      !matches(Number(row.createdAt)*1000, Date.parse(t.deployed_at), 300000) || Number(row.closedAt) < Number(row.createdAt) ||
      !(Number(row.closedAt)*1000 <= Date.parse(t.recorded_at)+30000)) return null;
  const deposit = row.allTimeDeposits?.total, withdrawal = row.allTimeWithdrawals?.total, fee = row.allTimeFees?.total;
  // A delayed reconciliation can be recorded long after close. USD marks may
  // also be revised upstream. In that case require matching bins and SOL input.
  const sameUsd=matches(amount(deposit?.usd),t.initial_value_usd,1e-6) && matches(amount(fee?.usd),t.fees_earned_usd,1e-6)
    && matches(amount(row.pnlUsd),t.settled_pnl_usd,1e-6);
  const sameNative=t.bin_range && t.bin_range.min===row.lowerBinId && t.bin_range.max===row.upperBinId &&
    t.amount_sol>0 && matches(amount(row.allTimeDeposits?.tokenY?.amount),t.amount_sol,0.00001);
  if (!(t.initial_value_usd>0) || !Number.isFinite(t.settled_pnl_usd) || !Number.isFinite(t.fees_earned_usd) ||
      (!sameUsd && !sameNative)) return null;
  const initial = amount(deposit?.sol), final = amount(withdrawal?.sol), fees = amount(fee?.sol);
  // Binary floating point cancellation must not turn a flat close into a win.
  const delta = final + fees - initial;
  const pnl = Math.abs(delta)<1e-12 ? 0 : delta, pct = 100 * pnl / initial;
  if (!(initial > 0 && final >= 0 && fees >= 0) || !matches(pnl, amount(row.pnlSol), 1e-9) || !matches(pct, amount(row.pnlSolPctChange), 1e-6)) return null;
  return { initial, final, fees, pnl, pct, closedAt: Number(row.closedAt)*1000 };
}

const address = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
async function closedRows(pool: string, wallet: string, mint: string) {
  if (!address.test(pool) || !address.test(wallet)) throw Error('identity');
  const rows = new Map<string, Closed>();
  let total: number | undefined;
  for (let page=1; page<=25; page++) {
    const url = `https://dlmm.datapi.meteora.ag/positions/${pool}/pnl?user=${wallet}&status=closed&pageSize=20&page=${page}`;
    const res = await fetch(url, {signal: AbortSignal.timeout(10000), redirect:'error'});
    if (!res.ok) { await res.body?.cancel(); if (res.status===429) await delay(15000); throw Error(`HTTP ${res.status}`); }
    const data = await res.json() as { tokenX:string; tokenY:string; page:number; totalCount:number; hasNext:boolean; positions:Closed[] };
    total ??= data.totalCount;
    if (data.tokenX !== mint || data.tokenY !== 'So11111111111111111111111111111111111111112' ||
        data.page !== page || total !== data.totalCount || !Array.isArray(data.positions) || data.positions.length > 20) throw Error('page');
    for (const row of data.positions) {
      if (!row.positionAddress || rows.has(row.positionAddress)) throw Error('duplicate');
      rows.set(row.positionAddress, row);
    }
    if (data.hasNext === false && rows.size===total) return rows;
    if (data.hasNext !== true || rows.size>=total) break;
  }
  throw Error('incomplete');
}

export function ledger(root: string) {
  return (JSON.parse(fs.readFileSync(path.join(root,'trade-history/index.json'),'utf8')).trades as Trade[])
    .filter(t=>t.settlement_status==='authoritative' && t.settlement_source==='meteora_closed_api').reverse();
}

export async function syncSettlements(root: string, db: Database.Database, limit=Infinity, recentOnly=false) {
  const state = JSON.parse(fs.readFileSync(path.join(root,'state.json'),'utf8')).positions as Record<string,{owner_wallet?:string}>;
  const owners = new Set(Object.values(state).map(p=>p.owner_wallet).filter(Boolean));
  const defaultOwner = owners.size===1 ? [...owners][0] : undefined;
  const cached = db.prepare(`SELECT 1 FROM settlements WHERE position=@position AND pool=@pool AND deployed_at=@deployed_at
    AND recorded_at=@recorded_at AND initial_usd=@initial_value_usd AND pnl_usd=@settled_pnl_usd AND fee_usd=@fees_earned_usd`);
  const save = db.prepare(`INSERT OR REPLACE INTO settlements VALUES (@position,@pool,@deployed_at,@recorded_at,
    @initial_value_usd,@settled_pnl_usd,@fees_earned_usd,@initial,@final,@fees,@pnl,@pct,@closedAt,NULL)`);
  const groups = new Map<string,Trade[]>();
  for (const t of ledger(root)) {
    if (recentOnly && Date.now()-Date.parse(t.recorded_at)>48*3600000) continue;
    const owner = state[t.position]?.owner_wallet ?? defaultOwner;
    if (!owner || !t.base_mint || !t.pool || !t.deployed_at || !t.recorded_at || !Number.isFinite(t.initial_value_usd) ||
        !Number.isFinite(t.settled_pnl_usd) || !Number.isFinite(t.fees_earned_usd) || cached.get(t)) continue;
    const key = `${owner}:${t.pool}:${t.base_mint}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(t);
  }
  let saved=0, rejected=0, failed=0;
  const queue = [...groups].slice(0,limit);
  async function run() {
    while (queue.length) {
      const [key,trades] = queue.shift()!;
      const [wallet,pool,mint] = key.split(':');
      let rows;
      try { rows = await closedRows(pool,wallet,mint); }
      catch { failed++; await delay(1000); continue; }
      for (const t of trades) {
        const row = rows.get(t.position), result = row && verifyReturn(t,row,wallet);
        if (result) { save.run({...t,...result}); saved++; } else rejected++;
      }
      await delay(350);
    }
  }
  await Promise.all([run(),run()]);
  return {groups:groups.size,saved,rejected,failed};
}

const PATH_VERSION = 2;
type Basis = {position:string; pool:string; deployed_at:string; recorded_at:string; initial_sol:number; initial_usd:number; closed_at:number};
type Point = {at:number; usd:number; sol:number | null};
export function tickPoint(t: Basis, r: Record<string, unknown>): Point | null {
  const at = Date.parse(String(r.source_observed_at ?? r.timestamp));
  if (r.type!=='pnl_tick' || r.position!==t.position || r.pool!==t.pool || r.pnl_pct_suspicious!==false ||
      r.deposits_missing || r.price_missing || r.pnl_fallback || r.scan_complete===false || r.valuation_complete===false || rejectedValuation(r) ||
      !(at>=Date.parse(t.deployed_at) && at<=Math.min(t.closed_at+999,Date.parse(t.recorded_at)))) return null;
  const usd=amount(r.pnl_usd), price=amount(r.sol_price_usd);
  if (!Number.isFinite(usd) || !(price>0) || !Number.isFinite(price)) return null;
  const derived=amount(r.pnl_pct_derived), native=amount(r.pnl_sol);
  // The raw return has more precision than the four-decimal SOL log field.
  if (r.pnl_currency==='SOL' && Number.isFinite(native)) {
    const exact=derived*t.initial_sol/100;
    return {at,usd,sol:matches(exact,native,0.00005001) ? exact : native};
  }
  // Earlier logs have no unit tag. Only reconstruct from contemporaneous gross
  // balances when they reconcile to the same deposit (no rebalances/claims).
  const gross=amount(r.position_value_usd)+amount(r.unclaimed_fees_usd);
  if (amount(r.collected_fees_usd)!==0 || !matches(gross-t.initial_usd,usd,0.0002)) return null;
  return {at,usd,sol:gross/price-t.initial_sol};
}

export function summarizePath(points: Point[], basis: Basis) {
  points.sort((a,b)=>a.at-b.at);
  function summary(unit:'sol'|'usd', initial:number) {
    const data=points.flatMap(p=>p[unit]==null?[]:[{at:p.at,amount:p[unit]!,pct:p[unit]!*100/initial}]);
    if (!data.length) return null;
    const peak=data.reduce((a,b)=>a.amount>=b.amount?a:b);
    const lowest=data.reduce((a,b)=>a.amount<=b.amount?a:b);
    const stride=Math.max(1,Math.ceil(data.length/196));
    let below5=0,below10=0,drop=0;
    const recent:typeof data=[];
    for (const [i,p] of data.entries()) {
      const prev=data[i-1];
      if (prev?.pct<=-5) {
        const elapsed=Math.min(10,(p.at-prev.at)/60000);
        below5+=elapsed;
        if (prev.pct<=-10) below10+=elapsed;
      }
      while (recent.length && p.at-recent[0].at>300000) recent.shift();
      if (recent.length) drop=Math.max(drop,recent[0].pct-p.pct);
      while (recent.length && recent.at(-1)!.pct<=p.pct) recent.pop();
      recent.push(p);
    }
    return {peak,lowest,count:data.length,below5,below10,drop,recovery:data.at(-1)!.pct-lowest.pct,
      points:data.filter((p,i)=>i%stride===0||p===peak||p===lowest||i===data.length-1).map(p=>[p.at,p.pct])};
  }
  return {version:PATH_VERSION,SOL:summary('sol',basis.initial_sol),USD:summary('usd',basis.initial_usd)};
}

export async function syncPaths(root:string, db:Database.Database, recentOnly=false) {
  const trades=db.prepare(`SELECT position,pool,deployed_at,recorded_at,initial_sol,initial_usd,closed_at FROM settlements
    WHERE recorded_at >= ? AND (path IS NULL OR coalesce(json_extract(path,'$.version'),0) < ?)
    ORDER BY recorded_at DESC`).all(recentOnly ? new Date(Date.now()-48*3600000).toISOString() : '', PATH_VERSION) as Basis[];
  const byDay=new Map<string,Map<string,Basis>>();
  const results=new Map<Basis,Point[]>();
  for (const t of trades) {
    const from=Date.parse(t.deployed_at), to=Date.parse(t.recorded_at);
    if (!(to>=from && to-from<=36*3600000)) continue;
    for (let i=Math.floor(from/86400000);i<=Math.floor(to/86400000);i++) {
      const day=new Date(i*86400000).toISOString().slice(0,10);
      if (!byDay.has(day)) byDay.set(day,new Map());
      byDay.get(day)!.set(t.position,t);
    }
  }
  const write=db.prepare(`UPDATE settlements SET path=@path WHERE position=@position AND pool=@pool
    AND deployed_at=@deployed_at AND recorded_at=@recorded_at AND closed_at=@closed_at
    AND initial_sol=@initial_sol AND initial_usd=@initial_usd`);
  const observed = new Set<Basis>();
  let saved=0, missing=0;
  const failed=new Set<Basis>();
  for (const [day,group] of [...byDay].sort(([a],[b])=>a.localeCompare(b))) {
    let file=path.join(root,`logs/snapshots-${day}.jsonl`);
    if (!fs.existsSync(file)) file+='.gz';
    try {
      for await (const line of snapshotLines(file,512*1024*1024)) {
        if (!line.includes('"pnl_tick"')) continue;
        const id=/"position":"([1-9A-HJ-NP-Za-km-z]+)"/.exec(line)?.[1];
        const t=id && group.get(id);
        if (!t) continue;
        let r;
        try { r=JSON.parse(line); } catch { continue; }
        if (r.type==='pnl_tick' && r.position===t.position && r.pool===t.pool) observed.add(t);
        const point=tickPoint(t,r);
        if (!point) continue;
        if (!results.has(t)) results.set(t,[]);
        results.get(t)!.push(point);
      }
    } catch { for (const t of group.values()) failed.add(t); }
    for (const t of group.values()) {
      if (!t.recorded_at.startsWith(day)) continue;
      const points=results.get(t)??[];
      results.delete(t);
      if (failed.has(t) || !points.length) missing++;
      else saved++;
      // Preserve existing evidence if a historic file was rotated or removed.
      if (!failed.has(t) && observed.has(t)) write.run({...t,path:JSON.stringify(summarizePath(points,t))});
    }
  }
  return {saved,missing};
}
