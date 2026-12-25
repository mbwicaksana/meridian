import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { atomicWriteJson } from './utils/atomic-write.js';
import { assertCompletePositionScan } from './portfolio-report.js';

export const walletDate = (now) => new Date(now + 7 * 3600000).toISOString().slice(0, 10);
export const WALLET_CALENDAR_FILE = new URL('./wallet-snapshots.json', import.meta.url);

function walletCaptures(data, wallet, now) {
  if (!wallet || !Number.isFinite(now) || data?.version !== 1 || !Array.isArray(data.days)) throw Error('Invalid Wallet Calendar');
  const captures = data.days.filter(d=>d.wallet===wallet && d.status==='captured')
    .sort((a,b)=>Date.parse(a.captured_at)-Date.parse(b.captured_at));
  let lastSlot = 0, lastTime = 0;
  for (const day of captures) {
    const at = Date.parse(day.captured_at);
    if (!Number.isSafeInteger(at) || at <= lastTime || at > now || new Date(at).toISOString() !== day.captured_at ||
        !Number.isSafeInteger(day.lamports) || day.lamports < 0) throw Error('Invalid wallet history');
    if (day.finalized_slot !== undefined) {
      if (!Number.isSafeInteger(day.finalized_slot) || day.finalized_slot <= lastSlot) throw Error('Invalid snapshot slot');
      lastSlot = day.finalized_slot;
    }
    lastTime = at;
  }
  return captures;
}

// The latest successful observation is the anchor, not the report date, a
// pending retry, an adjusted daily delta or another wallet's balance.
export function readWalletBaseline(wallet, now = Date.now(), file = WALLET_CALENDAR_FILE, asOf = now) {
  try {
    if (!Number.isFinite(asOf) || asOf>now) return null;
    const captures = walletCaptures(JSON.parse(fs.readFileSync(file,'utf8')),wallet,now);
    const latest = captures.findLast(row=>Date.parse(row.captured_at)<=asOf);
    if (!latest) return null;
    return Object.freeze({wallet,at:Date.parse(latest.captured_at),captured_at:latest.captured_at,lamports:latest.lamports,
      ...(latest.finalized_slot !== undefined && {finalized_slot:latest.finalized_slot})});
  } catch { return null; }
}

export function fixedSlotSettings(raw = {enabled:false}) {
  if (!raw || typeof raw.enabled !== 'boolean' || (raw.baseline !== undefined && raw.baseline !== 'wallet_calendar') ||
      Object.keys(raw).some(k=>!['enabled','baseline'].includes(k))) throw Error('Invalid fixedSlotAllocation');
  return {enabled:raw.enabled,baseline:'wallet_calendar'};
}

// Replace only the current WIB report. The previous day's closing balance is
// immutable, so all intraday transfers remain in the same adjustment window.
function recordCapture(file, result, time, now) {
  const {wallet,lamports,slot,captured_at} = result;
  const at = Date.parse(captured_at);
  if (typeof wallet !== 'string' || !wallet.trim() || !Number.isSafeInteger(lamports) || lamports < 0 ||
      !Number.isSafeInteger(slot) || slot <= 0 || !(at >= time && at <= now) ||
      new Date(at).toISOString() !== captured_at) throw Error('Invalid wallet observation');
  const date = walletDate(at);
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {version:1,days:[]};
  const captures = walletCaptures(data,wallet,now);
  const latest = captures.at(-1);
  if (latest && (Date.parse(latest.captured_at) >= at || latest.finalized_slot >= slot)) return {status:'stale'};
  const today = captures.filter(d=>d.report_date===date);
  if (today.length > 1 || (today.length && today[0]!==latest)) throw Error('Conflicting Wallet Calendar reports');
  const previous = today.length ? captures.at(-2) : latest;
  const initial = captures[0];
  const delta = previous ? lamports-previous.lamports : null;
  const record = {date,report_date:date,wallet,status:'captured',lamports,captured_at,finalized_slot:slot,
    last_attempt_at:new Date(time).toISOString(),next_attempt_at:null,
    previous_date:previous?.date ?? null,previous_captured_at:previous?.captured_at ?? null,
    delta_lamports:delta,delta_pct:previous?.lamports>0 ? delta/previous.lamports*100 : null,
    cumulative_lamports:previous ? lamports-initial.lamports : 0};
  // An unfinished report from the old evening scheduler has no verified
  // balance. Do not backdate a new observation or leave a stale retry running.
  data.days = data.days.filter(d=>d!==today[0] && !(d.report_date===date && d.status!=='captured' && (!d.wallet || d.wallet===wallet)));
  for (const d of data.days) {
    if (d.report_date < date && d.status!=='captured' && d.next_attempt_at && (!d.wallet || d.wallet===wallet)) {
      d.status='unavailable'; d.next_attempt_at=null;
    }
  }
  data.days.push(record);
  delete data.interval_minutes;
  data.capture_mode = 'once_when_flat';
  atomicWriteJson(file,data);
  return {status:'captured',report_date:date,captured_at,lamports,finalized_slot:slot};
}

