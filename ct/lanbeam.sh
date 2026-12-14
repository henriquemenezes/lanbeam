#!/usr/bin/env bash
set -euo pipefail

# LanBeam — Proxmox VE LXC installer & updater
# Source:  https://github.com/henriquemenezes/lanbeam
# License: MIT (Copyright (c) 2026 Henrique Menezes)
#
# Run on a Proxmox VE host to create an unprivileged Debian LXC container:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/henriquemenezes/lanbeam/main/ct/lanbeam.sh)"
#
# Run inside an existing LanBeam container to update to the latest release:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/henriquemenezes/lanbeam/main/ct/lanbeam.sh)"
#
# Optional environment overrides (host mode):
#   VMID         Container ID          (default: next free ID via pvesh)
#   CT_HOSTNAME  Container hostname    (default: lanbeam)
#   CT_CORES     vCPU count            (default: 1)
#   CT_MEMORY    RAM in MiB            (default: 512)
#   CT_DISK      Rootfs size in GiB    (default: 4)
#   CT_STORAGE   Rootfs storage pool   (default: local-lvm)
#   CT_BRIDGE    Network bridge        (default: vmbr0)
#   CT_TEMPLATE  Full path to .tar.*   (default: auto-detect or download Debian 13)
#   LANBEAM_REF  Git ref for installer (default: main)

REPO="henriquemenezes/lanbeam"
REF="${LANBEAM_REF:-main}"

GREEN='\033[0;32m'
CYAN='\033[0;36m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
RESET='\033[0m'

info()  { printf '%b==>%b %s\n' "${CYAN}" "${RESET}" "$*"; }
ok()    { printf '%b  ✓%b %s\n' "${GREEN}" "${RESET}" "$*"; }
warn()  { printf '%b  !%b %s\n' "${YELLOW}" "${RESET}" "$*"; }
die()   { printf '%bERROR:%b %s\n' "${RED}" "${RESET}" "$*" >&2; exit 1; }

update_in_container() {
  info "Updating LanBeam inside this container"
  local arch release tarball checksums tmpdir
  arch=$(dpkg --print-architecture)
  case "${arch}" in
    amd64|arm64) ;;
    *) die "Unsupported architecture: ${arch}" ;;
  esac

  release=$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
    | grep '"tag_name"' | head -n1 | cut -d'"' -f4)
  [[ -n "${release}" ]] || die "Could not determine latest LanBeam release from GitHub"

  tarball="lanbeam-${release}-linux-${arch}.tar.gz"
  checksums="checksums.txt"
  tmpdir=$(mktemp -d)
  trap 'rm -rf "${tmpdir}"' EXIT

  info "Downloading ${release} (${arch})"
  curl -fsSL "https://github.com/${REPO}/releases/download/${release}/${tarball}" -o "${tmpdir}/${tarball}"
  if curl -fsSL "https://github.com/${REPO}/releases/download/${release}/${checksums}" -o "${tmpdir}/${checksums}" 2>/dev/null; then
    (cd "${tmpdir}" && grep " ${tarball}\$" "${checksums}" | sha256sum -c - >/dev/null) \
      || die "SHA-256 verification failed for ${tarball}"
    ok "Verified SHA-256 checksum"
  else
    warn "checksums.txt not found in release ${release}; skipping checksum check"
  fi

  tar -C "${tmpdir}" -xzf "${tmpdir}/${tarball}"
  [[ -f "${tmpdir}/lanbeam-${arch}" ]] || die "Release archive missing lanbeam-${arch}"
  chmod +x "${tmpdir}/lanbeam-${arch}"

  info "Restarting lanbeam service"
  systemctl stop lanbeam
  mv "${tmpdir}/lanbeam-${arch}" /opt/lanbeam/lanbeam
  systemctl start lanbeam
  ok "Updated LanBeam to ${release}"
  exit 0
}

# If executed inside an already-installed container, perform an atomic update.
if [[ -f /opt/lanbeam/lanbeam ]] && ! command -v pct >/dev/null 2>&1; then
  update_in_container
fi

command -v pct >/dev/null 2>&1 || die "This script must be run on a Proxmox VE host (or inside an existing LanBeam LXC)."
[[ "$(id -u)" -eq 0 ]] || die "Please run as root on the Proxmox VE host."

