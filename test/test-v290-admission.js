import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createGmgnAdmission, parseGmgnCooldown } from '../gmgn-admission.js';

const PARTITION = 'a'.repeat(64);
async function fixture(t, options = {}) {
  const rootDir = await fs.mkdtemp('/tmp/v290-admission-');
  let wall = 1_800_000_000_000, mono = 1000;
  const clock = { now: () => wall, monotonic: () => mono, bootId: 'test-boot' };
  const gates = [];
  const make = (extra = {}) => {
    const gate = createGmgnAdmission({ rootDir, partition: PARTITION, clock, random: () => 0, pollMs: 2, ...options, ...extra });
    gates.push(gate);
    return gate;
  };
  t.after(async () => { for (const gate of gates) await gate.close(); await fs.rm(rootDir, { recursive: true, force: true }); });
  return { rootDir, make, clock, advance(ms) { wall += ms; mono += ms; }, wall(ms) { wall += ms; }, now: () => wall };
}

test('reset parser uses strict units, latest future signal, margin and safe fallback', () => {
  const now = Date.parse('2026-09-16T00:00:00Z');
  assert.deepEqual(parseGmgnCooldown({ now }), { retry_at: now + 302000, source: 'local_fallback', review_required: false });
  for (const value of [null, '', ' ', '-1', 'Infinity', [], {}]) {
    assert.equal(parseGmgnCooldown({ now, headers: { 'Retry-After': value } }).source, 'local_fallback');
  }
  assert.equal(parseGmgnCooldown({ now, headers: { 'Retry-After': '2' } }).retry_at, now + 4000);
  const later = now + 120000;
  assert.deepEqual(parseGmgnCooldown({ now, headers: { 'retry-after': '60', 'X-RateLimit-Reset': String(later / 1000) }, body: { reset_at: (now + 90000) / 1000 } }),
    { retry_at: later + 2000, source: 'rate_limit_reset', review_required: false });
  assert.equal(parseGmgnCooldown({ now, headers: new Headers({ 'Retry-After': new Date(later).toUTCString() }) }).retry_at, later + 2000);
  assert.equal(parseGmgnCooldown({ now, body: { data: { reset_at: later / 1000 } } }).source, 'body_reset_at');
  const far = now + 366 * 86400000;
  const parsed = parseGmgnCooldown({ now, body: { reset_at: far / 1000 } });
  assert.equal(parsed.retry_at, far + 2000);
  assert.equal(parsed.review_required, true);
  assert.equal(parseGmgnCooldown({ now, body: { reset_at: later } }).source, 'local_fallback', 'milliseconds are not Unix seconds');
});

test('empty bucket, shared weighted reservations, FIFO, spacing and no failure refund', async t => {
  const h = await fixture(t), a = h.make(), b = h.make();
  assert.equal((await a.status()).tokens, 0);
  const heavy = a.acquire({ weight: 5, minDelayMs: 0 });
  await waitFor(async () => (await b.status()).queued === 1);
  const light = b.acquire({ weight: 1, minDelayMs: 0 });
  await waitFor(async () => (await a.status()).queued === 2);
  h.advance(1250);
  const first = await heavy;
  assert.equal((await b.status()).active, true);
  assert.equal((await b.status()).tokens, 0);
  await first.release({ type: 'failure' });
  assert.equal((await a.status()).tokens, 0);
  h.advance(250);
  const second = await light;
  assert.equal(second.dispatchedAt - first.dispatchedAt, 250);
  await second.release({ type: 'success' });
  h.advance(2500);
  const spaced = await a.acquire({ weight: 1, minDelayMs: 2500 });
  await spaced.release({ type: 'success' });
  const pending = b.acquire({ weight: 1, minDelayMs: 0 });
  await waitFor(async () => (await a.status()).queued === 1);
  h.advance(2499);
  assert.equal((await a.status()).active, false);
  h.advance(1);
  await (await pending).release({ type: 'success' });
});

