import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import bs58 from 'bs58';
import { ComputeBudgetInstruction, ComputeBudgetProgram, Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { sendFreshCloseTransaction } from '../close-transaction.js';
import { closeCondition, closeExitKind, closePriceFloor, closePriorityConfig } from '../close-priority.js';
import { install, management, observation, tracked } from './test-v280-state-harness.js';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'close-fee-'));
process.env.MERIDIAN_STATE_PATH = path.join(directory,'state.json');
process.env.MERIDIAN_LESSONS_PATH = path.join(directory,'lessons.json');
process.env.MERIDIAN_USER_CONFIG_PATH = path.join(directory,'config.json');
process.env.MERIDIAN_GMGN_CONFIG_PATH = path.join(directory,'gmgn.json');
test.after(() => fs.rmSync(directory,{recursive:true,force:true}));
const state = await import('../state.js');
const { config, reloadManagementConfig } = await import('../config.js');
const ledger = await import('../lessons.js');
const { reconcileAmbiguousCloseSubmission } = await import('../tools/dlmm.js');
const policy = closePriorityConfig();
const id = 'p';
const wallet = Keypair.generate();
const key = () => Keypair.generate().publicKey;
const price = transaction => {
  const prices = transaction.instructions.filter(ix => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3);
  assert.equal(prices.length,1);
  return Number(ComputeBudgetInstruction.decodeSetComputeUnitPrice(prices[0]).microLamports);
};
function fixture({samples=[], expiry=120}={}) {
  const sent=[], events=[], waits=[], signed=[];
  let height=100, hashes=0;
  const rpc={
    getRecentPrioritizationFees:async()=>samples.map(prioritizationFee=>({prioritizationFee})),
    getLatestBlockhash:async options=>{
      assert.equal(options.minContextSlot,42);hashes++;
      return {blockhash:key().toString(),lastValidBlockHeight:expiry};
    },
    getSignatureStatuses:async()=>({value:[null]}),
    getBlockHeight:async commitment=>{assert.equal(commitment,'finalized');return ++height;},
    sendRawTransaction:async (raw,opts)=>{
      assert.equal(opts.skipPreflight,false);assert.equal(opts.minContextSlot,42);
      sent.push(Buffer.from(raw));
      return bs58.encode(Transaction.from(raw).signature);
    },
  };
  const send=(options={})=>sendFreshCloseTransaction(rpc,new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({units:450000}),
    ComputeBudgetProgram.setComputeUnitPrice({microLamports:999999}),
    SystemProgram.transfer({fromPubkey:wallet.publicKey,toPubkey:key(),lamports:1}),
  ),wallet,undefined,{
    minContextSlot:42,kind:'TRAILING_TP',sleep:async ms=>waits.push(ms),
    beforeSend:(signature,expiry,microLamports)=>signed.push({signature,expiry,microLamports}),
    onEvent:e=>events.push(e),...options,
  });
  return {rpc,send,sent,signed,events,waits,hashes:()=>hashes};
}

test('normal and SL floors, dynamic P75, cap, and standalone claim prices are independent',async()=>{
  assert.equal(closeExitKind({trigger_exit_action:'STOP_LOSS'}),'STOP_LOSS');
  assert.equal(closeExitKind({trigger_rule:5}),'LOW_YIELD');
  assert.equal(closeExitKind({trigger_action:'CLOSE'},true),'STOP_LOSS');
  for(const [kind,samples,previous,expected] of [
    ['TRAILING_TP',[],null,10000], ['STOP_LOSS',[0],null,50000], ['STOP_LOSS',[],50000,100000],
    ['STOP_LOSS',[],100000,200000], ['MANUAL',[0,1000,37000,70000],null,37000],
    ['RECOVERY_GUARD',[1000],37000,74000], ['LOW_YIELD',[180000],10000,180000],
    ['OUT_OF_RANGE',[300000],null,200000], ['TAKE_PROFIT',[],160000,200000], ['STAGNATION',[],200000,200000],
  ]) {
    const f=fixture({samples});
    f.rpc.getSignatureStatuses=async()=>({value:[{confirmationStatus:'confirmed',err:null}]});
    await f.send({kind,retry:{kind,microLamports:previous}});
    assert.equal(price(Transaction.from(f.sent[0])),expected);assert.equal(f.signed[0].microLamports,expected);
  }
  assert.equal(closePriceFloor(policy,'TRAILING_TP',{kind:'STOP_LOSS',microLamports:200000}),10000);
  const claim = new Transaction({feePayer:wallet.publicKey,recentBlockhash:key().toString()}).add(
    SystemProgram.transfer({fromPubkey:wallet.publicKey,toPubkey:key(),lamports:1}));
  const f=fixture();f.rpc.getSignatureStatuses=async()=>({value:[{confirmationStatus:'finalized',err:null}]});
  await sendFreshCloseTransaction(f.rpc,claim,wallet,undefined,{minContextSlot:42,standaloneClaim:true,sleep:async()=>{}});
  assert.equal(price(Transaction.from(f.sent[0])),5000);
});

