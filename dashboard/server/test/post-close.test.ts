import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { postClose } from "../src/post-close.js";

const minute = 60000;
const closed = Date.parse("2026-01-02T00:00:22Z");
const start = Math.floor(closed/minute)*minute - 60*minute;
const full = Array.from({length:180},(_,i)=>[(start+i*minute)/1000,1,1,1,1,3]);
function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"replay-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir = path.join(root,"trade-history/records/2026/01");
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(root,".env"),"RPC_URL=https://rpc.test");
  function add(position:string, outcome="STAGNATION", offset=0, status="closed", reason?:string) {
    const record={position,status,market:{pool:position,pool_name:`${position}-SOL`,base_mint:"mint"},
      deploy:{deployed_at:new Date(start+offset+15000).toISOString(),bin_range:{min:-1,max:1},bin_step:100},
      close:{outcome_code:outcome,recorded_at:new Date(closed+offset).toISOString(),close_reason:reason,settlement:{settled_pnl_usd:2}}};
    fs.writeFileSync(path.join(dir,`${position}.json`),JSON.stringify(record));
  }
  const calls:string[]=[];
  const checks:string[]=[];
  let rpc = 0;
  const serve = (rows:number[][],mint="mint")=>Response.json({meta:{base:{address:mint},quote:{address:"So11111111111111111111111111111111111111112"}},
    data:{attributes:{ohlcv_list:rows}}});
  const state = {provider:async (_pool:string)=>serve(full), reference:async (_pool:string)=>Response.json({timeframe:"5m",data:[]})};
  const request:typeof fetch=async input=>{
    const url=new URL(String(input));
    if (url.host==="rpc.test") { rpc++;return Response.json({result:{value:{data:{parsed:{info:{decimals:9}}}}}}); }
    if (url.host==="dlmm.datapi.meteora.ag") {
      const pool=url.pathname.split("/").at(-2)!;
      checks.push(pool);
      return state.reference(pool);
    }
    const pool=url.pathname.split("/").at(-3)!;
    if (url.searchParams.get("currency")!=="token" || url.searchParams.get("include_empty_intervals")!=="true") throw Error("unexpected request");
    calls.push(pool);
    return state.provider(pool);
  };
  const create=()=>postClose(root,request,async()=>{});
  return {root,add,create,calls,checks,state,serve,rpc:()=>rpc};
}

async function idle(p:ReturnType<typeof postClose>) {
  for (let i=0;i<50 && p.progress().status==="running";i++) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(p.progress().status,"completed");
}

test("server discovers new closed stagnation trades, prioritizes them during a backfill and resumes on restart", async t=>{
  const h=fixture(t);
  h.add("first","RECOVERY_GUARD"); h.add("older","STOP_LOSS",-minute);
  h.add("ignore","LOW_YIELD",0,"closed","Stagnation exit"); h.add("open","STAGNATION",0,"open");
  let enter!:()=>void, release!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;});
  const resume=new Promise<void>(resolve=>{release=resolve;});
  h.state.provider=async pool=>{
    if (pool==="first") {enter();await resume;}
    const delta=pool==="older" ? -60 : pool==="new" ? 60 : 0;
    return h.serve(full.map(([ts,...values])=>[ts+delta,...values]));
  };
  const p=h.create();t.after(()=>p.stop());p.listen();
  await entered;
  assert.equal(p.progress().source,"automatic");assert.equal(p.progress().total,2);
  h.add("new","STAGNATION",minute);
  p.tick();p.tick();assert.equal(p.progress().total,3);
  assert.equal(p.start().id,p.progress().id);
  release();await idle(p);
  assert.deepEqual(h.calls,["first","new","older"]);
  assert.deepEqual(p.list().trades.map(r=>r.outcome),["STAGNATION","RECOVERY_GUARD","STOP_LOSS"]);
  assert.equal(h.rpc(),1);assert.equal(p.progress().coverage.complete,3);
  assert.equal(p.start().total,0);assert.equal(h.calls.length,3);
  await p.stop();
  h.add("legacy","UNKNOWN",0,"closed","Stagnation exit: peak below target");
  const restarted=h.create();restarted.tick();await idle(restarted);
  assert.deepEqual(h.calls,["first","new","older","legacy"]);
  assert.equal(restarted.progress().eligible,4);assert.equal(h.rpc(),1);
});

