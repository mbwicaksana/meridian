// Run only through meridian-audit-sandbox.cjs from the repository root.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
assert.equal(process.cwd(), '/work');
const checks = [
  ['dashboard-tests', ['npm', '--prefix', 'dashboard', 'test']],
  ['typecheck', ['npm', '--prefix', 'dashboard', 'run', 'typecheck']],
  ['productivity-tests', ['npm', 'run', 'test:post-close-productivity']],
  ['storage-tests', ['node', '--test', 'test/test-v280-observation-storage.js', 'test/test-v280-observation-migration.js']],
  ['server-build', ['npm', '--prefix', 'dashboard/server', 'run', 'build']],
  ['benchmark', ['node', '--import', './dashboard/node_modules/tsx/dist/loader.mjs', 'dashboard/server/test/insights-benchmark.ts']],
];
const results = [];
for (const [name, command] of checks) {
  const started = Date.now(), output = `/results/v280-insights-${name}-final.txt`;
  const fd = fs.openSync(output, 'w');
  const run = spawnSync(command[0], command.slice(1), { stdio: ['ignore', fd, fd], timeout: 180000 });
  fs.closeSync(fd);
  const text = fs.readFileSync(output, 'utf8');
  results.push({ name, command: command.join(' '), exit: run.status, signal: run.signal,
    duration_ms: Date.now() - started, output,
    ...(name.endsWith('tests') ? { tests: Number(text.match(/# tests (\d+)/)?.[1]),
      pass: Number(text.match(/# pass (\d+)/)?.[1]), fail: Number(text.match(/# fail (\d+)/)?.[1]) } : {}) });
  fs.writeFileSync('/results/v280-insights-verification.json', JSON.stringify(results, null, 2));
  if (run.status !== 0) { process.exitCode = 1; break; }
}
