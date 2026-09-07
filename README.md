# ⚡ LanBeam

Zero-install, LAN-only, end-to-end encrypted text & file sharing between any
two devices with a browser. One small Go binary, no database, no accounts,
no external servers — ever.

```
┌──────────┐   signaling (SSE/POST,     ┌──────────┐
│ Device A │◄──opaque blobs, RAM only──►│ Device B │
│ browser  │                            │ browser  │
└────┬─────┘      ┌────────────┐        └────┬─────┘
     │            │ lanbeam    │             │
     │            │ (Go, RAM)  │             │
     │            └────────────┘             │
     └───────── WebRTC data channel ─────────┘
          DTLS + app-layer AES-256-GCM
```

## Quick start

```sh
go build -o lanbeam .
./lanbeam
```

Open the printed `https://<lan-ip>:8443` URL on two devices connected to the
same network, accept the one-time certificate warning (the cert is
self-signed, generated fresh in RAM each run), tap the other device, and
share text or files.

## Proxmox VE — run as a container

The `ct/` directory contains a community-scripts-compatible installer that
spins up LanBeam inside a lightweight LXC container on any Proxmox VE host.

**Container defaults:** Debian 13, 1 vCPU, 512 MB RAM, 4 GB disk, unprivileged.

**Install:**
```sh
bash <(curl -fsSL https://raw.githubusercontent.com/GITHUB_REPO/main/ct/lanbeam.sh)
```

LanBeam will be available at `https://<CT-IP>:8443` once the container starts.

**Update** (re-run the same command inside the CT — it detects an existing
install and does a `git pull` + rebuild instead of a fresh install):
```sh
bash <(curl -fsSL https://raw.githubusercontent.com/GITHUB_REPO/main/ct/lanbeam.sh)
```

Replace `GITHUB_REPO` with the actual repository path before use.

## How it works

- **Discovery** — every browser that opens the page connects to the local
  relay over Server-Sent Events and instantly sees the other connected
  devices, Snapdrop-style. Devices get friendly names like *Swift Otter*,
  and you can rename yours by tapping the chip at the bottom: the relay
  keeps names unique across the network, so a name someone else already
  holds is refused instead of producing two identical cards. Your choice is
  remembered locally and re-claimed on the next visit.
- **Consent to connect** — an incoming connection opens nothing on its own.
  The other device is announced in a dialog (with whether you verified it
  before) and the sharing panel appears only if you accept; declining, or
  ignoring it for 30 s, tells the caller why nothing happened.
- **Transport** — content moves directly between the two browsers over a
  WebRTC data channel. No STUN or TURN servers are configured: on a LAN,
  host candidates are enough, so nothing leaves your network.
- **Encryption** — beyond WebRTC's mandatory DTLS, each session runs an
  ephemeral ECDH (P-256) key agreement and encrypts every frame with
  AES-256-GCM (HKDF-SHA-256 derived). The relay only sees opaque blobs.
- **MITM detection** — both devices display a 6-digit verification code
  derived from the session's public keys, and **sending is locked until you
  confirm the codes match** on each device. Matching codes mean no one (not
  even the relay) is between you; "Codes differ" closes the session.
- **Trust on first use** — each browser keeps a long-term identity key
  (non-extractable, IndexedDB) that signs the session key. Once you confirm
  the SAS against a device, its fingerprint is pinned and later sessions
  with it verify automatically ("trusted device").
- **QR onboarding** — when you're alone, the page shows a QR code of the
  LAN URL, generated entirely locally (no external QR service ever sees
  your address).
- **Resilient signaling** — the SSE stream sends keep-alive pings, and a
  dropped stream that reconnects within ~15 s resumes the same identity, so
  active sessions survive brief network blips without spurious churn.
- **Bounded resources** — the relay caps peers (64), concurrent streams per
  IP (8), and per-peer signaling rate; oversized or throttled requests get
  proper 4xx/5xx answers.
- **Nothing persists** — peers, tokens, and signaling live in RAM; the TLS
  key is never written to disk; closing the tab erases everything.

## Flags

| Flag | Default | Purpose |
|------|---------|---------|
| `-addr` | `:8443` | HTTPS listen address |
| `-http` | *(off)* | Extra plain-HTTP listener for development. Browsers only treat `http://localhost` as a secure context, so this is useless for other LAN devices. |
| `-v` | *(off)* | Structured logs (join/leave/resume/relay) on stderr. |

`GET /healthz` returns `{peers, relays, uptimeSeconds}` for monitoring.
`POST /name` (`{token, name}`) claims a display name and answers `409` with a
message when another device already holds it.

## Requirements & notes

- Go 1.22+ to build; zero Go or JS dependencies (stdlib + browser APIs only).
- Works on desktop Chrome/Firefox/Safari/Edge, iOS Safari, Android Chrome.
- HTTPS is required because `crypto.subtle` (used for E2E encryption) only
  exists in secure contexts — hence the self-signed certificate warning.
- Files larger than 256 MiB stream straight to disk via the File System
  Access API where available (Chromium); elsewhere they are assembled in
  memory, so multi-GB transfers are limited by the receiving device's RAM
  (the receiver is warned above 1 GiB).
- Transfers can be cancelled mid-flight from either side; multiple files
  queue visibly and each queued item can be cancelled before its turn.
- The UI follows the system light/dark preference and is fully keyboard
  navigable.
- Installable as a PWA (manifest + service worker). The shell is fetched
  network-first, so you normally run exactly what the binary serves; the
  cached copy only kicks in when the relay is unreachable.
- Strictly 1-to-1: selecting a new peer closes the current session.

## Certificate warning & the actual security model

The HTTPS certificate is self-signed and minted fresh in RAM on every run,
so every browser shows a one-time warning. That is expected: on a LAN there
is no CA that could vouch for a private IP address. **The lock icon is not
the security boundary here** — transport TLS only protects the signaling
metadata. What protects your content is the end-to-end layer:

1. ECDH → HKDF → AES-256-GCM on every frame, keys never leave the browsers.
2. The 6-digit SAS you compare and confirm on both screens — this is what
   actually rules out a man-in-the-middle, including a malicious relay.
3. TOFU pinning, so a device only needs that ceremony once.

If you prefer to silence the browser warning permanently, import the
printed certificate into your OS/browser trust store, or front LanBeam with
your own certificate — neither changes the E2E guarantees above.

## Development

```sh
make ci                # gofmt + vet + staticcheck + build + race tests + eslint + smoke
go test -race ./...    # hub / SSE / relay / resume / cert unit tests
./lanbeam -http 127.0.0.1:8080 -v   # http://localhost:8080 for local testing
```

The browser smoke test is hermetic — it builds the binary, starts it on an
ephemeral port, and drives two Chromium tabs end-to-end (discovery, SAS
confirmation, bidirectional text, file integrity after the crypto
round-trip, cancellation):

```sh
cd test && npm install   # once, for playwright-core
node test/smoke.mjs      # or: make smoke
```

If Chromium is not auto-detected, point `CHROME_PATH` at a browser binary
(and `PLAYWRIGHT_CORE_PATH` at a playwright-core checkout). CI runs the same
pipeline via `.github/workflows/ci.yml`.
