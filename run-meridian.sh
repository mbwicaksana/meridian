#!/bin/bash
# Fixed PM2 adapter. Does not save the shared process list.
# Usage: bash run-meridian.sh [start|stop|restart|status]

set -eu
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ $# -gt 1 ]]; then
    printf 'Usage: %s {start|stop|restart|status}\n' "$0" >&2
    exit 1
fi

pm2_run() {
    local node_bin pm2_bin
    node_bin="$(type -P node)" || { echo 'Node.js >=22.13.0 is required.' >&2; exit 1; }
    pm2_bin="$(type -P pm2)" || { echo 'PM2 not found. Run npm install -g pm2.' >&2; exit 1; }
    # Do not pass CLI-loaded credentials or ad hoc trading overrides to PM2.
    exec /usr/bin/env -i HOME="$HOME" PM2_HOME="${PM2_HOME:-$HOME/.pm2}" \
        PATH="${node_bin%/*}:${pm2_bin%/*}:/usr/local/bin:/usr/bin:/bin" \
        MERIDIAN_PM2_BIN="$pm2_bin" \
        "$node_bin" "$SCRIPT_DIR/scripts/pm2-control.cjs" "$@"
}

case "${1:-status}" in
    start|stop|restart|status) pm2_run "${1:-status}" ;;
    *) printf 'Usage: %s {start|stop|restart|status}\n' "$0" >&2; exit 1 ;;
esac
