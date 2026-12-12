import BN from 'bn.js';
import {PublicKey, TransactionMessage, VersionedTransaction} from '@solana/web3.js';
import {NATIVE_MINT} from '@solana/spl-token';
import bs58 from 'bs58';
import {openJournal,observe,publish,collectReceipt,snapshot} from './flip-audit.js';

export function eligible(p,t,c,stop,anchor,count){
  const cap=p?.filter_snapshot?.observed?.market_cap,age=p?.token_age_hours_at_deploy;
  const at=Date.parse(t.source_observed_at),b=t.active_bin;
  if(c?.mode!=='live'||!p||p.closed!==false||p.pending_close_trigger||p.close_intent_active||p.strategy!=='bid_ask'||p.amount_x!==0||
    p.position!==t.position||!Number.isFinite(Date.parse(p.deployed_at))||!Number.isFinite(at)||at<Date.parse(p.deployed_at)||at>Date.now()||Date.now()-at>15000||
    ![cap,age,c.minTokenAgeHours,c.minMarketCapUsd,c.triggerPriceDropPct,t.pnl_pct,stop,t.token_amount].every(Number.isFinite)||
    c.minTokenAgeHours<0||c.minMarketCapUsd<=0||cap<=c.minMarketCapUsd||age<c.minTokenAgeHours||t.pnl_pct<=stop||stop>=0||t.pnl_pct_suspicious!==false||t.token_amount<=0||
    ![anchor,b,p.bin_step,p.bin_range?.min,p.bin_range?.max,c.maxRebalancesPerPosition].every(Number.isSafeInteger)||
    p.bin_range.max!==p.active_bin_at_deploy||b<p.bin_range.min||anchor>p.bin_range.max||p.bin_step<=0||count>=c.maxRebalancesPerPosition||
    c.triggerPriceDropPct<=0||c.triggerPriceDropPct>=100)return false;
  return anchor-b>=Math.max(1,Math.round(-Math.log1p(-c.triggerPriceDropPct/100)/Math.log1p(p.bin_step/10000)));
}

