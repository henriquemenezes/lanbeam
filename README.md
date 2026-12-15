<div align="center">

<img src="web/icon.svg" alt="LanBeam" width="72" height="72">

# LanBeam

**Zero-install, LAN-only, end-to-end encrypted text & file sharing between any two devices with a browser.**

One tiny static Go binary. Zero external dependencies. No database, no accounts, no cloud — ever.

[![CI](https://github.com/henriquemenezes/lanbeam/actions/workflows/ci.yml/badge.svg)](https://github.com/henriquemenezes/lanbeam/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/henriquemenezes/lanbeam?display_name=tag)](https://github.com/henriquemenezes/lanbeam/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-2dd4bf.svg)](LICENSE)
[![Go 1.22+](https://img.shields.io/badge/Go-1.22%2B-00ADD8.svg)](go.mod)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-34d399.svg)](#architecture)

</div>

---

<table>
  <tr>
    <td><img src="docs/screenshots/discovery-dark.png" alt="LanBeam device discovery radar (Dark)" width="100%"></td>
    <td><img src="docs/screenshots/onboarding-qr-dark.png" alt="LanBeam local QR onboarding (Dark)" width="100%"></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/sas-verify-dark.png" alt="LanBeam 6-digit SAS verification gate" width="100%"></td>
    <td><img src="docs/screenshots/session-light.png" alt="LanBeam verified E2E session (Light)" width="100%"></td>
  </tr>
</table>

## Architecture

```
┌──────────┐   signaling (SSE/POST,     ┌──────────┐
│ Device A │◄──opaque blobs, RAM only──►│ Device B │
│ browser  │                            │ browser  │
└────┬─────┘      ┌────────────┐        └────┬─────┘
     │            │  lanbeam   │             │
     │            │ (Go, RAM)  │             │
     │            └────────────┘             │
     └───────── WebRTC data channel ─────────┘
        DTLS + directional AES-256-GCM + SAS
```

Content **never touches the server** — the Go binary serves the embedded web app and relays opaque WebRTC signaling blobs strictly in RAM.

---

## Installation

### Proxmox VE (LXC — 1 command)

Uses the official [`community-scripts/core`](https://github.com/community-scripts/core) interactive wizard (Default/Advanced settings, storage/bridge/network pickers, `amd64` + `arm64`, unprivileged Debian 13 LXC — **1 vCPU, 512 MB RAM, 4 GB disk**) running LanBeam as a hardened `systemd` service:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/henriquemenezes/lanbeam/main/ct/lanbeam.sh)"
```

Once created, open `https://<CT-IP>:8443` on any device on your network.

**Update an existing container** (re-run the exact same command *inside* the CT — it checks GitHub Releases via `check_for_gh_release` and deploys the newest pre-built binary in place):

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/henriquemenezes/lanbeam/main/ct/lanbeam.sh)"
```

> Because `ct/lanbeam.sh` points `COMMUNITY_SCRIPTS_URL` at `henriquemenezes/lanbeam`, `community-scripts/core` displays a one-time confirmation prompt noting this repository is outside the `community-scripts` org before launching the standard wizard. Upstream PR templates for [community-scripts.org](https://community-scripts.org/) live in [`contrib/community-scripts/`](contrib/community-scripts/).

### Pre-built Binaries

Download the archive for your OS/architecture from [GitHub Releases](https://github.com/henriquemenezes/lanbeam/releases) (includes `checksums.txt`), extract, and run:

```sh
./lanbeam
```

### Docker / Docker Compose

```sh
docker run --rm --name lanbeam --network host --read-only \
  --cap-drop ALL --security-opt no-new-privileges:true \
  ghcr.io/henriquemenezes/lanbeam:latest
```

Or use the included [`docker-compose.yml`](docker-compose.yml):

```sh
docker compose up -d
```

> `network_mode: host` lets LanBeam auto-detect your reachable LAN IPv4 for the onboarding QR code and keeps direct LAN WebRTC connections seamless.

### Go Install / Build from Source

```sh
# Install directly (requires Go 1.22+)
go install github.com/henriquemenezes/lanbeam@latest

# Or clone and build
git clone https://github.com/henriquemenezes/lanbeam.git
cd lanbeam
go build -o lanbeam .
./lanbeam
```

Open the printed `https://<lan-ip>:8443` URL on two devices on the same network, accept the one-time self-signed certificate warning, tap the other device, confirm the 6-digit code, and share text or files.

---

## Features

- **Instant LAN discovery** — every browser that opens the page connects over SSE and sees nearby devices with friendly names (*Amber Stoat*, *Swift Otter*), or custom network-unique names claimed via the bottom device chip.
- **Explicit connection consent** — incoming connection requests never open a panel silently. The recipient gets a modal prompt (with a 30s countdown and whether the device was previously verified); declining or timing out notifies the caller clearly.
- **100% LAN-only WebRTC** — zero STUN/TURN servers configured; host candidates connect directly on your network so nothing ever leaves the LAN.
- **Defense-in-depth E2E encryption** — on top of WebRTC's mandatory DTLS, each session runs ephemeral **ECDH P-256 → HKDF-SHA-256 → directional AES-256-GCM** with monotonic counter nonces bound as AAD (preventing reflection, replay, and reordering).
- **Mandatory SAS verification gate** — both devices display a prominent 6-digit Short Authentication String derived from both ephemeral **and** long-term identity public keys. Both **sending and rendering incoming content** stay locked until you confirm the codes match. Clicking *Codes differ* closes the session immediately.
- **Trust-on-first-use (TOFU)** — each browser keeps a non-extractable ECDSA P-256 identity key in IndexedDB that signs the ephemeral session key. Once you verify a device's SAS, its fingerprint is pinned and future sessions auto-verify cleanly.
- **Local QR onboarding** — when alone, LanBeam renders a QR code of the primary LAN URL using a built-in ISO/IEC 18004 encoder (no external QR API ever sees your IP).
- **Large files & visible queue** — files above 256 MiB stream straight to disk via the File System Access API where supported (Chromium); multiple files queue visibly with live percentage/byte progress and mid-flight cancellation from either side.
- **Resilient & bounded** — SSE keep-alive pings + 15-second identity resume window, graceful `SIGINT`/`SIGTERM` shutdown, peer cap (64) with oldest-detached eviction, per-IP stream cap (8), per-peer rate limiting, and incoming RAM size bounds.
- **Adaptive theme & PWA** — follows system dark/light preference with a manual header toggle, keyboard accessible, installable as a network-first PWA.

---

## Security Model & Certificate Warning

The HTTPS certificate is self-signed and generated fresh in RAM on every run, so browsers show a one-time warning. On a private LAN there is no public CA that can sign a local IP address.

**The browser lock icon is not the security boundary here.** Transport TLS only protects signaling metadata. Content confidentiality and authenticity come from the end-to-end layer:

1. **Directional AES-256-GCM** derived via ECDH P-256 + HKDF-SHA-256 with monotonic counter nonces (keys never leave the browsers).
2. **Human-verified 6-digit SAS** binding both ephemeral and long-term identity keys (`idPub`) — rules out a MITM or identity-substitution attack even if the relay itself were malicious.
3. **TOFU pinning** so repeat sessions between verified devices skip the ceremony without weakening first-contact security.

If you want to remove the browser warning permanently, front LanBeam with your own TLS reverse proxy (supporting SSE streaming on `/events`).

---

## Flags & Endpoints

| Flag | Default | Purpose |
|---|---|---|
| `-addr` | `:8443` | HTTPS listen address |
| `-http` | *(off)* | Optional plain-HTTP listener for local `localhost` development only (`crypto.subtle` requires a secure context) |
| `-v` | *(off)* | Structured `slog` logs (join/leave/resume/rename/relay) on stderr |

| Endpoint | Purpose |
|---|---|
| `GET /events` | SSE stream (`welcome`, `peer-joined`, `peer-left`, `peer-renamed`, `signal`) |
| `POST /signal` | Opaque JSON relay (`{token, to, data}`) |
| `POST /name` | Claim a network-unique display name (`{token, name}`) |
| `GET /addrs` | Reachable LAN HTTPS URLs for local QR onboarding |
| `GET /healthz` | Liveness JSON (`{peers, relays, uptimeSeconds}`) |

## Firewall & Troubleshooting

- **Firewall:** allow inbound TCP `8443` to the host running LanBeam. Peer-to-peer WebRTC media/data channels use ephemeral UDP ports directly between the two client devices on the LAN.
- **Client isolation / Guest Wi-Fi:** networks with AP/client isolation block direct LAN P2P traffic between devices.
- **In-memory fallback for large files:** browsers without the File System Access API (Firefox, Safari) assemble files in memory (capped at 2 GiB with a warning above 1 GiB).

---

## Development

```sh
make ci                          # fmt + vet + staticcheck + build + race tests + eslint + crypto + qr + smoke
go test -race -cover ./...       # Go unit tests with race detector
node test/crypto.test.mjs        # WebCrypto directional E2E & TOFU security tests (Node 22+, zero deps)
./lanbeam -http 127.0.0.1:8080 -v
```

To run the QR round-trip and hermetic Chromium end-to-end smoke tests locally:

```sh
cd test && npm ci && cd ..
make smoke
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) for guidelines and disclosure policy.

## License

[MIT](LICENSE) © 2026 Henrique Menezes
