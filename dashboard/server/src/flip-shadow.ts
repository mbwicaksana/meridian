import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { snapshotLines } from './snapshot-stream.js';

export interface Tick {
  position:string; timestamp:string; source_observed_at:string; active_bin:number; lower_bin:number;
  upper_bin:number; bin_step:number; token_amount:number; pnl_pct:number; pnl_pct_suspicious:boolean;
}
export interface Entry {
  strategy:string; bin_step:number; bin_range:{min:number;max:number}; amount_sol:number;
}
interface Config { mode:string; triggerPriceDropPct:number; maxRebalancesPerPosition:number }

// Each bin holds a token-equivalent quantity. Mark it in SOL at the lower of
// its own price and the current price. Prices are normalized to entry = 1.
export function replay(entry:Entry,ticks:Tick[],config:Config,stop:number) {
  const {min,max}=entry.bin_range;
  const width=max-min+1;
  const {triggerPriceDropPct:pct,maxRebalancesPerPosition:cap}=config;
  if(config.mode!=='shadow'||entry.strategy!=='bid_ask'||![min,max,entry.bin_step,cap].every(Number.isSafeInteger)
    ||width<2||width>100||entry.bin_step<1||entry.bin_step>400||cap<1||cap>100||!Number.isFinite(pct)||pct<=0||pct>=100
    ||!Number.isFinite(stop)||stop>=0||!Number.isFinite(entry.amount_sol)||entry.amount_sol<=0) return null;
  const q=1+entry.bin_step/10000;
  const gap=Math.max(1,Math.round(-Math.log1p(-pct/100)/Math.log(q)));
  const price=(bin:number)=>q**(bin-max);
  const original=Array.from({length:width},(_,i)=>entry.amount_sol*2*(width-i)/(width*(width+1))/price(min+i));
  const shadow=original.slice();
  const flips=[];
  let anchor=max,last=0,delta=0,skipped=0;
  for(const t of ticks){
    const at=Date.parse(t.source_observed_at), received=Date.parse(t.timestamp), b=t.active_bin;
    if(!Number.isFinite(at)||!Number.isFinite(received)||at<=last||received<at||received-at>30000||t.pnl_pct_suspicious!==false
      ||!Number.isFinite(t.pnl_pct)||!Number.isSafeInteger(b)||t.lower_bin!==min||t.upper_bin!==max||t.bin_step!==entry.bin_step){skipped++;continue;}
    last=at;
    delta=shadow.reduce((sum,x,i)=>sum+(x-original[i])*price(Math.min(b,min+i)),0);
    if(t.pnl_pct<=stop) break;
    if(anchor-b<gap||b<min||flips.length>=cap||!Number.isFinite(t.token_amount)||t.token_amount<=0) continue;
    const n=max-b, start=b+1-min;
    const inventory=shadow.slice(start).reduce((sum,x)=>sum+x,0);
    const asks=Array.from({length:n},(_,i)=>inventory*2*(i+1)/(n*(n+1)));
    const total=asks.reduce((sum,x)=>sum+x,0);
    if(!Number.isFinite(total)||Math.abs(total-inventory)>inventory*1e-10) throw Error('Shadow inventory mismatch');
    shadow.splice(start,n,...asks);
    flips.push({at,anchor,active:b,from:b+1,to:max,drop:100*(1-q**(b-anchor))});
    anchor=b;
  }
  return {mode:'shadow',gap,anchor,flips,last,skipped,delta:last?delta:null};
}

