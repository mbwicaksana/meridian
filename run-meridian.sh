#!/bin/bash
# Fixed PM2 adapter. Does not save the shared process list.
# Usage: ./run-meridian.sh [start|stop|restart|status]

set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ $# -gt 1 ]]; then
    printf 'Usage: %s {start|stop|restart|status}\n' "$0" >&2
    exit 1
fi

pm2_run() {
    # Do not pass CLI-loaded credentials or ad hoc trading overrides to PM2.
    exec /usr/bin/env -i HOME=/home/bayu PM2_HOME=/home/bayu/.pm2 \
        PATH=/home/bayu/.hermes/node/bin:/home/bayu/.local/bin:/usr/bin:/bin \
        MERIDIAN_PM2_BIN=/home/bayu/.local/bin/pm2 \
        /home/bayu/.hermes/node/bin/node "$SCRIPT_DIR/scripts/pm2-control.cjs" "$@"
}

case "${1:-status}" in
    start|stop|restart|status) pm2_run "${1:-status}" ;;
    *) printf 'Usage: %s {start|stop|restart|status}\n' "$0" >&2; exit 1 ;;
esac
