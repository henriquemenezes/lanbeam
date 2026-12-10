#!/usr/bin/env bash
set -euo pipefail

# Dev-only CT creation script — does NOT use the community-scripts framework.
# Creates a minimal Debian LXC and runs lanbeam-install-dev.sh inside it,
# downloading both the install script and the binary from LANBEAM_BASE_URL.
#
# LANBEAM_BASE_URL must point to the repo root being served via HTTP, e.g.:
#   cd /path/to/lanbeam && python3 -m http.server 8000
#   LANBEAM_BASE_URL=http://192.168.1.x:8000 bash <(curl -fsSL http://192.168.1.x:8000/ct/lanbeam-dev.sh)
#
# Optional overrides:
#   VMID          container ID          (default: next available via pvesh)
#   CT_STORAGE    storage pool          (default: local-lvm)
#   CT_BRIDGE     network bridge        (default: vmbr0)
#   CT_TEMPLATE   full path to .tar.*   (default: auto-detect debian-13)

: "${LANBEAM_BASE_URL:?LANBEAM_BASE_URL must be set (e.g. http://192.168.1.x:8000)}"

VMID="${VMID:-$(pvesh get /cluster/nextid 2>/dev/null || echo 999)}"
CT_STORAGE="${CT_STORAGE:-local-lvm}"
CT_BRIDGE="${CT_BRIDGE:-vmbr0}"

# Auto-detect Debian 13 template
if [[ -z "${CT_TEMPLATE:-}" ]]; then
  CT_TEMPLATE=$(find /var/lib/vz/template/cache -name "debian-13-standard_*.tar.*" 2>/dev/null | sort | tail -1)
  if [[ -z "$CT_TEMPLATE" ]]; then
    echo "ERROR: Debian 13 template not found in /var/lib/vz/template/cache"
    echo "Download with: pveam update && pveam download local debian-13-standard"
    exit 1
  fi
fi

echo "==> Creating LanBeam dev CT"
echo "    VMID     : ${VMID}"
echo "    Template : ${CT_TEMPLATE}"
echo "    Storage  : ${CT_STORAGE}"
echo "    Base URL : ${LANBEAM_BASE_URL}"

pct create "${VMID}" "${CT_TEMPLATE}" \
  --hostname lanbeam-dev \
  --memory 512 \
  --cores 1 \
  --rootfs "${CT_STORAGE}:4" \
  --net0 "name=eth0,bridge=${CT_BRIDGE},ip=dhcp" \
  --unprivileged 1 \
  --features nesting=1

echo "==> Starting CT ${VMID}"
pct start "${VMID}"

echo -n "==> Waiting for network"
for _ in $(seq 30); do
  if pct exec "${VMID}" -- ip route get 1.1.1.1 &>/dev/null; then
    echo " ready"
    break
  fi
  echo -n "."
  sleep 2
done

echo "==> Fetching install script on host"
_install_tmp=$(mktemp)
curl -fsSL "${LANBEAM_BASE_URL}/install/lanbeam-install-dev.sh" -o "${_install_tmp}"
pct push "${VMID}" "${_install_tmp}" /tmp/lanbeam-install-dev.sh
rm -f "${_install_tmp}"

echo "==> Running install inside CT"
pct exec "${VMID}" -- \
  env "LANBEAM_BASE_URL=${LANBEAM_BASE_URL}" \
  bash /tmp/lanbeam-install-dev.sh

CT_IP=$(pct exec "${VMID}" -- hostname -I 2>/dev/null | awk '{print $1}')

echo ""
echo "==> LanBeam is running in CT ${VMID}"
echo "    Access : https://${CT_IP}:8443"
echo ""
echo "    To destroy this test CT:"
echo "    pct stop ${VMID} && pct destroy ${VMID}"
