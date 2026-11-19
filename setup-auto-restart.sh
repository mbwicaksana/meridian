#!/bin/bash
# Guidance only: no installation, cron edits, or PM2 operations.

set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
printf '%s\n' \
    'Nothing installed or restarted. PM2 packaging is not yet deployed.' \
    "Read $SCRIPT_DIR/docs/pm2-recovery.md before manual migration." \
    'Disable only verified legacy Meridian watchdog entries and confirm the old process is gone.' \
    'The repo service template targets ~/.config/systemd/user/pm2-bayu.service.' \
    'It manages the shared PM2 daemon, including other apps; do not restart it during migration.' \
    'Saving the desired PM2 process list and enabling boot recovery require separate operator approval.'
