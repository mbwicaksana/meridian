import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createGmgnAdmission } from '../gmgn-admission.js';

async function fixture(t) {
  assert.equal(process.cwd(), '/work');
  const rootDir = await fs.mkdtemp('/tmp/v290-epoch-');
  let elapsed = 0;
  const clock = { now: () => 1_800_000_000_000 + elapsed, monotonic: () => elapsed, bootId: 'epoch-test' };
  const gates = [];
  const make = () => { const g = createGmgnAdmission({ rootDir, partition: 'a'.repeat(64), clock, random: () => 0 }); gates.push(g); return g; };
  t.after(async () => { for (const g of gates) await g.close(); await fs.rm(rootDir, { recursive: true, force: true }); });
  return { make, clock, advance: ms => { elapsed += ms; }, file: path.join(rootDir, '.gmgn-admission', `${'a'.repeat(64)}.sqlite`) };
}

test('provider epoch increments once per refused attempt and survives recovery/reopen', async t => {
  const h = await fixture(t), g = h.make();
  const initial = await g.status();
  assert.equal(initial.cooldown_epoch, 0);
  h.advance(1250);
  const lease = await g.acquire({ weight: 1, minDelayMs: 0 });
  const reset = { retry_at: h.clock.now() + 1000, source: 'body_reset_at' };
  await lease.defer(reset); await lease.defer(reset); await lease.release({ type: 'rate_limit' });
  assert.equal((await g.status()).cooldown_epoch, 1);
  h.advance(1000);
  await (await g.acquire({ weight: 1, minDelayMs: 0 })).release({ type: 'success' });
  await g.close();
  assert.equal((await h.make().preflight()).cooldown_epoch, 1);
});

test('v1 migration preserves live probe, cooldown, queue, tokens and spacing', async t => {
  const h = await fixture(t), g = h.make();
  await g.defer({ retry_at: h.clock.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const probe = await g.acquire({ weight: 5, minDelayMs: 2500 });
  await probe.defer({ retry_at: h.clock.now() + 50000, source: 'body_reset_at' });
  const db = new DatabaseSync(h.file);
  t.after(() => db.close());
  const legacy = JSON.parse(db.prepare('SELECT value FROM admission').get().value);
  legacy.version = 1; delete legacy.cooldown_epoch; delete legacy.active.rateLimitRecorded;
  const raw = JSON.stringify(legacy);
  db.prepare('UPDATE admission SET value=?, digest=?').run(raw, createHash('sha256').update(raw).digest('hex'));
  const status = await h.make().status();
  assert.equal(status.cooldown_epoch, 1);
  const migrated = JSON.parse(db.prepare('SELECT value FROM admission').get().value);
  assert.equal(migrated.version, 2);
  for (const key of ['tokens', 'spacing', 'age', 'cooldown', 'queue', 'recovery', 'auth']) assert.deepEqual(migrated[key], legacy[key]);
  assert.equal(migrated.active.id, legacy.active.id);
  assert.equal(migrated.active.probe, true);
  await probe.release({ type: 'rate_limit' });
});

test('epoch corruption and counter exhaustion fail closed without resetting state', async t => {
  for (const value of [null, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1, undefined, Number.MAX_SAFE_INTEGER]) {
    const h = await fixture(t), g = h.make();
    await g.status(); await g.close();
    const db = new DatabaseSync(h.file);
    const state = JSON.parse(db.prepare('SELECT value FROM admission').get().value);
    state.cooldown_epoch = value;
    const raw = JSON.stringify(state);
    db.prepare('UPDATE admission SET value=?, digest=?').run(raw, createHash('sha256').update(raw).digest('hex')); db.close();
    const next = h.make();
    if (value === Number.MAX_SAFE_INTEGER) {
      await assert.rejects(next.defer({ retry_at: h.clock.now() + 2000, source: 'retry_after' }), { code: 'gmgn_admission_state' });
      assert.equal((await next.status()).cooldown_epoch, value);
    } else await assert.rejects(next.status(), { code: 'gmgn_admission_state' });
  }
});

test('epoch cannot reset across clock rollback or reboot and probe failure does not increment it', async t => {
  const h = await fixture(t), g = h.make();
  await g.defer({ retry_at: h.clock.now() + 2000, source: 'retry_after' }); h.advance(2000);
  const probe = await g.acquire({ weight: 1, minDelayMs: 0 });
  await probe.release({ type: 'failure' });
  assert.equal((await g.status()).cooldown_epoch, 1);
  await g.close();
  h.advance(-1000);
  assert.equal((await h.make().status()).cooldown_epoch, 1);
  h.clock.bootId = 'reboot';
  assert.equal((await h.make().status()).cooldown_epoch, 1);
});

test('stale expected epoch rejects admission without consuming a reservation', async t => {
  const h = await fixture(t), g = h.make();
  await g.defer({ retry_at: h.clock.now() + 2000, source: 'retry_after' }); h.advance(2000);
  await (await g.acquire({ weight: 1, minDelayMs: 0 })).release({ type: 'success' });
  const before = await g.status();
  await assert.rejects(g.acquire({ weight: 5, minDelayMs: 0, expectedEpoch: 0 }), { code: 'gmgn_admission_superseded' });
  assert.equal((await g.status()).tokens, before.tokens);
  assert.equal((await g.status()).queued, 0);
});

test('v1 migration retains a live queued request and does not refill its empty budget', async t => {
  const h = await fixture(t), g = h.make();
  const controller = new AbortController();
  const queued = assert.rejects(g.acquire({ weight: 5, minDelayMs: 2500, signal: controller.signal }), { code: 'gmgn_admission_cancelled' });
  while ((await g.status()).queued !== 1) await new Promise(resolve => setTimeout(resolve, 2));
  const db = new DatabaseSync(h.file);
  const legacy = JSON.parse(db.prepare('SELECT value FROM admission').get().value);
  legacy.version = 1; delete legacy.cooldown_epoch;
  const raw = JSON.stringify(legacy);
  db.prepare('UPDATE admission SET value=?, digest=?').run(raw, createHash('sha256').update(raw).digest('hex'));
  const status = await h.make().status();
  assert.equal(status.tokens, 0); assert.equal(status.queued, 1);
  const migrated = JSON.parse(db.prepare('SELECT value FROM admission').get().value);
  assert.deepEqual(migrated.queue, legacy.queue);
  db.close(); controller.abort(); await queued;
});
