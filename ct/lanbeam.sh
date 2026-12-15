#!/usr/bin/env bash
# shellcheck disable=SC1090,SC2034,SC2154
COMMUNITY_SCRIPTS_URL="${COMMUNITY_SCRIPTS_URL:-https://raw.githubusercontent.com/henriquemenezes/lanbeam/main}"
_cs_boot="${COMMUNITY_SCRIPTS_CORE_DIR:-$(dirname "${BASH_SOURCE[0]}")/../../core}/core/build.func"
source "$_cs_boot" 2>/dev/null || source <(curl -fsSL "${COMMUNITY_SCRIPTS_CORE_URL:-https://raw.githubusercontent.com/community-scripts/core/main}/core/build.func")
# Copyright (c) 2021-2026 community-scripts ORG
# Author: Henrique Menezes (henriquemenezes)
# License: MIT | https://github.com/henriquemenezes/lanbeam/raw/main/LICENSE
# Source: https://github.com/henriquemenezes/lanbeam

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
  if check_for_gh_release "lanbeam" "henriquemenezes/lanbeam"; then
    msg_info "Stopping Service"
    systemctl stop lanbeam
    msg_ok "Stopped Service"

    ARCH=$(dpkg --print-architecture)
    fetch_and_deploy_gh_release "lanbeam" "henriquemenezes/lanbeam" "prebuild" "latest" "/opt/lanbeam" "lanbeam-*-linux-${ARCH}.tar.gz"
    chmod +x "/opt/lanbeam/lanbeam-${ARCH}"
    mv -f "/opt/lanbeam/lanbeam-${ARCH}" /opt/lanbeam/lanbeam

    msg_info "Starting Service"
    systemctl start lanbeam
    msg_ok "Started Service"
    msg_ok "Updated successfully!"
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
