import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createGmgnAdmission } from '../gmgn-admission.js';
import { createGmgnTransport } from '../tools/gmgn.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 2));
async function until(check) {
  for (let i = 0; i < 1500; i++) { if (await check()) return; await tick(); }
  assert.fail('condition did not settle');
}
async function fixture(t, fetchImpl, { baseUrl = 'https://synthetic.invalid', getKey = () => 'synthetic-security-key' } = {}) {
  assert.equal(process.cwd(), '/work', 'isolated runner required');
  const rootDir = await fs.mkdtemp('/tmp/v290-security-');
  let elapsed = 0;
  const now = () => 1_800_000_000_000 + elapsed;
  const timers = new Map(), cleanup = [];
  const advance = ms => {
    elapsed += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= elapsed && timers.delete(id)) timer.fn();
  };
  const gate = createGmgnAdmission({ rootDir, partition: 'f'.repeat(64), pollMs: 2, lockTimeoutMs: 20,
    clock: { now, monotonic: () => elapsed, bootId: 'security-test' }, random: () => 0 });
  const transport = createGmgnTransport({ admission: gate, now, fetchImpl, getKey,
    getSettings: () => ({ baseUrl, requestDelayMs: 0, maxRetries: 2 }), wait: async ms => advance(ms),
    setTimer: (fn, ms) => { const id = {}; timers.set(id, { fn, at: elapsed + ms }); return id; },
    clearTimer: id => timers.delete(id),
  });
  await gate.status(); advance(1250);
  t.after(async () => {
    for (const fn of cleanup) await fn();
    await until(async () => { const s = await gate.status(); return !s.active && !s.queued; });
    await gate.close(); await fs.rm(rootDir, { recursive: true, force: true });
  });
  return { gate, transport, now, advance, cleanup, file: path.join(rootDir, '.gmgn-admission', `${'f'.repeat(64)}.sqlite`) };
}

for (const destination of ['heavy', 'unreviewed', 'cross-origin']) test(`injected fetch refuses ${destination} redirect without a second request`, async t => {
  const requests = [];
  const location = destination === 'cross-origin' ? 'https://redirect.invalid/unreviewed'
    : destination === 'heavy' ? '/v1/market/token_top_holders' : '/unreviewed';
  const h = await fixture(t, async (url, options) => {
    requests.push({ url: url.href, options });
    return new Response('{"message":"untrusted redirect"}', { status: 302, headers: { location } });
  });
  const result = await h.transport.fetch('/v1/token/info').catch(error => error);
  assert.equal(result.code, 'gmgn_redirect_disallowed');
  assert.equal(requests.length, 1, 'redirect is terminal, not retried');
  assert.equal(requests[0].options.redirect, 'manual');
  assert.match(requests[0].url, /^https:\/\/synthetic\.invalid\/v1\/token\/info/);
  assert.equal((await h.gate.status()).tokens, 4);
  assert.doesNotMatch(result.message, /redirect\.invalid|untrusted/);
});

test('cleartext GMGN base URL is rejected before injected fetch receives credentials', async t => {
  let calls = 0;
  const h = await fixture(t, async () => { calls++; return new Response('{}'); }, { baseUrl: 'http://synthetic.invalid' });
  const error = await h.transport.fetch('/v1/token/info').catch(value => value);
  assert.equal(error.code, 'gmgn_admission_config');
  assert.equal(calls, 0);
});

for (const status of [401, 403]) for (const kind of ['oversized', 'stream-error', 'timeout', 'deadline']) {
  test(`HTTP ${status} ${kind} body persists auth block without transport retry`, async t => {
    let calls = 0, reading = false;
    const h = await fixture(t, async () => {
      calls++;
      return new Response(new ReadableStream({
        pull(controller) {
          reading = true;
          if (kind === 'oversized') controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
          if (kind === 'stream-error') controller.error(new Error('private stream detail'));
        },
      }), { status });
    });
    // Exercise auth failures on recovery probes too.
    await h.gate.defer({ retry_at: h.now() + 1, source: 'retry_after' }); h.advance(1);
    const options = kind === 'deadline' ? { deadlineAt: h.now() + 100 } : {};
    const pending = h.transport.fetch('/v1/token/info', options).catch(error => error);
    await until(() => reading);
    if (kind === 'timeout' || kind === 'deadline') h.advance(kind === 'timeout' ? 30000 : 100);
    // Allow a broken implementation to settle rather than leave retries hanging in the red run.
    if (kind === 'timeout') for (let i = 0; i < 10; i++) { await tick(); h.advance(30000); }
    const error = await pending;
    await until(async () => !(await h.gate.status()).active);
    assert.equal(calls, 1);
    assert.equal(error.code, kind === 'deadline' ? 'gmgn_admission_deadline' : 'gmgn_auth_blocked');
    assert.equal((await h.gate.status()).source, 'auth');
    await assert.rejects(h.transport.fetch('/v1/market/rank'), { code: 'gmgn_auth_blocked' });
    assert.doesNotMatch(error.message, /private/);
  });
}

