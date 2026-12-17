import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BN from 'bn.js';
import bs58 from 'bs58';
import {
  ComputeBudgetInstruction, ComputeBudgetProgram, Connection, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY,
  TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import {AccountLayout, MintLayout, NATIVE_MINT, TOKEN_PROGRAM_ID} from '@solana/spl-token';
import {
  createProgram, decodeAccount, getAccountDiscriminator, getBinArrayIndexesCoverage,
  getBinArrayKeysCoverage, getBinFromBinArray,
} from '@meteora-ag/dlmm';
import {openJournal} from '../tools/flip-audit.js';
import {prepareFlip, reconcileFlips, runFlip} from '../tools/flip-live.js';
import {canCloseAtomically, sendFreshCloseTransaction} from '../close-transaction.js';

// Real SDK account decoding, bid/ask math, instruction encoding and signing. No network or live keys.
const program = createProgram(new Connection('http://127.0.0.1:8899'));
const key = () => Keypair.generate().publicKey;
function fixture(ctx, amount = '30605690970') {
  const wallet = Keypair.generate(), owner = wallet.publicKey, pool = key(), position = key(), mint = key();
  const reserveX = key(), reserveY = key(), min = -570, max = -510, active = -541;
  const accounts = new Map();
  function account(name, address, edit) {
    const data = Buffer.alloc(program.coder.accounts.size(name));
    Buffer.from(getAccountDiscriminator(name)).copy(data);
    const state = decodeAccount(program, name, data);
    edit(state);
    program.coder.accounts.accountLayouts.get(name).layout.encode(state, data, 8);
    accounts.set(address.toString(), {data, owner: program.programId});
  }
  const setBin = activeId => account('lbPair', pool, o => Object.assign(o, {
    activeId, binStep: 100, tokenXMint: mint, tokenYMint: NATIVE_MINT, reserveX, reserveY,
  }));
  setBin(active);
  account('positionV2', position, o => {
    Object.assign(o, {lbPair: pool, owner, lowerBinId: min, upperBinId: max});
    o.liquidityShares[max - min] = new BN(100);
    o.liquidityShares[0] = new BN(100);
  });
  const lower = new BN(min), upper = new BN(max);
  const indexes = getBinArrayIndexesCoverage(lower, upper);
  const arrays = getBinArrayKeysCoverage(lower, upper, pool, program.programId);
  const setX = raw => arrays.forEach((k, i) => account('binArray', k, o => {
    o.index = indexes[i];
    o.lbPair = pool;
    const bin = getBinFromBinArray(i === 0 ? min : max, o);
    bin.liquiditySupply = new BN(100);
    if (i === 0) bin.amountY = new BN(100000);
    else bin.amountX = new BN(raw);
  }));
  setX(amount);
  accounts.set(SYSVAR_CLOCK_PUBKEY.toString(), {data: Buffer.alloc(40)});
  accounts.set(program.programId.toString(), {executable: true});
  accounts.set(owner.toString(), {lamports: 1e9});
  for (const k of [reserveX, reserveY]) accounts.set(k.toString(), {data: Buffer.alloc(AccountLayout.span), owner: TOKEN_PROGRAM_ID});
  for (const k of [mint, NATIVE_MINT]) {
    const data = Buffer.alloc(MintLayout.span);
    MintLayout.encode({...MintLayout.decode(data), decimals: k === mint ? 6 : 9, isInitialized: true}, data);
    accounts.set(k.toString(), {data, owner: TOKEN_PROGRAM_ID});
  }
  const lookup = k => accounts.get(k.toString()) ?? null;
  const store = openJournal(':memory:');
  ctx.after(() => store.close());
  const sends = [], simulations = [], blocks = [];
  const rpc = {
    commitment: 'confirmed',
    getAccountInfo: async k => lookup(k),
    getAccountInfoAndContext: async k => ({context: {slot: 100}, value: lookup(k)}),
    getMultipleAccountsInfo: async ks => ks.map(lookup),
    getMultipleAccountsInfoAndContext: async (ks,opts) => ({context: {slot: Math.max(100,opts.minContextSlot)}, value: ks.map(lookup)}),
    getRecentPrioritizationFees: async () => [{prioritizationFee: 999999}],
    getLatestBlockhashAndContext: async options => {
      blocks.push(options);
      return {context: {slot: 100 + blocks.length}, value: {blockhash: key().toString(), lastValidBlockHeight: 250}};
    },
    simulateTransaction: async (tx, options) => {
      if (!options.replaceRecentBlockhash) simulations.push({tx, options});
      return {context: {slot: 103}, value: {err: null, unitsConsumed: 250000}};
    },
    getBlockHeight: async () => 120,
    getSignatureStatuses: async () => ({value: [null]}),
    sendRawTransaction: async (bytes, options) => {
      const sig = bs58.encode(VersionedTransaction.deserialize(bytes).signatures[0]);
      sends.push({bytes: Buffer.from(bytes), options, sig, pending: store.prepare('SELECT state FROM attempts WHERE sig=?').get(sig)?.state});
      return sig;
    },
  };
  const p = {position: position.toString(), pool: pool.toString(), base_mint: mint.toString(), owner_wallet: owner.toString(),
    deployed_at: new Date(Date.now() - 60000).toISOString(), closed: false, strategy: 'bid_ask', amount_x: 0,
    filter_snapshot: {observed: {market_cap: 600000}}, token_age_hours_at_deploy: 72,
    bin_step: 100, active_bin_at_deploy: max, bin_range: {min, max}};
  const t = {position: p.position, active_bin: active, source_observed_at: new Date().toISOString(),
    token_amount: 33000, pnl_pct: 1.2, pnl_pct_suspicious: false};
  const c = {mode: 'live', triggerPriceDropPct: 15, maxRebalancesPerPosition: 3, minTokenAgeHours: 48, minMarketCapUsd: 300000};
  const guards = {live: true, closeFree: true};
  const options = {rpc, wallet, p, t, c, stop: -20, reserve: 0.15, store, sleep: async () => {},
    current: () => guards.live, canSubmit: () => guards.closeFree};
  return {options, store, rpc, sends, simulations, blocks, setBin, setX, accounts, guards};
}

test('SDK one-chunk withdrawal includes the claim and an exact close, with only one rebroadcast identity', async ctx => {
  const {options:{p,wallet},rpc} = fixture(ctx);
  const sdk = await import('@meteora-ag/dlmm');
  const pool = await sdk.default.create(rpc,new PublicKey(p.pool));
  const position = new PublicKey(p.position), owner = wallet.publicKey;
  rpc.getLatestBlockhash = async () => ({blockhash:key().toString(),lastValidBlockHeight:200});
  const {positionData:data} = await pool.getPosition(position);
  const plan = await pool.removeLiquidity({user:owner,position,fromBinId:data.lowerBinId,toBinId:data.upperBinId,
    bps:new BN(10000),shouldClaimAndClose:true});
  assert.equal(plan.length,1);
  assert.equal(canCloseAtomically(plan,pool,position,owner,data),true);
  assert.equal(canCloseAtomically(plan,pool,key(),owner,data),false);
  assert.equal(canCloseAtomically([...plan,...plan],pool,position,owner,data),false);
  const sent = [];
  let statuses = 0, reads = 0;
  rpc.getLatestBlockhashAndContext = async opts => {
    assert.equal(opts.minContextSlot,100);reads++;
    return {context:{slot:103},value:{blockhash:key().toString(),lastValidBlockHeight:200}};
  };
  rpc.sendRawTransaction = async (raw,opts) => {
    assert.equal(opts.skipPreflight,false);assert.equal(opts.minContextSlot,103);
    sent.push(Buffer.from(raw));
    if(sent.length===1)throw Error('response lost');
    if(sent.length===2)throw Error('Transaction simulation failed: Blockhash not found');
    return bs58.encode(raw.subarray(1,65));
  };
  rpc.getSignatureStatuses = async () => ({value:[++statuses<3?null:{confirmationStatus:'confirmed',err:null}]});
  const sig = await sendFreshCloseTransaction(rpc,plan[0],wallet,undefined,{minContextSlot:100,sleep:async()=>{}});
  assert.equal(reads,1);assert.equal(sent.length,3);assert.equal(sig,bs58.encode(sent[0].subarray(1,65)));
  assert.ok(sent.every(buf=>buf.equals(sent[0])));
  assert.equal(ComputeBudgetInstruction.decodeSetComputeUnitPrice(plan[0].instructions[0]).microLamports,200000n);
});

test('the SDK CU probe creates both ATAs before estimating rebalance, and the final transaction is simulated independently', async ctx => {
  const {options:{p,t},rpc} = fixture(ctx);
  const simulate = rpc.simulateTransaction, calls=[];
  rpc.simulateTransaction = async (tx,opts) => {
    calls.push({probe:!!opts.replaceRecentBlockhash,ix:TransactionMessage.decompile(tx.message).instructions});
    return simulate(tx,opts);
  };
  await prepareFlip(rpc,p,t.active_bin);
  assert.deepEqual(calls.map(c=>c.probe),[true,false]);
  for(const call of calls) {
    assert.equal(call.ix.filter(i=>i.programId.toString().startsWith('AToken')).length,2);
    assert.equal(program.coder.instruction.decode(call.ix.at(-1).data).name,'rebalanceLiquidity');
  }
  assert.ok(ComputeBudgetInstruction.decodeSetComputeUnitLimit(calls[1].ix[1]).units<1400000);
});

test('dust above one ppm is fitted without touching the slope, range or wallet deposit limits', async ctx => {
  const {options: {p, t}, rpc} = fixture(ctx);
  const {tx, amount, dust} = await prepareFlip(rpc, p, t.active_bin);
  assert.equal(amount, '30605690970');
  assert.equal(dust, '3058');
  const ix = TransactionMessage.decompile(tx.message).instructions;
  const {params} = program.coder.instruction.decode(ix.at(-1).data).data;
  assert.equal(params.adds[0].deltaX.toString(), '348343');
  assert.equal(params.adds[0].x0.toString(), '5');
  assert.deepEqual([params.removes[0].minBinId, params.removes[0].maxBinId], [-540, -510]);
  assert.equal(params.shrinkMode, 3);
  assert.equal(params.maxActiveBinSlippage, 0);
  assert.ok(params.maxDepositXAmount.isZero() && params.maxDepositYAmount.isZero());
  const budget = ix.filter(i => i.programId.equals(ComputeBudgetProgram.programId));
  assert.deepEqual(budget.map(i => ComputeBudgetInstruction.decodeInstructionType(i)), ['SetComputeUnitPrice', 'SetComputeUnitLimit']);
  assert.equal(ComputeBudgetInstruction.decodeSetComputeUnitPrice(budget[0]).microLamports, 100000n);
});

test('one journal entry precedes bounded, byte-identical sends even after a lost response', async ctx => {
  const {options, store, rpc, sends, blocks} = fixture(ctx, '30605665586');
  const send = rpc.sendRawTransaction;
  rpc.sendRawTransaction = async (...args) => {
    const result = await send(...args);
    if (sends.length === 1) throw Error('response lost');
    return result;
  };
  rpc.getRecentPrioritizationFees = async () => { throw Error('rate limit'); };
  await Promise.all([runFlip(options), runFlip(options)]);
  await runFlip(options); // Pending after exhausting all broadcasts, including across another tick.
  const rows = store.prepare('SELECT * FROM attempts').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'pending');
  assert.equal(blocks.length, 1);
  assert.equal(sends.length, 5);
  for (const sent of sends) {
    assert.equal(sent.pending, 'pending');
    assert.equal(sent.sig, rows[0].sig);
    assert.deepEqual(sent.bytes, sends[0].bytes);
    assert.equal(sent.options.skipPreflight, false);
    assert.equal(sent.options.minContextSlot, 103);
  }
  const evidence = JSON.parse(rows[0].evidence);
  assert.equal(evidence.x0_adjustment, 0);
  assert.equal(rows[0].dust, '6566');
  assert.equal(evidence.priority_fee_micro_lamports, 5000);
  assert.deepEqual(evidence.broadcasts.map(v => v.outcome), ['Error', 'accepted', 'accepted', 'accepted', 'accepted']);
});

