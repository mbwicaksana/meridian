import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openReturns, returnsPath, summarizePath, syncPaths, tickPoint, verifyReturn } from '../src/returns.js';
import { readTradePath } from '../src/trade-path.js';
import { TradeReadModel } from '../src/read-model.js';

const trade = {
  position:'A'.repeat(32),pool:'B'.repeat(32),base_mint:'C'.repeat(32),deployed_at:'2026-12-18T16:00:00Z',recorded_at:'2026-12-18T17:00:00Z',
  settlement_status:'authoritative',settlement_source:'meteora_closed_api',initial_value_usd:100,fees_earned_usd:1,settled_pnl_usd:-3,
  settled_pnl_pct:-3,amount_sol:2,bin_range:{min:-50,max:0},json_file:'x.json',outcome_code:'LOW_YIELD',
};
const closed = {
  positionAddress:trade.position, isClosed:true, createdAt:Date.parse(trade.deployed_at)/1000,closedAt:Date.parse(trade.recorded_at)/1000-5,
  allTimeDeposits:{total:{usd:'100',sol:'2'}},allTimeWithdrawals:{total:{usd:'96',sol:'1.99'}},allTimeFees:{total:{usd:'1',sol:'0.011'}},
  pnlUsd:-3,pnlSol:0.001,pnlSolPctChange:0.05,
};

test('SOL profit is independent of a USD loss; validate amounts, identity and lifecycle',()=>{
  const result=verifyReturn(trade,closed,'wallet')!;
  assert.ok(Math.abs(result.pnl-.001)<1e-12 && Math.abs(result.pct-.05)<1e-12);
  for(const change of [{pnlSol:0},{pnlSolPctChange:1},{allTimeFees:{}},{positionAddress:'other'},
    {isClosed:false},{owner:'other'},{createdAt:closed.createdAt-1000},{closedAt:closed.createdAt-1},{pnlUsd:-2}]) {
    assert.equal(verifyReturn(trade,{...closed,...change},'wallet'),null);
  }
  const revised={...closed,lowerBinId:-50,upperBinId:0,pnlUsd:-2,allTimeDeposits:{...closed.allTimeDeposits,tokenY:{amount:'2'}}};
  assert.deepEqual(verifyReturn(trade,revised,'wallet'),result);
  assert.equal(verifyReturn(trade,{...revised,upperBinId:1},'wallet'),null);
  assert.equal(verifyReturn(trade,{...closed,allTimeWithdrawals:{total:{sol:1.9890000000000003}},pnlSol:0,pnlSolPctChange:0},'wallet')?.pnl,0);
});

test('extrema use independent tick paths and reject suspicious, out-of-window or ambiguous values',()=>{
  const basis={...trade,initial_sol:2,initial_usd:100,closed_at:closed.closedAt*1000};
  const r={type:'pnl_tick',pool:trade.pool,position:trade.position,timestamp:trade.deployed_at,pnl_currency:'SOL',pnl_pct_suspicious:false,
    pnl_pct_derived:.004,pnl_sol:.0001,pnl_usd:-2,sol_price_usd:49};
  const tick=tickPoint(basis,r)!;
  assert.equal(tick.sol,.00008);
  for(const change of [{pnl_pct_suspicious:true},{pnl_fallback:'proxy'},{timestamp:trade.recorded_at},{pnl_currency:undefined},{price_missing:true}]) {
    assert.equal(tickPoint(basis,{...r,...change}),null);
  }
  const legacy=tickPoint(basis,{...r,pnl_currency:undefined,position_value_usd:97,unclaimed_fees_usd:1,collected_fees_usd:0})!;
  assert.equal(legacy.sol,0);
  const p=summarizePath([tick,{at:tick.at+1000,usd:1,sol:-.2}],basis);
  assert.equal(p.SOL?.peak.pct,.004);
  assert.equal(p.USD?.lowest.pct,-2);
  assert.equal(p.SOL?.lowest.pct,-10);
  assert.equal(p.USD?.peak.pct,1);
});

