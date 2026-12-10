#!/usr/bin/env bash
source <(curl -fsSL https://raw.githubusercontent.com/community-scripts/ProxmoxVE/main/misc/build.func)
# Copyright (c) 2021-2026 community-scripts ORG
# Author: Henrique Menezes (henriquemenezes)
# License: MIT | https://github.com/community-scripts/ProxmoxVE/raw/main/LICENSE
# Source: https://github.com/henriquemenezes/lanbeam

APP="LanBeam"
var_tags="${var_tags:-sharing;network}"
var_cpu="${var_cpu:-1}"
var_ram="${var_ram:-512}"
var_disk="${var_disk:-4}"
var_os="${var_os:-debian}"
var_version="${var_version:-13}"
var_unprivileged="${var_unprivileged:-1}"

header_info "$APP"
variables
color
catch_errors

function update_script() {
  header_info
  check_container_storage
  check_container_resources
  if [[ ! -f /opt/lanbeam/lanbeam ]]; then
    msg_error "No ${APP} Installation Found!"
    exit
  fi

  RELEASE=$(curl -fsSL "https://api.github.com/repos/henriquemenezes/lanbeam/releases/latest" \
    | grep '"tag_name"' | head -n1 | cut -d'"' -f4)
  if [[ -z "${RELEASE}" ]]; then
    msg_error "Failed to determine latest ${APP} release!"
    exit 1
  fi

  if [[ "${RELEASE}" != "$(cat ~/.lanbeam 2>/dev/null)" ]] || [[ ! -f ~/.lanbeam ]]; then
    msg_info "Downloading ${APP} ${RELEASE}"
    ARCH=$(dpkg --print-architecture)
    TMPDIR=$(mktemp -d)
    trap 'rm -rf "${TMPDIR}"' EXIT
    TARBALL="lanbeam-${RELEASE}-linux-${ARCH}.tar.gz"
    curl -fsSL "https://github.com/henriquemenezes/lanbeam/releases/download/${RELEASE}/${TARBALL}" \
      -o "${TMPDIR}/${TARBALL}"
    if curl -fsSL "https://github.com/henriquemenezes/lanbeam/releases/download/${RELEASE}/checksums.txt" \
      -o "${TMPDIR}/checksums.txt" 2>/dev/null; then
      (cd "${TMPDIR}" && grep " ${TARBALL}\$" checksums.txt | sha256sum -c - >/dev/null)
    fi
    tar -C "${TMPDIR}" -xzf "${TMPDIR}/${TARBALL}"
    chmod +x "${TMPDIR}/lanbeam-${ARCH}"
    msg_ok "Downloaded ${APP} ${RELEASE}"

    msg_info "Stopping Service"
    systemctl stop lanbeam
    msg_ok "Stopped Service"

    mv "${TMPDIR}/lanbeam-${ARCH}" /opt/lanbeam/lanbeam
    echo "${RELEASE}" >~/.lanbeam

    msg_info "Starting Service"
    systemctl start lanbeam
    msg_ok "Started Service"
    msg_ok "Updated successfully!"
  else
    msg_ok "No update required. ${APP} is already at ${RELEASE}."
  fi
  exit
}

start
build_container
description

msg_ok "Completed successfully!\n"
echo -e "${CREATING}${GN}${APP} setup has been successfully initialized!${CL}"
echo -e "${INFO}${YW}Access it using the following URL:${CL}"
echo -e "${GATEWAY}${BGN}https://${IP}:8443${CL}"
