# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

LanBeam is a zero-install, LAN-only, end-to-end encrypted text/file-sharing
tool: one small Go binary that serves a static web app and relays WebRTC
signaling. Content itself never touches the server — it flows peer-to-peer
over a WebRTC data channel with an app-layer E2E crypto envelope on top of
DTLS. No database, no accounts, no persistence of any kind (fresh TLS cert
and in-RAM peer state every run). See `docs/superpowers/specs/2026-07-23-lanbeam-design.md`
for the original design rationale and rejected alternatives.

**Hard constraint that shapes everything here:** Go stdlib only on the
backend, browser APIs only on the frontend — no frameworks, no bundler, no
npm dependency in the shipped app, no CDN fetches (must work on an offline
LAN). `test/` has npm devDependencies, but only for the smoke/QR tests, never
for the app itself.

## Commands

```sh
make ci                # everything CI runs: fmt vet staticcheck build test lint-js smoke
make build              # go build ./...
make fmt                # gofmt -l check (fails if formatting needed, doesn't rewrite)
make vet                # go vet ./...
make staticcheck        # honnef.co/go/tools/cmd/staticcheck
make test               # go test -race ./...
make cover              # race + coverage profile for internal/...
make lint-js            # eslint over web/js, web/sw.js, test, eslint.config.mjs
make smoke              # node test/crypto.test.mjs && node test/qr.test.mjs && node test/smoke.mjs
make proxmox             # cross-compile linux/amd64+arm64 release tarballs into dist/proxmox
```

Single Go test:
```sh
go test -race -run TestJoinAnnouncesAndListsPeers ./internal/signal/
```

Run the server locally:
```sh
go build -o lanbeam . && ./lanbeam            # https://<lan-ip>:8443, self-signed cert
./lanbeam -http 127.0.0.1:8080 -v             # plain HTTP dev listener + verbose logs
```
`-http` only helps for `localhost` testing — browsers treat other LAN
addresses as insecure contexts without HTTPS, and `crypto.subtle` (needed for
E2E crypto) requires a secure context.

Browser smoke test (hermetic — builds the binary, starts it on an ephemeral
port, drives two Chromium tabs through discovery/SAS/text/file/cancel):
```sh
cd test && npm install     # once, for playwright-core + jsqr
node test/smoke.mjs        # or: make smoke
```
If Chromium isn't auto-detected, set `CHROME_PATH` (and optionally
`PLAYWRIGHT_CORE_PATH`).

CI (`.github/workflows/ci.yml`) runs three parallel jobs mirroring the
Makefile targets: `backend` (fmt/vet/staticcheck/build/test), `frontend`
(eslint), `smoke` (qr + browser smoke test).

## Architecture

### Backend (`main.go` + `internal/signal/`)

- `main.go` — wires everything: embeds `web/` via `go:embed`, serves it with
  `no-store` caching (so devices always run what the binary in front of them
  serves), generates the self-signed TLS cert at startup, sets a strict CSP
  (`securityHeaders`), registers signaling routes via `signal.Register`, and
  handles graceful `SIGINT`/`SIGTERM` shutdown.
- `internal/signal/hub.go` — the core state machine. `Hub` holds all
  connected peers in memory (`peers`, `byToken`, `byResume` maps guarded by
  one mutex). A `peer` struct tracks its SSE event queue, a resume-grace
  timer, and a token-bucket for rate limiting (`allowActionLocked`, shared by
  relay and rename). `Join`/`attachLocked` handle both fresh connections and
  **resume**: a client that reconnects within `Grace` (15s default) with the
  same `resumeKey` gets its old identity (ID + token) back silently, no
  join/leave churn. When at `MaxPeers`, `Join` evicts the oldest detached
  peer before refusing live connections. `Relay` forwards opaque non-null JSON
  payloads between peers by token, never inspecting content. `Rename` is the
  one place peer state is mutated after join: names are unique network-wide
  (case-insensitively, `nameFreeLocked`) so a peer card identifies exactly
  one device, and the change is broadcast as `peer-renamed`. `Peer` is the
  per-attachment handle an HTTP handler drains; `Detach` starts the grace
  window, `Leave` removes immediately.
- `internal/signal/http.go` — `Handler`/`HandlerWithOptions`/`Register` mount
  the `GET /events` (SSE), `POST /signal`, `POST /name`, `GET /healthz` routes
  on top of a `Hub`. Also caps concurrent `/events` streams per source IP
  (`MaxStreamsPerIP`, default 8) independently of the hub's peer cap.
- `internal/signal/cert.go` — in-memory ECDSA P-256 self-signed cert
  generation (SANs cover localhost + every detected LAN IP) and LAN IPv4
  address discovery; nothing is ever written to disk.
- `internal/signal/names.go` — friendly "Adjective Animal" peer names and
  User-Agent → device kind/browser label classification, both purely
  cosmetic (no identity implications).

