import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createGmgnAdmission } from '../gmgn-admission.js';
import { createGmgnTransport } from '../tools/gmgn.js';

const tick = ms => new Promise(resolve => setTimeout(resolve, ms ?? 2));
async function until(predicate) {
  for (let i = 0; i < 500; i++) { if (await predicate()) return; await tick(); }
  assert.fail('condition did not settle');
}
const partition = 'e'.repeat(64);
async function fixture(t, fetchImpl, { retries = 0, wait } = {}) {
  assert.equal(process.cwd(), '/work', 'isolated runner required');
  const rootDir = await fs.mkdtemp('/tmp/v290-transport-review-');
  let wall = 1_800_000_000_000, mono = 0;
  const timers = new Map();
  const cleanup = [];
  const clock = { now: () => wall, monotonic: () => mono, bootId: 'transport-review' };
  const advance = (ms, wallMs = ms, runTimers = true) => {
    mono += ms; wall += wallMs;
    if (runTimers) for (const [id, timer] of [...timers]) if (timer.at <= mono && timers.delete(id)) timer.fn();
  };
  const gate = createGmgnAdmission({ rootDir, partition, clock, random: () => 0, pollMs: 2, lockTimeoutMs: 20 });
  const transport = createGmgnTransport({ admission: gate, fetchImpl, now: clock.now,
    monotonic: clock.monotonic,
    getSettings: () => ({ baseUrl: 'https://gmgn.invalid', requestDelayMs: 0, maxRetries: retries }),
    getKey: () => 'synthetic-review', wait: wait || (async ms => advance(ms)),
    setTimer: (fn, ms) => { const id = {}; timers.set(id, { fn, at: mono + ms }); return id; },
    clearTimer: id => timers.delete(id),
  });
  await gate.status();
  t.after(async () => {
    for (const fn of cleanup) await fn();
    await until(async () => { const s = await gate.status(); return !s.active && !s.queued; });
    await gate.close(); await fs.rm(rootDir, { recursive: true, force: true });
  });
  return { gate, transport, advance, cleanup, now: clock.now, file: path.join(rootDir, '.gmgn-admission', `${partition}.sqlite`) };
}

test('contended header reset cannot release an unread or cancellation-ignoring body', async t => {
  let lock, bodyController, confirmCancel, calls = 0;
  const h = await fixture(t, async () => {
    calls++;
    lock = new DatabaseSync(h.file);
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return new Response(new ReadableStream({
      start(controller) { bodyController = controller; },
      cancel() { return new Promise(resolve => { confirmCancel = resolve; }); },
    }), { status: 429, headers: { 'Retry-After': '86400' } });
  });
  h.advance(1250);
  const request = h.transport.fetch('/v1/token/info').catch(error => error);
  h.cleanup.push(async () => {
    if (lock) { lock.exec('ROLLBACK'); lock.close(); lock = null; }
    confirmCancel?.(); if (!confirmCancel) bodyController?.close(); await request;
  });
  await until(() => bodyController);
  await until(() => confirmCancel);
  assert.equal(typeof confirmCancel, 'function', 'failed persistence must cancel the body');
  lock.exec('ROLLBACK'); lock.close(); lock = null;
  assert.equal((await h.gate.status()).active, true, 'unconfirmed body termination retains occupancy');
  const cancel = new AbortController();
  const other = h.transport.fetch('/v1/market/rank', { signal: cancel.signal }).catch(error => error);
  h.advance(5000);
  await tick(20);
  assert.equal(calls, 1);
  cancel.abort(); await other;
  confirmCancel();
  const error = await request;
  assert.ok(['gmgn_admission_busy', 'deferred_rate_limit'].includes(error.code));
  await until(async () => !(await h.gate.status()).active);
  assert.ok((await h.gate.status()).retry_at >= h.now() + 86397000, 'provider reset survives persistence contention');
});

test('queued subscriber deadline cannot extend on wall rollback', async t => {
  let calls = 0, settled = false;
  const h = await fixture(t, async () => { calls++; return new Response('{}'); });
  const cancel = new AbortController();
  const pending = h.transport.fetch('/v1/market/token_top_holders', { signal: cancel.signal, deadlineAt: h.now() + 100 })
    .catch(error => error).finally(() => { settled = true; });
  h.cleanup.push(async () => { cancel.abort(); await pending; });
  await until(async () => (await h.gate.status()).queued === 1);
  h.advance(100, -3600000 + 100);
  await tick(25);
  assert.equal(settled, true);
  assert.equal((await pending).code, 'gmgn_admission_deadline');
  assert.equal(calls, 0);
});

