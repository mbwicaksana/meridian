import BN from 'bn.js';
import {setTimeout as delay} from 'node:timers/promises';
import {PublicKey, SYSVAR_CLOCK_PUBKEY, Transaction, TransactionMessage, VersionedTransaction} from '@solana/web3.js';
import {NATIVE_MINT, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction} from '@solana/spl-token';
import bs58 from 'bs58';
import {openJournal,observe,publish,collectReceipt,snapshot} from './flip-audit.js';
import {
  applyDeployPriorityFee, boundedDeployPriorityFeeObservations, deployWritableAccountKeys,
  selectDeployPriorityFeeMicroLamports, withDeployRpcTimeout,
} from '../deploy-transaction-reliability.js';

// Relative delays. The original observation's 15s deadline still bounds every send.
const FLIP_SEND_DELAYS_MS = [0, 800, 1200, 2000, 3000];
const SLOT_RETRY_DELAYS_MS = [250, 450, 800];
const MIN_REMAINING_BLOCKS = 20;
const DUST_DENOMINATOR = 1_000_000;

function bankBehind(error) {
  // web3.js strips the JSON-RPC code from simulateTransaction errors.
  return Number(error?.code) === -32016 || /minimum context slot/i.test(error?.message ?? '');
}

// A load-balanced endpoint may route consecutive confirmed reads to different
// banks. Wait for the slower bank instead of chasing a newer slot or lowering it.
// Only unsigned simulations and reads go here, never a transaction broadcast.
async function retrySlot(stage, request, retry) {
  for (let round = 0; ; round++) {
    try {
      return await request();
    } catch (error) {
      if (!bankBehind(error)) throw error;
      if (round >= SLOT_RETRY_DELAYS_MS.length) {
        throw Object.assign(new Error('Minimum context slot not reached'), {code: -32016, flipStage: stage});
      }
      await retry.sleep(SLOT_RETRY_DELAYS_MS[round]);
      if (!retry.valid()) throw Object.assign(new Error('Flip observation superseded'), {code: 'flip_superseded'});
      retry.counts[stage] = (retry.counts[stage] ?? 0) + 1;
    }
  }
}