test('lost sends and a late simulation rejection never change signed bytes, even beyond round 12',async()=>{
  const f=fixture(),send=f.rpc.sendRawTransaction;
  f.rpc.sendRawTransaction=async(...args)=>{
    const sig=await send(...args);
    if (f.sent.length===1) throw Error('timeout');
    if (f.sent.length===2) throw Error('Transaction simulation failed: Blockhash not found');
    return sig;
  };
  await assert.rejects(f.send(),e=>e.finalizedExpiry && e.signature===f.signed[0].signature && e.microLamports===10000);
  assert.equal(f.hashes(),1);assert.equal(f.signed.length,1);assert.equal(f.sent.length,21);
  assert.ok(f.sent.every(buf=>buf.equals(f.sent[0])));
  assert.ok(f.waits.every(ms=>ms>=700&&ms<=2500));
  assert.deepEqual(f.events.slice(0,2).map(e=>e.outcome),['timeout','blockhash_not_found']);
  assert.equal(f.events.at(-1).height,121);assert.equal(f.events.at(-1).outcome,'expired');
});

test('a lagging first bank retries with the exact signed hash and preserves its slot floor',async()=>{
  const f=fixture();let hashes=0,polls=0;
  f.rpc.getLatestBlockhashAndContext=async()=>{
    hashes++;return {context:{slot:46},value:{blockhash:key().toString(),lastValidBlockHeight:200}};
  };
  const opts=[];
  f.rpc.sendRawTransaction=async(raw,options)=>{
    opts.push(options);f.sent.push(Buffer.from(raw));
    if (opts.length===1) throw Error('Transaction simulation failed: Blockhash not found');
    return bs58.encode(Transaction.from(raw).signature);
  };
  f.rpc.getSignatureStatuses=async()=>({value:[++polls===1?null:{confirmationStatus:'confirmed',err:null}]});
  await f.send();assert.equal(hashes,1);assert.equal(f.signed.length,1);assert.equal(f.waits[0],250);
  assert.deepEqual(opts.map(o=>o.minContextSlot),[46,46]);assert.deepEqual(f.sent[0],f.sent[1]);
  f.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:41},value:{blockhash:key().toString(),lastValidBlockHeight:200}});
  await assert.rejects(f.send(),{beforeBroadcast:true});assert.equal(f.signed.length,1);
});

test('a recovered exit stops sends but keeps tracking a previously submitted signature',async()=>{
  const f=fixture();let polls=0;
  f.rpc.getSignatureStatuses=async()=>({value:[++polls<17?null:{confirmationStatus:'confirmed',err:null}]});
  const sig=await f.send({shouldRebroadcast:()=>polls===3?false:true});
  assert.equal(sig,f.signed[0].signature);assert.equal(f.sent.length,3);assert.equal(f.hashes(),1);
  assert.equal(f.events.filter(e=>e.outcome==='condition_ended').length,1);
  const unknown=fixture({expiry:103});
  await assert.rejects(unknown.send({shouldRebroadcast:()=>null}),{finalizedExpiry:true,conditionEnded:false});
  assert.equal(unknown.sent.length,1);
});

test('invalid status, processed signatures and rejected on-chain transactions cannot authorize a bump', async()=>{
  const f=fixture();let calls=0;
  f.rpc.getSignatureStatuses=async()=>{
    if (++calls===1) throw Error('timeout');
    if (calls===2) return {value:[]};
    return {value:[{confirmationStatus:calls===3?'processed':'finalized',err:{InstructionError:[1,'Custom']}}]};
  };
  await assert.rejects(f.send(),err=>!err.finalizedExpiry && err.signature===f.signed[0].signature);
  assert.equal(f.sent.length,1);
  const inputs={positionAddress:id,signature:'sig',expiredSignatures:['sig'],getTransaction:async()=>null,
    getSignatureStatus:async()=>null,scanPositions:async()=>({complete:true,partial:false,scan_complete:true,source:'rpc',
      total_positions:1,positions:[{position:id}],source_observed_at:new Date().toISOString()})};
  assert.equal((await reconcileAmbiguousCloseSubmission(inputs)).verified_expiry,true);
  for (const patch of [{getSignatureStatus:async()=>{throw Error('unavailable');}}, {getTransaction:async()=>({meta:{err:null}})},
    {getSignatureStatus:async()=>({confirmationStatus:'processed',err:null})},{expiredSignatures:[]}]) {
    assert.equal((await reconcileAmbiguousCloseSubmission({...inputs,...patch})).retry,false);
  }
  const failed=await reconcileAmbiguousCloseSubmission({...inputs,getSignatureStatus:async()=>({confirmationStatus:'finalized',err:{}})});
  assert.equal(failed.verified_expiry,false);
});

