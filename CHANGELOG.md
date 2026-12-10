# Changelog

All notable changes to LanBeam will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- End-to-end encrypted LAN-only P2P text and file sharing over WebRTC data channels (`DTLS` + app-layer `ECDH P-256` → `HKDF-SHA-256` → directional `AES-256-GCM` with monotonic counter nonces).
- Mandatory 6-digit SAS verification gate blocking both sending and displaying incoming content until confirmed, with identity public keys (`idPub`) bound into the SAS and HKDF salt to defeat TOFU key-substitution attacks.
- Trust-on-first-use (TOFU) device pinning backed by non-extractable ECDSA P-256 keys in IndexedDB.
- Explicit incoming connection consent dialog with 30-second countdown, decline reasons, and deterministic glare resolution.
- Network-wide unique custom device names (`POST /name`) with Unicode control/format character rejection.
- Streaming large files (> 256 MiB) straight to disk via the File System Access API, visible multi-file send queue, mid-flight cancellation from either side, and strict incoming size/integrity validation.
- Built-in local ISO/IEC 18004 QR code encoder for zero-leak mobile onboarding, prioritizing the default-route LAN IPv4 address.
- SSE signaling relay with keep-alive pings, 15-second identity resume window, peer cap with oldest-detached eviction, per-IP stream cap, token-bucket rate limiting, `/healthz`, and graceful `SIGINT`/`SIGTERM` shutdown.
- Precision Optical Link UI with Dark ("Obsidian Lab") and Light ("Drafting Paper") themes, manual theme toggle, installable PWA shell, and full keyboard accessibility.
- Proxmox VE LXC one-command installer/updater, `community-scripts.org` submission templates, Docker multi-stage image, and automated GitHub Releases workflow.
