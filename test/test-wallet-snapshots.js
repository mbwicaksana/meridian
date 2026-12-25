import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWalletSnapshots, readWalletBaseline, walletDate } from '../wallet-snapshots.js';
import { observeFlatWallet } from '../wallet-observation.js';
import { createWalletWriter } from '../wallet-write.js';
import { resolveDeploySizing, calendarSizingCurrent } from '../deploy-sizing.js';
import vm from 'node:vm';
import { install } from './test-v280-state-harness.js';

const minute=60_000;
const start=Date.parse('2026-12-23T09:30:00+07:00');
const iso=t=>new Date(t).toISOString();
const yesterday={wallet:'A',status:'captured',date:'2026-12-22',report_date:'2026-12-22',
  captured_at:'2026-12-22T14:00:00.000Z',lamports:18e9,previous_date:null,delta_lamports:null};
function fixture(t, days=[yesterday]) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wallet-calendar-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'wallet-snapshots.json');
  fs.writeFileSync(file,JSON.stringify({version:1,days}));
  const h={file,time:start,wallet:'A',slot:100,lamports:24e9,scans:0,balances:0,revision:1,writer:createWalletWriter()};
  h.now=()=>h.time;
  h.scan=()=>({wallet:h.wallet,scan_id:`scan-${++h.scans}`,source:'rpc',source_observed_at:iso(h.time),
    complete:true,partial:false,scan_complete:true,positions:[],total_positions:0});
  h.deps={getWallet:()=>h.wallet,now:h.now,scan:()=>h.scan(),busy:()=>h.writer.busy,
    writeRevision:()=>h.writer.revision,tracked:()=>[],pendingClose:()=>false,
    reservations:wallet=>({wallet,migration_status:'complete',attempts:[],reserved_position_slots:0,reserved_lamports:0,revision:h.revision}),
    readBalance:async()=>{h.balances++;return {context:{slot:++h.slot},value:h.lamports}}};
  h.registry=[];
  h.restart=()=>createWalletSnapshots({file,getWallet:()=>h.wallet,tracked:()=>h.registry,
    observe:()=>observeFlatWallet(h.deps),now:h.now});
  h.open=()=>h.tick({...h.scan(),positions:[{position:'P'}],total_positions:1});
  h.close=()=>{h.registry=[{closed:true,closed_at:iso(h.time-1)}];};
  h.tick=h.restart();
  h.read=()=>JSON.parse(fs.readFileSync(file));
  h.baseline=()=>readWalletBaseline(h.wallet,h.time,file);
  h.size=()=>resolveDeploySizing({wallet:h.wallet,sol:30},h.scan(),{fixedSlotAllocation:{enabled:true},
    activePositionTierSizingEnabled:false,maxPositions:3,maxDeployAmount:10,deployAmountSol:.3,gasReserve:.15},iso(h.time),h.baseline);
  return h;
}

test('one capture per open-to-flat transition, even for two cycles in one minute; no idle RPC or midnight reset',async t=>{
  const h=fixture(t);
  const old=h.size();assert.equal(old.amount_sol,6);
  h.close();
  const a=h.tick(),b=h.tick();assert.equal(a,b);
  assert.equal((await a).status,'captured');assert.equal(h.balances,1);
  assert.equal(calendarSizingCurrent(old,h.wallet,h.time,h.baseline),false);
  const fresh=h.size();assert.equal(fresh.amount_sol,8);assert.equal(fresh.calendar_finalized_slot,101);
  assert.equal(calendarSizingCurrent(fresh,h.wallet,h.time,h.baseline),true);
  const scans=h.scans;
  h.time+=5*minute;h.lamports=21600000001;await h.tick();
  h.tick=h.restart();await h.tick();assert.equal(h.balances,1);assert.equal(h.scans,scans);
  await h.open();h.time+=1000;await h.tick(h.scan());
  assert.equal(h.size().amount_sol,7.2);assert.equal(h.balances,2);
  assert.equal(calendarSizingCurrent(fresh,h.wallet,h.time,h.baseline),false);
  const data=h.read();assert.equal(data.days.length,2);assert.equal(data.capture_mode,'once_when_flat');
  assert.deepEqual(data.days[0],yesterday);
  assert.equal(data.days[1].previous_captured_at,yesterday.captured_at);
  assert.equal(data.days[1].delta_lamports,3600000001);assert.equal(data.days[1].cumulative_lamports,3600000001);
  assert.equal(fs.statSync(h.file).mode&0o777,0o600);
  h.time+=1000;await h.open();h.time+=1000;h.lamports=0;await h.tick();assert.equal(h.baseline().lamports,0);
  assert.equal(h.size().block_code,'canonical_amount_below_minimum');
  h.time+=24*60*minute;h.lamports=1e9;await h.tick();assert.equal(h.read().days.length,2);assert.equal(h.balances,3);
});