for (const field of ['message', 'statusText']) for (const echoed of ['captured', 'current']) {
  test(`rotated ${echoed} key is checked before ${field} truncation`, async t => {
    const oldKey = 'SYNTHETIC-OLD-CREDENTIAL-12345678901234567890';
    const newKey = 'SYNTHETIC-NEW-CREDENTIAL-98765432109876543210';
    let key = oldKey, release;
    const h = await fixture(t, async (_url, options) => {
      assert.equal(options.headers['X-APIKEY'], oldKey);
      await new Promise(resolve => { release = resolve; });
      const text = 'x'.repeat(180) + (echoed === 'captured' ? oldKey : newKey);
      return new Response(JSON.stringify(field === 'message' ? { message: text } : {}), {
        status: 400, statusText: field === 'statusText' ? text : '',
      });
    }, { getKey: () => key });
    const pending = h.transport.fetch('/v1/token/info').catch(error => error);
    await until(() => release); key = newKey; release();
    const error = await pending;
    assert.equal(error.message, 'GMGN /v1/token/info HTTP 400');
    assert.doesNotMatch(error.message, /SYNTHETIC|CREDENTIAL/);
  });
}

for (const status of [401, 403]) test(`HTTP ${status} failed body persists auth through SQLite contention`, async t => {
  let lock, calls = 0;
  const h = await fixture(t, async () => {
    calls++;
    lock = new DatabaseSync(h.file);
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return new Response(new ReadableStream({
      start(controller) { controller.error(new Error('private body')); },
    }), { status });
  });
  h.cleanup.push(() => { if (lock) { lock.exec('ROLLBACK'); lock.close(); lock = null; } });
  const error = await h.transport.fetch('/v1/token/info').catch(error => error);
  assert.equal(error.code, 'gmgn_admission_busy');
  lock.exec('ROLLBACK'); lock.close(); lock = null;
  await until(async () => !(await h.gate.status()).active);
  await assert.rejects(h.gate.preflight(), { code: 'gmgn_auth_blocked' });
  await assert.rejects(h.transport.fetch('/v1/token/info'), { code: 'gmgn_auth_blocked' });
  assert.equal(calls, 1);
});

test('auth cancellation retains occupancy until ignoring body settles, then persists auth', async t => {
  let confirmCancel, reading = false, calls = 0;
  const h = await fixture(t, async () => {
    calls++;
    return new Response(new ReadableStream({
      pull() { reading = true; },
      cancel() { return new Promise(resolve => { confirmCancel = resolve; }); },
    }), { status: 403 });
  });
  h.cleanup.push(() => confirmCancel?.());
  const controller = new AbortController();
  const result = h.transport.fetch('/v1/token/info', { signal: controller.signal }).catch(error => error);
  await until(() => reading);
  controller.abort();
  assert.equal((await result).code, 'gmgn_admission_cancelled');
  await until(() => confirmCancel);
  assert.equal((await h.gate.status()).active, true);
  const otherCancel = new AbortController();
  const other = h.transport.fetch('/v1/market/rank', { signal: otherCancel.signal }).catch(error => error);
  await until(async () => (await h.gate.status()).queued === 1);
  assert.equal(calls, 1);
  otherCancel.abort(); await other;
  confirmCancel();
  await until(async () => !(await h.gate.status()).active);
  await assert.rejects(h.gate.preflight(), { code: 'gmgn_auth_blocked' });
});

for (const exception of ['structured', 'message', 'timestamp']) test(`parsed ${exception} exception overrides header auth without poisoning recovery`, async t => {
  let calls = 0;
  const h = await fixture(t, async () => {
    if (++calls > 1) return new Response('{"ok":true}');
    return new Response(JSON.stringify(exception === 'timestamp' ? { message: 'timestamp expired' }
      : exception === 'structured' ? { error: { code: 'RATE_LIMIT_BANNED' }, reset_at: (h.now() + 1000) / 1000 }
      : { message: 'IP is temporarily banned', reset_at: (h.now() + 1000) / 1000 }), {
      status: exception === 'timestamp' ? 401 : 403,
    });
  });
  if (exception === 'timestamp') {
    assert.deepEqual(await h.transport.fetch('/v1/token/info'), { ok: true });
  } else {
    await assert.rejects(h.transport.fetch('/v1/token/info'), { code: 'deferred_rate_limit' });
    assert.equal(calls, 1);
    assert.equal((await h.gate.status()).source, 'body_reset_at');
    h.advance(3000);
    assert.deepEqual(await h.transport.fetch('/v1/token/info'), { ok: true });
  }
  assert.equal(calls, 2);
  assert.equal((await h.gate.status()).blocked, false);
});

test('stalled auth body is terminal outside recovery and cannot retry', async t => {
  let calls = 0, reading = false;
  const h = await fixture(t, async () => {
    calls++;
    return new Response(new ReadableStream({ pull() { reading = true; } }), { status: 403 });
  });
  const result = h.transport.fetch('/v1/token/info').catch(error => error);
  await until(() => reading); h.advance(30000);
  assert.equal((await result).code, 'gmgn_auth_blocked');
  await assert.rejects(h.transport.fetch('/v1/token/info'), { code: 'gmgn_auth_blocked' });
  assert.equal(calls, 1);
});

test('structured 403 rate limit retains priority even when reset persistence contends', async t => {
  let lock;
  const h = await fixture(t, async () => {
    lock = new DatabaseSync(h.file);
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return new Response(JSON.stringify({ code: 'RATE_LIMIT_EXCEEDED', reset_at: (h.now() + 60000) / 1000 }), { status: 403 });
  });
  h.cleanup.push(() => { if (lock) { lock.exec('ROLLBACK'); lock.close(); lock = null; } });
  const error = await h.transport.fetch('/v1/token/info').catch(error => error);
  assert.equal(error.code, 'gmgn_admission_busy');
  lock.exec('ROLLBACK'); lock.close(); lock = null;
  await until(async () => !(await h.gate.status()).active);
  assert.equal((await h.gate.status()).source, 'body_reset_at');
  await assert.rejects(h.gate.preflight(), { code: 'deferred_rate_limit' });
});
