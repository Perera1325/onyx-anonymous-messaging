# Contributing

Thanks for helping. Security-sensitive project; please read [docs/development.md](docs/development.md) first.

1. Fork, branch from `main`, keep changes focused.
2. `npm run check` and, for UI/protocol changes, `npm run test:e2e` must pass.
3. Add tests (including negative cases) and update docs for behaviour or protocol changes.
4. Use conventional commit messages (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `ci:`).
5. Never include real secrets, keys, onion private keys, message content or personal data.
6. Do not add analytics, trackers, remote resources or persistence.

Vulnerabilities: follow [SECURITY.md](SECURITY.md), not public issues.
