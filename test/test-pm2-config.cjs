const assert = require('node:assert/strict');
const path = require('node:path');
const load = () => {
  delete require.cache[require.resolve('../ecosystem.config.cjs')];
  return require('../ecosystem.config.cjs');
};
for (const key of ['DASHBOARD_HOST', 'DASHBOARD_PORT', 'MERIDIAN_LIFECYCLE_ENABLED', 'MERIDIAN_PM2_BIN']) delete process.env[key];
const config = load();

const root = path.resolve(__dirname, '..');
const nodeDir = path.dirname(process.execPath);
const publicPath = [...new Set([nodeDir, '/usr/local/bin', '/usr/bin', '/bin'])].join(':');

assert.deepEqual(Object.keys(config), ['apps']);
assert.equal(config.apps.length, 2);

for (const [index, name, script, env] of [
  [0, 'meridian', 'index.js', { PATH: publicPath }],
  [1, 'meridian-dashboard', 'dashboard/server/dist/src/index.js', {
    PATH: publicPath,
    DASHBOARD_HOST: '127.0.0.1',
    DASHBOARD_PORT: '3101',
    MERIDIAN_ROOT: root,
    MERIDIAN_LIFECYCLE_ENABLED: 'false',
    MERIDIAN_PM2_BIN: path.join(nodeDir, 'pm2'),
  }],
]) {
  // Exact shape also excludes credentials, daemon signal overrides and reload triggers.
  assert.deepEqual(config.apps[index], {
    name,
    cwd: root,
    script,
    interpreter: process.execPath,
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

Object.assign(process.env, { DASHBOARD_HOST: '127.0.0.2', DASHBOARD_PORT: '4200',
  MERIDIAN_PM2_BIN: '/opt/pm2/bin/pm2', MERIDIAN_LIFECYCLE_ENABLED: 'true', WALLET_PRIVATE_KEY: 'sentinel' });
const [agent, dashboard] = load().apps;
assert.equal(dashboard.env.DASHBOARD_HOST, '127.0.0.2');
assert.equal(dashboard.env.DASHBOARD_PORT, '4200');
assert.equal(dashboard.env.MERIDIAN_PM2_BIN, '/opt/pm2/bin/pm2');
assert.equal(dashboard.env.MERIDIAN_LIFECYCLE_ENABLED, 'true');
assert.deepEqual(Object.keys(agent.env), ['PATH']);
assert.ok(!Object.hasOwn(dashboard.env, 'WALLET_PRIVATE_KEY'));
