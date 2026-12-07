# Testing

Three distinct levels exist; do not conflate them.

1. **Local testing** (author's sandbox, Node 22.23.5, Linux): results below were actually obtained.
2. **CI verification**: workflows exist in `.github/workflows` but have **not run on GitHub yet**; no CI result is claimed.
3. **Production deployment**: not performed. Docker build, systemd and Tor are unverified (see below).

## Results obtained locally (2026-12-07)

| Check              | Command                                   | Result                                                                                                                                                  |
| ------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Type check         | `npm run typecheck`                       | clean                                                                                                                                                   |
| Lint               | `npm run lint`                            | clean                                                                                                                                                   |
| Format             | `npx prettier --check .`                  | clean                                                                                                                                                   |
| Unit + integration | `npx vitest run`                          | 9 files, **119 tests passed**                                                                                                                           |
| Coverage           | `npx vitest run --coverage`               | statements 90.49 %, branches 79.11 %, functions 95.07 %, lines 94.31 %                                                                                  |
| Production build   | `npm run build`                           | succeeded                                                                                                                                               |
| Browser tests      | `npx playwright test`                     | **3 passed**, using the system Google Chrome (`CHROME_PATH=/usr/bin/google-chrome`) because the Playwright Chromium download was blocked in the sandbox |
| Dependency audit   | `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities (a `ws` advisory was fixed with an `overrides` entry)                                                                                 |
| Compose files      | `docker compose config`                   | valid (both files)                                                                                                                                      |
| Tor scripts        | `bash -n`, dry-run                        | syntax OK, dry run changes nothing                                                                                                                      |

## Inventory

- `tests/unit/crypto.vectors`: IETF XChaCha20-Poly1305 vector; KDF vectors computed independently with Python.
- `tests/unit/privateChannel`, `groupChannel`: protocol, tampering, replay, forgery, rotation, fail-closed cases.
- `tests/unit/services`: sessions, rooms, rate limiter, expiry with a fake clock, caps, failed-join lock.
- `tests/unit/logger`, `render` (jsdom XSS), `deployment` (static validation of Tor, Docker, systemd, env files).
- `tests/integration/messaging`, `security`: real Socket.IO server and `OnyxClient`: end-to-end channels,
  ciphertext-only relay, authorisation, validation, origin checks, rate limits, expiry, resume, shutdown.
- `tests/e2e/chat.spec.ts`: strict CSP, no external requests, fragment removal, inert rendering, public room flow.

## Not verified

- Docker image build and container runtime hardening (no Docker daemon available).
- `tor --verify-config` (no `tor` binary; that test skips) and any real onion service or Tor Browser run.
- GitHub Actions execution, CodeQL, Trivy, gitleaks results.
- WebSocket over a Unix socket (HTTP over the socket is tested).
- Cross-browser behaviour (Chrome only), mobile browsers, and performance or load behaviour.
- Any independent security or cryptographic review.

## Reproduce

```bash
npm ci && npm run check && npm run build && CHROME_PATH=/usr/bin/google-chrome npm run test:e2e
```
