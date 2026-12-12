import Database from 'better-sqlite3';
import {readFileSync} from 'node:fs';
function liveReport(root:string,position:string,deployed:string){
  if(!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(position))return null;
  try{
    const report=JSON.parse(readFileSync(path.join(root,'trade-history','flips',`${position}-${Date.parse(deployed)}.json`),'utf8'));
    return report.position===position&&report.deployed_at===deployed&&Array.isArray(report.events)?report:null;
  }catch{return null;}
}
import { flipShadow } from './flip-shadow.js';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

interface Position {
  position: string; base_mint: string; pool_name: string; deployed_at: string; closed: boolean;
  closed_at?: string; close_reason?: string; filter_snapshot?: {captured_at?: string; observed?: unknown};
  path_last_pnl_pct?: number; path_last_observed_at?: number;
}

export function jupiterJourney(root: string, directory: string) {
  const db = new Database(path.join(directory, 'jupiter-journey.sqlite'));
  const simulate=flipShadow(root);
  db.exec('CREATE TABLE IF NOT EXISTS shadow_results(journey INTEGER PRIMARY KEY,result TEXT,final INTEGER)');
  const saveShadow=db.prepare('INSERT OR REPLACE INTO shadow_results VALUES(?,?,?)');
  let syncing=false;
  async function syncShadow(){
    if(syncing||stopped)return;
    syncing=true;
    try {
      const rows=db.prepare(`SELECT j.id,position,deployed,closed,triggered,outcome FROM journeys j LEFT JOIN shadow_results s ON s.journey=j.id WHERE coalesce(s.final,0)=0 ORDER BY closed IS NULL DESC,deployed DESC`).all() as {id:number;position:string;deployed:string;closed:string|null;triggered:string|null;outcome:string|null}[];
      for(const r of rows){
        if(stopped)return;
        try {
          const result=await simulate(r.position,r.deployed,r.closed,r.triggered);
          if(result)saveShadow.run(r.id,JSON.stringify(result),Number(!!r.outcome&&!!result.last));
        } catch(e){console.warn('Shadow replay will retry',r.id,(e as NodeJS.ErrnoException).code??'invalid input');}
      }
    }finally{syncing=false;}
  }
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS journeys(id INTEGER PRIMARY KEY, position TEXT, deployed TEXT, mint TEXT, pair TEXT, screening TEXT, closed TEXT, reason TEXT, UNIQUE(position,deployed));
    CREATE TABLE IF NOT EXISTS observations(id INTEGER PRIMARY KEY, journey INTEGER, at INTEGER, pnl REAL, pnl_at INTEGER, error TEXT, asset TEXT);
    CREATE INDEX IF NOT EXISTS observation_time ON observations(journey,at);
    CREATE TABLE IF NOT EXISTS throttle(id INTEGER PRIMARY KEY, until_ms INTEGER);`);
  const register = db.prepare('INSERT OR IGNORE INTO journeys(position,deployed,mint,pair,screening) VALUES(?,?,?,?,?)');
  const lookup = db.prepare('SELECT id,(SELECT max(at) FROM observations WHERE journey=j.id) AS last FROM journeys j WHERE position=? AND deployed=?');
  const store = db.prepare('INSERT INTO observations(journey,at,pnl,pnl_at,error,asset) VALUES(?,?,?,?,?,?)');
  let busy = false, stopped = false;
  let next = (db.prepare('SELECT until_ms FROM throttle WHERE id=1').get() as {until_ms:number}|undefined)?.until_ms ?? 0;
  const hold = (until: number) => { next = until; db.prepare('INSERT OR REPLACE INTO throttle VALUES(1,?)').run(until); };
  if (!(db.pragma('table_info(journeys)') as {name:string}[]).some(c=>c.name==='outcome')) {
    db.transaction(()=>db.exec('ALTER TABLE journeys ADD COLUMN outcome TEXT; ALTER TABLE journeys ADD COLUMN triggered TEXT'))();
  }
  function cachedFile<T>(file:string, parse:(text:string)=>T) {
    let key='', value:T;
    return async () => {
      const info=await stat(file,{bigint:true});
      const version=`${info.ino}:${info.mtimeNs}:${info.size}`;
      if (version!==key) { value=parse(await readFile(file,'utf8')); key=version; }
      return value;
    };
  }
  const load=cachedFile<Position[]>(path.join(root,'state.json'),text=>Object.values(JSON.parse(text).positions));
  interface History { position:string; deployed_at:string; recorded_at:string }
  const history=cachedFile(path.join(root,'trade-history/index.json'),text=>new Map((JSON.parse(text).trades as History[]).map(r=>[`${r.position}:${r.deployed_at}`,r])));
  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      const positions = await load();
      const pending = db.prepare('SELECT position,deployed FROM journeys WHERE outcome IS NULL').all() as {position:string;deployed:string}[];
      for (const row of pending) {
        const p = positions.find(p => p.position === row.position && p.deployed_at === row.deployed);
        if (p && !p.closed) continue;
        if (p?.closed_at) db.prepare('UPDATE journeys SET closed=?, reason=? WHERE position=? AND deployed=? AND closed IS NULL').run(p.closed_at,p.close_reason ?? null,row.position,row.deployed);
        try {
          const record=(await history()).get(`${row.position}:${row.deployed}`);
          if (!record || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.position)) continue;
          const date=new Date(record.recorded_at).toISOString();
          const file=path.join(root,'trade-history/records',date.slice(0,4),date.slice(5,7),`${row.position}.json`);
          const trade=JSON.parse(await readFile(file,'utf8'));
          if (trade.position===row.position && trade.deploy.deployed_at===row.deployed)
            db.prepare('UPDATE journeys SET closed=coalesce(closed,?), reason=?, outcome=?, triggered=? WHERE position=? AND deployed=?').run(trade.close.recorded_at,trade.close.close_reason,trade.close.outcome_code,trade.close.trigger_time??null,row.position,row.deployed);
        } catch(e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e; }
      }
      const due = [];
      for (const p of positions.filter(p=>!p.closed && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(p.base_mint) && Number.isFinite(Date.parse(p.deployed_at)))) {
        register.run(p.position,p.deployed_at,p.base_mint,p.pool_name ?? p.base_mint,JSON.stringify(p.filter_snapshot ? {at:p.filter_snapshot.captured_at, observed:p.filter_snapshot.observed} : null));
        const row = lookup.get(p.position,p.deployed_at) as {id:number;last:number|null};
        const interval = Date.now()-Date.parse(p.deployed_at)<600000 ? 60000 : 120000;
        const deadline = row.last === null ? Date.parse(p.deployed_at) : row.last+interval;
        if (deadline<=Date.now()) due.push({p,row,deadline});
      }
      due.sort((a,b)=>a.deadline-b.deadline);
      if (!due.length || Date.now()<next) return;
      const {p,row} = due[0];
      hold(Date.now()+15000);
      let asset = null, error = null;
      try {
        const res = await fetch(`https://datapi.jup.ag/v1/assets/search?query=${p.base_mint}`,{signal:AbortSignal.timeout(8000)});
        if (res.status===429) {
          const raw = res.headers.get('retry-after');
          const delay = raw && /^\d+$/.test(raw) ? Number(raw)*1000 : Date.parse(raw ?? '')-Date.now();
          hold(Date.now()+Math.max(60000,Number.isFinite(delay)?delay:0));
        }
        if (!res.ok) throw Error(`HTTP ${res.status}`);
        const rows = await res.json();
        asset = rows.find((x:{id?:string})=>x?.id===p.base_mint);
        if (!asset) throw Error('Mint missing from Jupiter response');
      } catch (e) { error = e instanceof Error ? e.message : 'Unavailable'; }
      const at = Date.now();
      const live = (await load()).find(x=>x.position===p.position && x.deployed_at===p.deployed_at && !x.closed);
      if (live) store.run(row.id,at,live.path_last_pnl_pct??null,live.path_last_observed_at??null,error,asset?JSON.stringify(asset):null);
    } finally { busy=false; }
  }
  return {
    tick,
    syncShadow,
    list: () => db.prepare('SELECT id,pair,position,mint,deployed,closed,reason FROM journeys ORDER BY deployed DESC').all(),
    page: (search:string,status:string,offset:number) => {
      const where=`WHERE (@status='All' OR (@status='Open')=(closed IS NULL)) AND instr(lower(pair||' '||position||' '||mint||' '||coalesce(reason,'')),lower(@search))>0`;
      const params={status,search};
      return {total:db.prepare(`SELECT count(*) FROM journeys ${where}`).pluck().get(params),rows:db.prepare(`SELECT id,pair,position,mint,deployed,closed,reason FROM journeys ${where} ORDER BY deployed DESC,id DESC LIMIT 50 OFFSET @offset`).all({...params,offset})};
    },
    snapshot:(id:number,at:number)=>JSON.parse((db.prepare('SELECT asset FROM observations WHERE journey=? AND at=?').pluck().get(id,at) as string)??'null'),
    detail: (id:number,after:number) => {
      const meta=db.prepare('SELECT screening,triggered,outcome,closed FROM journeys WHERE id=?').get(id) as {screening:string;triggered:string;outcome:string;closed:string}|undefined;
      const rows=db.prepare('SELECT at,pnl,pnl_at,error,asset FROM observations WHERE journey=? AND at>? ORDER BY at').all(id,after) as {at:number;pnl:number;pnl_at:number;error:string;asset:string}[];
      const shadow=JSON.parse((db.prepare('SELECT result FROM shadow_results WHERE journey=?').pluck().get(id) as string)??'null');
      const identity=db.prepare('SELECT position,deployed FROM journeys WHERE id=?').get(id) as {position:string;deployed:string}|undefined;
      const live=identity?liveReport(root,identity.position,identity.deployed):null;
      return {...meta,live,shadow,screening:JSON.parse(meta?.screening??'null'),samples:rows.map(r=>{
        const a=JSON.parse(r.asset);
        return {...r,asset:a?{holderCount:a.holderCount,liquidity:a.liquidity,audit:{botHoldersPercentage:a.audit?.botHoldersPercentage},stats1m:{buyVolume:a.stats1m?.buyVolume,sellVolume:a.stats1m?.sellVolume}}:null};
      })};
    },
    stop: async () => {stopped=true; while(busy||syncing) await new Promise(resolve=>setTimeout(resolve,50)); db.close();}
  };
}