const behind = () => Object.assign(Error('lagging confirmed bank'), {code: -32016});
const processed = async () => ({value: [{confirmationStatus: 'processed', err: null}]});

test('slot lag keeps the same unsigned transaction, hash and floor; retries are audited', async ctx => {
  const {rpc, options, sends, blocks, store} = fixture(ctx);
  const simulate = rpc.simulateTransaction, seen = [];
  rpc.simulateTransaction = async (tx, opts) => {
    if (!opts.replaceRecentBlockhash) {
      seen.push({bytes: tx.serialize(), floor: opts.minContextSlot});
      if (seen.length === 1) throw Error('failed to simulate transaction: Minimum context slot has not been reached');
      if (seen.length === 2) throw behind();
    }
    return simulate(tx, opts);
  };
  rpc.getSignatureStatuses = processed;
  await runFlip(options);
  assert.equal(blocks.length, 1);
  assert.deepEqual(seen.map(v => v.floor), [101,101,101]);
  for (const v of seen) assert.deepEqual(v.bytes, seen[0].bytes);
  assert.equal(sends.length, 1);
  const evidence = JSON.parse(store.prepare('SELECT evidence FROM attempts').get().evidence);
  assert.equal(evidence.slot_retries.simulate, 2);
  assert.equal(evidence.blockhash_refreshes, 0);
});

