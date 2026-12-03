#!/usr/bin/env bash
# Pull the latest Wander code from GitHub and restart. Run on the server:
#   sudo bash /opt/wander/deploy/update.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
git -C /opt/wander pull --ff-only
systemctl restart wander
sleep 2
curl -fsS --max-time 5 http://127.0.0.1:3000/ >/dev/null && echo "Updated: $(git -C /opt/wander log --oneline -1)" \
  || { journalctl -u wander -n 30 --no-pager; exit 1; }