for (const caller of ['volume_shadow','price_shadow']) test(`${caller} uses two credits, never queues or competes for recovery`, async t => {
  const h = await fixture(t), a = h.make(), b = h.make();
  const shadow = () => b.acquire({ weight: 2, minDelayMs: 2500, caller });
  await a.status();
  await assert.rejects(shadow(), {code:'gmgn_admission_busy'});
  h.advance(2500);
  const lease = await shadow();
  assert.equal((await a.status()).tokens, 3);
  await assert.rejects(shadow(), {code:'gmgn_admission_busy'});
  assert.equal((await a.status()).queued, 0);
  await lease.release({type:'success'});
  await a.defer({ retry_at:h.now()+60000, source:'body_reset_at' });
  await assert.rejects(shadow(), {code:'deferred_rate_limit'});
  h.advance(61000);
  await assert.rejects(shadow(), {code:'gmgn_admission_busy'});
  const probe = await a.acquire({weight:1,minDelayMs:0});
  assert.equal(probe.probe, true);
  await probe.release({type:'success'});
});

test('cooldown is immediate and persistent; only one probe can reopen', async t => {
  const h = await fixture(t), a = h.make(), b = h.make();
  await a.status(); h.advance(1250);
  const active = await a.acquire({ weight: 5, minDelayMs: 0 });
  await active.defer(parseGmgnCooldown({ now: h.now(), headers: { 'Retry-After': '2' } }));
  await assert.rejects(b.preflight(), { code: 'deferred_rate_limit', source: 'retry_after' });
  await active.release({ type: 'rate_limit' });
  await a.close();
  const restarted = h.make();
  await assert.rejects(restarted.acquire({ weight: 1, minDelayMs: 0, caller: 'force_fresh' }), { code: 'deferred_rate_limit' });
  h.advance(4000);
  const probe = await b.acquire({ weight: 1, minDelayMs: 0 });
  assert.equal(probe.probe, true);
  await assert.rejects(restarted.acquire({ weight: 1, minDelayMs: 0 }), { code: 'deferred_rate_limit', source: 'recovery_probe' });
  await probe.release({ type: 'success' });
  assert.equal((await restarted.preflight()).blocked, false);
});

test('probe terminal failure, cancelled-before-dispatch transfer and auth blocking', async t => {
  const h = await fixture(t, { random: () => 1 }), gate = h.make();
  await gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' });
  h.advance(2000);
  const cancelled = await gate.acquire({ weight: 1, minDelayMs: 0 });
  await cancelled.release({ type: 'not_dispatched' });
  const probe = await gate.acquire({ weight: 1, minDelayMs: 0 });
  assert.equal(probe.probe, true);
  await probe.release({ type: 'failure' });
  assert.equal((await gate.status()).retry_at, h.now() + 35000);
  h.advance(35000);
  const auth = await gate.acquire({ weight: 1, minDelayMs: 0 });
  await auth.release({ type: 'auth' });
  h.advance(86400000);
  await assert.rejects(gate.preflight(), { code: 'gmgn_auth_blocked' });
});

test('forward wall jump cannot expire cooldown; rollback and reboot never mint refill', async t => {
  const h = await fixture(t), gate = h.make();
  await gate.defer({ retry_at: h.now() + 60000, source: 'body_reset_at' });
  h.wall(3600000);
  await assert.rejects(gate.preflight(), { code: 'deferred_rate_limit' });
  assert.equal((await gate.status()).retry_at, h.now() + 60000);
  h.wall(-7200000);
  assert.equal((await gate.status()).tokens, 0);
  await gate.close();
  const reboot = h.make({ clock: { ...h.clock, monotonic: () => 5, bootId: 'next-boot' } });
  assert.equal((await reboot.status()).tokens, 0);
  await assert.rejects(reboot.preflight(), { code: 'deferred_rate_limit' });
});

