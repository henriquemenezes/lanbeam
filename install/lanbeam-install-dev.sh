#!/usr/bin/env bash
set -euo pipefail

# Dev-only install script — does NOT use the community-scripts framework.
# Fetches a pre-built binary from LANBEAM_BASE_URL (served by `make proxmox`
# + `python3 -m http.server` on the dev machine).
#
# Usage (inside a Debian CT, or via pct exec):
#   LANBEAM_BASE_URL=http://192.168.1.x:8000 bash lanbeam-install-dev.sh

: "${LANBEAM_BASE_URL:?LANBEAM_BASE_URL must be set (e.g. http://192.168.1.x:8000)}"

ARCH=$(dpkg --print-architecture)
TARBALL="${LANBEAM_BASE_URL}/dist/proxmox/lanbeam-dev-linux-${ARCH}.tar.gz"

echo "==> Updating packages"
apt-get update -q
apt-get install -y -q ca-certificates curl

echo "==> Downloading binary"
echo "    ${TARBALL}"
mkdir -p /opt/lanbeam
curl -fsSL "${TARBALL}" | tar -C /opt/lanbeam -xzf -
chmod +x "/opt/lanbeam/lanbeam-${ARCH}"
mv "/opt/lanbeam/lanbeam-${ARCH}" /opt/lanbeam/lanbeam

echo "==> Creating systemd service"
cat <<EOF >/etc/systemd/system/lanbeam.service
[Unit]
Description=LanBeam — LAN-only P2P sharing relay
After=network.target

[Service]
ExecStart=/opt/lanbeam/lanbeam -addr :8443
WorkingDirectory=/opt/lanbeam
DynamicUser=yes
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl enable --now lanbeam

echo "==> Configuring autologin"
mkdir -p /etc/systemd/system/container-getty@1.service.d
cat <<'EOF' >/etc/systemd/system/container-getty@1.service.d/override.conf
[Service]
ExecStart=
ExecStart=-/sbin/agetty --autologin root --noclear --keep-baud tty%I 115200,38400,9600 $TERM
EOF
systemctl daemon-reload
systemctl restart container-getty@1

echo "==> Hardening SSH — root login requires key, password disabled"
if [ -f /etc/ssh/sshd_config ]; then
  sed -i 's/^#*PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config
  grep -q '^PermitRootLogin' /etc/ssh/sshd_config \
    || echo 'PermitRootLogin prohibit-password' >> /etc/ssh/sshd_config
  systemctl restart ssh 2>/dev/null || systemctl restart sshd 2>/dev/null || true
fi

echo "==> Done — LanBeam running on :8443"
