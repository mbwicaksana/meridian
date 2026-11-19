const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
assert.equal(process.cwd(), '/work', 'Use npm run test:isolated');
const checks = [
  ['release', ['npm', 'run', 'test:v280']],
  ['release-v290', ['npm', 'run', 'test:v290']],
  ['full-root', ['npm', 'test']],
  ['state-atomic', ['node', 'test/test-state-atomic.js']],
  ['pm2', ['npm', 'run', 'test:pm2']],
  ['dashboard', ['npm', '--prefix', 'dashboard', 'test']],
  ['typecheck', ['npm', '--prefix', 'dashboard', 'run', 'typecheck']],
  ['build', ['npm', '--prefix', 'dashboard', 'run', 'build']],
  ['benchmark', ['node', '--import', './dashboard/node_modules/tsx/dist/loader.mjs', 'dashboard/server/test/insights-benchmark.ts']],
];
const results = [];
for (const [name, command] of checks) {
  const started = Date.now(), file = `/results/${name}.txt`, fd = fs.openSync(file, 'w');
  const run = spawnSync(command[0], command.slice(1), { stdio: ['ignore', fd, fd], timeout: 600000 });
  fs.closeSync(fd);
  const result = { name, command: command.join(' '), exit: run.status, signal: run.signal,
    error: run.error?.message ?? null, duration_ms: Date.now() - started, output: file };
  results.push(result); console.log(JSON.stringify(result));
  fs.writeFileSync('/results/verification.json', JSON.stringify(results, null, 2) + '\n');
}
if (results.find(r => r.name === 'build')?.exit === 0) {
  fs.cpSync('/work/dashboard/client/dist', '/results/client-dist', { recursive: true });
  fs.cpSync('/work/dashboard/server/dist', '/results/server-dist', { recursive: true });
}
process.exitCode = results.some(r => r.exit !== 0) ? 1 : 0;