VMID="${VMID:-$(pvesh get /cluster/nextid 2>/dev/null || die 'Could not determine next VMID')}"
CT_HOSTNAME="${CT_HOSTNAME:-lanbeam}"
CT_CORES="${CT_CORES:-1}"
CT_MEMORY="${CT_MEMORY:-512}"
CT_DISK="${CT_DISK:-4}"
CT_STORAGE="${CT_STORAGE:-local-lvm}"
CT_BRIDGE="${CT_BRIDGE:-vmbr0}"

# Auto-detect Debian 13 (or Debian 12) template; download Debian 13 if absent.
if [[ -z "${CT_TEMPLATE:-}" ]]; then
  CT_TEMPLATE=$(find /var/lib/vz/template/cache -maxdepth 1 \
    \( -name 'debian-13-standard_*.tar.*' -o -name 'debian-12-standard_*.tar.*' \) 2>/dev/null \
    | sort -V | tail -n1 || true)
  if [[ -z "${CT_TEMPLATE}" ]]; then
    info "Downloading Debian 13 LXC template"
    pveam update >/dev/null
    TPL_NAME=$(pveam available --section system | awk '/debian-13-standard_/ {print $2}' | sort -V | tail -n1)
    [[ -n "${TPL_NAME}" ]] || die "Could not find debian-13-standard template in pveam"
    pveam download local "${TPL_NAME}"
    CT_TEMPLATE="/var/lib/vz/template/cache/${TPL_NAME}"
  fi
fi

info "Creating LanBeam LXC container"
printf '    VMID     : %s\n' "${VMID}"
printf '    Hostname : %s\n' "${CT_HOSTNAME}"
printf '    Specs    : %s vCPU · %s MiB RAM · %s GiB disk (unprivileged)\n' "${CT_CORES}" "${CT_MEMORY}" "${CT_DISK}"
printf '    Storage  : %s · Bridge: %s\n' "${CT_STORAGE}" "${CT_BRIDGE}"
printf '    Template : %s\n' "${CT_TEMPLATE}"

pct create "${VMID}" "${CT_TEMPLATE}" \
  --hostname "${CT_HOSTNAME}" \
  --cores "${CT_CORES}" \
  --memory "${CT_MEMORY}" \
  --swap 256 \
  --rootfs "${CT_STORAGE}:${CT_DISK}" \
  --net0 "name=eth0,bridge=${CT_BRIDGE},ip=dhcp" \
  --unprivileged 1 \
  --features nesting=1 \
  --onboot 1 \
  --tags "sharing;lan;e2e" \
  --description "LanBeam — Zero-install LAN-only encrypted text & file sharing (https://github.com/${REPO})"

info "Starting container ${VMID}"
pct start "${VMID}"

info "Waiting for container network"
NET_READY=0
for ((i = 0; i < 30; i++)); do
  if pct exec "${VMID}" -- ip route get 1.1.1.1 >/dev/null 2>&1; then
    NET_READY=1
    break
  fi
  sleep 2
done
[[ "${NET_READY}" -eq 1 ]] || die "Container ${VMID} did not obtain network connectivity in time"
ok "Container network ready"

INSTALL_TMP=$(mktemp)
trap 'rm -f "${INSTALL_TMP}"' EXIT
curl -fsSL "https://raw.githubusercontent.com/${REPO}/${REF}/install/lanbeam-install.sh" -o "${INSTALL_TMP}"
pct push "${VMID}" "${INSTALL_TMP}" /tmp/lanbeam-install.sh
pct exec "${VMID}" -- bash /tmp/lanbeam-install.sh
pct exec "${VMID}" -- rm -f /tmp/lanbeam-install.sh

CT_IP=$(pct exec "${VMID}" -- hostname -I 2>/dev/null | awk '{print $1}')

printf '\n%bLanBeam is running in CT %s%b\n' "${GREEN}" "${VMID}" "${RESET}"
printf '  URL : %bhttps://%s:8443%b\n' "${CYAN}" "${CT_IP}" "${RESET}"
# shellcheck disable=SC2016
printf '  Update later inside CT: bash -c "$(curl -fsSL https://raw.githubusercontent.com/%s/main/ct/lanbeam.sh)"\n\n' "${REPO}"
