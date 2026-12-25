import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { install } from './test-v280-state-harness.js';
import { createWalletWriter, exitPriority } from '../wallet-write.js';
import { buildScreeningCron } from '../screening-schedule.js';

// Run the actual poll, dispatch and lock lifecycle with virtual timers. No bot,
// wallet, filesystem state or network is started in this test.
function fixture() {
  const intervals = new Set(), tasks = new Set(), writes = [], ticks = [], errors = [];
  const walletWriter = createWalletWriter();
  const tracked = Object.fromEntries(['a','b','c'].map(position => [position, {
    position, pool:'pool-'+position, owner_wallet:'wallet', closed:false, lifecycle_generation:1,
    deployed_at:new Date(Date.now()-100000).toISOString(), close_intent_active:false,
  }]));
  const noop = () => {};
  const scan = () => ({wallet:'wallet',positions:Object.values(tracked).filter(p=>!p.closed).map(p=>({
    pool:p.pool,position:p.position,pair:p.position,scan_complete:true,source_observation_id:'id-'+ticks.length,
    source_observed_at:new Date().toISOString(),pnl_pct:p.pnl_pct??1,action:p.action,
  }))});
  const context = vm.createContext({
    Date,performance,buildScreeningCron,exitPriority,walletWriter,flipEvidence:new Map(),_confirmedStops:new Map(),
    _cronGeneration:0,_cronTasks:[],_managementBusy:true,_screeningBusy:true,_pnlPollBusy:false,shutdownStarted:false,
    _pnlSnapshotSequence:0,_smartWalletRefreshRetryTimer:null,_closeInFlightPositions:new Set(),_closeReconciliationPending:new Map(),
    cron:{schedule(expression,callback,options){const task={expression,callback,options,stop:()=>tasks.delete(task)};tasks.add(task);return task;}},
    setInterval(callback,ms){const timer={callback,ms,unref:()=>timer};intervals.add(timer);return timer;},
    clearInterval:timer=>intervals.delete(timer),clearTimeout, migrateLegacyPeaks:noop,pruneClosedPositionsRetainingPending:noop,
    config:{schedule:{managementIntervalMin:10,screeningIntervalMin:5,screeningOffsetMin:0},pnl:{pollIntervalSec:3},management:{stopLossPct:-15}},
    getWalletAddress:()=> 'wallet',getTrackedPositions:()=>Object.values(tracked),getTrackedPosition:id=>tracked[id],
    getMyPositions:async()=>scan(),selectPositionProtectionScan:result=>result,writeLivePositions:noop,walletSnapshotTick:noop,
    log:(type,msg)=>{if(type==='cron_error')errors.push(msg);},logSnapshot:s=>ticks.push(s.position),
    isClaimCooldownActive:()=>false,reloadManagementConfig:noop,repairPositionFromExposure:noop,recordPositionSnapshot:noop,
    recordFlipTick:noop,flipRpc:noop,flipHistoryRoot:'',reconcileFlips:async()=>{},getDeterministicCloseRule:()=>null,
    registerExitSignal:()=>({fire:false}),buildPnlTickSnapshot:p=>p,displayManagementPair:p=>p.pair,
    evaluatePnlPollPosition:p=>{
      if(p.action==='TRAILING_TP')tracked[p.position].close_intent_active=true;
      return {priorityExit:p.action?{action:'CLOSE',exit_action:p.action,reason:p.action}:null};
    },
    clearCloseIntent:id=>{tracked[id].close_intent_active=false;},sendMessage:async()=>{},
    executeTool:(name,args)=>walletWriter.run(name,args.position_address,()=>new Promise(resolve=>writes.push({args,resolve}))),
  });
  install(context,'tools/dlmm.js',['trackedPositionIdentity','isCurrentProtectionObservation']);
  install(context,'index.js',['stopCronJobs','startCronJobs','bindExitObservation','releaseUnusedExit','prioritizeConfirmedStop',
    'executeManagementActions','buildTriggerSnapshot','formatCloseExecutionResult']);
  context.startCronJobs();
  return {context,tracked,intervals,tasks,writes,ticks,errors,scan,poll:()=>context._cronTasks._pnlPollInterval.callback()};
}

