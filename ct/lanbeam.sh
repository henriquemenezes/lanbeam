#!/usr/bin/env bash
source <(curl -fsSL https://raw.githubusercontent.com/community-scripts/ProxmoxVE/main/misc/build.func)
# Copyright (c) 2021-2026 tteck
# Author: <your name>
# License: MIT | https://github.com/community-scripts/ProxmoxVE/raw/main/LICENSE
# Source: https://github.com/GITHUB_REPO

APP="LanBeam"
var_tags="${var_tags:-sharing}"
var_cpu="${var_cpu:-1}"
var_ram="${var_ram:-512}"
var_disk="${var_disk:-4}"
var_os="${var_os:-debian}"
var_version="${var_version:-13}"
var_arm64="${var_arm64:-yes}"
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

  msg_info "Stopping Service"
  systemctl stop lanbeam
  msg_ok "Stopped Service"

  msg_info "Updating ${APP}"
  RELEASE=$(curl -fsSL "https://api.github.com/repos/GITHUB_REPO/releases/latest" \
    | grep '"tag_name"' | cut -d'"' -f4)
  ARCH=$(dpkg --print-architecture)
  curl -fsSL "https://github.com/GITHUB_REPO/releases/download/${RELEASE}/lanbeam-${RELEASE}-linux-${ARCH}.tar.gz" \
    | tar -C /opt/lanbeam -xzf - --strip-components=0
  chmod +x /opt/lanbeam/lanbeam-${ARCH}
  mv /opt/lanbeam/lanbeam-${ARCH} /opt/lanbeam/lanbeam
  msg_ok "Updated ${APP} to ${RELEASE}"

  msg_info "Starting Service"
  systemctl start lanbeam
  msg_ok "Started Service"

  msg_ok "Updated successfully!"
  exit
}

start
build_container
description

msg_ok "Completed successfully!\n"
echo -e "${CREATING}${GN}${APP} setup has been successfully initialized!${CL}"
echo -e "${INFO}${YW}Access it using the following URL:${CL}"
echo -e "${GATEWAY}${BGN}https://${IP}:8443${CL}"
