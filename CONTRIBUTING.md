# Contributing to LanBeam

Thank you for your interest in contributing to LanBeam!

## Core Design Constraints

Before opening a pull request, please keep these architectural principles in mind:

1. **Zero external runtime dependencies:** Go standard library only on the backend; native browser APIs only on the frontend. No frameworks, no bundlers, no CDN requests — the shipped binary must work on a completely offline LAN. (`test/` may use dev-only npm packages for automated testing.)
2. **Safe DOM by construction:** Never use `innerHTML` or inline scripts. Render dynamic text via `textContent` and clone static markup from `<template>` elements while keeping the strict CSP intact.
3. **E2E security guarantees first:** The signaling relay must remain content-blind. Sending and displaying session content must stay gated behind SAS confirmation unless the peer's verified long-term identity is already TOFU-pinned.
4. **No server-side persistence:** Peer state, tokens, and TLS keys stay strictly in RAM.

## Local Development

```sh
# Run the full local CI suite (fmt, vet, staticcheck, build, race tests, eslint, crypto, qr, smoke)
make ci

# Run Go unit tests with race detector
go test -race ./...

# Run frontend unit tests (Node 22+)
node test/crypto.test.mjs

# Install devDependencies once for QR and Chromium smoke tests
cd test && npm ci && cd ..
make smoke

# Run locally with verbose logging
go build -o lanbeam . && ./lanbeam -http 127.0.0.1:8080 -v
```

## Pull Request Guidelines

- Keep changes focused and well-scoped; add unit tests for backend or crypto/protocol changes.
- Run `make fmt`, `make vet`, `make test`, `make lint-js`, and `make smoke` before submitting.
- Use clear, descriptive commit messages (Conventional Commits style: `feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Update `README.md` or `CHANGELOG.md` if your change alters user-facing behavior or flags.