Tests live next to the code (`*_test.go`) and lean on real time via small
tunables (`Hub.Grace`, `RelayRate`, etc. are public fields tests shrink
before use) rather than mocking the clock.

### Frontend (`web/js/`, ES modules, no build step)

Data flow: `signaling.js` → `main.js` (orchestrator) → `session.js` (one
per active connection) → `crypto.js` (stateless crypto helpers) → `ui.js`
(DOM only, no protocol knowledge).

- `signaling.js` — thin `EventTarget` wrapper around `EventSource` (SSE) for
  presence/relay-in and `fetch` POST for relay-out. Owns the per-tab
  `resumeKey` (random, stored in `sessionStorage` so a reload within the
  grace window resumes the same identity).
- `session.js` — `Session` class: one `RTCPeerConnection` + one ordered data
  channel per peer connection, `RTC_CONFIG` has **no STUN/TURN** (LAN-only,
  host candidates suffice, nothing ever leaves the network). Encrypts every
  frame before sending (`encryptFrame`/`decryptFrame` from `crypto.js`) and
  implements the wire protocol: 1 type byte (`0x01` JSON control message,
  `0x02` raw file chunk) + body. Handles backpressure
  (`bufferedAmountLowThreshold`/`#drain`) and the file offer/accept/cancel
  state machine — exactly one transfer runs in each direction at a time.
- `crypto.js` — stateless crypto primitives only, no session/UI state:
  ephemeral ECDH P-256 → HKDF-SHA-256 → directional AES-256-GCM keys with
  monotonic counter nonces (bound as AAD) per session; a 6-digit SAS derived
  from both ephemeral and long-term identity public keys (`idPub`) for MITM
  and identity-substitution detection; a separate long-term ECDSA identity
  (non-extractable key in IndexedDB, singleton-cached) used to sign the
  ephemeral key for TOFU pinning across sessions.
- `main.js` — orchestration and the **1-to-1 session policy**: at most one
  active session; clicking a peer initiates, while an **incoming offer opens
  nothing until the user accepts it** (`requestSession`) — the offer is held
  unanswered, with no `RTCPeerConnection` built, and a refusal is relayed
  back as `{kind:'decline', reason}` so the caller sees why. Simultaneous
  mutual dials skip the prompt (consent is mutual) and resolve via a
  deterministic tie-break on peer ID in `resolveGlare`, where the losing side
  must close **without** notifying the peer. Also owns the TOFU
  trusted-device store (`localStorage`, keyed by identity fingerprint), the
  SAS-confirmation gate that blocks sending until the user attests the codes
  match (or the device was already trusted), and the preferred device name
  (`localStorage`), re-claimed from the server after every fresh identity.
- `ui.js` / `qr.js` — presentation only. `qr.js` is a from-scratch local QR
  encoder (no external QR service ever sees the LAN address); its round-trip
  correctness is checked against an independent decoder (`jsqr`) in
  `test/qr.test.mjs`.

### Security model (relevant when touching crypto or signaling code)

The relay is explicitly untrusted for content — it only ever sees TLS-wrapped
opaque blobs, and TLS itself is not the security boundary here (the cert is
self-signed, warning expected). The actual guarantees are: (1) ECDH → HKDF →
AES-256-GCM on every data-channel frame, (2) the human-verified SAS, which is
what actually rules out a MITM including a malicious relay, and (3) TOFU
pinning so the SAS ceremony is only needed once per device pair. Any change
to `crypto.js`, `session.js`'s `#deriveKey`/`#send`, or the signaling relay
in `internal/signal/` should preserve this: the relay must stay content-blind,
and sending must stay gated on SAS confirmation (`sasConfirmed` in
`main.js`) unless the peer is already TOFU-trusted.

### Distribution

- `ct/` — Proxmox VE / Incus LXC installer & updater (`ct/lanbeam.sh`) powered
  by the official `community-scripts/core` engine (`COMMUNITY_SCRIPTS_URL`
  pointed at `henriquemenezes/lanbeam`), plus local dev helper (`ct/lanbeam-dev.sh`).
- `install/` — `community-scripts`-format Debian LXC installer
  (`lanbeam-install.sh`) deploying pre-built GitHub Release archives via
  `fetch_and_deploy_gh_release` with a hardened `systemd` unit.
- `contrib/community-scripts/` — Upstream-ready submission files for
  `community-scripts/ProxmoxVE` (`ct/`, `install/`, `lanbeam.json`).
- `Dockerfile` / `docker-compose.yml` — Minimal `scratch` multi-arch container.
- `make proxmox` cross-builds `linux/{amd64,arm64}` binaries and packages
  them as tarballs in `dist/proxmox/` for the installer to fetch without
  needing a Go toolchain in the container.