test('open positions freeze the verified anchor through restart, blackout and midnight; missed days are not invented',async t=>{
  const h=fixture(t);h.time=Date.parse('2026-12-23T21:00:00+07:00');h.close();await h.tick();
  const anchor=h.baseline(),saved=fs.readFileSync(h.file,'utf8');
  h.deps.scan=()=>({...h.scan(),positions:[{position:'P'}],total_positions:1});
  h.time+=5*minute;h.tick=h.restart();assert.equal((await h.tick(h.deps.scan())).status,'open_positions');
  h.time=Date.parse('2026-12-24T00:00:00+07:00');await h.tick();
  assert.equal(h.balances,1);assert.deepEqual(h.baseline(),anchor);assert.equal(fs.readFileSync(h.file,'utf8'),saved);
  h.time+=24*60*minute;h.deps.scan=h.scan;h.lamports=23e9;await h.tick();
  assert.equal(h.read().days.length,3);assert.equal(h.read().days.at(-1).report_date,'2026-12-25');
  assert.equal(h.read().days.at(-1).delta_lamports,-1e9);
  const midnight=h.time;h.time+=5*minute;h.lamports=25e9;h.close();await h.tick();
  assert.equal(readWalletBaseline('A',h.time,h.file,midnight-1).lamports,24e9);
  assert.equal(h.read().days.at(-1).delta_lamports,1e9);
});

test('a fresh first-day baseline stays isolated by wallet and uses actual balance time at midnight',async t=>{
  const h=fixture(t,[]);h.time=Date.parse('2026-12-23T23:59:59+07:00');
  const balance=h.deps.readBalance;h.deps.readBalance=()=>{h.time+=2000;return balance()};
  await h.tick();assert.equal(h.read().days[0].report_date,'2026-12-24');
  h.time+=5*minute;h.wallet='B';h.lamports=9e9;await h.tick();
  h.time+=5*minute;h.wallet='A';h.lamports=26e9;await h.tick();
  assert.equal(h.read().days.length,2);assert.equal(h.baseline().lamports,24e9);
  assert.equal(readWalletBaseline('B',h.time,h.file).lamports,9e9);
  for(const d of h.read().days){assert.equal(d.delta_lamports,null);assert.equal(d.cumulative_lamports,0);}
});

test('a delayed legacy capture remains linked to its own report, and repeated samples never drift the reference',async t=>{
  const delayed={...yesterday,date:'2026-12-23',captured_at:'2026-12-22T18:30:00.000Z'};
  const h=fixture(t,[delayed,{status:'checking',report_date:'2026-12-23',date:'2026-12-23'}]);
  h.close();await h.tick();h.time+=5*minute;h.lamports=27e9;h.close();await h.tick();
  const rows=h.read().days;assert.equal(rows.length,2);assert.deepEqual(rows[0],delayed);
  assert.equal(rows[1].previous_captured_at,delayed.captured_at);assert.equal(rows[1].delta_pct,50);
  assert.equal(rows[1].report_date,walletDate(h.time));
});