test('cancellation, deadlines, bounded queue, invalid delay and ignoring transport occupancy', async t => {
  const h = await fixture(t, { queueLimit: 1 }), gate = h.make();
  for (const minDelayMs of [NaN, Infinity, -1, '0', null]) {
    await assert.rejects(gate.acquire({ weight: 1, minDelayMs }), { code: 'gmgn_admission_config' });
  }
  await assert.rejects(gate.acquire({ weight: 4, minDelayMs: 0 }), { code: 'gmgn_admission_config' });
  const controller = new AbortController();
  const pending = gate.acquire({ weight: 5, minDelayMs: 0, signal: controller.signal });
  const cancelled = assert.rejects(pending, { code: 'gmgn_admission_cancelled' });
  await waitFor(async () => (await gate.status()).queued === 1);
  await assert.rejects(gate.acquire({ weight: 1, minDelayMs: 0 }), { code: 'gmgn_admission_queue_full' });
  controller.abort(); await cancelled;
  assert.equal((await gate.status()).queued, 0);
  const deadline = gate.acquire({ weight: 5, minDelayMs: 0, deadlineAt: h.now() + 50 });
  const expired = assert.rejects(deadline, { code: 'gmgn_admission_deadline' });
  await waitFor(async () => (await gate.status()).queued === 1);
  h.advance(50); await expired;
  h.advance(1250);
  const ignore = new AbortController();
  const active = await gate.acquire({ weight: 1, minDelayMs: 0, signal: ignore.signal });
  ignore.abort(); h.advance(1000000);
  assert.equal((await gate.status()).active, true, 'live lease cannot be stolen by timeout/cancellation');
  await active.release({ type: 'cancelled' });
  await active.release({ type: 'success' });
  assert.equal((await gate.status()).active, false);
});

test('corrupt state and symlinks fail closed; persistence is private and secret-free', async t => {
  const h = await fixture(t), gate = h.make();
  await gate.status(); await gate.close();
  const dir = path.join(h.rootDir, '.gmgn-admission');
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  const file = path.join(dir, `${PARTITION}.sqlite`);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await fs.writeFile(file, 'broken');
  await assert.rejects(h.make().status(), { code: 'gmgn_admission_state' });
  await fs.unlink(file); await fs.symlink('/tmp/no-provider-secret', file);
  await assert.rejects(h.make().status(), { code: 'gmgn_admission_state' });
});

test('caller deadline also expires on monotonic time during wall rollback', { timeout: 1000 }, async t => {
  const h = await fixture(t), gate = h.make();
  await gate.status();
  const pending = gate.acquire({ weight: 5, minDelayMs: 0, deadlineAt: h.now() + 100 });
  const expired = assert.rejects(pending, { code: 'gmgn_admission_deadline' });
  await waitFor(async () => (await gate.status()).queued === 1);
  h.wall(-3600000); h.advance(100);
  await expired;
  assert.equal((await gate.status()).queued, 0);
});

test('close cannot strand live leases or queued acquisitions', async t => {
  const h = await fixture(t), gate = h.make();
  await gate.status(); h.advance(1250);
  const lease = await gate.acquire({ weight: 5, minDelayMs: 0 });
  await assert.rejects(gate.close(), { code: 'gmgn_admission_busy' });
  await lease.release({ type: 'success' });
  await gate.close();
});

test('default spacing survives restart and credential partitions do not share cooldown', async t => {
  const h = await fixture(t), gate = h.make();
  await gate.status(); h.advance(1250);
  const first = await gate.acquire({ weight: 1 });
  await first.release({ type: 'success' }); await gate.close();
  const restarted = h.make();
  const next = restarted.acquire({ weight: 1, minDelayMs: 0 });
  await waitFor(async () => (await restarted.status()).queued === 1);
  h.advance(2499);
  assert.equal((await restarted.status()).active, false);
  h.advance(1); await (await next).release({ type: 'success' });
  await restarted.defer({ retry_at: h.now() + 60000, source: 'retry_after' });
  const separate = h.make({ partition: 'c'.repeat(64) });
  assert.equal((await separate.status()).tokens, 0);
  assert.equal((await separate.preflight()).blocked, false);
});

test('later cooldown survives conflicting reset and all caller labels receive immediate defer', async t => {
  const h = await fixture(t), gate = h.make();
  const deadline = h.now() + 3600000;
  await gate.defer({ retry_at: deadline, source: 'body_reset_at', review_required: true });
  await gate.defer({ retry_at: h.now() + 10000, source: 'retry_after' });
  for (const caller of ['cron', 'manual', 'opportunity', 'force_fresh', 'token_age', 'retry', 'do-not-persist-sensitive-caller']) {
    await assert.rejects(gate.acquire({ weight: 1, minDelayMs: 0, caller }), {
      code: 'deferred_rate_limit', retry_at: deadline, source: 'body_reset_at', review_required: true,
    });
  }
  assert.equal((await gate.status()).queued, 0);
  await gate.close();
  const bytes = await fs.readFile(path.join(h.rootDir, '.gmgn-admission', `${PARTITION}.sqlite`));
  assert.equal(bytes.includes(Buffer.from('do-not-persist-sensitive-caller')), false);
  assert.throws(() => h.make({ partition: 'raw-secret-credential' }), err =>
    err.code === 'gmgn_admission_config' && !JSON.stringify(err).includes('raw-secret'));
});