export function eligible(p,t,c,stop,anchor,count){
  const cap=p?.filter_snapshot?.observed?.market_cap,age=p?.token_age_hours_at_deploy;
  const at=Date.parse(t.source_observed_at),b=t.active_bin;
  if(c?.mode!=='live'||!p||p.closed!==false||p.pending_close_trigger||p.close_intent_active||p.strategy!=='bid_ask'||p.amount_x!==0||
    t.price_missing||t.price_missing_raw||t.deposits_missing||t.deposits_missing_raw||t.pnl_fallback||t.valuation_complete===false||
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
const busy=new Map(),next=new Map();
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
          if(row.state==='failed')next.set(row.id,Date.now()+60000);
          // Expiry already required a finalized height margin and two status
          // checks plus transaction history. Allow a fresh eligible tick now.
          else next.delete(row.id);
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
// Coalesce overlapping polls by position lifecycle. A moved bin must get a new
// plan from its own validated observation, never a retargeted old transaction.
export async function runFlip(options) {
  const {p, t} = options;
  const id = p.position + ':' + p.deployed_at;
  const at = Date.parse(t.source_observed_at);
  if (!Number.isFinite(at) || at > Date.now() || Date.now() < next.get(id)) return;
  const running = busy.get(id);
  if (running) {
    if (at > running.at && !running.signed) {
      running.at = at;
      running.latest = options;
    }
    return;
  }
  const work = {at, latest: options, signed: false};
  busy.set(id, work);
  try {
    while (work.latest && !work.signed) {
      const tick = work.latest;
      work.latest = null;
      try {
        await executeFlip(id, work, tick);
      } catch (error) {
        // The failed preparation has already been journaled. Only drain a
        // newer poll immediately for a bin change or a transient bank lag.
        if (!work.latest || work.signed || (!bankBehind(error) && error?.message !== 'Position or bin changed')) throw error;
      }
    }
  } finally {
    busy.delete(id);
  }
}

async function executeFlip(id, work, {rpc, wallet, p, t, c, stop, current, reserve, canSubmit, store, sleep = delay}) {
  if (process.env.DRY_RUN === 'true' || wallet.publicKey.toString() !== p.owner_wallet ||
      !Number.isFinite(reserve) || reserve < 0) return;
  let stage = 'journal', signature;
  let inFlight = true;
  try {
    store ??= (db ??= openJournal());
    const row = store.prepare("SELECT * FROM attempts WHERE id=? AND state IN ('pending','done') ORDER BY seq DESC LIMIT 1").get(id);
    if (row?.state === 'pending') return;
    const n = row?.seq ?? 0, anchor = row?.bin ?? p.bin_range?.max;
    const valid = () => inFlight && (!work.latest || work.latest.t.active_bin === t.active_bin) &&
      process.env.DRY_RUN !== 'true' && eligible(p,t,c,stop,anchor,n) && current() === true;
    if (!valid()) return;
    stage = 'prepare';
    const {tx,block,amount,dust,verify,details} = await withDeployRpcTimeout(() => prepareFlip(rpc,p,t.active_bin,{valid,sleep}), {
      message: 'Flip preparation timeout',
    });
    if (!valid()) return;
    const recheck = () => withDeployRpcTimeout(verify, {timeoutMs: 3000, message: 'Flip verification timeout'});
    const authorized = proof => proof.balance >= reserve * 1e9 + 10_000_000 && canSubmit() === true && valid();
    const proof = await recheck();
    if (!authorized(proof)) return;
    tx.sign([wallet]);
    const sig = bs58.encode(tx.signatures[0]), raw = tx.serialize();
    const evidence = {
      anchor, drop_pct: 100 * (1 - (1 + p.bin_step / 10000) ** (t.active_bin - anchor)),
      from: t.active_bin + 1, to: p.bin_range.max, config: c, before: snapshot(t), ...details, broadcasts: [],
    };
    stage = 'journal';
    store.prepare("INSERT INTO attempts(id,seq,bin,sig,expiry,state,amount,dust,created,evidence) VALUES(?,?,?,?,?,'pending',?,?,?,?)")
      .run(id, n + 1, t.active_bin, sig, block.lastValidBlockHeight, amount, dust, Date.now(), JSON.stringify(evidence));
    signature = sig;
    work.signed = true;
    await broadcastFlip({rpc,raw,sig,proof,store,evidence,valid,recheck,authorized,sleep});
  } catch (e) {
    if (e?.code === 'flip_superseded') return;
    const reason = flipError(e);
    // A newer observation can supersede a lagging bank or a moved bin. Do not
    // suppress the next five polls. Other failures retain the 15s backoff.
    if (!signature && reason !== 'Position or bin changed' && !bankBehind(e)) next.set(id, Date.now() + 15000);
    if (signature) store.prepare('UPDATE attempts SET send_error=? WHERE sig=?').run(reason,signature);
    else if (stage === 'prepare') store.prepare('INSERT INTO flip_errors VALUES(?,?,?,?,?)').run(id,Date.now(),e?.flipStage ?? stage,reason,t.active_bin);
    throw e;
  } finally {
    inFlight = false;
  }
}

export function flipError(e) {
  const message = String(e?.message ?? '');
  if (bankBehind(e)) return 'context_slot_behind';
  if (/^(Position or bin changed|Invalid ask inventory|Unsafe net transfer|Unexpected rebalance instructions|Unsafe rebalance limits|Unsupported flip transaction|Flip preflight|Flip signature mismatch|Flip (?:send|verification|status|preparation) timeout|Flip blockhash)/.test(message)) return message.slice(0,250);
  if (/blockhash ?not ?found/i.test(message)) return 'BlockhashNotFound';
  if (/simulation failed/i.test(message)) return 'simulation_failed';
  if (Number(e?.code) === 429 || /429|rate limit/i.test(message)) return 'rate_limited';
  return String(e?.code ?? e?.name ?? 'Error');
}

// The journal owns resolution. Neither an RPC acceptance nor a timeout permits
// another signature. A retry sends the very same bytes while still authorized.
async function broadcastFlip({rpc, raw, sig, proof, store, evidence, valid, recheck, authorized, sleep}) {
  for (const [round, wait] of FLIP_SEND_DELAYS_MS.entries()) {
    if (round) {
      await sleep(wait);
      if (!valid()) return;
      const status = await withDeployRpcTimeout(() => rpc.getSignatureStatuses([sig], {searchTransactionHistory: true}), {
        timeoutMs: 3000, message: 'Flip status timeout',
      });
      if (status.value[0] !== null || !valid()) return;
      proof = await recheck();
      if (!authorized(proof) || !store.prepare("SELECT 1 FROM attempts WHERE sig=? AND state='pending'").get(sig)) return;
    }
    const event = {at: Date.now(), slot: proof.slot, block_height: proof.height};
    evidence.broadcasts.push(event);
    try {
      const result = await withDeployRpcTimeout(() => rpc.sendRawTransaction(raw, {
        skipPreflight: false, preflightCommitment: 'confirmed', minContextSlot: proof.slot, maxRetries: 0,
      }), {timeoutMs: 5000, message: 'Flip send timeout'});
      if (result !== sig) throw Error('Flip signature mismatch');
      event.outcome = 'accepted';
    } catch (e) {
      const message = String(e?.message ?? '');
      if (/already (?:been )?(?:processed|confirmed)/i.test(message)) {
        event.outcome = 'already_processed';
        return;
      }
      event.outcome = flipError(e);
      // web3 labels even a lagging RPC bank as a simulation failure. Never
      // rebuild after signing; only the original bytes can go to a fresher bank.
      const lagging = event.outcome === 'BlockhashNotFound' || event.outcome === 'context_slot_behind';
      if (event.outcome === 'rate_limited' || (!lagging && /signature mismatch|simulation failed|preflight/i.test(message)) || round === FLIP_SEND_DELAYS_MS.length - 1) throw e;
    } finally {
      store.prepare('UPDATE attempts SET evidence=? WHERE sig=?').run(JSON.stringify(evidence),sig);
    }
  }
}

// At a fixed BidAsk slope the allocation is monotone in the integer intercept.
// Only adjust it when the SDK's original residual exceeds one ppm of inventory.
export function planFlipDeposit(sdk, x, b, max, binStep) {
  const one = new BN(1), width = new BN(max - b), active = new BN(b), step = new BN(binStep);
  const params = sdk.buildLiquidityStrategyParameters(x, new BN(0), one, width, step, true, active,
    sdk.getLiquidityStrategyParameterBuilder(sdk.StrategyType.BidAsk));
  const residual = offset => x.sub(sdk.getAmountInBinsAskSide(active, step, one, width, params.deltaX, params.x0.addn(offset))
    .reduce((total, bin) => total.add(bin.amountX), new BN(0)));
  const original = residual(0), limit = x.divn(DUST_DENOMINATOR);
  let offset = 0, dust = original;
  if (original.gt(limit) && params.deltaX.gtn(0)) {
    // A width-sized offset already adds at least one whole slope step.
    let low = 1, high = max - b;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2), remaining = residual(mid);
      if (remaining.isNeg()) {
        high = mid - 1;
      } else {
        offset = mid;
        dust = remaining;
        low = mid + 1;
      }
    }
  }
  if (dust.isNeg() || dust.gt(limit) || !params.deltaX.gtn(0)) {
    throw Error(`Unsafe net transfer: dust x=${x} original=${original} best=${dust} limit=${limit}`);
  }
  const deposit = {...params, x0: params.x0.addn(offset), minDeltaId: one, maxDeltaId: width, favorXInActiveBin: true};
  return {deposit, original, dust, offset};
}

