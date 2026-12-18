# ONYX: anonymous temporary messaging

ONYX is a minimal, privacy-focused web messenger: **no accounts, text only, end-to-end encrypted, and
nothing stored on disk.** The server relays ciphertext and keeps it in RAM for a few minutes.

> **Status: pre-release (0.x), unaudited.** ONYX does not make anyone anonymous or untraceable. Read
> [docs/threat-model.md](docs/threat-model.md) before relying on it. Tor support is configured and
> documented but **has not yet been tested against a real onion service** (see
> [docs/testing.md](docs/testing.md) for exactly what has been verified).
>
> **Known open issues:** the server asserts public-room membership and leadership (audit H-3, design only in
> [docs/review/12-h3-signed-roster-design.md](docs/review/12-h3-signed-roster-design.md)); a public room can
> still be retired by sustained churn (member ids are never reused); real-Tor key recovery is untested; and no
> independent cryptographic review has happened. See [docs/review/README.md](docs/review/README.md).

## Features

- **Private rooms (1:1)**: a 256-bit invitation secret travels in the URL fragment (never sent to the
  server). Authenticated key exchange (ephemeral X25519 + HMAC under a secret-derived key), then
  XChaCha20-Poly1305. Verification code for out-of-band comparison.
- **Public rooms (<= 10 members by default)**: leader-distributed epoch keys (`crypto_box`), Ed25519
  message signatures, key rotation on every join/leave/removal so removed members cannot read later messages.
- **Temporary by design**: messages expire after 10 min, rooms and sessions after 30 min of inactivity
  (configurable). Server restart wipes everything. No database, Redis, disk store or content logs.
- **Hardened**: strict CSP, no third-party requests, WebSocket-only transport, same-origin enforcement,
  strict schemas, per-session rate limits, bounded memory.
- **Optional per-address limits** (clearnet, off by default): handshake, connection, session and room-creation
  limits keyed by a hash of the client address that a trusted proxy supplies; never stored or logged.
- **Tor-ready**: v3 onion service configuration (Unix socket or loopback), plus normal HTTPS deployment.

## Quick start

Requires Node.js >= 22.12.

```bash
git clone https://github.com/Perera1325/onyx-anonymous-messaging.git
cd onyx-anonymous-messaging
npm ci
npm run build
npm start            # http://127.0.0.1:3000  (binds to loopback by default)
```

Development with auto-restart: `npm run build:client && npm run dev`.
Docker (loopback only): `docker compose up --build`.

## Scripts

| Command                       | Purpose                                            |
| ----------------------------- | -------------------------------------------------- |
| `npm run check`               | typecheck + lint + format check + all Vitest tests |
| `npm test`                    | unit + integration tests                           |
| `npm run test:e2e`            | Playwright browser tests (needs `npm run build`)   |
| `npm run build`               | compile server and bundle the browser client       |
| `npm run lint` / `format`     | ESLint / Prettier                                  |
| `npm audit` (`npm run audit`) | dependency audit (production, high+)               |

## Documentation

| Document                                                     | Contents                                          |
| ------------------------------------------------------------ | ------------------------------------------------- |
| [docs/architecture.md](docs/architecture.md)                 | components, data flow, diagrams                   |
| [docs/cryptographic-design.md](docs/cryptographic-design.md) | protocols, formats, test vectors, limitations     |
| [docs/threat-model.md](docs/threat-model.md)                 | assets, adversaries, what is and is not protected |
| [docs/security-model.md](docs/security-model.md)             | each control and its limits                       |
| [docs/data-retention.md](docs/data-retention.md)             | what is held where, for how long                  |
| [docs/privacy-policy.md](docs/privacy-policy.md)             | operator-facing privacy notice template           |
| [docs/deployment.md](docs/deployment.md)                     | Ubuntu deployment (Tor and HTTPS)                 |
| [docs/load-test.md](docs/load-test.md)                       | local capacity probe at the staging caps          |
| [docs/review/README.md](docs/review/README.md)               | independent-review package and open risks         |
| [docs/tor-setup.md](docs/tor-setup.md)                       | onion service setup and two-client verification   |
| [docs/development.md](docs/development.md)                   | project layout and workflow                       |
| [docs/testing.md](docs/testing.md)                           | test inventory and results actually obtained      |
| [docs/incident-response.md](docs/incident-response.md)       | operator runbook                                  |
| [docs/branch-protection.md](docs/branch-protection.md)       | recommended GitHub settings (not auto-applied)    |
| [docs/implementation-plan.md](docs/implementation-plan.md)   | phases and status                                 |

## Honest limitations (summary)

- Not audited. Not a substitute for Signal-grade protocols: no group forward secrecy, no post-compromise security.
- The server operator sees metadata (membership, timing, padded sizes, public room titles).
- Public rooms trust the leader and the server's roster unless members compare the roster fingerprint.
- A compromised browser/device, extensions, screenshots, and traffic analysis are out of scope.
- Single process, in-memory state: no horizontal scaling, and a restart ends all conversations.

## License

MIT, see [LICENSE](LICENSE).