test('four verified expiries persist the signed price through a restart and reset at recovery or successful close',async()=>{
  const initial=tracked({trailing_stop_floor_pct:3.88});
  fs.writeFileSync(process.env.MERIDIAN_STATE_PATH,JSON.stringify({positions:{p:initial},recentEvents:[]}));
  fs.writeFileSync(process.env.MERIDIAN_LESSONS_PATH,JSON.stringify({performance:[],performance_pending:[],lessons:[]}));
  const getTrackedPosition=state.getTrackedPosition;
  const p={...observation('id',3.71),pool:'pool',trailing_stop_pnl_pct:3.88,source_observed_at:new Date().toISOString()};
  const scan={wallet:'wallet',source:'rpc',positions:[p],complete:true,partial:false,scan_complete:true,total_positions:1};
  const ctx=vm.createContext({Date,process:{env:{}},setTimeout,clearTimeout,log:()=>{},config:{management:management({adaptiveClosePriorityFee:policy})},
    getTrackedPosition,setCloseFeeRetry:state.setCloseFeeRetry,closeCondition,closePriceFloor,
    normalizeMint:s=>s,beginPerformancePending:ledger.beginPerformancePending,resolvePerformancePendingFailure:ledger.resolvePerformancePendingFailure,
    _positionsCache:scan,selectPositionProtectionScan:s=>s,POSITIONS_CACHE_TTL:300000,RECOVERY_RPC_TIMEOUT_MS:1000,
    verifyExactPositionClosed:async()=>({outcome:'still_open'}),getConnection:()=>({getSignatureStatuses:async()=>({value:[null]}),getTransaction:async()=>null}),
    getMyPositions:async()=>({...scan,source_observed_at:new Date().toISOString()}),_closeInFlightPositions:new Set(),
    _closeReconciliationPending:new Map(),walletWriter:{closing:()=>false},isCurrentProtectionObservation:()=>true});
  install(ctx,'tools/dlmm.js',['closePosition','closeSignatureFrom','firstPresentText','isMissingText','boundedRecoveryRead',
    'reconcileAmbiguousCloseSubmission','isDefinitivePositionScan','evaluateCloseRetryReconciliation','currentCloseCondition','rememberCloseExpiry','trackedPositionIdentity']);
  install(ctx,'index.js',['bindExitObservation']);
  const prices=[];
  ctx._closePositionInner=async({closeAttemptId})=>{
    const f=fixture({expiry:101});
    const err=await f.send({retry:getTrackedPosition(id).close_fee_retry,beforeSend:(signature,expiry,microLamports)=>{
      ledger.journalCloseSignature(id,closeAttemptId,signature,expiry,'withdraw',{kind:'TRAILING_TP',microLamports});
      prices.push(ledger.listPerformancePending()[0].close_evidence.transactions[0].microLamports);
    }}).catch(e=>e);
    return {success:false,submission_lifecycle:'submitted_confirmed_failure',close_txs:[err.signature],expired_close_txs:[err.signature],
      expired_fee:{kind:'TRAILING_TP',signature:err.signature,microLamports:err.microLamports}};
  };
  for(let i=0;i<4;i++) {
    const result=await ctx.closePosition({position_address:id,trigger_snapshot:{trigger_exit_action:'TRAILING_TP'}});
    assert.equal(result.retryable,true);assert.equal(ledger.listPerformancePending().length,0);
  }
  assert.deepEqual(prices,[10000,20000,40000,80000]);
  const fresh=await import('../state.js?fresh-close-state');
  const t=fresh.getTrackedPosition(id);
  assert.equal(closePriceFloor(policy,'TRAILING_TP',t.close_fee_retry),160000);
  ctx.bindExitObservation({...p,pnl_pct:3.88},'wallet');assert.ok(getTrackedPosition(id).close_fee_retry);
  ctx.bindExitObservation({...p,pnl_pct:4.07},'wallet');assert.equal(getTrackedPosition(id).close_fee_retry,undefined);
  assert.equal(state.setCloseFeeRetry({...t,lifecycle_generation:5},t.close_fee_retry),false);
  assert.equal(state.setCloseFeeRetry(t,t.close_fee_retry),true);state.recordClose(id,'test',t);
  assert.equal(getTrackedPosition(id).close_fee_retry,undefined);
});

test('invalid config does not displace the previous policy; Solana quote cannot exceed 200k',()=>{
  const reload=fee=>{
    fs.writeFileSync(process.env.MERIDIAN_USER_CONFIG_PATH,JSON.stringify({stopLossPct:-15,emergencyPriceDropPct:-15,adaptiveClosePriorityFee:fee}));
    reloadManagementConfig();return config.management.adaptiveClosePriorityFee;
  };
  const valid=reload({minMicroLamports:12000});assert.equal(valid.minMicroLamports,12000);
  for(const invalid of [{maxMicroLamports:200001},{expiredMultiplier:0},{minMicroLamports:100000},{percentile:101},{enabled:'true'}]) {
    assert.equal(reload(invalid),valid);
  }
  assert.deepEqual(reload(undefined),policy);
});
