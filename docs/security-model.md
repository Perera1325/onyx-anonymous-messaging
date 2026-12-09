# Security model and controls

Every control below is implemented in code and covered by the tests named in [testing.md](testing.md),
unless explicitly marked **not verified**.

## Transport and browser hardening

| Control                  | Detail                                                                                                                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CSP                      | `default-src 'none'`; scripts/styles/connect `'self'`; `'wasm-unsafe-eval'` for libsodium WASM only; `frame-ancestors 'none'`; `form-action 'none'`; `base-uri 'none'`              |
| Other headers            | `Referrer-Policy: no-referrer`, COOP/CORP `same-origin`, `X-Content-Type-Options`, `Cache-Control: no-store`, restrictive `Permissions-Policy`; HSTS only when `HTTPS_ENABLED=true` |
| No third-party resources | no analytics, ads, CDN, remote fonts; the Playwright test fails if the page requests any non-same-origin URL                                                                        |
| WebSocket only           | Socket.IO transports restricted to `websocket`; no long-polling, no CORS, no compression                                                                                            |
| Origin check             | browser Origin must match `ALLOWED_ORIGINS` (or the Host header when unset); a missing Origin is allowed because authorisation is token-based, not cookie-based                     |
| XSS                      | all dynamic text is rendered with `textContent`; ESLint forbids `innerHTML`-type sinks; jsdom tests feed hostile strings                                                            |

## Authentication and authorisation

- Sessions are bearer tokens of 32 random bytes; the server keeps only SHA-256 of the token (compared in
  constant time), so a RAM dump does not reveal usable tokens. Tokens are kept in JS memory only (no storage API).
- Every event is authorised against server-side session and room membership. Handlers fail closed: unknown
  session, wrong room, wrong role, expired state -> generic error.
- Private room join: hash-compared join verifier (`timingSafeEqual`); identical generic error for unknown,
  full, or wrong-token; a room locks after `MAX_FAILED_JOINS` (default 10) failures.
- Only the elected leader may send key-distribution signals in public rooms.

## Input validation and limits

zod strict schemas for every event (unknown keys rejected), bounded string lengths, envelope size 12,000
characters, Socket.IO `maxHttpBufferSize` 16 KB, per-session token-bucket rate limits per event class, caps
on sessions, rooms, members per room, messages per room and globally.

## Data handling

RAM only; see [data-retention.md](data-retention.md). Logger accepts only a fixed list of event names and
numeric counters, so message text, tokens, keys and invitation URLs cannot be logged by construction (unit
test). `localStorage`, `sessionStorage` and IndexedDB are not used. The invitation fragment is removed
from the address bar with `history.replaceState` after being read.

## Containers and deployment

Non-root user, read-only root filesystem, `cap_drop: ALL`, `no-new-privileges`, memory/PID limits, no
volumes, loopback-only port publication, healthcheck. Tor keys stay outside Git (`.gitignore`) and outside
the container. **Not verified here:** the image build and runtime hardening were not executed (no Docker
daemon in the build sandbox); validated statically only (`docker compose config`, unit tests of the files).

## Supply chain and CI

Lockfile committed; `npm audit` gate; Dependabot for npm, Docker and Actions; CodeQL, dependency review,
gitleaks, Trivy; Actions pinned to commit SHAs (resolved from official tags; contents **not audited** by the
author, review before merging an update); CycloneDX SBOM from `npm sbom`; release workflow only creates a
**draft** release. `CI` and `Docker` have passed on GitHub; `Security` (CodeQL, gitleaks, `npm audit`) has run on Dependabot PRs; `Dependency review` needs the repository's dependency graph enabled; the release workflow has not run.

## Known weaknesses

Documented honestly in [threat-model.md](threat-model.md) and [cryptographic-design.md](cryptographic-design.md):
malicious server code delivery, metadata, leader trust, no group FS/PCS, memory persistence, single instance.
