#!/bin/bash
# Dashboard server startup script with lifecycle enabled
export MERIDIAN_LIFECYCLE_ENABLED=true
export MERIDIAN_NPM_BIN=/home/bayu/.hermes/node/bin/npm
export MERIDIAN_ROOT=/home/bayu/meridian
export DASHBOARD_HOST=100.106.76.108
cd /home/bayu/meridian
exec node dashboard/server/dist/src/index.js