test('a slow blockhash and lagging height recover without regressing account context', async ctx => {
  const {rpc, options, sends, store} = fixture(ctx);
  const block = rpc.getLatestBlockhashAndContext, read = rpc.getMultipleAccountsInfoAndContext;
  const floors = [], heights = [];
  rpc.getLatestBlockhashAndContext = async opts => {
    floors.push(opts.minContextSlot);
    if (floors.length === 1) throw behind();
    return block(opts);
  };
  rpc.getMultipleAccountsInfoAndContext = async (keys,opts) => {
    const r = await read(keys,opts);
    if (opts.minContextSlot) r.context.slot++;
    return r;
  };
  rpc.getBlockHeight = async opts => {
    heights.push(opts.minContextSlot);
    if (heights.length === 1) throw behind();
    return 120;
  };
  rpc.getSignatureStatuses = processed;
  await runFlip(options);
  assert.deepEqual(floors, [100,100]);
  assert.deepEqual(heights, [103,104]);
  assert.equal(sends[0].options.minContextSlot, 105);
  assert.deepEqual(JSON.parse(store.prepare('SELECT evidence FROM attempts').get().evidence).slot_retries, {blockhash:1, verify:1});
});

test('persistent lag stops unsigned; a new poll can immediately prepare again', async ctx => {
  const {rpc, options, sends, store, blocks} = fixture(ctx);
  const simulate = rpc.simulateTransaction;
  let tries = 0;
  rpc.simulateTransaction = async (tx, opts) => {
    if (!opts.replaceRecentBlockhash) { tries++; throw behind(); }
    return simulate(tx,opts);
  };
  await assert.rejects(runFlip(options), {code: -32016});
  assert.equal(tries, 4);
  assert.equal(blocks.length, 1);
  assert.equal(sends.length, 0);
  assert.equal(store.prepare('SELECT COUNT(*) n FROM attempts').get().n, 0);
  assert.equal(store.prepare('SELECT stage FROM flip_errors').get().stage, 'simulate');
  rpc.simulateTransaction = simulate;
  rpc.getSignatureStatuses = processed;
  options.t.source_observed_at = new Date().toISOString();
  await runFlip(options);
  assert.equal(sends.length, 1);
});