test("growing windows retain saved candles, revisit on schedule and stop at exactly close plus two hours",async t=>{
  t.mock.timers.enable({apis:["Date"],now:closed+2*minute});
  const h=fixture(t);h.add("trade");
  const p=h.create();p.tick();await idle(p);
  assert.equal(p.cached("trade").points.length,62);
  assert.equal(p.progress().coverage.collecting,1);
  t.mock.timers.tick(9*minute);p.tick();assert.equal(h.calls.length,1);
  t.mock.timers.tick(minute);h.state.provider=async()=>h.serve([full[0],...full.slice(62)]);
  p.tick();await idle(p);assert.equal(p.cached("trade").points.length,72);
  assert.equal(p.cached("trade").complete,false);
  t.mock.timers.tick(108*minute);
  h.state.provider=async()=>h.serve([...full,[start/1000+180*60,1,1,0.01,1,100]]);
  const restarted=h.create();restarted.tick();await idle(restarted);
  const result=restarted.cached("trade");
  assert.equal(result.points.length,180);assert.equal(result.diagnostics.missingMinutes,0);
  assert.equal(result.deepest,0);assert.equal(result.complete,true);assert.equal(result.nextCheckAt,null);
  assert.equal(h.rpc(),1);assert.equal(h.calls.length,3);
  t.mock.timers.tick(24*60*minute);restarted.tick();assert.equal(h.calls.length,3);
});

test("edge gaps, internal gaps and provider failures stay partial; manual fetch repairs only missing histories",async t=>{
  t.mock.timers.enable({apis:["Date"],now:closed+150*minute});
  const h=fixture(t);h.add("gaps");h.add("clean","STOP_LOSS");
  const p=h.create();
  const sparse=full.filter((_,i)=>![0,90,179].includes(i));
  let attempt=0;
  h.state.provider=async pool=>pool==="clean" ? h.serve(full) : h.serve(attempt++===0 ? sparse : []);
  p.tick();await idle(p);
  const first=p.cached("gaps");
  assert.equal(first.completeWindow,true);assert.equal(first.complete,false);
  assert.equal(first.diagnostics.missingMinutes,3);assert.equal(first.diagnostics.gaps.length,3);
  assert.equal(p.progress().coverage.partial,1);assert.equal(p.progress().coverage.complete,1);
  h.state.provider=async()=>h.serve(full,"wrong");
  t.mock.timers.tick(15*minute);p.tick();await idle(p);
  assert.equal(p.cached("gaps").diagnostics.stopReason,"identity_mismatch");
  assert.deepEqual(p.cached("gaps").points,first.points);
  h.state.provider=async()=>h.serve([full[0],full[90],full[179]]);
  assert.equal(p.start().total,1);await idle(p);
  assert.equal(p.cached("gaps").complete,true);
  assert.equal(h.calls.filter(pool=>pool==="clean").length,1);
  assert.equal(p.progress().coverage.complete,2);
  await assert.rejects(p.detail("missing"),{statusCode:404});
});

test("empty intervals count towards provider coverage but cannot fabricate a traded recovery",async t=>{
  const h=fixture(t);h.add("zero");
  h.state.provider=async()=>h.serve(full.map(([ts,...rest],i)=>i===60 ? [ts,1,1,.1,1,20] :
    i===61 ? [ts,1,1,.2,1,0] : [ts,...rest]));
  const p=h.create();const replay=await p.detail("zero");
  assert.equal(replay.diagnostics.emptyMinutes,1);assert.equal(replay.complete,true);
  assert.equal(replay.deepest,0);assert.equal(replay.firstReturn,start+62*minute);
});