// Reconstruct from durable observations: no pending orders or mutable flip counter.
export function flipShadow(root:string){
  const days=new Map<string,{ino:number;offset:number;ticks:Tick[]}>();
  let queue=Promise.resolve();
  async function scan(day:string){
    const name=path.join(root,'logs',`snapshots-${day}.jsonl`);
    const file=await open(name,'r').catch(error=>{ if(error.code==='ENOENT') return null; throw error; });
    if (!file) {
      const cached=days.get(day);
      if(cached?.ino===-1)return cached.ticks;
      const ticks:Tick[]=[];
      for await(const line of snapshotLines(name+'.gz',512*1024*1024)){
        if(!line.includes('"pnl_tick"'))continue;
        try {
          const row=JSON.parse(line);
          if(row.type==='pnl_tick'&&!row.pnl_fallback&&!row.price_missing&&!row.deposits_missing){
            const {position,timestamp,source_observed_at,active_bin,lower_bin,upper_bin,bin_step,token_amount,pnl_pct,pnl_pct_suspicious}=row;
            ticks.push({position,timestamp,source_observed_at,active_bin,lower_bin,upper_bin,bin_step,token_amount,pnl_pct,pnl_pct_suspicious});
          }
        }catch { /* Ignore malformed complete lines. */ }
      }
      days.set(day,{ino:-1,offset:0,ticks});
      if(days.size>8)days.delete(days.keys().next().value!);
      return ticks;
    }
    try {
      const {ino,size}=await file.stat();
      let cache=days.get(day);
      if(!cache||cache.ino!==ino||size<cache.offset){
        cache={ino,offset:0,ticks:[]};days.set(day,cache);
        if(days.size>8)days.delete(days.keys().next().value!);
      }
      const buffer=Buffer.alloc(1024*1024);
      while(cache.offset<size){
        const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,size-cache.offset),cache.offset);
        const end=buffer.subarray(0,bytesRead).lastIndexOf(10);
        if(end<0){if(bytesRead===buffer.length)throw Error('Oversized snapshot');break;}
        for(const line of buffer.toString('utf8',0,end).split('\n')){
          if(!line.includes('"pnl_tick"'))continue;
          try {
            const {type,position,timestamp,source_observed_at,active_bin,lower_bin,upper_bin,bin_step,token_amount,pnl_pct,pnl_pct_suspicious,pnl_fallback,price_missing,deposits_missing}=JSON.parse(line);
            if(type==='pnl_tick'&&!pnl_fallback&&!price_missing&&!deposits_missing)cache.ticks.push({position,timestamp,source_observed_at,active_bin,lower_bin,upper_bin,bin_step,token_amount,pnl_pct,pnl_pct_suspicious});
          } catch { /* Ignore malformed complete lines; partial tails remain unread. */ }
        }
        cache.offset+=end+1;
      }
      return cache.ticks;
    } finally {await file.close();}
  }
  return async (position:string,deployed:string,closed:string|null,trigger:string|null)=>{
    if(!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(position))return null;
    const user=JSON.parse(await readFile(path.join(root,'user-config.json'),'utf8'));
    if(user.gradualBidAskFlip?.mode!=='shadow')return null;
    let entry:Entry;
    if(closed){
      const date=new Date(closed).toISOString();
      const record=JSON.parse(await readFile(path.join(root,'trade-history/records',date.slice(0,4),date.slice(5,7),`${position}.json`),'utf8'));
      if(record.position!==position||record.deploy.deployed_at!==deployed)return null;
      entry={...record.deploy,amount_sol:record.deploy.adjusted_amount_sol};
      trigger=record.close.trigger_time??trigger;
    } else {
      const state=JSON.parse(await readFile(path.join(root,'state.json'),'utf8'));
      const current=state.positions[position];
      if(!current||current.closed||current.deployed_at!==deployed||current.amount_x!==0)return null;
      entry=current;
    }
    const start=Date.parse(deployed),end=Math.min(Date.now(),closed?Date.parse(closed):Infinity,trigger?Date.parse(trigger):Infinity);
    if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start||end-start>7*86400000)return null;
    const ticks:Tick[]=[];
    for(let day=Math.floor(start/86400000);day<=Math.floor(end/86400000);day++){
      const task=queue.then(()=>scan(new Date(day*86400000).toISOString().slice(0,10)));
      queue=task.then(()=>{},()=>{});
      for(const t of await task)if(t.position===position&&Date.parse(t.source_observed_at)>=start&&Date.parse(t.timestamp)<end)ticks.push(t);
    }
    return replay(entry,ticks,user.gradualBidAskFlip,user.stopLossPct);
  };
}
