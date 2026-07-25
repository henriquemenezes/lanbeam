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
  derived from the session's public keys, and **sending is locked until you
  confirm the codes match** on each device. Matching codes mean no one (not
  even the relay) is between you; "Codes differ" closes the session.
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

## Requirements & notes

- Go 1.22+ to build; zero Go or JS dependencies (stdlib + browser APIs only).
- Works on desktop Chrome/Firefox/Safari/Edge, iOS Safari, Android Chrome.
- HTTPS is required because `crypto.subtle` (used for E2E encryption) only
  exists in secure contexts — hence the self-signed certificate warning.
- Files larger than 256 MiB stream straight to disk via the File System
  Access API where available (Chromium); elsewhere they are assembled in
  memory, so multi-GB transfers are limited by the receiving device's RAM
  (the receiver is warned above 1 GiB).
- Transfers can be cancelled mid-flight from either side.
- The UI follows the system light/dark preference and is fully keyboard
  navigable.
- Strictly 1-to-1: selecting a new peer closes the current session.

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
