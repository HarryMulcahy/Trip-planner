#!/usr/bin/env bash
# One-time setup of Wander on a fresh Ubuntu server (written for Oracle Cloud's
# Always Free VMs, works on any Ubuntu 22.04/24.04 box). Safe to re-run.
#
#   curl -fsSLO https://raw.githubusercontent.com/HarryMulcahy/Trip-planner/main/deploy/oracle-setup.sh
#   sudo bash oracle-setup.sh                      # uses <your-ip>.sslip.io as the address
#   sudo DOMAIN=mytrips.duckdns.org bash oracle-setup.sh   # or your own (sub)domain
#
# Result: Wander at https://DOMAIN with a free, auto-renewing HTTPS certificate,
# running as an unprivileged systemd service, data in /var/lib/wander, daily
# backups in /var/backups (14 kept). Update later with: sudo bash /opt/wander/deploy/update.sh
set -euo pipefail

REPO="${REPO:-https://github.com/HarryMulcahy/Trip-planner.git}"
APP_DIR=/opt/wander
DATA_DIR=/var/lib/wander
NODE_MAJOR=22

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mError: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run with sudo:  sudo bash $0"
command -v apt-get >/dev/null || die "this script expects Ubuntu/Debian (apt-get)"
export DEBIAN_FRONTEND=noninteractive

say "Installing base packages"
apt-get update -y
apt-get install -y ca-certificates curl gnupg git debian-keyring debian-archive-keyring apt-transport-https iptables-persistent netfilter-persistent

# ---------------------------------------------------------------- address ---
if [ -z "${DOMAIN:-}" ]; then
  IP="$(curl -fsS --max-time 10 https://api.ipify.org || true)"
  [[ "$IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "couldn't detect the public IP; re-run with DOMAIN=your.domain"
  # sslip.io resolves 1-2-3-4.sslip.io to 1.2.3.4 — a free hostname, no signup,
  # which lets Caddy get a real HTTPS certificate.
  DOMAIN="${IP//./-}.sslip.io"
fi
say "Wander will be served at https://$DOMAIN"

# ------------------------------------------------------------------- node ---
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  say "Installing Node.js $NODE_MAJOR"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
fi
node --version

# ------------------------------------------------------------------ caddy ---
if ! command -v caddy >/dev/null; then
  say "Installing Caddy (automatic HTTPS)"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi

# -------------------------------------------------------------------- app ---
say "Fetching Wander"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only
else
  git clone --depth 1 "$REPO" "$APP_DIR"
fi

id wander >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin wander
install -d -o wander -g wander -m 750 "$DATA_DIR"

say "Creating the wander service"
cat > /etc/systemd/system/wander.service <<UNIT
[Unit]
Description=Wander trip planner
After=network-online.target
Wants=network-online.target

[Service]
User=wander
Group=wander
WorkingDirectory=$APP_DIR
Environment=PORT=3000
Environment=HOST=127.0.0.1
Environment=WANDER_DATA=$DATA_DIR/wander.json
Environment=COOKIE_SECURE=1
Environment=TRUST_PROXY=1
ExecStart=/usr/bin/env node server.js
Restart=always
RestartSec=3
# Hardening: the app can only write its own data directory
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now wander
systemctl restart wander

say "Configuring Caddy for $DOMAIN"
cat > /etc/caddy/Caddyfile <<CADDY
$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:3000
}
CADDY
systemctl enable caddy
systemctl reload caddy || systemctl restart caddy

# --------------------------------------------------------------- firewall ---
# Oracle's Ubuntu images ship iptables rules that reject everything except SSH.
# Insert ACCEPT rules for 80/443 *before* that REJECT rule, then persist them.
say "Opening ports 80 and 443 in the server firewall"
for port in 80 443; do
  if ! iptables -C INPUT -p tcp -m state --state NEW --dport "$port" -j ACCEPT 2>/dev/null; then
    pos="$(iptables -L INPUT --line-numbers -n | awk '$2 == "REJECT" {print $1; exit}')"
    if [ -n "$pos" ]; then
      iptables -I INPUT "$pos" -p tcp -m state --state NEW --dport "$port" -j ACCEPT
    else
      iptables -A INPUT -p tcp -m state --state NEW --dport "$port" -j ACCEPT
    fi
  fi
done
netfilter-persistent save

# ---------------------------------------------------------------- backups ---
cat > /etc/cron.daily/wander-backup <<'BACKUP'
#!/bin/sh
# Daily snapshot of Wander's data (accounts, trips, receipts); keeps 14 days.
tar -czf "/var/backups/wander-$(date +%F).tgz" -C /var/lib wander
find /var/backups -name 'wander-*.tgz' -mtime +14 -delete
BACKUP
chmod 755 /etc/cron.daily/wander-backup

# ------------------------------------------------------------------ check ---
say "Checking"
sleep 2
if curl -fsS --max-time 5 http://127.0.0.1:3000/ >/dev/null; then
  echo "Wander is running."
else
  journalctl -u wander -n 30 --no-pager || true
  die "Wander didn't start — see the log above"
fi

cat <<DONE

------------------------------------------------------------------------
 Done. Open  https://$DOMAIN  (the first visit can take ~30 s while the
 HTTPS certificate is issued).

 If it doesn't load from your phone/laptop, the usual cause is the Oracle
 console firewall: add Ingress rules for TCP 80 and 443 from 0.0.0.0/0
 (see README → "Put it on your phone").

 Useful commands:
   sudo bash $APP_DIR/deploy/update.sh     # pull the latest code from GitHub
   systemctl status wander caddy           # are they running?
   journalctl -u wander -f                 # live app log
   ls /var/backups/wander-*                # daily data backups
------------------------------------------------------------------------
DONE
