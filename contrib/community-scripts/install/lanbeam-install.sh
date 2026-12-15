#!/usr/bin/env bash
# shellcheck disable=SC1090,SC1091,SC2154

# Copyright (c) 2021-2026 community-scripts ORG
# Author: Henrique Menezes (henriquemenezes)
# License: MIT | https://github.com/community-scripts/ProxmoxVE/raw/main/LICENSE
# Source: https://github.com/henriquemenezes/lanbeam

source /dev/stdin <<<"$FUNCTIONS_FILE_PATH"
color
verb_ip6
catch_errors
setting_up_container
network_check
update_os

ARCH=$(dpkg --print-architecture)
fetch_and_deploy_gh_release "lanbeam" "henriquemenezes/lanbeam" "prebuild" "latest" "/opt/lanbeam" "lanbeam-*-linux-${ARCH}.tar.gz"
chmod +x "/opt/lanbeam/lanbeam-${ARCH}"
mv -f "/opt/lanbeam/lanbeam-${ARCH}" /opt/lanbeam/lanbeam

msg_info "Creating Service"
cat <<'EOF' >/etc/systemd/system/lanbeam.service
[Unit]
Description=LanBeam — LAN-only encrypted P2P sharing relay
After=network-online.target
Wants=network-online.target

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
systemctl enable -q --now lanbeam
msg_ok "Created Service"

motd_ssh
customize
cleanup_lxc