test('an overlapping poll replaces the unsigned plan only with the newest eligible bin', async ctx => {
  const {rpc, options, sends, store, setBin} = fixture(ctx);
  const simulate = rpc.simulateTransaction;
  options.t.source_observed_at = new Date(Date.now() - 5000).toISOString();
  rpc.getSignatureStatuses = processed;
  let moved = false;
  rpc.simulateTransaction = async (tx, opts) => {
    if (!opts.replaceRecentBlockhash && !moved) {
      moved = true;
      setBin(-543);
      for (const [bin, age] of [[-542,3000],[-543,1000],[-544,2000]]) {
        await runFlip({...options,t:{...options.t,active_bin:bin,source_observed_at:new Date(Date.now()-age).toISOString()}});
      }
      throw behind();
    }
    return simulate(tx,opts);
  };
  await runFlip(options);
  assert.equal(sends.length, 1);
  const [attempt] = store.prepare('SELECT bin,seq,evidence FROM attempts').all();
  assert.equal(attempt.bin,-543);
  assert.equal(attempt.seq,1);
  assert.equal(JSON.parse(attempt.evidence).from,-542);
  const ix = TransactionMessage.decompile(VersionedTransaction.deserialize(sends[0].bytes).message).instructions.at(-1);
  assert.equal(program.coder.instruction.decode(ix.data).data.params.activeId,-543);
});