// Read the pair, position, bin arrays and gas balance from a single confirmed bank.
async function readFlipState(sdk, rpc, pool, key, p, b, minContextSlot) {
  const {program, pubkey} = pool, {min, max} = p.bin_range, owner = new PublicKey(p.owner_wallet);
  const arrays = sdk.getBinArrayKeysCoverage(new BN(min), new BN(max), pubkey, program.programId);
  const keys = [pubkey, key, owner, SYSVAR_CLOCK_PUBKEY, ...arrays];
  const {context, value} = await rpc.getMultipleAccountsInfoAndContext(keys, {commitment: 'confirmed', minContextSlot});
  const [pair, account, wallet, clock, ...bins] = value;
  if (!Number.isSafeInteger(context.slot) || context.slot < minContextSlot || value.length !== keys.length ||
      ![pair,account,...bins].every(a => a?.owner?.equals(program.programId)) || !Number.isSafeInteger(wallet?.lamports)) {
    throw Error('Invalid ask inventory: incomplete account snapshot');
  }
  const lb = sdk.decodeAccount(program,'lbPair',pair.data), pos = sdk.wrapPosition(program,key,account);
  if (lb.activeId !== b || lb.binStep !== p.bin_step || lb.tokenXMint.toString() !== p.base_mint || !lb.tokenYMint.equals(NATIVE_MINT) ||
      !pos.owner().equals(owner) || !pos.lbPair().equals(pubkey) || !pos.lowerBinId().eqn(min) || !pos.upperBinId().eqn(max)) {
    throw Error('Position or bin changed');
  }
  const map = new Map(bins.map((a, i) => {
    const array = sdk.decodeAccount(program,'binArray',a.data);
    if (!array.lbPair.equals(pubkey) || !sdk.deriveBinArray(pubkey,array.index,program.programId)[0].equals(arrays[i])) {
      throw Error('Invalid ask inventory: bin array mismatch');
    }
    return [arrays[i].toBase58(), array];
  }));
  const d = await sdk.default.processPosition(program, lb, sdk.ClockLayout.decode(clock.data), pos, pool.tokenX.mint,
    pool.tokenY.mint, pool.rewards[0]?.mint, pool.rewards[1]?.mint, map);
  const asks = d.positionBinData.filter(bin => bin.binId > b);
  const x = asks.reduce((sum, v) => sum.add(new BN(v.positionXAmount)), new BN(0));
  if (asks.length !== max - b || !x.gtn(0) || asks.some(v => !new BN(v.positionYAmount).isZero())) throw Error('Invalid ask inventory');
  return {d, x, account: account.data, slot: context.slot, balance: wallet.lamports};
}