// Existing position observations drive this latch. A saved capture also covers
// restarts and midnight unless the registry records a later close (including a
// whole open/close cycle between polls). Only failed captures schedule a retry.
export function createWalletSnapshots({ file = WALLET_CALENDAR_FILE, observe, getWallet, tracked,
  now = Date.now, emit = () => {}, retryMs = 30_000 }) {
  if (file instanceof URL) file = fileURLToPath(file);
  const cycles = new Map();
  function tick(scan, registry) {
    const time = now();
    let wallet, positions;
    try {
      wallet = getWallet();
      if (!wallet) return {status:'unavailable'};
      if (scan !== undefined) {
        assertCompletePositionScan(scan,wallet,time);
        const observed = Date.parse(scan.source_observed_at ?? scan.observed_at);
        if (scan.source !== 'rpc' || !scan.scan_id || scan.protection_only || scan.reconciliation_pending ||
            observed > time || time - observed > 30_000) return {status:'unavailable'};
      }
      positions = registry ?? tracked(wallet);
    } catch { return {status:'unavailable'}; }
    let cycle = cycles.get(wallet);
    if (!cycle) {
      const anchor = readWalletBaseline(wallet,time,file);
      cycle = { captured:anchor?.at ?? 0, armed:!anchor, revision:0 };
      cycles.set(wallet,cycle);
    }
    if (scan?.positions.length || positions.some(p=>!p.closed)) {
      if (scan?.positions.length && Date.parse(scan.source_observed_at ?? scan.observed_at) <= cycle.captured) return;
      cycle.armed = true;
      cycle.revision++;
      clearTimeout(cycle.retry);
      cycle.retry = null;
      return {status:'open_positions'};
    }
    if (cycle.flight) return cycle.flight;
    if (!cycle.armed && !positions.some(p=>p.closed_at && Date.parse(p.closed_at) > cycle.captured)) return;
    if (cycle.retry) return {status:'retry_pending'};
    const revision = cycle.revision;
    cycle.flight = Promise.resolve().then(observe).then(result=>{
      if (result.status !== 'ready') return {status:result.status};
      if (result.wallet !== wallet || getWallet() !== wallet || revision !== cycle.revision) return {status:'unavailable'};
      return recordCapture(file,result,time,now());
    }).catch(()=>({status:'unavailable'})).then(event=>{
      cycle.armed = event.status !== 'captured';
      if (!cycle.armed) cycle.captured = Date.parse(event.captured_at);
      else if (!['open_positions','disabled'].includes(event.status) && revision === cycle.revision) {
        cycle.retry = setTimeout(()=>{
          cycle.retry = null;
          try { if (getWallet() === wallet) void tick(); }
          catch { /* Resume from the next position scan if the wallet is unavailable. */ }
        },retryMs).unref();
      }
      emit(event);
      return event;
    }).finally(()=>{ cycle.flight=null; });
    return cycle.flight;
  }
  return tick;
}
