const assert = require('node:assert/strict');
const path = require('node:path');
const config = require('../ecosystem.config.cjs');

const root = path.resolve(__dirname, '..');
const publicPath = '/home/bayu/.hermes/node/bin:/home/bayu/.local/bin:/usr/bin:/bin';

assert.deepEqual(Object.keys(config), ['apps']);
assert.equal(config.apps.length, 2);

for (const [index, name, script, env] of [
  [0, 'meridian', 'index.js', { PATH: publicPath }],
  [1, 'meridian-dashboard', 'dashboard/server/dist/src/index.js', {
    PATH: publicPath,
    DASHBOARD_HOST: '100.106.76.108',
    DASHBOARD_PORT: '3101',
    MERIDIAN_ROOT: root,
    MERIDIAN_LIFECYCLE_ENABLED: 'true',
    MERIDIAN_PM2_BIN: '/home/bayu/.local/bin/pm2',
  }],
]) {
  // Exact shape also excludes credentials, daemon signal overrides and reload triggers.
  assert.deepEqual(config.apps[index], {
    name,
    cwd: root,
    script,
    interpreter: '/home/bayu/.hermes/node/bin/node',
    exec_mode: 'fork',
    instances: 1,
    autorestart: true,
    exp_backoff_restart_delay: 1000,
    min_uptime: 30000,
    max_restarts: 100,
    kill_timeout: 60000,
    env,
  });
}
