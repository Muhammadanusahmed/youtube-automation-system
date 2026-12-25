#!/usr/bin/env bash
# Adds (once) a cron entry that runs the local footage worker every 30 minutes, logging to ~/lumen-footage.log.
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/footage-worker-local.sh"
chmod +x "$script"
line="*/30 * * * * \"$script\" >> \"$HOME/lumen-footage.log\" 2>&1"
( crontab -l 2>/dev/null | grep -vF "$script" || true; echo "$line" ) | crontab -
echo "Footage worker scheduled every 30 minutes. Log: $HOME/lumen-footage.log"