for (const failure of ['502', 'timeout']) test(`recovery ${failure} uses allowed weighted retry and excludes other callers`, async t => {
  let calls = 0;
  let h;
  const starts = [];
  h = await fixture(t, async (_url, { signal }) => {
    starts.push(h.now());
    if (++calls > 1) return new Response('{"ok":true}');
    if (failure === '502') return new Response('{}', { status: 502 });
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError'))));
  }, { retries: 1, wait: async ms => {
    assert.equal((await h.gate.status()).probe, true);
    await assert.rejects(h.gate.acquire({ weight: 1, minDelayMs: 0 }), { code: 'deferred_rate_limit', source: 'recovery_probe' });
    h.advance(ms);
  } });
  await h.gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const result = h.transport.fetch('/v1/market/token_top_holders').catch(error => error);
  if (failure === 'timeout') { await until(() => calls === 1); h.advance(30000); }
  assert.deepEqual(await result, { ok: true });
  assert.equal(calls, 2);
  assert.ok(starts[1] - starts[0] >= 3000);
  assert.equal((await h.gate.status()).tokens, 0, 'retry consumes another full heavy reservation');
  assert.equal((await h.gate.status()).blocked, false);
});

test('active deadlines remain independent on rollback and cancelled body retains occupancy', async t => {
  let release, calls = 0;
  const h = await fixture(t, async () => {
    calls++;
    await new Promise(resolve => { release = resolve; });
    return new Response('{"ok":true}');
  });
  h.advance(1250);
  const first = h.transport.fetch('/v1/token/info', { deadlineAt: h.now() + 100 }).catch(error => error);
  const second = h.transport.fetch('/v1/token/info', { deadlineAt: h.now() + 500 }).catch(error => error);
  await until(() => release);
  h.cleanup.push(async () => { release(); await Promise.all([first, second]); });
  h.advance(100, -3600000 + 100);
  assert.equal((await first).code, 'gmgn_admission_deadline');
  assert.equal((await h.gate.status()).active, true);
  h.advance(50);
  release();
  assert.deepEqual(await second, { ok: true });
  assert.equal(calls, 1);
});

test('queue budget admits a surviving later joiner after the first deadline expires', async t => {
  let calls = 0;
  const h = await fixture(t, async () => { calls++; return new Response('{}'); });
  const first = h.transport.fetch('/v1/market/token_top_holders', { deadlineAt: h.now() + 100 }).catch(error => error);
  await until(async () => (await h.gate.status()).queued === 1);
  const second = h.transport.fetch('/v1/market/token_top_holders', { deadlineAt: h.now() + 2000 });
  h.advance(100, -3600000 + 100);
  assert.equal((await first).code, 'gmgn_admission_deadline');
  h.advance(1150);
  assert.deepEqual(await second, {});
  assert.equal(calls, 1);
});

test('monotonic budget persists across retries and expires before a new attempt', async t => {
  let calls = 0, backoff;
  const h = await fixture(t, async () => { calls++; return new Response('{}', { status: 502 }); }, {
    retries: 1, wait: async () => new Promise(resolve => { backoff = resolve; }),
  });
  h.advance(1250);
  const result = h.transport.fetch('/v1/token/info', { deadlineAt: h.now() + 100 }).catch(error => error);
  await until(() => backoff);
  h.advance(100, -3600000 + 100);
  assert.equal((await result).code, 'gmgn_admission_deadline');
  backoff(); await tick();
  assert.equal(calls, 1);
});

test('probe exhaustion spends exact retry budget then installs terminal backoff', async t => {
  let calls = 0;
  const h = await fixture(t, async () => { calls++; return new Response('{}', { status: 502 }); }, { retries: 2 });
  await h.gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' }); h.advance(2000);
  await assert.rejects(h.transport.fetch('/v1/token/info'), /HTTP 502/);
  assert.equal(calls, 3);
  const status = await h.gate.status();
  assert.equal(status.probe, false);
  assert.equal(status.retry_at, h.now() + 30000);
  assert.equal(status.source, 'probe_backoff');
});

