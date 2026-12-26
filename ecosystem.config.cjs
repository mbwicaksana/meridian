const { dirname, join } = require('node:path');
const nodeDir = dirname(process.execPath);
const pm2Bin = process.env.MERIDIAN_PM2_BIN || join(nodeDir, 'pm2');
const path = [...new Set([nodeDir, dirname(pm2Bin), '/usr/local/bin', '/usr/bin', '/bin'])].join(':');

module.exports = {
  apps: [
    {
      name: 'meridian',
      cwd: __dirname,
      script: 'index.js',
      interpreter: process.execPath,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      // PM2 caps exponential backoff at 15s; unstable restarts are finite.
      exp_backoff_restart_delay: 1000,
      min_uptime: 30000,
      max_restarts: 100,
      kill_timeout: 60000,
      env: { PATH: path },
    },
    {
      name: 'meridian-dashboard',
      cwd: __dirname,
      script: 'dashboard/server/dist/src/index.js',
      interpreter: process.execPath,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      exp_backoff_restart_delay: 1000,
      min_uptime: 30000,
      max_restarts: 100,
      kill_timeout: 60000,
      env: {
        PATH: path,
        DASHBOARD_HOST: process.env.DASHBOARD_HOST || '127.0.0.1',
        DASHBOARD_PORT: process.env.DASHBOARD_PORT || '3101',
        MERIDIAN_ROOT: __dirname,
        MERIDIAN_LIFECYCLE_ENABLED: process.env.MERIDIAN_LIFECYCLE_ENABLED === 'true' ? 'true' : 'false',
        MERIDIAN_PM2_BIN: pm2Bin,
      },
    },
  ],
};
