const NODE_BIN_DIR = '/home/ubuntu/.nvm/versions/node/v22.23.3/bin';
const path = `${NODE_BIN_DIR}:/usr/local/bin:/usr/bin:/bin`;

module.exports = {
  apps: [
    {
      name: 'meridian',
      cwd: __dirname,
      script: 'index.js',
      interpreter: `${NODE_BIN_DIR}/node`,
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
      interpreter: `${NODE_BIN_DIR}/node`,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      exp_backoff_restart_delay: 1000,
      min_uptime: 30000,
      max_restarts: 100,
      kill_timeout: 60000,
      env: {
        PATH: path,
        DASHBOARD_HOST: '100.97.132.31',
        DASHBOARD_PORT: '3101',
        MERIDIAN_ROOT: __dirname,
        MERIDIAN_LIFECYCLE_ENABLED: 'true',
        MERIDIAN_PM2_BIN: `${NODE_BIN_DIR}/pm2`,
      },
    },
  ],
};
