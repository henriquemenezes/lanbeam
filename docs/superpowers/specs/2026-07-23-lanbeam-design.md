# LanBeam — Zero-install LAN P2P text & file sharing

Date: 2026-07-23

## Purpose

Two devices on the same LAN open a URL served by a tiny Go binary running on
one machine, see each other Snapdrop-style, and exchange text or files over an
end-to-end encrypted WebRTC data channel. The Go process only relays signaling
messages in RAM and never sees plaintext content.

## Constraints (from requirements)

- Go stdlib backend only; browser APIs only on the frontend (no frameworks, no
  build step, no npm, no CDN fetches — the app must work on an offline LAN).
- Strictly 1-to-1 sessions, no persistence of any kind.
- Must work on desktop browsers, iOS Safari, Android Chrome.

## Key decisions

### 1. HTTPS with an in-memory self-signed certificate

`crypto.subtle` (needed for E2E crypto) is only available in secure contexts.
`http://<lan-ip>` is not a secure context; `http://localhost` is. Therefore the
server generates an ECDSA P-256 self-signed cert at startup (SANs cover
localhost plus every detected LAN IP) and serves HTTPS. Users accept the
browser warning once per run. An optional `-http` listener exists for
localhost development. The cert lives only in RAM (no persistence goal).

### 2. Signaling: Server-Sent Events + POST, not WebSockets

Go's stdlib has no WebSocket implementation and third-party deps are out.
Signaling is low-volume, so: `GET /events` opens an SSE stream (presence +
relayed messages, server→client) and `POST /signal` sends opaque payloads
(client→server). Each peer receives a random bearer token in its `welcome`
event; `/signal` requires it, preventing sender spoofing. SSE works on iOS
Safari, Android Chrome, and all desktop browsers.

### 3. Discovery

Same model as Snapdrop: every browser connected to the local relay is a peer.
The server assigns a friendly generated name (adjective + animal) and
classifies the device from its User-Agent for icons. Presence updates are
pushed over SSE the moment peers join/leave. No mDNS needed — the relay
itself is the rendezvous point.

### 4. End-to-end encryption and the untrusted relay

WebRTC data channels are always DTLS-encrypted, but a malicious signaling
relay could MITM the SDP exchange. Defenses:

- Each side generates an ephemeral ECDH P-256 keypair per session. Public keys
  ride along with the offer/answer. Both sides derive a shared secret →
  HKDF-SHA-256 → AES-256-GCM session key.
- Every data-channel frame is app-layer encrypted: `12-byte IV ‖ ciphertext`.
  The relay (and DTLS layer) only ever sees ciphertext of ciphertext.
- A 6-digit Short Authentication String derived from SHA-256 of both public
  keys is displayed on both devices. Matching codes prove no MITM occurred.

### 5. Data-channel protocol (after decryption)

Single ordered, reliable channel. Plaintext frame = 1 type byte + body:

- `0x01` + UTF-8 JSON: `{t:"text"|"file-offer"|"file-accept"|"file-decline"|"file-done"|"file-cancel", ...}`
- `0x02` + raw bytes: file chunk (16 KiB, sequential — one transfer at a time)

Receiver must explicitly accept file offers. Text appears immediately with a
copy button. Backpressure via `bufferedAmountLowThreshold`. Received files are
assembled into a Blob and saved via an `<a download>` click (works on iOS
Safari ≥ 13 and Android Chrome).

### 6. Frontend

ES modules served from an `embed.FS`, hand-written CSS (dark glass aesthetic,
system font stack, radar-style peer view, responsive/mobile-first). Modules:
`main.js` (orchestration), `signaling.js`, `session.js` (RTCPeerConnection +
protocol), `crypto.js`, `ui.js`.

## Rejected alternatives

- **WebSocket signaling** — needs a third-party lib or ~300 lines of RFC 6455.
  SSE+POST is simpler and pure stdlib.
- **Tailwind via CDN** — external runtime dependency, breaks offline LAN use.
- **mDNS discovery** — unnecessary; browsers can't use it directly and the
  local relay already provides rendezvous.
- **Trusting DTLS alone** — leaves the untrusted relay able to MITM; app-layer
  ECDH + SAS closes that hole.

## Error handling

- SSE auto-reconnects with backoff; peer list re-syncs on reconnect.
- Signal POSTs to departed peers return 404; UI surfaces a toast.
- ICE failure / channel close tears down the session cleanly on both ends.
- Declined or interrupted transfers free all buffered chunks immediately.

## Testing

- Go unit tests for the hub (join/leave/relay/token auth) and name generator.
- `go vet` clean build.
- Manual/automated browser smoke test: two tabs on `http://localhost`
  (secure context), exchange text and a file.
