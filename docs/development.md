# Development

Requirements: Node.js >= 22.12 (CI uses 22 and 24), npm.

```bash
npm ci
npm run build:client      # bundles dist/public/app.js
npm run dev               # tsx watch of the server on 127.0.0.1:3000
npm run check             # typecheck + lint + format:check + tests
npm run build && npm start
```

Layout is described in [architecture.md](architecture.md). Rules for contributors:

- Never log content, tokens, keys, invitation URLs; the logger accepts fixed event names only.
- Never persist anything; no storage APIs on the client, no files/DB on the server.
- No `innerHTML`-style sinks (ESLint enforces); use `textContent`.
- No new runtime dependency without justification; crypto only through `src/shared/crypto` using libsodium.
- Time-dependent server logic takes a `Clock`; tests use `FakeClock`.
- Every protocol change needs negative tests and a doc update.

Browser tests: `npm run build && CHROME_PATH=/path/to/chrome npm run test:e2e` (if Playwright's bundled
Chromium is installed via `npx playwright install chromium`, `CHROME_PATH` is unnecessary).
