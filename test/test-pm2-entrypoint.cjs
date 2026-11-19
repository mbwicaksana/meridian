const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { test } = require('node:test');

test('direct Node and PM2 ESM entrypoints start automation, library imports do not', () => {
  const root = path.resolve(__dirname, '..');
  const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  const block = source.match(/const entrypoint = [\s\S]+?const isMain = [^\n]+;/)?.[0];
  assert.ok(block);
  const target = path.join(root, 'index.js');
  for (const [argv, env, send, expected] of [
    [[process.execPath, target], {}, undefined, true],
    [[process.execPath, '/pm2/lib/ProcessContainerFork.js'], { pm_exec_path: target }, () => {}, true],
    [[process.execPath, '/pm2/lib/ProcessContainerFork.js'], { pm_exec_path: '/other/index.js' }, () => {}, false],
    [[process.execPath, '/test/import.js'], {}, undefined, false],
    [[process.execPath, '/test/import.js'], { pm_exec_path: target }, undefined, false],
    [[process.execPath], {}, undefined, false],
  ]) {
    assert.equal(vm.runInNewContext(`${block.replace('fileURLToPath(import.meta.url)', 'target')}\nisMain`, {
      process: { argv, env, send }, path, target,
    }), expected);
  }
});