test('last subscriber cancellation during probe backoff releases only its role without another dispatch', async t => {
  let calls = 0, backoffStarted = false;
  const h = await fixture(t, async () => { calls++; return new Response('{}', { status: 502 }); }, {
    retries: 2, wait: async (_ms, signal) => {
      backoffStarted = true;
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true }));
    },
  });
  await h.gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const cancel = new AbortController();
  const result = h.transport.fetch('/v1/token/info', { signal: cancel.signal }).catch(error => error);
  await until(() => backoffStarted);
  assert.equal((await h.gate.status()).probe, true);
  cancel.abort();
  assert.equal((await result).code, 'gmgn_admission_cancelled');
  await until(async () => !(await h.gate.status()).active);
  assert.equal(calls, 1);
  assert.equal((await h.gate.status()).retry_at, h.now() + 30000);
});

test('later body reset parsed during header persistence contention survives release', async t => {
  let lock;
  const h = await fixture(t, async () => {
    lock = new DatabaseSync(h.file);
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return new Response(JSON.stringify({ reset_at: (h.now() + 86400000) / 1000 }), {
      status: 429, headers: { 'Retry-After': '1' },
    });
  });
  h.cleanup.push(() => { if (lock) { lock.exec('ROLLBACK'); lock.close(); lock = null; } });
  h.advance(1250);
  const reset = h.now() + 86402000;
  const result = await h.transport.fetch('/v1/token/info').catch(error => error);
  assert.equal(result.code, 'gmgn_admission_busy');
  lock.exec('ROLLBACK'); lock.close(); lock = null;
  await until(async () => !(await h.gate.status()).active);
  assert.equal((await h.gate.status()).retry_at, reset);
  assert.equal((await h.gate.status()).source, 'body_reset_at');
});

test('probe retry cancellation cannot release an ignoring second transport', async t => {
  let calls = 0, release;
  const h = await fixture(t, async () => {
    if (++calls === 1) return new Response('{}', { status: 502 });
    await new Promise(resolve => { release = resolve; });
    return new Response('{}');
  }, { retries: 1 });
  await h.gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const cancel = new AbortController();
  const result = h.transport.fetch('/v1/market/token_top_holders', { signal: cancel.signal }).catch(error => error);
  await until(() => release);
  h.cleanup.push(() => release());
  cancel.abort();
  assert.equal((await result).code, 'gmgn_admission_cancelled');
  assert.equal((await h.gate.status()).probe, true);
  await assert.rejects(h.gate.acquire({ weight: 1, minDelayMs: 0 }), { code: 'deferred_rate_limit' });
  release();
  await until(async () => !(await h.gate.status()).active);
  assert.equal((await h.gate.status()).retry_at, h.now() + 30000);
  assert.equal(calls, 2);
});

test('admission rechecks aggregate monotonic deadline even before subscriber timer delivery', async t => {
  let calls = 0;
  const h = await fixture(t, async () => { calls++; return new Response('{}'); });
  const result = h.transport.fetch('/v1/market/token_top_holders', { deadlineAt: h.now() + 100 }).catch(error => error);
  await until(async () => (await h.gate.status()).queued === 1);
  h.advance(1250, -3600000, false);
  assert.equal((await result).code, 'gmgn_admission_deadline');
  await until(async () => !(await h.gate.status()).queued);
  assert.equal(calls, 0);
});

test('deadline in probe backoff retains role for a surviving subscriber', async t => {
  let calls = 0, resume;
  const h = await fixture(t, async () => ++calls === 1
    ? new Response('{}', { status: 502 }) : new Response('{"ok":true}'), {
    retries: 1, wait: async () => new Promise(resolve => { resume = resolve; }),
  });
  await h.gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const first = h.transport.fetch('/v1/token/info', { deadlineAt: h.now() + 100 }).catch(error => error);
  const second = h.transport.fetch('/v1/token/info', { deadlineAt: h.now() + 10000 });
  await until(() => resume);
  h.advance(100);
  assert.equal((await first).code, 'gmgn_admission_deadline');
  assert.equal((await h.gate.status()).probe, true);
  h.advance(3000);
  resume();
  assert.deepEqual(await second, { ok: true });
  assert.equal(calls, 2);
});

test('expired probe subscriber cannot reopen gate when response beats timer delivery', async t => {
  let release;
  const h = await fixture(t, async () => {
    await new Promise(resolve => { release = resolve; });
    return new Response('{"ok":true}');
  });
  await h.gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const result = h.transport.fetch('/v1/token/info', { deadlineAt: h.now() + 100 }).catch(error => error);
  await until(() => release);
  h.advance(100, 0, false);
  release();
  assert.equal((await result).code, 'gmgn_admission_deadline');
  await until(async () => !(await h.gate.status()).active);
  assert.equal((await h.gate.status()).blocked, true);
  assert.equal((await h.gate.status()).source, 'probe_backoff');
});