test('stop loss wins the scan; a stalled settlement or swap never pauses other positions or queues a stale close',async()=>{
  const h=fixture();
  Object.assign(h.tracked.a,{action:'TRAILING_TP'});
  Object.assign(h.tracked.b,{action:'STOP_LOSS',pnl_pct:-16});
  await h.poll();
  assert.deepEqual(h.errors,[]);assert.deepEqual(h.ticks,['a','b','c']);
  assert.equal(h.writes[0].args.position_address,'b');assert.equal(h.tracked.a.close_intent_active,false);
  assert.equal((await h.context.walletWriter.run('deploy_position',null,()=>assert.fail())).blocked,true);
  Object.assign(h.tracked.c,{action:'STOP_LOSS',pnl_pct:-17});
  await h.poll();await h.poll();
  assert.deepEqual(h.ticks,['a','b','c','a','c','a','c']);assert.equal(h.writes.length,1);
  Object.assign(h.tracked.c,{action:null,pnl_pct:-2});
  h.tracked.a.action=null;h.tracked.b.closed=true;h.writes[0].resolve({success:true});
  await new Promise(resolve=>setImmediate(resolve));await h.poll();
  assert.equal(h.writes.length,1);assert.equal(h.context._confirmedStops.size,0);assert.deepEqual(h.errors,[]);
});

test('a confirmed withdrawal releases the writer for a second stop, serializes swaps and blocks entry until both settle',async()=>{
  const writer=createWalletWriter();
  let endA,endB,swapped=false;
  const a=writer.run('close_position','a',async()=>{
    writer.beginSettlement('a');await new Promise(r=>{endA=r;});await writer.resumeClose('a');swapped=true;
  });
  assert.equal(writer.canClose,true);assert.equal(writer.closing('a'),true);
  assert.equal((await writer.run('close_position','a',()=>assert.fail())).blocked,true);
  assert.equal((await writer.run('deploy_position',null,()=>assert.fail())).blocked,true);
  const b=writer.run('close_position','b',async()=>{await new Promise(r=>{endB=r;});writer.beginSettlement('b');});
  endA();await new Promise(r=>setImmediate(r));assert.equal(swapped,false);
  endB();await Promise.all([a,b]);assert.equal(swapped,true);assert.equal(writer.busy,false);
});

test('pending reconciliation never resubmits; a replaced lifecycle retains its own close intent',async()=>{
  const h=fixture();h.tracked.a.action='TRAILING_TP';await h.poll();
  h.tracked.a.lifecycle_generation++;
  h.writes[0].resolve({success:false,retry_blocked:true,reconciliation_pending:true,close_attempt_id:'one'});
  await new Promise(resolve=>setImmediate(resolve));await h.poll();
  assert.equal(h.writes.length,1);assert.equal(h.tracked.a.close_intent_active,true);assert.deepEqual(h.errors,[]);
});

test('the protection poll also delivers the last close to the calendar without waiting for screening',async()=>{
  const h=fixture();const counts=[];
  h.context.walletSnapshotTick=(result,registry)=>{
    assert.equal(registry.length,3);
    counts.push(result.positions.length);
  };
  await h.poll();
  h.tracked.a.closed=true;h.tracked.b.closed=true;await h.poll();
  h.tracked.c.closed=true;await h.poll();
  assert.deepEqual(counts,[3,1,0]);assert.deepEqual(h.errors,[]);
});

test('restart cancels stale reads, removes old audit and poll timers, and coalesces overlapping polls',async()=>{
  const h=fixture();let resume,reads=0;
  h.context.getMyPositions=()=>{reads++;return new Promise(resolve=>{resume=resolve;});};
  const pending=h.poll();await h.poll();assert.equal(reads,1);
  const old=[...h.intervals];h.context.startCronJobs();
  assert.equal(h.intervals.size,3);assert.ok(old.every(t=>!h.intervals.has(t)));
  resume(h.scan());await pending;assert.deepEqual(h.ticks,[]);
  h.context.getMyPositions=async()=>{throw Error('offline');};await h.poll();
  assert.match(h.errors[0],/offline/);assert.equal(h.context._pnlPollBusy,false);
  h.context.stopCronJobs();assert.equal(h.intervals.size,0);assert.equal(h.tasks.size,0);
});

test('cron recovers recent drift once and never replays a stale backlog',async()=>{
  const h=fixture();let calls=0;
  h.context.runScreeningCycle=async()=>{calls++;};
  const task=[...h.tasks].find(t=>t.expression===buildScreeningCron(5,0));
  assert.ok(task.options.recoverMissedExecutions);
  const due=new Date(Math.floor(Date.now()/60000)*60000);
  await task.callback(new Date(Date.now()-121000));await task.callback(due);await task.callback(new Date(+due+600));
  assert.equal(calls,1);
});