test('a newer poll after signing cannot replace a pending signature even if the bin moves', async ctx => {
  const {rpc, options, sends, store, setBin, guards} = fixture(ctx);
  const send = rpc.sendRawTransaction;
  options.t.source_observed_at = new Date(Date.now()-2000).toISOString();
  rpc.sendRawTransaction = async (...args) => {
    const sig = await send(...args);
    setBin(-543);
    guards.live = false;
    await runFlip({...options, current:()=>true, t:{...options.t,active_bin:-543,source_observed_at:new Date().toISOString()}});
    return sig;
  };
  await runFlip(options);
  assert.equal(sends.length,1);
  assert.equal(store.prepare('SELECT count(*) n FROM attempts').get().n,1);
  assert.equal(store.prepare('SELECT sig FROM attempts').get().sig,sends[0].sig);
});

test('send throttling does not spin or replace the journaled transaction', async ctx => {
  const {rpc, options, sends, store} = fixture(ctx);
  const send = rpc.sendRawTransaction;
  rpc.sendRawTransaction = async (...args) => {
    await send(...args);
    throw Object.assign(Error('provider throttled'), {code:429});
  };
  await assert.rejects(runFlip(options), {code:429});
  await runFlip(options);
  assert.equal(sends.length,1);
  assert.equal(store.prepare('SELECT send_error FROM attempts').get().send_error,'rate_limited');
});

test('exit, moved bin or changed inventory during catch-up cannot authorize signing', async ctx => {
  for (const change of [f => {f.guards.live = false;}, f => f.setBin(-542), f => f.setX('30605690971')]) {
    const f = fixture(ctx);
    const read = f.rpc.getMultipleAccountsInfoAndContext;
    let stale = true;
    f.rpc.getMultipleAccountsInfoAndContext = async (keys,opts) => {
      if (opts.minContextSlot && stale) { stale = false; throw behind(); }
      return read(keys,opts);
    };
    f.options.sleep = async () => change(f);
    await runFlip(f.options).catch(error => assert.match(error.message, /Position or bin changed/));
    assert.equal(stale,false);
    assert.equal(f.sends.length,0);
    assert.equal(f.store.prepare('SELECT COUNT(*) n FROM attempts').get().n, 0);
  }
});

test('expired attempts unlock the same sequence only after final history checks; confirmed-unfinalized stays pending', async ctx => {
  const {rpc, options, store, sends} = fixture(ctx);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-expired-'));
  ctx.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const reconcile = () => reconcileFlips(rpc,root,()=>{},assert.fail,store);
  rpc.getSignatureStatuses = processed;
  await runFlip(options);
  await reconcile();
  await runFlip(options);
  assert.equal(sends.length, 1);
  const height = rpc.getBlockHeight;
  rpc.getSignatureStatuses = async () => ({value: [null]});
  rpc.getBlockHeight = async () => 283;
  rpc.getTransaction = async () => null;
  await reconcile();
  assert.equal(store.prepare('SELECT state FROM attempts').get().state,'expired');
  rpc.getBlockHeight = height;
  rpc.getSignatureStatuses = processed;
  options.t.source_observed_at = new Date().toISOString();
  await runFlip(options);
  assert.equal(sends.length, 2);
  assert.notEqual(sends[0].sig, sends[1].sig);
  assert.deepEqual(store.prepare('SELECT seq FROM attempts ORDER BY rowid').all().map(r => r.seq), [1,1]);
});

test('a missing pre-sign blockhash is refreshed once and the retry simulates before signing', async ctx => {
  const {options, rpc, blocks, simulations, sends, store} = fixture(ctx);
  const simulate = rpc.simulateTransaction;
  rpc.simulateTransaction = async (tx, opts) => {
    const result = await simulate(tx, opts);
    if (!opts.replaceRecentBlockhash && simulations.length === 1) result.value.err = 'BlockhashNotFound';
    return result;
  };
  rpc.getSignatureStatuses = async () => ({value: [{confirmationStatus: 'processed', err: null}]});
  await runFlip(options);
  assert.equal(blocks.length, 2);
  assert.equal(simulations.length, 2);
  assert.ok(blocks[1].minContextSlot > simulations[0].options.minContextSlot);
  assert.notEqual(simulations[0].tx.message.recentBlockhash, simulations[1].tx.message.recentBlockhash);
  assert.equal(sends.length, 1);
  assert.equal(VersionedTransaction.deserialize(sends[0].bytes).message.recentBlockhash, simulations[1].tx.message.recentBlockhash);
  assert.equal(store.prepare('SELECT state FROM attempts').get().state, 'pending');
});

