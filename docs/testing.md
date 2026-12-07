# Testing

Three distinct levels exist; do not conflate them.

1. **Local testing** (author's sandbox, Node 22.23.5, Linux): results below were actually obtained.
2. **CI verification**: first GitHub runs happened on 2026-12-07 (see "CI findings" below).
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

## CI findings (first real GitHub runs, commit 37df61b)

- `CI / Verify (Node 22)` and `Verify (Node 24)`: **passed** (typecheck, lint, format, unit, integration, coverage).
- `CI / Browser smoke tests`: **failed**. Cause: a race in the e2e test (it read the invitation link before the
  asynchronous key derivation finished); not an application defect. Fixed by waiting for the value; a second
  test-isolation flaw (joining another parallel test's public room) was found by stress-running locally and
  fixed with unique room titles. Local result after fixes: 24/24 passed with `--repeat-each=8 --workers=4`.
  The fix still needs a green run on GitHub to be confirmed.
- `Security` and `Docker` workflows only ran on Dependabot PRs (their triggers did not include feature
  branches); there gitleaks, `npm audit` and CodeQL passed. **Dependency review failed with HTTP 403**: the
  repository's dependency graph is not enabled (a repository setting, see branch-protection.md).
  The `Docker` image build failed on Dependabot's ESLint 10 PR because of an `ERESOLVE` peer conflict in
  that PR's own upgrade, so it says nothing about this branch. The Docker workflow now also runs on feature
  branches so the image build is exercised on real runners.
- **After the fixes (commit bceb278)**: `CI` (Verify 22/24 and Browser smoke tests) **passed**, and the `Docker`
  workflow **passed** on a GitHub runner: Compose validation, image build, non-root user check, smoke test with
  the hardened runtime options (read-only filesystem, dropped capabilities, no-new-privileges), and the Trivy scan
  (HIGH/CRITICAL with a fix). Its first run found fixable HIGH findings in Debian packages and npm's bundled
  `tar`; the runtime image now applies OS updates and removes npm, which cleared the scan. This is CI
  evidence on GitHub-hosted runners, not a production deployment.
- **Commit 16e55f6**: `CI`, `Docker` and `Security` all **passed** on push (gitleaks, CodeQL JavaScript/TypeScript and
  `npm audit` green; `Dependency review` is skipped on push because it only runs on pull requests, and needs the
  dependency graph enabled).
- Dependabot opened PRs for major bumps (ESLint 10, TypeScript 7, @types/node 26) that fail CI; majors for
  these pinned tooling packages are now ignored in `dependabot.yml`. Those PRs are not closed automatically.

## Not verified

- Docker image build and hardened-runtime smoke test **on the author's machine** (no Docker daemon there); verified only on GitHub's runner, see CI findings.
- Tor Browser itself, a second machine, long-running stability, Tor PoW defence.

### Real Tor run (workflow `tor.yml`, GitHub runner, Tor 0.4.9.11)

Verified: setup script dry run + apply, `tor --verify-config` (as the tor user, never root), v3 hostname generated,
ONYX on a unix socket, a separate Tor client reaches `/healthz` through the network, `health-check.sh`, and the
3 Playwright tests (Chromium over SOCKS, timeouts x10). **The public-room test is intermittent over real Tor** (2 of 4 runs passed; the failing runs never reached "Group key active" in 150 s, with no server error logged). Treat public rooms over Tor as unverified until this is explained. Findings: AppArmor blocked Tor from the unix socket (fixed in
the setup script); a Tor client must be a different instance (an onion service cannot be tested from itself); Chromium
logs a COOP notice for plain-HTTP `.onion` origins (expected; Tor Browser treats onion as secure).

- The release workflow (draft release + SBOM), `Dependency review` (needs a PR and the dependency graph), and a scheduled run of the weekly jobs.
- Cross-browser behaviour (Chrome only), mobile browsers, and performance or load behaviour.
- Any independent security or cryptographic review.

## Reproduce

```bash
npm ci && npm run check && npm run build && CHROME_PATH=/usr/bin/google-chrome npm run test:e2e
```