test("flash close, inherited lows and independent wicks do not distort the replay; raw evidence survives cache reads",async t=>{
  const h=fixture(t);h.add("flash","RECOVERY_GUARD");
  const rows=structuredClone(full);
  const stamp=(i:number)=>rows[i][0];
  rows[61]=[stamp(61),1,1,.001,.001,.002];
  rows[62]=[stamp(62),.001,.001,.001,.001,0];
  rows[63]=[stamp(63),.001,1.01,.001,1,3];
  rows[66]=[stamp(66),1,1.1,.8,1,2];
  rows[71]=[stamp(71),1,1,.0000001,1,20];
  h.state.provider=async()=>h.serve(rows);
  h.state.reference=async pool=>Response.json({timeframe:"5m",pool_address:pool,data:[60,70].map(i=>({
    timestamp:stamp(i),open:1,low:.97,high:1.05,close:1,volume:300}))});
  const p=h.create();const result=await p.detail("flash");
  assert.equal(result.diagnostics.flagged.length,4);
  assert.equal(result.diagnostics.missingMinutes,0);assert.equal(result.complete,true);
  assert.equal(result.points[61].close,null);assert.equal(result.points[62].close,null);
  assert.equal(result.points[63].low,null);assert.equal(result.points[63].close,0);
  assert.equal(result.points[71].low,null);assert.equal(result.points[71].close,0);
  assert.equal(result.firstReturn,stamp(63)*1000);assert.equal(result.deepestAt,stamp(66)*1000);
  assert.equal(result.rawMetrics.deepestAt,stamp(71)*1000);
  assert.ok(result.rawMetrics.deepest < -1500);assert.ok(result.deepest > -23 && result.deepest < -22);
  assert.equal(result.candles[61][1][4],.001);assert.ok(result.points[61].raw.close < -600);
  const restarted=h.create();restarted.tick();assert.equal(restarted.progress().coverage.complete,1);
  assert.deepEqual(restarted.cached("flash").points,result.points);
  assert.equal((await restarted.detail("flash")).deepest,result.deepest);
  assert.deepEqual(h.checks,["flash"]);assert.deepEqual(h.calls,["flash"]);
});

test("a sustained crash, a terminal drop and a normal wick remain visible",async t=>{
  const h=fixture(t);h.add("real");
  const rows=full.map(([ts],i)=>i<80 ? [ts,1,1,.65,1,100] :
    i===80 ? [ts,1,1,.01,.01,30] : i===179 ? [ts,.01,.01,.0001,.0001,5] : [ts,.01,.01,.01,.01,100]);
  h.state.provider=async()=>h.serve(rows);
  const result=await h.create().detail("real");
  assert.equal(result.diagnostics.flagged.length,0);assert.equal(h.checks.length,0);
  assert.ok(result.points[80].close < -400);assert.ok(result.points.at(-1).close < -900);
  assert.equal(result.deepest,result.rawMetrics.deepest);
});

test("only a matching completed same-pool range can corroborate an isolated extreme",async t=>{
  const h=fixture(t);
  const rows=structuredClone(full);
  rows[0]=[rows[0][0],1,1,.001,.001,1];rows[1]=[rows[1][0],.001,1,.001,1,2];
  rows[81]=[rows[81][0],1,1,.01,1,3];
  h.state.provider=async()=>h.serve(rows);
  for (const pool of ["confirmed","wrong","unavailable","different_time"]) h.add(pool);
  h.state.reference=async pool=>{
    if (pool==="unavailable") return new Response("",{status:404});
    return Response.json({timeframe:"5m",pool_address:pool==="wrong" ? "other" : pool,
      data:[0,80].map(i=>({timestamp:rows[i][0]+(pool==="different_time"?300:0),open:1,low:.001,high:1,close:1,volume:4}))});
  };
  const p=h.create();const confirmed=await p.detail("confirmed");
  assert.deepEqual(confirmed.diagnostics.flagged,[]);assert.ok(confirmed.deepest < -400);
  for(const name of ["wrong","unavailable","different_time"]) {
    const replay=await p.detail(name);
    assert.equal(replay.points[0].close,null);assert.equal(replay.points[1].close,0);
    assert.equal(replay.deepest,0);assert.equal(replay.complete,true);assert.equal(replay.diagnostics.flagged[0].fields[0].reference,null);
  }
});

