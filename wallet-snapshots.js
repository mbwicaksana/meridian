import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { atomicWriteJson } from './utils/atomic-write.js';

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

export function calendarIntervalMinutes(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 60 && 60 % value === 0 ? value : 5;
}

// Replace only the current WIB report. The previous day's closing balance is
// immutable, so all intraday transfers remain in the same adjustment window.
function recordCapture(file, result, time, now, minutes) {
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
  data.interval_minutes = minutes;
  atomicWriteJson(file,data);
  return {status:'captured',report_date:date,captured_at,lamports,finalized_slot:slot};
}

export function createWalletSnapshots({ file = WALLET_CALENDAR_FILE, observe, now = Date.now,
  intervalMinutes = 5, emit = () => {} }) {
  if (file instanceof URL) file = fileURLToPath(file);
  const minutes = calendarIntervalMinutes(intervalMinutes);
  let flight, lastBucket;
  return function tick() {
    if (flight) return flight;
    const time = now(), bucket = Math.floor(time/(minutes*60_000));
    if (bucket <= lastBucket) return;
    lastBucket = bucket;
    flight = Promise.resolve().then(observe).then(result=>{
      if (result.status!=='ready') return {status:result.status};
      return recordCapture(file,result,time,now(),minutes);
    }).catch(()=>({status:'unavailable'})).then(event=>{
      emit(event);
      return event;
    }).finally(()=>{ flight=null; });
    return flight;
  };
}