export async function prepareFlip(rpc, p, b, {valid = () => true, sleep = delay} = {}) {
  const retry = {valid, sleep, counts: {}};
  const sdk = await import('@meteora-ag/dlmm');
  const owner = new PublicKey(p.owner_wallet), key = new PublicKey(p.position);
  // Scope this adapter to a single SDK builder. Its CU probe omits the ATA
  // setup from rebalancePositionInstruction. Simulate both idempotent creates
  // in the probe; the exact final transaction is simulated below on the real RPC.
  const sdkRpc = Object.create(rpc);
  const pool = await sdk.default.create(sdkRpc, new PublicKey(p.pool), {skipSolWrappingOperation: true});
  const {min, max} = p.bin_range;
  if (b < min || b >= max || max - min + 1 > sdk.MAX_BINS_PER_POSITION.toNumber() ||
      pool.lbPair.activeId !== b || pool.lbPair.binStep !== p.bin_step ||
      pool.tokenX.publicKey.toString() !== p.base_mint || !pool.tokenY.publicKey.equals(NATIVE_MINT)) {
    throw Error('Position or bin changed');
  }
  const initial = await readFlipState(sdk, rpc, pool, key, p, b, 0);
  const {d, x} = initial;
  const {deposit, original, dust, offset} = planFlipDeposit(sdk, x, b, max, p.bin_step);
  const sim = await pool.simulateRebalancePosition(key, d, false, false, [deposit],
    [{minBinId: new BN(b + 1), maxBinId: new BN(max), bps: new BN(10000)}]);
  if (sim.rebalancePosition.lbPair.activeId !== b) throw Error('Position or bin changed');
  const s = sim.simulationResult;
  // SDK actual amounts are NET wallet transfers, not gross redistribution.
  for (const field of ['actualAmountXDeposited','actualAmountYDeposited','actualAmountYWithdrawn','amountYDeposited','rentalCostLamports']) {
    if (!s[field].isZero()) throw Error(`Unsafe net transfer: ${field}=${s[field]}`);
  }
  if (!s.amountXDeposited.gtn(0) || !s.amountXDeposited.add(s.actualAmountXWithdrawn).eq(x) ||
      !s.actualAmountXWithdrawn.eq(dust) || dust.muln(DUST_DENOMINATOR).gt(x)) {
    throw Error(`Unsafe net transfer: X mismatch x=${x} deposited=${s.amountXDeposited} withdrawn=${s.actualAmountXWithdrawn} expected_dust=${dust}`);
  }
  sdkRpc.simulateTransaction = (probe, options) => {
    if (!options?.replaceRecentBlockhash || options.sigVerify !== false) return rpc.simulateTransaction(probe, options);
    const message = TransactionMessage.decompile(probe.message);
    const last = message.instructions.at(-1);
    if (message.instructions.length !== 2 || !last.programId.equals(pool.program.programId) ||
        pool.program.coder.instruction.decode(last.data)?.name !== 'rebalanceLiquidity') return rpc.simulateTransaction(probe, options);
    const setup = [pool.tokenX, pool.tokenY].map(token => createAssociatedTokenAccountIdempotentInstruction(owner,
      getAssociatedTokenAddressSync(token.publicKey, owner, true, token.owner), owner, token.publicKey, token.owner));
    message.instructions.splice(1, 0, ...setup);
    return rpc.simulateTransaction(new VersionedTransaction(message.compileToV0Message()), {...options, minContextSlot: initial.slot});
  };
  const {initBinArrayInstructions, rebalancePositionInstruction: ix} = await pool.rebalancePosition(sim, new BN(0), owner, 0);
  const last = ix.at(-1), coder = pool.program.coder.instruction;
  const decoded = coder.decode(last.data);
  if (initBinArrayInstructions.length || !last.programId.equals(pool.program.programId) || decoded?.name !== 'rebalanceLiquidity') {
    throw Error('Unexpected rebalance instructions');
  }
  const limits = decoded.data.params;
  limits.shrinkMode = 3; // NoShrinkBoth; SDK defaults to ShrinkBoth.
  const add = limits.adds[0], remove = limits.removes[0];
  if (limits.activeId !== b || limits.maxActiveBinSlippage !== 0 || limits.shouldClaimFee || limits.shouldClaimReward ||
      !limits.maxDepositXAmount.isZero() || !limits.maxDepositYAmount.isZero() ||
      !limits.minWithdrawXAmount.eq(dust) || !limits.minWithdrawYAmount.isZero() ||
      limits.removes.length !== 1 || remove.minBinId !== b + 1 || remove.maxBinId !== max || remove.bps !== 10000 ||
      limits.adds.length !== 1 || add.minDeltaId !== 1 || add.maxDeltaId !== max - b || add.bitFlag !== 0 ||
      !add.x0.eq(deposit.x0) || !add.deltaX.eq(deposit.deltaX) || !add.deltaY.isZero() || !add.y0.isZero()) {
    throw Error('Unsafe rebalance limits');
  }
  last.data = coder.encode(decoded.name, decoded.data);
  // Add the bounded price to the instruction list before compiling the v0 message.
  const draft = new Transaction().add(...ix);
  const fees = await boundedDeployPriorityFeeObservations(() => rpc.getRecentPrioritizationFees({
    lockedWritableAccounts: deployWritableAccountKeys(draft),
  }));
  const price = selectDeployPriorityFeeMicroLamports(fees);
  applyDeployPriorityFee(draft, price);
  const {tx, block, blockSlot, simulationSlot, refreshes} = await simulateFlip(rpc, owner, draft.instructions, initial.slot, retry);
  let minContextSlot = simulationSlot;
  const verify = async () => {
    let floor = minContextSlot;
    // Recheck inventory as well if the height call needed time to catch up.
    const [fresh, height] = await retrySlot('verify', async () => {
      const [state, height] = await Promise.allSettled([
        readFlipState(sdk, rpc, pool, key, p, b, floor), rpc.getBlockHeight({commitment: 'confirmed', minContextSlot: floor}),
      ]);
      for (const read of [state, height]) {
        if (read.status === 'rejected' && !bankBehind(read.reason)) throw read.reason;
      }
      if (state.status === 'rejected') throw state.reason;
      floor = state.value.slot;
      if (height.status === 'rejected') throw height.reason;
      return [state.value, height.value];
    }, retry);
    if (!fresh.account.equals(initial.account) || !fresh.x.eq(x) || fresh.d.positionBinData.some((bin, i) =>
      bin.binId > b && bin.positionXAmount !== d.positionBinData[i].positionXAmount)) throw Error('Position or bin changed');
    if (!Number.isSafeInteger(height) || height < 0 || height + MIN_REMAINING_BLOCKS > block.lastValidBlockHeight) {
      throw Error('Flip blockhash near expiry');
    }
    minContextSlot = fresh.slot;
    return {slot: fresh.slot, balance: fresh.balance, height};
  };
  return {
    tx, block, amount: x.toString(), dust: dust.toString(), verify,
    details: {original_dust_raw: original.toString(), x0_adjustment: offset, priority_fee_micro_lamports: price,
      blockhash_slot: blockSlot, simulation_slot: simulationSlot, blockhash_refreshes: refreshes, slot_retries: retry.counts},
  };
}

