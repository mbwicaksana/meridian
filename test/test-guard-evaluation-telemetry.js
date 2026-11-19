import assert from 'node:assert/strict';
import { buildGuardEvaluation } from '../tools/guard-evaluation.js';

const base = { position: { position: 'test' }, adapted: { ok: false, missing_or_invalid_fields: ['scan_authority'] },
  guardConfig: { continuingDeteriorationMode: 'shadow', farBelowWatchMovePct: 3, apiKey: 'secret' },
  evaluatedAt: Date.now(), stopLossPct: -12 };
const invalid = buildGuardEvaluation(base);
assert.equal(invalid.observation_status, 'rejected');
assert.equal(invalid.sl_threshold_met, null);
assert.deepEqual(invalid.invalid_fields, ['scan_authority']);
assert.equal(invalid.shadow_only, true);
assert.ok(!JSON.stringify(invalid).includes('secret'));
const failure = buildGuardEvaluation({ ...base, outcome: { block_code: 'guard_state_validation_failed', reason: 'position_not_found' } });
assert.equal(failure.reason, 'position_not_found');
assert.equal(failure.hypothetical_exit, false);
console.log('guard evaluation telemetry checks passed');
