#!/usr/bin/env bash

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

msg_info "Installing Dependencies"
$STD apt-get install -y ca-certificates curl
msg_ok "Installed Dependencies"

msg_info "Installing LanBeam"
mkdir -p /opt/lanbeam
ARCH=$(dpkg --print-architecture)
RELEASE=$(curl -fsSL "https://api.github.com/repos/henriquemenezes/lanbeam/releases/latest" \
  | grep '"tag_name"' | head -n1 | cut -d'"' -f4)
TARBALL="lanbeam-${RELEASE}-linux-${ARCH}.tar.gz"
TMPDIR=$(mktemp -d)
trap 'rm -rf "${TMPDIR}"' EXIT
curl -fsSL "https://github.com/henriquemenezes/lanbeam/releases/download/${RELEASE}/${TARBALL}" \
  -o "${TMPDIR}/${TARBALL}"
if curl -fsSL "https://github.com/henriquemenezes/lanbeam/releases/download/${RELEASE}/checksums.txt" \
  -o "${TMPDIR}/checksums.txt" 2>/dev/null; then
  (cd "${TMPDIR}" && grep " ${TARBALL}\$" checksums.txt | sha256sum -c - >/dev/null)
fi
tar -C "${TMPDIR}" -xzf "${TMPDIR}/${TARBALL}"
chmod +x "${TMPDIR}/lanbeam-${ARCH}"
mv "${TMPDIR}/lanbeam-${ARCH}" /opt/lanbeam/lanbeam
echo "${RELEASE}" >~/.lanbeam
msg_ok "Installed LanBeam ${RELEASE}"

msg_info "Creating Service"
cat <<EOF >/etc/systemd/system/lanbeam.service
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