test('unreliable evidence never overwrites a good capture, including a position opening during the read',async t=>{
  const h=fixture(t);h.close();await h.tick();const saved=fs.readFileSync(h.file,'utf8');const base={...h.deps};
  for(const patch of [
    {scan:()=>({...h.scan(),protection_only:true})}, {scan:()=>({...h.scan(),source:'portfolio'})},
    {scan:()=>({...h.scan(),complete:false})},{scan:()=>({...h.scan(),partial:true})},
    {scan:()=>({...h.scan(),wallet:'B'})},{scan:()=>({...h.scan(),source_observed_at:iso(h.time-1)})},
    {scan:()=>({...h.scan(),scan_id:'same'})},{tracked:()=>[{}]}, {pendingClose:()=>true},
    {reservations:w=>({...base.reservations(w),attempts:[{status:'submitted'}]})},
    {reservations:w=>({...base.reservations(w),migration_status:'uninitialized'})},
    {readBalance:()=>{h.revision++;return base.readBalance()}},
    {readBalance:async()=>{await h.writer.run('swap_token',null,async()=>{});return base.readBalance()}},
    {scan:(()=>{let before=true;return ()=>{if(before){before=false;return h.scan()}
      return {...h.scan(),positions:[{}],total_positions:1};};})()},
    {readBalance:()=>{throw Error('RPC unavailable')}}, {readBalance:()=>({value:77,context:{slot:100}})},
    {readBalance:()=>({value:77,context:{}})}, {readBalance:()=>{h.time+=31000;return base.readBalance()}},
    ...[NaN,-1,'500',0.1,Number.MAX_SAFE_INTEGER+1].map(value=>({readBalance:()=>({value,context:{slot:9999}})})),
  ]) {
    h.time+=5*minute;h.deps={...base,...patch};await h.open();const result=await h.tick();
    assert.notEqual(result.status,'captured',String(Object.values(patch)[0]));assert.equal(fs.readFileSync(h.file,'utf8'),saved);
  }
  h.time+=5*minute;h.deps=base;await h.open();assert.equal((await h.tick()).status,'captured');
  fs.writeFileSync(h.file,'{');h.time+=5*minute;await h.open();
  assert.equal((await h.tick()).status,'unavailable');assert.equal(fs.readFileSync(h.file,'utf8'),'{');
});

test('only a real new cycle re-arms: partial, stale, foreign and duplicate signals cannot do so',async t=>{
  const h=fixture(t,[]);await h.tick();const at=h.time;h.time+=minute;
  const open={...h.scan(),positions:[{position:'P'}],total_positions:1};
  for(const patch of [{wallet:'B'},{source:'portfolio'},{partial:true},{protection_only:true},{source_observed_at:iso(at)}]){
    await h.tick({...open,...patch});await h.tick(h.scan());
  }
  assert.equal(h.balances,1);
  h.registry=[{closed:false},{closed:true,closed_at:iso(h.time-1)}];
  await h.tick();await h.tick(h.scan());assert.equal(h.balances,1);
  h.close();h.tick=h.restart();await h.tick();assert.equal(h.balances,2);
  await h.tick(open);await h.tick();assert.equal(h.balances,2);
});

test('pending settlement retries once then sleeps; a new open position cancels retries', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=fixture(t,[]);h.deps.pendingClose=()=>true;
  assert.equal((await h.tick()).status,'unavailable');
  h.deps.pendingClose=()=>false;assert.equal((await h.tick()).status,'retry_pending');
  t.mock.timers.tick(30000);await h.tick();assert.equal(h.balances,1);
  t.mock.timers.tick(3600000);await new Promise(resolve=>setImmediate(resolve));assert.equal(h.balances,1);
  h.time+=minute;await h.open();h.deps.pendingClose=()=>true;await h.tick();
  await h.open();const scans=h.scans;t.mock.timers.tick(60000);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.scans,scans);
});

test('a concurrent open cancels a delayed capture even if the final scan is empty again',async t=>{
  const h=fixture(t,[]);const balance=h.deps.readBalance;let resume;
  h.deps.readBalance=()=>new Promise(resolve=>{resume=()=>resolve(balance())});
  const first=h.tick();await new Promise(resolve=>setImmediate(resolve));
  h.time+=1000;await h.open();resume();assert.equal((await first).status,'unavailable');
  assert.equal(h.baseline(),null);
  h.deps.readBalance=balance;h.time+=1000;assert.equal((await h.tick(h.scan())).status,'captured');
  assert.equal(h.read().days.length,1);
});

test('wait for post-swap finality and require its slot on the one native balance read',async()=>{
  const slots=[110,88,105,111];const calls=[];
  const rpc={getSlot:async level=>{calls.push(level);return slots.shift()},
    getBalanceAndContext:async(_,options)=>{calls.push('balance');assert.equal(options.minContextSlot,110);
      assert.equal(options.commitment,'finalized');return {value:123,context:{slot:111}}}};
  const context=vm.createContext({getPrimaryRpcConnection:()=>rpc,withDeployRpcTimeout:fn=>fn(),
    shutdownStarted:false,walletWriter:{busy:false,emergency:false},PublicKey:class {},setTimeout:fn=>fn()});
  install(context,'index.js',['settledBalance']);
  assert.equal((await context.settledBalance('A')).value,123);
  assert.deepEqual(calls,['confirmed','finalized','finalized','finalized','balance']);
  slots.push(110,100,102,103,105,106);assert.equal(await context.settledBalance('A'),null);
  assert.equal(calls.filter(v=>v==='balance').length,1);
});
