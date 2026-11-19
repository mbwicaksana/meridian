import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createGmgnAdmission } from '../gmgn-admission.js';
import { createGmgnTransport } from '../tools/gmgn.js';

const partition = 'b'.repeat(64);
const epoch = 1_800_000_000_000;

if (process.send) {
  let wall = epoch, mono = 1000;
  const gate = createGmgnAdmission({ rootDir: process.argv[2], partition, pollMs: 2, lockTimeoutMs: 100,
    random: () => 0, clock: { now: () => wall, monotonic: () => mono, bootId: 'workers' } });
  let lease, lock;
  let backoff;
  process.on('message', async ({ id, op, data }) => {
    try {
      let result;
      if (op === 'time') { wall = data.wall; mono = data.mono; }
      else if (op === 'acquire') { lease = await gate.acquire(data); result = { id: lease.id, probe: lease.probe, dispatchedAt: lease.dispatchedAt }; }
      else if (op === 'probeTransport') {
        const transport = createGmgnTransport({ admission: gate, now: () => wall,
          getSettings: () => ({ baseUrl: 'https://gmgn.invalid', requestDelayMs: 0, maxRetries: 1 }),
          getKey: () => 'synthetic-worker', fetchImpl: async () => new Response('{}', { status: 502 }),
          wait: async () => new Promise(resolve => { backoff = resolve; }) });
        result = await transport.fetch('/v1/market/token_top_holders');
      } else if (op === 'backoff') result = Boolean(backoff);
      else if (op === 'release') { await lease.release(data); }
      else if (op === 'lock') {
        lock = new DatabaseSync(path.join(process.argv[2], '.gmgn-admission', `${partition}.sqlite`));
        lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      } else if (op === 'unlock') { lock.exec('ROLLBACK'); lock.close(); lock = null; }
      else result = await gate[op](data);
      process.send({ id, result });
    } catch (err) { process.send({ id, error: { code: err.code, message: err.message, retry_at: err.retry_at, source: err.source } }); }
  });
} else {
  async function fixture(t) {
    const rootDir = await fs.mkdtemp('/tmp/v290-admission-process-');
    const children = [];
    t.after(async () => {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? null : once(child, 'close')));
      await fs.rm(rootDir, { recursive: true, force: true });
    });
    const worker = () => {
      const child = fork(new URL(import.meta.url), [rootDir], { env: {}, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      children.push(child);
      const pending = new Map();
      let next = 0;
      child.on('message', ({ id, result, error }) => {
        const waiter = pending.get(id); if (!waiter) return;
        pending.delete(id); clearTimeout(waiter.timer);
        if (error) waiter.reject(Object.assign(new Error(error.message), error)); else waiter.resolve(result);
      });
      child.on('exit', () => { for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error('worker exited')); } pending.clear(); });
      return {
        child,
        request(op, data) {
          return new Promise((resolve, reject) => {
            const id = ++next;
            const timer = setTimeout(() => { pending.delete(id); reject(new Error(`worker timed out: ${op}`)); }, 10000);
            pending.set(id, { resolve, reject, timer });
            child.send({ id, op, data });
          });
        },
        async kill() { const done = once(child, 'exit'); child.kill('SIGKILL'); await done; },
      };
    };
    return { rootDir, worker };
  }
  const time = (worker, ms, wall = epoch + ms) => worker.request('time', { wall, mono: 1000 + ms });
  async function queued(worker, count) {
    for (let i = 0; i < 500; i++) {
      if ((await worker.request('status')).queued === count) return;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.fail('queue did not reach expected count');
  }

  test('three processes share strict weighted FIFO and never steal live occupancy', async t => {
    const h = await fixture(t), a = h.worker(), b = h.worker(), c = h.worker();
    await Promise.all([a, b, c].map(w => w.request('status')));
    const first = a.request('acquire', { weight: 5, minDelayMs: 0 });
    await queued(b, 1);
    const second = b.request('acquire', { weight: 5, minDelayMs: 0 });
    await queued(c, 2);
    const third = c.request('acquire', { weight: 1, minDelayMs: 0 });
    await queued(a, 3);
    await Promise.all([a, b, c].map(w => time(w, 1250)));
    const one = await first;
    assert.equal(one.dispatchedAt, epoch + 1250);
    await Promise.all([a, b, c].map(w => time(w, 2500)));
    assert.equal((await c.request('status')).active, true);
    assert.equal((await c.request('status')).queued, 2);
    await a.request('release', { type: 'failure' });
    const two = await second;
    assert.equal(two.dispatchedAt - one.dispatchedAt, 1250);
    await b.request('release', { type: 'success' });
    assert.equal((await a.request('status')).tokens, 0);
    await Promise.all([a, b, c].map(w => time(w, 2750)));
    assert.equal((await third).dispatchedAt - two.dispatchedAt, 250);
    await c.request('release', { type: 'success' });
  });

  test('restart keeps cooldown; dead recovery probe waits 30 seconds and exactly one replacement probes', async t => {
    const h = await fixture(t), a = h.worker(), b = h.worker();
    await a.request('defer', { retry_at: epoch + 2000, source: 'retry_after' });
    await a.kill();
    const c = h.worker();
    await assert.rejects(c.request('preflight'), { code: 'deferred_rate_limit' });
    await Promise.all([b, c].map(w => time(w, 2000)));
    const probe = await b.request('acquire', { weight: 5, minDelayMs: 0 });
    assert.equal(probe.probe, true);
    await assert.rejects(c.request('acquire', { weight: 1, minDelayMs: 0 }), { code: 'deferred_rate_limit', source: 'recovery_probe' });
    await b.kill();
    const status = await c.request('status');
    assert.equal(status.active, false);
    assert.equal(status.tokens, 0, 'dead probe reservation is never refunded');
    assert.equal(status.retry_at, epoch + 32000);
    await time(c, 31999);
    await assert.rejects(c.request('preflight'), { code: 'deferred_rate_limit' });
    await time(c, 32000);
    assert.equal((await c.request('acquire', { weight: 1, minDelayMs: 0 })).probe, true);
    await c.request('release', { type: 'success' });
    assert.equal((await c.request('preflight')).blocked, false);
  });

  test('dead queued owner cannot starve FIFO, dead ordinary owner never refunds weight', async t => {
    const h = await fixture(t), a = h.worker(), b = h.worker();
    await a.request('status');
    const abandoned = a.request('acquire', { weight: 5, minDelayMs: 0 });
    const rejected = assert.rejects(abandoned, /worker exited/);
    await queued(b, 1); await a.kill(); await rejected;
    assert.equal((await b.request('status')).queued, 0);
    await time(b, 1250);
    await b.request('acquire', { weight: 5, minDelayMs: 0 });
    await b.kill();
    const c = h.worker(); await time(c, 1250);
    const status = await c.request('status');
    assert.equal(status.active, false); assert.equal(status.tokens, 0);
    const next = c.request('acquire', { weight: 1, minDelayMs: 0 });
    await queued(c, 1); await time(c, 1500);
    assert.equal((await next).dispatchedAt, epoch + 1500);
    await c.request('release', { type: 'success' });
  });

  test('SQLite contention is asynchronous and bounded; owner death releases only database lock', async t => {
    const h = await fixture(t), a = h.worker();
    await a.request('status'); await a.request('lock');
    const gate = createGmgnAdmission({ rootDir: h.rootDir, partition, lockTimeoutMs: 70, pollMs: 2 });
    t.after(() => gate.close());
    let beats = 0;
    const heartbeat = setInterval(() => beats++, 2);
    const started = performance.now();
    await assert.rejects(gate.preflight(), { code: 'gmgn_admission_busy' });
    clearInterval(heartbeat);
    assert.ok(beats >= 5, 'contended SQLite must not synchronously sleep on event loop');
    assert.ok(performance.now() - started < 1000);
    await a.kill();
    assert.equal((await gate.status()).active, false);
  });

  test('PID reuse requires matching process birth and corrupted logical record never resets', async t => {
    const h = await fixture(t), a = h.worker();
    await a.request('status'); await time(a, 1250);
    await a.request('acquire', { weight: 5, minDelayMs: 0 });
    const file = path.join(h.rootDir, '.gmgn-admission', `${partition}.sqlite`);
    const db = new DatabaseSync(file);
    const value = JSON.parse(db.prepare('SELECT value FROM admission').get().value);
    value.active.owner.birth = '0';
    const raw = JSON.stringify(value);
    db.prepare('UPDATE admission SET value=?, digest=?').run(raw, createHash('sha256').update(raw).digest('hex'));
    assert.equal((await a.request('status')).active, false, 'different birth is not the original owner');
    assert.equal((await a.request('status')).tokens, 0);
    db.prepare('UPDATE admission SET value=?').run('{}');
    db.close();
    await assert.rejects(a.request('status'), { code: 'gmgn_admission_state' });
  });

  test('cancelled FIFO ticket is eventually removed after contended cleanup without stealing live lock', async t => {
    const h = await fixture(t), locker = h.worker();
    const gate = createGmgnAdmission({ rootDir: h.rootDir, partition, lockTimeoutMs: 30, pollMs: 2,
      clock: { now: () => epoch, monotonic: () => 1000, bootId: 'workers',
        sleep: (_ms, signal) => new Promise(resolve => {
          if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true });
        }) } });
    t.after(() => gate.close());
    const abort = new AbortController();
    const pending = gate.acquire({ weight: 5, minDelayMs: 0, signal: abort.signal });
    const cancelled = assert.rejects(pending, { code: 'gmgn_admission_cancelled' });
    await queued(locker, 1); await locker.request('lock');
    abort.abort(); await cancelled;
    await assert.rejects(gate.close(), { code: 'gmgn_admission_busy' });
    await locker.request('unlock');
    await queued(locker, 0);
    await gate.close();
  });

  test('failed defer under contention cannot lose provider reset when the settled lease releases', async t => {
    const h = await fixture(t), locker = h.worker();
    let elapsed = 0;
    const gate = createGmgnAdmission({ rootDir: h.rootDir, partition, lockTimeoutMs: 30, pollMs: 2,
      clock: { now: () => epoch + elapsed, monotonic: () => 1000 + elapsed, bootId: 'workers' } });
    t.after(() => gate.close());
    await gate.status(); elapsed = 1250;
    const lease = await gate.acquire({ weight: 5, minDelayMs: 0 });
    await locker.request('lock');
    const reset = { retry_at: epoch + 86400000, source: 'body_reset_at' };
    await assert.rejects(lease.defer(reset), { code: 'gmgn_admission_busy' });
    await locker.request('unlock');
    await lease.release({ type: 'failure' });
    await assert.rejects(gate.preflight(), { code: 'deferred_rate_limit', retry_at: reset.retry_at });
  });

  test('settled probe release retries persistence after lock contention without reopening optimistically', async t => {
    const h = await fixture(t), locker = h.worker();
    let elapsed = 0;
    const gate = createGmgnAdmission({ rootDir: h.rootDir, partition, lockTimeoutMs: 30, pollMs: 2, random: () => 0,
      clock: { now: () => epoch + elapsed, monotonic: () => 1000 + elapsed, bootId: 'workers' } });
    t.after(() => gate.close());
    await gate.defer({ retry_at: epoch + 2000, source: 'retry_after' }); elapsed = 2000;
    const lease = await gate.acquire({ weight: 5, minDelayMs: 0 });
    await locker.request('lock');
    await assert.rejects(lease.release({ type: 'failure' }), { code: 'gmgn_admission_busy' });
    await assert.rejects(gate.close(), { code: 'gmgn_admission_busy' });
    await locker.request('unlock');
    let state;
    for (let i = 0; i < 500; i++) {
      state = await gate.status(); if (!state.active) break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.equal(state.active, false); assert.equal(state.blocked, true);
    assert.equal(state.retry_at, epoch + 32000);
  });

  test('same-boot restart with forward/backward wall shifts neither refills nor expires ban', async t => {
    const h = await fixture(t), a = h.worker();
    await a.request('defer', { retry_at: epoch + 60000, source: 'body_reset_at' });
    await a.kill();
    const b = h.worker(); await time(b, 0, epoch + 3600000);
    const forward = await b.request('status');
    assert.equal(forward.tokens, 0); assert.equal(forward.retry_at, epoch + 3660000);
    await b.kill();
    const c = h.worker(); await time(c, 0, epoch - 3600000);
    const backward = await c.request('status');
    assert.equal(backward.tokens, 0); assert.equal(backward.blocked, true);
    assert.equal(backward.retry_at, forward.retry_at, 'rollback must preserve later known absolute reset too');
  });

  test('dead transport owner between probe retries transfers role only after terminal backoff', async t => {
    const h = await fixture(t), a = h.worker(), b = h.worker();
    await a.request('defer', { retry_at: epoch + 2000, source: 'retry_after' });
    await Promise.all([a, b].map(w => time(w, 2000)));
    const pending = a.request('probeTransport');
    const dead = assert.rejects(pending, /worker exited/);
    for (let i = 0; i < 500 && !await a.request('backoff'); i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(await a.request('backoff'), true);
    await assert.rejects(b.request('acquire', { weight: 1, minDelayMs: 0 }), { code: 'deferred_rate_limit', source: 'recovery_probe' });
    await a.kill(); await dead;
    const status = await b.request('status');
    assert.equal(status.tokens, 0, 'failed heavy probe remains charged after owner death');
    assert.equal(status.retry_at, epoch + 32000);
    await time(b, 31999);
    await assert.rejects(b.request('preflight'), { code: 'deferred_rate_limit' });
    await time(b, 32000);
    assert.equal((await b.request('acquire', { weight: 1, minDelayMs: 0 })).probe, true);
    await b.request('release', { type: 'success' });
    assert.equal((await b.request('status')).blocked, false);
  });
}
