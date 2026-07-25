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

## How it works

- **Discovery** — every browser that opens the page connects to the local
  relay over Server-Sent Events and instantly sees the other connected
  devices, Snapdrop-style. Devices get friendly names like *Swift Otter*.
- **Transport** — content moves directly between the two browsers over a
  WebRTC data channel. No STUN or TURN servers are configured: on a LAN,
  host candidates are enough, so nothing leaves your network.
- **Encryption** — beyond WebRTC's mandatory DTLS, each session runs an
  ephemeral ECDH (P-256) key agreement and encrypts every frame with
  AES-256-GCM (HKDF-SHA-256 derived). The relay only sees opaque blobs.
- **MITM detection** — both devices display a 6-digit verification code
  derived from the session's public keys. If the codes match, no one (not
  even the relay) is between you.
- **Nothing persists** — peers, tokens, and signaling live in RAM; the TLS
  key is never written to disk; closing the tab erases everything.

## Flags

| Flag | Default | Purpose |
|------|---------|---------|
| `-addr` | `:8443` | HTTPS listen address |
| `-http` | *(off)* | Extra plain-HTTP listener for development. Browsers only treat `http://localhost` as a secure context, so this is useless for other LAN devices. |

## Requirements & notes

- Go 1.22+ to build; zero Go or JS dependencies (stdlib + browser APIs only).
- Works on desktop Chrome/Firefox/Safari/Edge, iOS Safari, Android Chrome.
- HTTPS is required because `crypto.subtle` (used for E2E encryption) only
  exists in secure contexts — hence the self-signed certificate warning.
- Received files are assembled in memory, so multi-GB transfers are limited
  by the receiving device's RAM.
- Strictly 1-to-1: selecting a new peer closes the current session.

## Development

```sh
go test ./...          # hub + presence + relay unit tests
go vet ./...
./lanbeam -http 127.0.0.1:8080   # http://localhost:8080 for local testing
```
