#!/usr/bin/env bash
set -euo pipefail

# LanBeam — Debian LXC / Linux container installer
# Source:  https://github.com/henriquemenezes/lanbeam
# License: MIT (Copyright (c) 2026 Henrique Menezes)

REPO="henriquemenezes/lanbeam"

echo "==> Installing dependencies"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl

ARCH=$(dpkg --print-architecture)
case "${ARCH}" in
  amd64|arm64) ;;
  *)
    echo "ERROR: unsupported architecture: ${ARCH}" >&2
    exit 1
    ;;
esac

TMPDIR=$(mktemp -d)
trap 'rm -rf "${TMPDIR}"' EXIT

if [[ -n "${LANBEAM_BASE_URL:-}" ]]; then
  RELEASE="dev"
  TARBALL_NAME="lanbeam-dev-linux-${ARCH}.tar.gz"
  TARBALL_URL="${LANBEAM_BASE_URL}/dist/proxmox/${TARBALL_NAME}"
  echo "==> Downloading LanBeam (${RELEASE}) from ${TARBALL_URL}"
  curl -fsSL "${TARBALL_URL}" -o "${TMPDIR}/${TARBALL_NAME}"
else
  RELEASE=$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
    | grep '"tag_name"' | head -n1 | cut -d'"' -f4)
  if [[ -z "${RELEASE}" ]]; then
    echo "ERROR: failed to determine latest LanBeam release from GitHub" >&2
    exit 1
  fi
  TARBALL_NAME="lanbeam-${RELEASE}-linux-${ARCH}.tar.gz"
  TARBALL_URL="https://github.com/${REPO}/releases/download/${RELEASE}/${TARBALL_NAME}"
  CHECKSUMS_URL="https://github.com/${REPO}/releases/download/${RELEASE}/checksums.txt"

  echo "==> Downloading LanBeam ${RELEASE} (${ARCH})"
  curl -fsSL "${TARBALL_URL}" -o "${TMPDIR}/${TARBALL_NAME}"
  if curl -fsSL "${CHECKSUMS_URL}" -o "${TMPDIR}/checksums.txt" 2>/dev/null; then
    (cd "${TMPDIR}" && grep " ${TARBALL_NAME}\$" checksums.txt | sha256sum -c - >/dev/null)
    echo "  ✓ SHA-256 verified"
  fi
fi

mkdir -p /opt/lanbeam
tar -C "${TMPDIR}" -xzf "${TMPDIR}/${TARBALL_NAME}"
chmod +x "${TMPDIR}/lanbeam-${ARCH}"
mv "${TMPDIR}/lanbeam-${ARCH}" /opt/lanbeam/lanbeam

echo "==> Creating hardened systemd service"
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

systemctl daemon-reload
systemctl enable -q --now lanbeam

echo "==> Cleaning up apt cache"
apt-get autoremove -y -qq
apt-get clean -qq

echo "==> LanBeam ${RELEASE} installed and listening on :8443"
