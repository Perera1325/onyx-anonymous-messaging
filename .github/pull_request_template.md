## Summary

<!-- What does this change and why? Link the issue. -->

## Functionality

- [ ] Behaviour matches the described change; edge cases considered
- [ ] Public API / Socket.IO event schemas updated in `src/shared/protocol.ts` **and** `src/server/socket/schemas.ts`
- [ ] Documentation updated (`docs/`, README) where behaviour or configuration changed

## Security

- [ ] No new cryptographic construction; any crypto change is reflected in `docs/cryptographic-design.md` and has negative tests
- [ ] Every new socket event is validated (strict schema), authenticated, authorized server-side and rate limited
- [ ] No user content is rendered with HTML sinks (`textContent` only)
- [ ] No new third-party scripts, fonts, analytics or external requests
- [ ] New dependencies are justified, maintained, and `npm audit` is clean

## Privacy

- [ ] No message content, tokens, keys, invitation URLs, room ids or network addresses are logged or persisted
- [ ] No new identifiers, cookies or `localStorage`/`sessionStorage` use for sensitive material
- [ ] Data-retention table in `docs/data-retention.md` still accurate

## Testing

- [ ] `npm run check` passes locally (typecheck, lint, format, unit + integration tests)
- [ ] New behaviour has unit and/or integration tests, including failure cases
- [ ] Browser-visible change: `npm run build && CHROME_PATH=... npm run test:e2e` run (or explain why not)

## Deployment

- [ ] No change needed to deployment, **or** `docs/deployment.md` / `docs/tor-setup.md` / compose / systemd files updated
- [ ] Environment variables documented in `.env.example` with placeholders only
- [ ] No secrets, Tor key material, or generated files committed