test('rebuild both paths without a vetoed stale-price spike, preserving settlement and genuine losses',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'meridian-peak-'));
  const db=openReturns(path.join(root,'cache.sqlite'));
  try {
    const {position,pool,deployed_at,recorded_at}=trade;
    const insert=db.prepare('INSERT INTO settlements VALUES(?,?,?,?,100,-3,1,2,1.99,0.011,0.001,0.05,?,?)');
    insert.run(position,pool,deployed_at,recorded_at,closed.closedAt*1000,JSON.stringify({version:1,USD:{peak:{amount:14.41}}}));
    const sample=(sec:number,pct:number,usd:number,extra={})=>({type:'pnl_tick',position,pool,pnl_currency:'SOL',
      source_observed_at:new Date(Date.parse(deployed_at)+sec*1000).toISOString(),pnl_pct_suspicious:false,
      pnl_pct:pct,pnl_pct_derived:pct,pnl_sol:2*pct/100,pnl_usd:usd,sol_price_usd:50,...extra});
    const ticks=[sample(1,-.45,-.44),sample(4,14.47,14.41,{positive_exit_eligible:false,positive_exit_block_code:'cross_source_divergence'}),
      sample(7,12,11,{positive_exit_audits:{peak_candidate:{block_code:'cross_source_divergence'}}}),
      sample(10,10,9,{positive_exit_block_code:'cross_source_not_comparable',pnl_pct_diff:11,positive_exit_sanity_max_diff_pct:5}),
      sample(13,.01,-.03,{positive_exit_eligible:false,positive_exit_block_code:'cross_source_not_comparable',pnl_pct_diff:.05,positive_exit_sanity_max_diff_pct:5}),
      sample(16,6.86,6.87,{pending_peak_state_effect:'confirmed'}),sample(19,5.76,5.79)];
    fs.mkdirSync(path.join(root,'logs'));
    fs.writeFileSync(path.join(root,'logs/snapshots-2026-12-18.jsonl'),ticks.map(t=>JSON.stringify(t)+'\n').join(''));
    assert.equal((await syncPaths(root,db)).saved,1);
    const row=db.prepare('SELECT path,pnl_sol,pnl_usd FROM settlements').get() as {path:string;pnl_sol:number;pnl_usd:number};
    const paths=JSON.parse(row.path);
    assert.equal(paths.USD.count,4);
    assert.equal(paths.USD.peak.amount,6.87);
    assert.ok(Math.abs(paths.SOL.peak.pct-6.86)<1e-10);
    assert.ok(Math.abs(paths.SOL.drop-1.10)<1e-10);
    assert.equal(paths.USD.lowest.amount,-.44);
    assert.equal(row.pnl_sol,.001);assert.equal(row.pnl_usd,-3);
    assert.equal((await syncPaths(root,db)).saved,0);
    const direct=await readTradePath(root,position,deployed_at,recorded_at);
    assert.equal(direct.rejected_suspicious,3);
    assert.deepEqual(direct.points.map(p=>p.pct),[-.45,.01,6.86,5.76]);
  } finally {db.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('SOL sort, day, month, cumulative and missing coverage agree without changing USD reports',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'meridian-returns-'));
  const file=path.join(root,'model.sqlite');
  fs.mkdirSync(path.join(root,'trade-history'));
  const rows=[trade,{...trade,position:'B',settled_pnl_usd:5,settled_pnl_pct:5},{...trade,position:'C'}];
  fs.writeFileSync(path.join(root,'trade-history/index.json'),JSON.stringify({trades:rows}));
  const model=new TradeReadModel(root,file), db=openReturns(returnsPath(file));
  try {
    const put=db.prepare('INSERT INTO settlements VALUES(?,?,?,?,?,?,?,2,?,?,?, ?,0,NULL)');
    for(const [i,amount] of [.001,-.02,1].entries()) {
      const t=rows[i];
      put.run(t.position,t.pool,i===2?'wrong lifecycle':t.deployed_at,t.recorded_at,100,t.settled_pnl_usd,1,2+amount,0,amount,50*amount);
    }
    const report=model.nativeReport();
    assert.ok('series' in report);
    assert.deepEqual([report.total,report.missing,report.wins,report.losses],[2,1,1,1]);
    assert.equal(report.series[0].date,'2026-12-19');
    assert.equal(report.series[0].cumulative_pnl_sol,-.019);
    const month=model.nativeReport('2026-12'), day=model.nativeReport('2026-12-19');
    assert.ok('totals' in month && 'summary' in day);
    assert.equal(month.totals.pnl_sol,report.net_pnl_sol);
    assert.equal(day.summary.pnl_sol,report.net_pnl_sol);
    assert.equal(model.performance().net_pnl_usd,-1);
    assert.equal((model.query({currency:'SOL',sort:'pnl_pct',order:'desc'}).items[0] as any).position,trade.position);
    assert.equal((model.query({currency:'USD',sort:'pnl_pct',order:'desc'}).items[0] as any).position,'B');
    assert.equal((model.query({currency:'SOL',q:'C'}).items[0] as any).result,null);
  } finally { model.close();db.close();fs.rmSync(root,{recursive:true,force:true}); }
});
