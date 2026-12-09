# ONYX implementation plan

Status legend: **done** = implemented and covered by tests that were run; **partly** = implemented but a verification step listed in `docs/testing.md` ("Not verified") is still open.
This file is updated at the end of each phase. See `docs/testing.md` for what has actually been run.

## Repository audit (Phase 0)

- The repository `Perera1325/onyx-anonymous-messaging` was **empty** (no commits, no branches, no files).
  Nothing existed to preserve. Work is on `feature/onyx-initial-implementation`; `main` is untouched.
- Environment: Node 22, npm 10, Docker CLI available, no Tor binary.
- Dependency choices verified against the registry on the day of implementation: Express 5, Socket.IO 4.8,
  helmet 8, zod 4, libsodium-wrappers 0.8, Vitest 5, TypeScript 5.9 (TypeScript 7 exists but
  `typescript-eslint` supports `<6.1`), ESLint 9. `npm audit` is clean; `ws` is pinned via `overrides`
  to the patched 8.23.x line because `engine.io-client` pulled an affected copy.

## Architecture decisions

| Topic           | Decision                                                                                                                                                                               |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trust model     | The server is an untrusted relay: it stores ciphertext and public keys only.                                                                                                           |
| Private rooms   | 256-bit invitation secret in the URL fragment; libsodium `crypto_kdf` subkeys; ephemeral X25519 (`crypto_kx`) authenticated by an HMAC under a secret-derived key; XChaCha20-Poly1305. |
| Public rooms    | Small rooms (<= 10). Leader distributes a random epoch key to each member with `crypto_box`; Ed25519 signatures on messages; key rotation on every roster change.                      |
| Storage         | RAM only, bounded, TTL-swept. No database, Redis, disk or persistent logs.                                                                                                             |
| Identity        | None. Random member ids and bearer session tokens (only the SHA-256 is stored). Rate limits are per session, never per IP.                                                             |
| Transport       | WebSocket only (no long polling), same-origin policy, no CORS, no compression.                                                                                                         |
| Client          | Vanilla TypeScript bundled with esbuild, no framework, no third-party requests, `textContent` rendering only.                                                                          |
| Protocol client | `OnyxClient` (src/shared/client) is UI-independent so integration tests drive the real protocol with several clients.                                                                  |

## Phases

| #   | Phase                                                                                                       | Status |
| --- | ----------------------------------------------------------------------------------------------------------- | ------ |
| 0   | Repository audit, threat model, this plan                                                                   | done   |
| 1   | Scaffolding, scripts, ESLint/Prettier/TypeScript/Vitest                                                     | done   |
| 2   | Minimal frontend and dev server                                                                             | done   |
| 3   | Session and room services                                                                                   | done   |
| 4   | Authenticated private messaging                                                                             | done   |
| 5   | Public rooms, membership, key rotation                                                                      | done   |
| 6   | E2EE integration and negative tests                                                                         | done   |
| 7   | Socket.IO authorization, validation, abuse controls                                                         | done   |
| 8   | RAM-only expiry and cleanup                                                                                 | done   |
| 9   | Security hardening (headers, CSP, origin, XSS tests)                                                        | done   |
| 10  | Docker and local deployment (static validation only)                                                        | partly |
| 11  | Tor v3 configuration and docs (real onion service untested)                                                 | partly |
| 12  | GitHub Actions, Dependabot, templates (CI/Docker/Security green; release and dependency review not yet run) | partly |
| 13  | Full verification, documentation review, release readiness                                                  | partly |

## Explicit non-goals for the first version

Persistent recovery of keys, file/image transfer, push notifications, federation, multi-server scaling
(state is per process by design), post-compromise security and forward secrecy for group epochs, and
any claim of Tor support before a real onion service has been exercised.
