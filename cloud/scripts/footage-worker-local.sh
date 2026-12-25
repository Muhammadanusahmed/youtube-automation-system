#!/usr/bin/env bash
# Runs the footage worker once on this computer (home internet, cookies from your browser).
# Settings live in cloud/.env.footage (never committed):
#   APP_URL=https://your-app.vercel.app
#   RENDER_WEBHOOK_SECRET=...            (same value as in Vercel)
#   YOUTUBE_COOKIES_BROWSER=chrome       (or "chrome:Profile 2" for a second Chrome profile)
# install-footage-cron.sh runs this every 30 minutes.
set -euo pipefail
cd "$(dirname "$0")/.."
# cron has no desktop session; yt-dlp needs it to unlock Chrome's saved cookies.
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
[[ -f .env.footage ]] || { echo "cloud/.env.footage is missing"; exit 1; }
set -a; source .env.footage; set +a
for tool in node yt-dlp ffmpeg ffprobe; do command -v "$tool" >/dev/null || { echo "$tool is not installed"; exit 1; }; done
# One run at a time, even when a slow run overlaps the next half hour.
exec 9>"${TMPDIR:-/tmp}/lumen-footage.lock"
flock -n 9 || { echo "another footage run is still working"; exit 0; }
npx --no-install tsx scripts/footage-worker.ts