export async function resolvePending(rpc,row){
  const status=async()=> (await rpc.getSignatureStatuses([row.sig],{searchTransactionHistory:true})).value[0];
  let s=await status();
  if(s===null&&await rpc.getBlockHeight('finalized')>row.expiry+32){
    s=await status();
    if(s===null){
      const tx=await rpc.getTransaction(row.sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
      if(tx===null)return 'expired';
      s={confirmationStatus:'finalized',err:tx.meta?.err};
    }
  }
  return s?.confirmationStatus!=='finalized'||s.err===undefined?'pending':s.err===null?'done':'failed';
}

let db;
const busy=new Set(),next=new Map();
let syncing=false;
export async function reconcileFlips(rpc,root,notify,onError,store=db??=openJournal()){
  if(syncing)return;
  syncing=true;
  try{
    const rows=store.prepare(`SELECT * FROM attempts WHERE state='pending' OR (state IN ('done','failed') AND receipt IS NULL) ORDER BY state='pending' DESC`).all();
    for(const row of rows){
      if(busy.has(row.id))continue;
      try{
        if(row.state==='pending'){
          row.state=await resolvePending(rpc,row);
          if(row.state==='pending')continue;
          const changed=store.prepare("UPDATE attempts SET state=?,resolved=? WHERE sig=? AND state='pending'").run(row.state,new Date().toISOString(),row.sig);
          if(!changed.changes)continue;
          if(row.state!=='done')next.set(row.id,Date.now()+60000);
          notify(`Flip #${row.seq} ${row.state} · ${row.id.split(':')[0]} · bin ${row.bin} · ${row.sig}`);
        }
        if(row.state!=='expired')await collectReceipt(store,rpc,row);
      }catch(e){onError(e);}
    }
  }finally{syncing=false;publish(store,root);}
}

export function recordFlipTick(p,t,c){
  if(p&&!p.closed&&c?.mode==='live')observe(db??=openJournal(),p,t,c);
}
export async function runFlip({rpc,wallet,p,t,c,stop,current,notify,reserve}){
  const id=p.position+':'+p.deployed_at;
  if(busy.has(id)||Date.now()<next.get(id)||process.env.DRY_RUN==='true'||wallet.publicKey.toString()!==p.owner_wallet)return;
  busy.add(id);
  let stage='journal',signature;
  try{
    db??=openJournal();
    const row=db.prepare("SELECT * FROM attempts WHERE id=? AND state IN ('pending','done') ORDER BY seq DESC LIMIT 1").get(id);
    if(row?.state==='pending')return;
    const n=row?.seq??0,anchor=row?.bin??p.bin_range?.max;
    const valid=()=>eligible(p,t,c,stop,anchor,n)&&current();
    if(!valid())return;
    stage='prepare';
    const {tx,block,amount,dust}=await prepareFlip(rpc,p,t.active_bin);
    if(!valid()||!Number.isFinite(reserve)||reserve<0||await rpc.getBalance(wallet.publicKey,'confirmed')<reserve*1e9+10000000||!valid())return;
    tx.sign([wallet]);
    const sig=bs58.encode(tx.signatures[0]);
    const evidence={anchor,drop_pct:100*(1-(1+p.bin_step/10000)**(t.active_bin-anchor)),from:t.active_bin+1,to:p.bin_range.max,config:c,before:snapshot(t)};
    db.prepare("INSERT INTO attempts(id,seq,bin,sig,expiry,state,amount,dust,created,evidence) VALUES(?,?,?,?,?,'pending',?,?,?,?)").run(id,n+1,t.active_bin,sig,block.lastValidBlockHeight,amount,dust,Date.now(),JSON.stringify(evidence));
    signature=sig;
    stage='send';
    await rpc.sendRawTransaction(tx.serialize(),{skipPreflight:false,preflightCommitment:'confirmed',maxRetries:0});
  }catch(e){
    next.set(id,Date.now()+15000);
    const reason=/^(Position or bin changed|Invalid ask inventory|Unsafe net transfer|Unexpected rebalance instructions|Unsafe rebalance limits|Unsupported flip transaction|Flip preflight)/.test(e.message)?e.message.slice(0,250):String(e.code??e.name);
    if(signature)db.prepare('UPDATE attempts SET send_error=? WHERE sig=?').run(reason,signature);
    else if(stage==='prepare')db.prepare('INSERT INTO flip_errors VALUES(?,?,?,?,?)').run(id,Date.now(),stage,reason,t.active_bin);
    throw e;
  }
  finally{busy.delete(id);}
}

export async function prepareFlip(rpc,p,b) {
  const {default:DLMM,buildLiquidityStrategyParameters,getLiquidityStrategyParameterBuilder,StrategyType}=await import('@meteora-ag/dlmm');
  const owner=new PublicKey(p.owner_wallet), key=new PublicKey(p.position);
  const pool=await DLMM.create(rpc,new PublicKey(p.pool),{skipSolWrappingOperation:true});
  const {positionData:d}=await pool.getPosition(key);
  const {min,max}=p.bin_range;
  if(!d.owner.equals(owner)||d.lowerBinId!==min||d.upperBinId!==max||b<min||b>=max||pool.lbPair.activeId!==b||pool.lbPair.binStep!==p.bin_step||
    pool.tokenX.publicKey.toString()!==p.base_mint||!pool.tokenY.publicKey.equals(NATIVE_MINT)) throw Error('Position or bin changed');
  const bins=d.positionBinData.filter(x=>x.binId>b);
  const x=bins.reduce((sum,v)=>sum.add(new BN(v.positionXAmount)),new BN(0));
  if(!x.gtn(0)||bins.some(v=>!new BN(v.positionYAmount).isZero())) throw Error('Invalid ask inventory');
  const lo=new BN(b+1),hi=new BN(max),one=new BN(1),width=new BN(max-b),zero=new BN(0);
  const params=buildLiquidityStrategyParameters(x,zero,one,width,new BN(p.bin_step),true,new BN(b),getLiquidityStrategyParameterBuilder(StrategyType.BidAsk));
  const sim=await pool.simulateRebalancePosition(key,d,false,false,[{...params,minDeltaId:one,maxDeltaId:width,favorXInActiveBin:true}],
    [{minBinId:lo,maxBinId:hi,bps:new BN(10000)}]);
  const s=sim.simulationResult;
  // SDK actual amounts are NET wallet transfers, not gross redistribution.
  if(![s.actualAmountXDeposited,s.actualAmountYDeposited,s.actualAmountYWithdrawn,s.amountYDeposited,s.rentalCostLamports].every(a=>a.isZero())||
    !s.amountXDeposited.gtn(0)||!s.amountXDeposited.add(s.actualAmountXWithdrawn).eq(x)||s.actualAmountXWithdrawn.muln(1000000).gt(x)) throw Error('Unsafe net transfer');
  const {initBinArrayInstructions,rebalancePositionInstruction:ix}=await pool.rebalancePosition(sim,zero,owner,0);
  const last=ix.at(-1),coder=pool.program.coder.instruction;
  const decoded=coder.decode(last.data);
  if(initBinArrayInstructions.length||!last.programId.equals(pool.program.programId)||decoded?.name!=='rebalanceLiquidity')throw Error('Unexpected rebalance instructions');
  decoded.data.params.shrinkMode=3; // NoShrinkBoth; SDK defaults to ShrinkBoth.
  const limits=decoded.data.params;
  if(limits.activeId!==b||limits.maxActiveBinSlippage!==0||limits.shouldClaimFee||limits.shouldClaimReward||
    !limits.maxDepositXAmount.isZero()||!limits.maxDepositYAmount.isZero())throw Error('Unsafe rebalance limits');
  last.data=coder.encode(decoded.name,decoded.data);
  const block=await rpc.getLatestBlockhash('confirmed');
  const tx=new VersionedTransaction(new TransactionMessage({payerKey:owner,recentBlockhash:block.blockhash,instructions:ix}).compileToV0Message());
  if(tx.serialize().length>1232||tx.signatures.length!==1)throw Error('Unsupported flip transaction');
  const {value}=await rpc.simulateTransaction(tx,{sigVerify:false,commitment:'confirmed'});
  if(value.err)throw Error(`Flip preflight ${JSON.stringify(value.err)} ${value.logs?.filter(l=>l.includes('Error')).at(-1)??''}`);
  return {tx,block,amount:x.toString(),dust:s.actualAmountXWithdrawn.toString()};
}