test('confirmed post-dispatch probe cancellation retains bounded backoff; repeated release cannot unlock another lease', async t => {
  const h = await fixture(t, { random: () => 0.5 }), gate = h.make();
  await gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const first = await gate.acquire({ weight: 5, minDelayMs: 0 });
  await first.release({ type: 'cancelled' });
  assert.equal((await gate.status()).retry_at, h.now() + 32500);
  h.advance(32500);
  const second = await gate.acquire({ weight: 1, minDelayMs: 0 });
  await first.release({ type: 'success' });
  assert.equal((await gate.status()).active, true);
  await second.release({ type: 'success' });
});

test('missing committed database, empty files, unsafe directory and journal symlinks fail closed', async t => {
  for (const attack of ['missing', 'empty', 'directory', 'journal', 'mode', 'hardlink']) {
    const h = await fixture(t), gate = h.make();
    await gate.defer({ retry_at: h.now() + 60000, source: 'retry_after' }); await gate.close();
    const dir = path.join(h.rootDir, '.gmgn-admission'), file = path.join(dir, `${PARTITION}.sqlite`);
    if (attack === 'missing') await fs.unlink(file);
    if (attack === 'empty') await fs.truncate(file, 0);
    if (attack === 'directory') await fs.chmod(dir, 0o755);
    if (attack === 'mode') await fs.chmod(file, 0o644);
    if (attack === 'journal') await fs.symlink('/tmp/not-a-secret', file + '-journal');
    if (attack === 'hardlink') await fs.link(file, path.join(h.rootDir, 'alias'));
    await assert.rejects(h.make({ lockTimeoutMs: 10 }).status(), { code: 'gmgn_admission_state' }, attack);
  }
});

test('a queued probe cancellation does not spend quota or strand the role', async t => {
  const h = await fixture(t), gate = h.make();
  await gate.defer({ retry_at: h.now() + 1, source: 'retry_after' }); h.advance(1);
  const abort = new AbortController();
  const pending = gate.acquire({ weight: 5, minDelayMs: 0, signal: abort.signal });
  const rejected = assert.rejects(pending, { code: 'gmgn_admission_cancelled' });
  await waitFor(async () => (await gate.status()).queued === 1);
  const tokens = (await gate.status()).tokens;
  abort.abort(); await rejected;
  assert.equal((await gate.status()).tokens, tokens);
  h.advance(1249);
  const next = await gate.acquire({ weight: 5, minDelayMs: 0 });
  assert.equal(next.probe, true); await next.release({ type: 'success' });
});

test('probe retry keeps owner, charges weight again and obeys refill/spacing', async t => {
  const h = await fixture(t), gate = h.make(), other = h.make();
  await gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const probe = await gate.acquire({ weight: 5, minDelayMs: 2500 });
  let settled = false;
  const retry = probe.retry().then(value => { settled = true; return value; });
  await assert.rejects(other.acquire({ weight: 1, minDelayMs: 0 }), { code: 'deferred_rate_limit', source: 'recovery_probe' });
  h.advance(2499);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(settled, false);
  h.advance(1);
  assert.equal((await retry).dispatchedAt, h.now());
  assert.equal((await gate.status()).tokens, 0);
  await probe.release({ type: 'success' });
  await assert.rejects(probe.retry(), { code: 'gmgn_admission_state' });
  assert.equal((await gate.status()).blocked, false);
});

test('probe retry fixed deadline expires by monotonic time without refunding first attempt', async t => {
  const h = await fixture(t), gate = h.make();
  await gate.defer({ retry_at: h.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const probe = await gate.acquire({ weight: 5, minDelayMs: 2500 });
  const retry = assert.rejects(probe.retry({ deadlineAt: h.now() + 100 }), { code: 'gmgn_admission_deadline' });
  h.wall(-3600000); h.advance(100);
  await retry;
  assert.equal((await gate.status()).active, true, 'terminal release remains caller responsibility');
  assert.ok((await gate.status()).tokens <= 0.4);
  await probe.release({ type: 'cancelled' });
});

async function waitFor(predicate) {
  for (let i = 0; i < 500; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)); }
  assert.fail('condition timed out');
}
