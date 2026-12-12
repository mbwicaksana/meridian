import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../utils/atomic-write.js';

export function openJournal(file='flip-live.sqlite') {
  const db=new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS attempts(id TEXT,seq INTEGER,bin INTEGER,sig TEXT PRIMARY KEY,expiry INTEGER,state TEXT,amount TEXT,dust TEXT,created INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS once_per_flip ON attempts(id,seq) WHERE state IN ('pending','done');
    CREATE TABLE IF NOT EXISTS flip_positions(id TEXT PRIMARY KEY,policy TEXT,dirty INTEGER DEFAULT 1);
    CREATE TABLE IF NOT EXISTS flip_errors(id TEXT,at INTEGER,stage TEXT,reason TEXT,bin INTEGER);
    INSERT OR IGNORE INTO flip_positions(id) SELECT DISTINCT id FROM attempts;`);
  const cols=db.prepare('PRAGMA table_info(attempts)').all();
  for(const name of ['evidence','post_tick','receipt','resolved','send_error']){
    if(!cols.some(c=>c.name===name))db.exec(`ALTER TABLE attempts ADD COLUMN ${name} TEXT`);
  }
  for(const action of ['INSERT','UPDATE'])db.exec(`CREATE TRIGGER IF NOT EXISTS audit_${action} AFTER ${action} ON attempts BEGIN
    INSERT INTO flip_positions(id) VALUES(NEW.id) ON CONFLICT(id) DO UPDATE SET dirty=1; END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS audit_errors AFTER INSERT ON flip_errors BEGIN UPDATE flip_positions SET dirty=1 WHERE id=NEW.id; END`);
  return db;
}

export function snapshot(t){
  const {source_observed_at,active_bin,pnl_pct,token_amount,sol_amount,position_value_usd,unclaimed_fees_usd}=t;
  return {source_observed_at,active_bin,pnl_pct,token_amount,sol_amount,position_value_usd,unclaimed_fees_usd};
}

export function observe(db,p,t,c){
  const id=p.position+':'+p.deployed_at;
  const market=p.filter_snapshot?.observed?.market_cap,age=p.token_age_hours_at_deploy;
  const eligible=Number.isFinite(market)&&Number.isFinite(age)?market>c.minMarketCapUsd&&age>=c.minTokenAgeHours:null;
  db.prepare(`INSERT INTO flip_positions(id,policy) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET policy=excluded.policy,dirty=1 WHERE policy IS NULL`)
    .run(id,JSON.stringify({market_cap_usd:market,age_hours:age,article_eligible:eligible,config:c}));
  const at=Date.parse(t.source_observed_at);
  if(!t.pnl_pct_suspicious&&Number.isFinite(t.pnl_pct)&&Number.isFinite(at)&&at<=Date.now()){
    db.prepare(`UPDATE attempts SET post_tick=? WHERE id=? AND state='done' AND post_tick IS NULL AND resolved<?
      AND seq=(SELECT max(seq) FROM attempts WHERE id=?)`).run(JSON.stringify(snapshot(t)),id,new Date(at).toISOString(),id);
  }
}

export function publish(db,root){
  for(const {id,policy} of db.prepare('SELECT * FROM flip_positions WHERE dirty=1').all()){
    const position=id.split(':')[0],deployed_at=id.slice(position.length+1);
    if(!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(position)||!Number.isFinite(Date.parse(deployed_at)))continue;
    const events=db.prepare('SELECT * FROM attempts WHERE id=? ORDER BY created,rowid').all(id).map(r=>({
      sequence:r.seq,status:r.state,signature:r.sig,created:r.created,active_bin:r.bin,planned_x_raw:r.amount,estimated_dust_raw:r.dust,
      ...JSON.parse(r.evidence),after:JSON.parse(r.post_tick),resolved_at:r.resolved,receipt:JSON.parse(r.receipt),send_error:r.send_error
    }));
    const count=state=>events.filter(e=>e.status===state).length;
    const complete=events.every(e=>e.status==='expired'||Number.isSafeInteger(e.receipt?.fee_lamports));
    const report={position,deployed_at,...JSON.parse(policy),successful_flips:count('done'),failed_attempts:count('failed'),pending_attempts:count('pending'),expired_attempts:count('expired'),
      network_fees_sol:complete?events.reduce((s,e)=>s+(e.receipt?.fee_lamports??0),0)/1e9:null,events,
      errors:db.prepare('SELECT at,stage,reason,bin FROM flip_errors WHERE id=? ORDER BY at').all(id)};
    const dir=path.join(root,'flips');
    mkdirSync(dir,{recursive:true,mode:0o700});
    atomicWriteJson(path.join(dir,`${position}-${Date.parse(deployed_at)}.json`),report);
    db.prepare('UPDATE flip_positions SET dirty=0 WHERE id=?').run(id);
  }
}

export async function collectReceipt(db,rpc,row){
  const tx=await rpc.getTransaction(row.sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
  if(!Number.isSafeInteger(tx?.meta?.fee)||tx.meta.err===undefined||((tx.meta.err===null)!==(row.state==='done')))return;
  const receipt={slot:tx.slot,block_time:tx.blockTime,fee_lamports:tx.meta.fee,error:tx.meta.err};
  db.prepare('UPDATE attempts SET receipt=? WHERE sig=? AND receipt IS NULL').run(JSON.stringify(receipt),row.sig);
}