async function simulateFlip(rpc, owner, instructions, minContextSlot, retry) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const {context, value: block} = await retrySlot('blockhash',
      () => rpc.getLatestBlockhashAndContext({commitment: 'confirmed', minContextSlot}), retry);
    if (!Number.isSafeInteger(context.slot) || context.slot < minContextSlot || !Number.isSafeInteger(block.lastValidBlockHeight)) {
      throw Error('Flip blockhash invalid');
    }
    const tx = new VersionedTransaction(new TransactionMessage({
      payerKey: owner, recentBlockhash: block.blockhash, instructions,
    }).compileToV0Message());
    if (tx.serialize().length > 1232 || tx.signatures.length !== 1) throw Error('Unsupported flip transaction');
    let simulation;
    try {
      simulation = await retrySlot('simulate', () => rpc.simulateTransaction(tx,
        {sigVerify: false, commitment: 'confirmed', minContextSlot: context.slot}), retry);
    } catch (e) {
      if (attempt || !/blockhash ?not ?found/i.test(e?.message)) throw e;
    }
    if (!attempt && (!simulation || simulation.value.err === 'BlockhashNotFound')) {
      await retry.sleep(400); // Only an actually missing hash justifies a refresh.
      if (!retry.valid()) throw Object.assign(new Error('Flip observation superseded'), {code: 'flip_superseded'});
      minContextSlot = context.slot + 1;
      continue;
    }
    const {context: simContext, value} = simulation;
    if (value.err !== null || !Number.isSafeInteger(simContext.slot) || simContext.slot < context.slot) {
      throw Error(`Flip preflight ${JSON.stringify(value.err)}`);
    }
    return {tx, block, blockSlot: context.slot, simulationSlot: simContext.slot, refreshes: attempt};
  }
}
