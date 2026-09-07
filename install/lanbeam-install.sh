#!/usr/bin/env bash

# Copyright (c) 2021-2026 tteck
# Author: <your name>
# License: MIT | https://github.com/community-scripts/ProxmoxVE/raw/main/LICENSE
# Source: https://github.com/GITHUB_REPO

source /dev/stdin <<<"$FUNCTIONS_FILE_PATH"
color
verb_ip6
catch_errors
setting_up_container
network_check
update_os

msg_info "Installing Dependencies"
$STD apt-get install -y ca-certificates curl
msg_ok "Installed Dependencies"

msg_info "Installing LanBeam"
mkdir -p /opt/lanbeam
ARCH=$(dpkg --print-architecture)   # amd64 or arm64
if [[ -n "${LANBEAM_BASE_URL}" ]]; then
  # Local/dev override: LANBEAM_BASE_URL=http://192.168.1.x:8000 bash install.sh
  TARBALL="${LANBEAM_BASE_URL}/lanbeam-dev-linux-${ARCH}.tar.gz"
  RELEASE="dev"
else
  RELEASE=$(curl -fsSL "https://api.github.com/repos/GITHUB_REPO/releases/latest" \
    | grep '"tag_name"' | cut -d'"' -f4)
  TARBALL="https://github.com/GITHUB_REPO/releases/download/${RELEASE}/lanbeam-${RELEASE}-linux-${ARCH}.tar.gz"
fi
curl -fsSL "${TARBALL}" | tar -C /opt/lanbeam -xzf - --strip-components=0
chmod +x /opt/lanbeam/lanbeam-${ARCH}
mv /opt/lanbeam/lanbeam-${ARCH} /opt/lanbeam/lanbeam
msg_ok "Installed LanBeam ${RELEASE}"

msg_info "Creating Service"
cat <<EOF >/etc/systemd/system/lanbeam.service
[Unit]
Description=LanBeam — LAN-only P2P sharing relay
After=network.target

[Service]
ExecStart=/opt/lanbeam/lanbeam -addr :8443
WorkingDirectory=/opt/lanbeam
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl enable -q --now lanbeam
msg_ok "Created Service"

motd_ssh
customize
cleanup_lxc
