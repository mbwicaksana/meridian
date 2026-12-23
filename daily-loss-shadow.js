import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { readWalletBaseline, walletDate } from './wallet-snapshots.js';
import { atomicWriteJson } from './utils/atomic-write.js';
import { tradeHistoryFile } from './trade-history.js';

async function readClose(s) {
  return JSON.parse(await fs.promises.readFile(tradeHistoryFile(s),'utf8'));
}

// Bind the rebuildable SOL cache to the immutable close. USD values here are
// provenance checks only; the return is always the native settlement delta.
function verifiedClose(s,t) {
  const record=s.record, close=record?.close, settlement=close?.settlement;
  const recorded=Date.parse(s.recorded_at), closed=Date.parse(t.closed_at);
  return record?.position===s.position && record.market?.pool===s.pool && t.base_mint && record.market.base_mint===t.base_mint &&
    record.deploy?.deployed_at===s.deployed_at && close?.recorded_at===s.recorded_at &&
    Number.isSafeInteger(s.closed_at) && s.closed_at>=Date.parse(s.deployed_at)-300000 &&
    s.closed_at<=recorded+30000 && s.closed_at<=closed+30000 &&
    settlement?.source==='meteora_closed_api' && settlement.status==='authoritative' && settlement.cached_fallback_used===false &&
    [s.initial_usd,s.fee_usd,s.pnl_usd].every(Number.isFinite) && settlement.initial_value_usd===s.initial_usd &&
    settlement.settled_pnl_usd===s.pnl_usd && settlement.fees_earned_usd===s.fee_usd;
}

// Reporting only. Read the independently verified SOL settlements already
// maintained by the dashboard. Never estimate a SOL close from its USD return.
export function dailyLossObservation({wallet,now,rule,baseline,tracked,settlements}) {
  const day=walletDate(now), start=Date.parse(`${day}T00:00:00+07:00`);
  const id={type:'daily_loss_shadow',shadow_only:true,day,source:'meteora_closed_sol',
    calendar_captured_at:baseline?.captured_at ?? null};
  const unknown=reason=>({...id,status:'unavailable',reason,action:null});
  if (!wallet || baseline?.wallet!==wallet || !Number.isSafeInteger(baseline.lamports) || !(baseline.lamports>0) ||
      !(Date.parse(baseline.captured_at)<=start)) return unknown('baseline');
  const positions=new Map(tracked.map(t=>[t.position,t]));
  const seen=new Set();
  let net=0,count=0;
  for(const s of settlements) {
    const t=positions.get(s.position);
    if (t?.owner_wallet && t.owner_wallet!==wallet) continue;
    if (s.closed_at<start && !(Date.parse(t?.closed_at)>=start)) continue;
    if (t?.owner_wallet!==wallet || t.closed!==true || t.pool!==s.pool || t.deployed_at!==s.deployed_at || seen.has(s.position)) return unknown('identity');
    if (!verifiedClose(s,t) || s.closed_at>now) return unknown('close_evidence');
    if (![s.initial_sol,s.final_sol,s.fees_sol,s.pnl_sol].every(Number.isFinite) || s.initial_sol<=0 || s.final_sol<0 || s.fees_sol<0 ||
        Math.abs(s.final_sol+s.fees_sol-s.initial_sol-s.pnl_sol)>1e-9) return unknown('settlement');
    if (s.closed_at>=start) { net+=s.pnl_sol; count++; }
    seen.add(s.position);
  }
  for (const t of positions.values()) {
    if (t.owner_wallet!==wallet) continue;
    if (t.close_intent_active || (t.closed && !Number.isFinite(Date.parse(t.closed_at)))) return unknown('close_evidence');
    if (t.closed && Date.parse(t.closed_at)>=start && !seen.has(t.position)) return unknown('awaiting_settlement');
  }
  const balance=baseline.lamports/1e9;
  const loss=Math.max(0,-net*100/balance);
  const action=loss>=rule.pauseAtPct ? 'pause' : loss>=rule.reduceAtPct ? 'reduce' : 'normal';
  return {...id,status:'complete',count,baseline_sol:balance,net_sol:net,loss_pct:loss,action,
    simulated_multiplier:action==='pause' ? 0 : action==='reduce' ? rule.sizeMultiplier : 1};
}

const defaultDB=path.resolve(process.env.DASHBOARD_DB_PATH || fileURLToPath(new URL('./dashboard/server/data/read-model.sqlite',import.meta.url)))+'.returns.sqlite';
export function createDailyLossObserver({getWallet,getTracked,emit,notify,dbFile=defaultDB,calendarFile,getClose=readClose,
  alertFile=fileURLToPath(new URL('./logs/daily-loss-alert.json',import.meta.url)),clock=Date.now}) {
  let busy=false, previous;
  return async rule=>{
    if (busy || rule?.mode!=='shadow') return;
    busy=true;
    try {
      const now=clock(),wallet=getWallet(),day=walletDate(now),start=Date.parse(`${day}T00:00:00+07:00`);
      // Today's rolling row can be replaced. Always pin the last prior WIB day.
      const baseline=readWalletBaseline(wallet,now,calendarFile,start-1);
      const tracked=getTracked();
      const db=new DatabaseSync(dbFile,{readOnly:true});
      let settlements;
      try {
        // Catch closes recorded just after midnight without moving a previous
        // day's actual settlement into today's net.
        const fields='position,pool,deployed_at,recorded_at,closed_at,initial_sol,final_sol,fees_sol,pnl_sol,initial_usd,pnl_usd,fee_usd';
        settlements=db.prepare(`SELECT ${fields} FROM settlements WHERE closed_at>=? AND closed_at<=?`).all(start,now);
        const seen=new Set(settlements.map(s=>s.position));
        const get=db.prepare(`SELECT ${fields} FROM settlements WHERE position=?`);
        for (const t of tracked) {
          if (t.owner_wallet!==wallet || !t.closed || !(Date.parse(t.closed_at)>=start) || seen.has(t.position)) continue;
          const row=get.get(t.position);
          if (row) settlements.push(row);
        }
      } finally { db.close(); }
      const mine=new Set(tracked.filter(t=>t.owner_wallet===wallet).map(t=>t.position));
      await Promise.all(settlements.filter(s=>mine.has(s.position)).map(async s=>{ s.record=await getClose(s); }));
      const event=dailyLossObservation({wallet,now,rule,baseline,tracked,settlements});
      const key=JSON.stringify(event);
      if (key!==previous) { emit(event); previous=key; }
      if (!rule.alerts || !['reduce','pause'].includes(event.action)) return;
      const severity=event.action==='pause' ? 2 : 1;
      const last=fs.existsSync(alertFile) ? JSON.parse(fs.readFileSync(alertFile,'utf8')) : null;
      if (last?.wallet===wallet && last.day===day && last.severity>=severity) return;
      const sent=await notify(`📊 Shadow risiko harian · ${day} WIB\nSettlement LP: ${event.net_sol.toFixed(4)} SOL (−${event.loss_pct.toFixed(2)}% dari Wallet Calendar).\nSimulasi: ${severity===2 ? 'jeda entry' : `ukuran entry ${rule.sizeMultiplier*100}%`}. Hanya observasi, tanpa perubahan deploy.`);
      if (sent?.ok) atomicWriteJson(alertFile,{wallet,day,severity});
    } catch {
      if (previous!=='unavailable') emit({type:'daily_loss_shadow',shadow_only:true,status:'unavailable',reason:'observer_data'});
      previous='unavailable';
    } finally { busy=false; }
  };
}
