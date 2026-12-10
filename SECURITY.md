# Security Policy

## Supported Versions

Security fixes are provided for the latest minor release on the `main` branch.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, use GitHub's **Private Vulnerability Reporting** feature on this repository:
`https://github.com/henriquemenezes/lanbeam/security/advisories/new`

Please include:
- A description of the vulnerability and its impact.
- Reproduction steps or a proof of concept.
- Affected browser(s), OS, and LanBeam version (`./lanbeam` startup banner or commit SHA).

You can expect an initial acknowledgement within 72 hours and coordinated disclosure once a fix is ready.

## Security Model & Scope

LanBeam is designed around an **untrusted signaling relay** on a local network:

- **In scope:**
  - Bypassing end-to-end encryption (ECDH P-256 → HKDF-SHA-256 → directional AES-256-GCM with monotonic counter nonces).
  - Bypassing the 6-digit SAS verification gate, pre-SAS content blocking, or TOFU identity-key binding (`idPub` bound into the SAS/salt transcript).
  - XSS, CSP bypass, or unsafe DOM rendering in `web/`.
  - Resource exhaustion / DoS bypassing the relay's peer cap, per-IP stream cap, rate limiter, or incoming RAM file size bounds.
  - Supply-chain / privilege escalation flaws in the release or Proxmox installer scripts.
- **Out of scope (by design):**
  - The one-time browser warning for the in-memory self-signed HTTPS certificate (TLS is not the content security boundary; E2E crypto + SAS verification is).
  - Discovery visibility among devices connected to the same local relay instance (Snapdrop-style LAN presence is intentional).
