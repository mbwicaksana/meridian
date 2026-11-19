import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { BASELINE, blobHash, currentSources, runWorkload } from './v290-candidate-harness.js';

// Run ONLY through scripts/run-isolated-tests.cjs, with --experimental-vm-modules.
// Capture reviewed old source without mounting .git or importing config:
// git show 040d8a4:tools/gmgn.js 040d8a4:tools/screening.js | node scripts/run-isolated-tests.cjs node --experimental-vm-modules test/test-v290-candidate-parity.js --capture-baseline
assert.equal(process.cwd(), '/work', 'source-only isolated harness required');
const capture = process.argv.includes('--capture-baseline');
const report = { synthetic: true, baseline: BASELINE, status: 'running', workloads: [],
  failures: [],
  limitations: ['Static synthetic markets; not production latency, zero-429, deployment, or profit evidence.',
    'No concurrent full-scan sharing in this matrix; duplicate work avoided means observed token-info cache hits.',
    'Provider response duration is zero; queue and refill time use an advancing fake clock starting at elapsed zero.'] };
try {
  let sources;
  if (capture) {
    const input = readFileSync(0, 'utf8');
    const boundary = input.lastIndexOf('import { config } from "../config.js";');
    assert.ok(boundary > 0);
    sources = { gmgn: input.slice(0, boundary), screening: input.slice(boundary) };
    assert.equal(blobHash(sources.gmgn), BASELINE.gmgn_blob);
    assert.equal(blobHash(sources.screening), BASELINE.screening_blob);
  } else sources = currentSources();
  report.source_sha256 = Object.fromEntries(Object.entries(sources).map(([name, source]) =>
    [name, createHash('sha256').update(source).digest('hex')]));
  report.fixture_sha256 = createHash('sha256').update(readFileSync(new URL('./v290-candidate-fixture.js', import.meta.url))).digest('hex');
  const expected = capture ? null : JSON.parse(readFileSync(new URL('./v290-candidate-baseline.json', import.meta.url)));
  if (expected) {
    assert.equal(expected.synthetic, true);
    assert.deepEqual(expected.baseline, BASELINE);
    assert.equal(report.fixture_sha256, expected.fixture_sha256, 'fixture changes require explicit old-source recapture');
  }
  for (const delay of [0, 2500]) for (const mixed of [false, true]) for (const count of [20, 40, 60]) {
    const key = `${count}/${mixed ? 'mixed' : 'all'}/${delay}`;
    try {
      const workload = await runWorkload(sources, { count, mixed, delay, actualGate: !capture });
      report.workloads.push({ key, ...workload });
      for (const result of workload.results) {
        if (expected) assert.equal(result.snapshot_sha256, expected.snapshots[`${key}/${result.phase}`], `AC07 ${key}/${result.phase}`);
        console.log(`${key}/${result.phase}: stages=${Object.values(result.snapshot.stages).map(s => s.length).join('/')} requests=${result.dispatched_requests} units=${result.weighted_units} fake_ms=${result.scan_time_ms} snapshot=${result.snapshot_sha256}`);
        if (!capture) console.log(`  queue_p95/max_ms=${result.queue_wait_ms.p95}/${result.queue_wait_ms.max} evidence_p95/max_ms=${result.evidence_age_ms.p95}/${result.evidence_age_ms.max} info_cache_hits=${result.info_cache_hits}`);
      }
    } catch (error) {
      report.failures.push({ key, message: error.message, evidence: error.workloadEvidence ?? null });
      console.error(`${key}: ${error.message}`);
    }
    writeFileSync('/results/v290-candidate-workload.json', JSON.stringify(report, null, 2) + '\n');
  }
  if (!capture) report.external_ip_limit = await runWorkload(sources,
    { count: 20, mixed: false, delay: 0, actualGate: true, externalLimit: true });
  report.status = capture ? 'baseline_captured' : 'passed';
  if (report.failures.length) { report.status = 'failed'; process.exitCode = 1; }
  if (capture) {
    const snapshots = Object.fromEntries(report.workloads.flatMap(w => w.results.map(r => [`${w.key}/${r.phase}`, r.snapshot_sha256])));
    writeFileSync('/results/v290-candidate-baseline.json', JSON.stringify({ synthetic: true, baseline: BASELINE,
      fixture_sha256: report.fixture_sha256, snapshots }, null, 2) + '\n');
  }
} catch (error) {
  report.status = 'failed';
  report.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1;
  console.error(error);
} finally {
  writeFileSync('/results/v290-candidate-workload.json', JSON.stringify(report, null, 2) + '\n');
}
