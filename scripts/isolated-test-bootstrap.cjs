const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
assert.equal(process.cwd(), '/work');
assert.equal(fs.existsSync('/home/bayu/meridian'), false);
assert.equal(fs.existsSync('/work/state.json'), false);
assert.equal(fs.existsSync('/work/lessons.json'), false);
fs.mkdirSync('/tmp/opencode', { recursive: true });
for (const name of ['user-config', 'gmgn-config']) fs.copyFileSync(`/work/${name}.example.json`, `/work/${name}.json`);
const command = process.argv.slice(2);
const run = spawnSync(command[0], command.slice(1), {
  env: { PATH: '/runtime/bin:/usr/bin:/bin', HOME: '/tmp', LANG: 'C.UTF-8', TZ: 'UTC',
    OPENAI_API_KEY: 'synthetic-offline-test-not-a-credential', OPENROUTER_API_KEY: 'synthetic-offline-test-not-a-credential' },
  stdio: 'inherit', timeout: 1740000,
});
if (run.error) console.error(run.error.message);
process.exitCode = run.status ?? 1;