test('a lagging send RPC can receive the same signature again, but a signature mismatch stops sends', async ctx => {
  const {options, store, rpc, sends, blocks} = fixture(ctx);
  const send = rpc.sendRawTransaction;
  rpc.sendRawTransaction = async (...args) => {
    await send(...args);
    if (sends.length === 1) throw Error('Simulation failed. Message: Blockhash not found.');
    return 'different';
  };
  await assert.rejects(runFlip(options), /signature mismatch/);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0].bytes, sends[1].bytes);
  assert.equal(blocks.length, 1);
  const row = store.prepare('SELECT * FROM attempts').get();
  assert.equal(row.state, 'pending');
  assert.equal(row.sig, sends[0].sig);
  assert.match(row.send_error, /signature mismatch/);
});

test('a failed journal write prevents all broadcasts', async ctx => {
  const {options, store, sends} = fixture(ctx);
  store.exec("CREATE TRIGGER reject BEFORE INSERT ON attempts BEGIN SELECT RAISE(ABORT, 'write failed'); END");
  await assert.rejects(runFlip(options), /write failed/);
  assert.equal(sends.length, 0);
});

test('cannot submit when preparation loses authority or the instruction fails simulation', async ctx => {
  for (const err of ['BlockhashNotFound', {InstructionError: [2, 'Custom']}]) {
    const {rpc, options, sends, blocks, store} = fixture(ctx);
    const simulate = rpc.simulateTransaction;
    rpc.simulateTransaction = async (tx, opts) => opts.replaceRecentBlockhash ? simulate(tx, opts) : {value: {err}};
    await assert.rejects(runFlip(options), /Flip preflight/);
    assert.equal(blocks.length, err === 'BlockhashNotFound' ? 2 : 1);
    assert.equal(sends.length, 0);
    assert.equal(store.prepare('SELECT count(*) n FROM attempts').get().n, 0);
  }
  const {options, sends, store} = fixture(ctx);
  options.canSubmit = () => false;
  await runFlip(options);
  assert.equal(sends.length, 0);
  assert.equal(store.prepare('SELECT count(*) n FROM attempts').get().n, 0);
});

test('unsatisfiable dust is diagnosed and rejected, never waived', async ctx => {
  const {options, store, sends} = fixture(ctx, '500000');
  await assert.rejects(runFlip(options), /Unsafe net transfer: dust/);
  assert.match(store.prepare('SELECT reason FROM flip_errors').get().reason, /x=500000 original=60713 best=\d+ limit=0/);
  assert.equal(sends.length, 0);
});

for (const [reason, change, rejection] of [
  ['close marker', f => { f.guards.closeFree = false; }],
  ['exit signal', f => { f.guards.live = false; }],
  ['stale observation', f => { f.options.t.source_observed_at = new Date(Date.now() - 16000).toISOString(); }],
  ['moved bin', f => f.setBin(-542), /Position or bin changed/],
  ['changed ask inventory', f => f.setX('30605690971'), /Position or bin changed/],
  ['insufficient gas', f => { f.accounts.get(f.options.p.owner_wallet).lamports = 150000000; }],
  ['near expiry', f => { f.rpc.getBlockHeight = async () => 249; }, /near expiry/],
  ['status unavailable', f => { f.rpc.getSignatureStatuses = async () => { throw Error('offline'); }; }, /offline/],
]) {
  test(`stop rebroadcast on ${reason}; do not replace the pending signature`, async ctx => {
    const f = fixture(ctx);
    f.options.sleep = async () => change(f);
    if (rejection) await assert.rejects(runFlip(f.options), rejection);
    else await runFlip(f.options);
    assert.equal(f.sends.length, 1);
    const rows = f.store.prepare('SELECT sig,state FROM attempts').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'pending');
    assert.equal(rows[0].sig, f.sends[0].sig);
  });
}