test("old completed cache is corrected immediately, then checked once without downloading Gecko candles",async t=>{
  const h=fixture(t);h.add("old");
  const rows=structuredClone(full);rows[90][3]=.00001;
  h.state.provider=async()=>h.serve(rows);
  await h.create().detail("old");
  const file=path.join(h.root,"dashboard/data/post-close/old.json");
  const legacy=JSON.parse(fs.readFileSync(file,"utf8"));
  legacy.schema=2;delete legacy.priceCheck;delete legacy.decimals;delete legacy.trade.mint;
  legacy.deepest=legacy.points[90].low;fs.writeFileSync(file,JSON.stringify(legacy));
  const next=h.create();assert.equal(next.cached("old").deepest,0);assert.equal(h.checks.length,1);
  next.tick();await idle(next);next.tick();
  assert.equal(next.cached("old").deepest,0);assert.equal(h.calls.length,1);assert.equal(h.checks.length,2);
});

test("history resumes after budget, retries 429, and preserves empty-page evidence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "post-close-"));
  try {
    fs.mkdirSync(path.join(root, "trade-history/records"), { recursive: true });
    fs.writeFileSync(path.join(root, ".env"), "RPC_URL=https://rpc.test");
    fs.writeFileSync(path.join(root, "trade-history/records/test.json"), JSON.stringify({
      position: "test", status: "closed", market: { pool: "pool", base_mint: "mint" },
      deploy: { deployed_at: "2026-01-01T00:00:00Z", bin_range: { min: -10, max: 0 }, bin_step: 80 },
      close: { outcome_code: "STOP_LOSS", recorded_at: "2026-01-10T00:00:00Z" },
    }));
    let calls = 0, limited = false;
    const cursors: number[] = [];
    const request = (async (url: string | URL | Request) => {
      if (String(url).includes("rpc.test")) return Response.json({ result: { value: { data: { parsed: { info: { decimals: 6 } } } } } });
      if (!limited) { limited = true; return new Response("", { status: 429 }); }
      const before = Number(new URL(String(url)).searchParams.get("before_timestamp"));
      cursors.push(before); calls++;
      return Response.json({ meta: { base: { address: "mint" }, quote: { address: "So11111111111111111111111111111111111111112" } }, data: { id: `page-${calls}`, attributes: { ohlcv_list: calls <= 6 ? [[Math.floor(before / 60) * 60 - 120, 1, 1, 1, 1, 1]] : [] } } });
    }) as typeof fetch;
    const p = postClose(root, request, async () => {});
    const first = await p.detail("test");
    assert.equal(first.diagnostics.stopReason, "request_limit_reached");
    assert.equal(first.canContinue, true);
    const second = await p.detail("test");
    assert.equal(cursors[6], first.nextBefore);
    assert.equal(second.points.length, first.points.length);
    assert.equal(second.diagnostics.stopReason, "provider_no_older_candles");
    assert.deepEqual(second.diagnostics.pages.at(-1).response.data.attributes.ohlcv_list, []);
    assert.ok(second.diagnostics.missingMinutes > 0);
    assert.equal(second.diagnostics.gaps[0].classification, "missing_candles_unverified_no_trade");
    const started = p.start();
    assert.equal(p.start().id, started.id, "duplicate start reuses running job");
    for (let i = 0; i < 100 && p.progress().status === "running"; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.progress().status, "completed");
    assert.equal(p.progress().done, 1);
    const logs = fs.readFileSync(path.join(root, "dashboard/data/post-close/requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(logs.some(row => row.httpStatus === 429));
    assert.ok(logs.every(row => !JSON.stringify(row).includes("rpc.test")), "request logs exclude endpoint credentials");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
