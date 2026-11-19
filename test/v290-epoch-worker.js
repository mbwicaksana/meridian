import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createGmgnAdmission } from '../gmgn-admission.js';
import { createGmgnTransport, fetchFreshGmgnTokenAgeEvidence } from '../tools/gmgn.js';
assert.equal(process.cwd(), '/work');
const [rootDir, at, mono, mode] = process.argv.slice(2);
let now = Number(at), elapsed = Number(mono), calls = 0;
const baseUrl = 'https://gmgn.invalid', key = 'synthetic-offline-not-a-credential';
const gate = createGmgnAdmission({ rootDir, partition: createHash('sha256').update(JSON.stringify([baseUrl, key])).digest('hex'),
  clock: { now: () => now, monotonic: () => elapsed, bootId: 'completion-test', sleep: async ms => { now += ms; elapsed += ms; } }, pollMs: 1000 });
try {
  if (mode === 'ban') {
    const transport = createGmgnTransport({ admission: gate, now: () => now,
      getSettings: () => ({ baseUrl, requestDelayMs: 0, maxRetries: 0 }), getKey: () => key,
      fetchImpl: async () => ++calls === 1 ? new Response('{}', { status: 429, headers: { 'Retry-After': '2' } }) : new Response('{}') });
    await assert.rejects(fetchFreshGmgnTokenAgeEvidence('synthetic-mint-000', { transport }), { code: 'deferred_rate_limit' });
    now += 4000; elapsed += 4000;
    await transport.fetch('/v1/market/rank');
  }
  const status = await gate.preflight();
  await gate.close();
  process.send({ epoch: status.cooldown_epoch, status, now });
} catch (error) { process.send({ error: error.message, now }); process.exitCode = 1; }
process.disconnect();
