import assert from 'node:assert/strict';
import test from 'node:test';
import BN from 'bn.js';
import bs58 from 'bs58';
import {
  ComputeBudgetInstruction, ComputeBudgetProgram, Connection, Keypair, SYSVAR_CLOCK_PUBKEY,
  TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import {AccountLayout, MintLayout, NATIVE_MINT, TOKEN_PROGRAM_ID} from '@solana/spl-token';
import {
  createProgram, decodeAccount, getAccountDiscriminator, getBinArrayIndexesCoverage,
  getBinArrayKeysCoverage, getBinFromBinArray,
} from '@meteora-ag/dlmm';
import {openJournal} from '../tools/flip-audit.js';
import {prepareFlip, runFlip} from '../tools/flip-live.js';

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
  assert.equal(sends.length, 3);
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
  assert.deepEqual(evidence.broadcasts.map(v => v.outcome), ['Error', 'accepted', 'accepted']);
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
