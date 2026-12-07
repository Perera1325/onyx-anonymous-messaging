# Security audit report: post-implementation review

**Date:** 2026-12-07 | **Scope:** the whole repository at the commits on `feature/onyx-initial-implementation`
| **Reviewer:** the same AI agent that wrote the code (see "Limits of this review").

## Verdict

**ONYX is NOT production-ready.** The cryptographic composition has not been independently reviewed, and a
real Tor deployment has not been verified by a human with Tor Browser (see the status of the automated Tor
check below). Do not present it as anonymous, untraceable, or audited.

## Limits of this review

- The reviewer is the author of the code, with the same blind spots. This is a self-review, not an independent
  audit. It found real defects (below), which shows it was useful, not that nothing remains.
- No fuzzing, formal analysis, penetration test of a deployed instance, or review of dependencies' internals.
- "Critical: none" means none was identified, not that none exists.

## Summary

| Severity | Count | Fixed in this branch | Open                          |
| -------- | ----- | -------------------- | ----------------------------- |
| Critical | 0     | n/a                  | 0                             |
| High     | 3     | 1                    | 2 (architectural, documented) |
| Medium   | 6     | 3                    | 3                             |
| Low      | 8     | 1 (partly)           | 7                             |

## Critical

None identified.

## High

### H-1 One member could stop key distribution for a whole public room (FIXED)

- **Where:** `GroupChannel.updateRoster/rotate` (client), `schemas.ts` and `RoomService.addMember` (server).
- **Issue:** the server accepted any 43-character base64url public key. A joiner could send (a) a
  non-canonical encoding, which made `fromB64` throw inside `updateRoster` in **every** member's client, so the
  roster was never applied and nobody could decrypt; or (b) a low-order X25519 point (e.g. 32 zero bytes),
  which made the leader's `crypto_box_easy` throw before any key was sent, so **no rotation happened**.
  Besides denial of service, (b) defeats "removed members cannot read later messages": while the poisoned
  member stays, a removed member's epoch key is never replaced. (a) and (b) were reproduced before the fix.
- **Fix:** the server rejects non-canonical and low-order keys (a Diffie-Hellman with the key must give a
  non-zero secret); clients tolerate malformed entries and skip only that member; leaders report members that
  got no key. **Tests:** `groupChannel.test.ts` (tolerance), `services.test.ts` (low-order and zero keys),
  `security.test.ts` (over the wire, the room keeps working).

### H-2 A malicious server can serve malicious client code (OPEN, inherent)

A web client is delivered by the same party that relays the ciphertext. A compromised or malicious operator can
ship JavaScript that exfiltrates plaintext and keys, defeating end-to-end encryption entirely. CSP, SRI and
no third-party scripts do not help against the origin itself. **Mitigations not implemented:** reproducible
builds with a published hash, a signed browser extension or native client, or a verified-code mechanism.
**Interim:** users must trust the operator they connect to; operators should publish and users verify
`SHA256SUMS` of `dist/public`.

### H-3 Public-room membership is trusted from the server (OPEN, by design)

The roster (member ids and public keys) comes from the server. A malicious server can insert a fake member and
the leader will encrypt the next epoch key to it, so the server can read subsequent messages without any
visible sign unless members compare the roster fingerprint out of band. The leader is also server-asserted.
Public rooms are open to anyone, so confidentiality there is always "to whoever is a member"; the issue is that
membership can be forged invisibly. **Mitigation implemented:** `rosterFingerprint` for out-of-band comparison.
**Not implemented:** signed membership/transcript consistency checks.

## Medium

| ID  | Finding                                                                                                                                                                                                                                        | Status                                                                                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M-1 | A departed member's id could be reused by a new joiner, impersonating them in the same room (the client's signer directory is keyed by member id).                                                                                             | **Fixed:** ids are never reused within a room (bounded at 256 ids per room). Test: `services.test.ts`.                                                              |
| M-2 | `session:resume` shared the global session-start rate budget, so flooding `session:start` locked out reconnecting users.                                                                                                                       | **Fixed:** separate resume budget. Test: `security.test.ts`.                                                                                                        |
| M-3 | No bound on simultaneous (unauthenticated) connections.                                                                                                                                                                                        | **Fixed:** `MAX_CONNECTIONS` (default 2000). Test: `security.test.ts`.                                                                                              |
| M-4 | Anonymous denial of service: one client can exhaust the global session-start budget or `MAX_SESSIONS`. Rate limits are per session by design (no IP identifiers).                                                                              | **Open.** Mitigate at the edge: Tor onion-service PoW defence (`HiddenServicePoWDefensesEnabled 1`, needs a Tor build with PoW), reverse-proxy limits for clearnet. |
| M-5 | No forward secrecy or post-compromise security in public rooms; members keep up to 16 epoch keys in memory; epoch keys are delivered with static-static `crypto_box`, so a leaked member box key reveals every key update sent to that member. | **Open, documented** (design).                                                                                                                                      |
| M-6 | Private-room invitation: whoever opens the link first wins the second seat. The verification code is the only detection, and the server also learns the join token (it can occupy the seat, DoS only).                                         | **Open, documented**; users must compare the verification code.                                                                                                     |

## Low

| ID  | Finding                                                                                                                           | Status                                                                                    |
| --- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| L-1 | The relay can silently drop or truncate messages.                                                                                 | **Partly fixed:** private rooms now report sequence gaps (`missed`); public rooms do not. |
| L-2 | A malicious leader can announce a huge epoch number, blocking all future epochs (u32). The leader is trusted by design.           | Open.                                                                                     |
| L-3 | Group client replay state (`lastSeq`) grows with roster churn (small, per tab).                                                   | Open.                                                                                     |
| L-4 | A member can flush the bounded pending-message queue (32) and evict others' history by flooding within its rate limit.            | Open.                                                                                     |
| L-5 | `UNIX_SOCKET_PATH` unlinks whatever file already exists there at startup (operator-controlled configuration only).                | Open.                                                                                     |
| L-6 | `joinPrivate` returns faster for an unknown room than for a wrong token. Room ids are 128-bit random, so this is not exploitable. | Accepted.                                                                                 |
| L-7 | CSP needs `'wasm-unsafe-eval'` for libsodium's WebAssembly.                                                                       | Accepted.                                                                                 |
| L-8 | GitHub Actions are pinned to commit SHAs resolved from official tags, but their contents were not audited.                        | Open; review before accepting Dependabot updates.                                         |

## What was reviewed and found sound (no defect identified)

- Private-room handshake: role binding blocks reflection; MAC covers room, role, sender id and key; ephemeral
  X25519 plus a PSK-bound keyed-BLAKE2b key schedule; key confirmation; strictly increasing sequence; AAD binds
  room, sender, epoch and sequence; non-canonical encodings rejected; fail-closed state machine.
- Group messages: signature plus AEAD, sender bound through AAD and signer directory; replay per sender and epoch.
- Server authorization: every event re-checks server-side session and room membership; leader-only signalling
  and kicking; server-asserted sender; schemas are strict; sessions store only token hashes; RAM-only state with
  TTLs, caps and erasure on close.
- HTTP: strict CSP and headers, WebSocket only, Origin check, no CORS, no compression.

## Workflow, container and Tor verification

| Item                                 | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actionlint` on all workflows        | clean                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `zizmor` (workflow security scanner) | 2 findings fixed (release job used a dependency cache; Dependabot had no cooldown); now clean; remaining output is informational                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Permissions / pinning                | every workflow has `contents: read` by default; the only write permission is on the draft-release job; all actions are pinned to SHAs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| CI, Docker, Security workflows       | passed on GitHub runners (see `docs/testing.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Docker image                         | built, ran as non-root, passed the hardened-runtime smoke test and the Trivy scan **on a GitHub runner**. A local build was impossible here: the sandbox proxy blocks Docker Hub, so no base image could be pulled even though a daemon could be started                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Tor                                  | **Verified on a GitHub runner with the real Tor 0.4.9.11 (Ubuntu 24.04), workflow `tor.yml`:** the repository's setup script (dry run, then `--apply`) produced a valid config (`tor --verify-config` as the tor user), Tor generated a v3 onion address, ONYX served on a unix socket, a _separate_ Tor client fetched the descriptor and reached `/healthz` through the Tor network, `health-check.sh` passed, and Chromium browser tests ran through Tor over SOCKS: strict-CSP and private-chat tests passed in every run, but the **public-room test is intermittent** (passed in 2 of 4 runs on equivalent code; in the failures the group key never became active within 150 s and the server log held no error; cause undetermined: Tor latency or a real key-distribution race, not yet separated). The run found and fixed a real deployment defect (D-1 below). **Not verified:** reliability of public rooms over Tor (see above), Tor Browser itself, a second physical machine, long-running stability, Tor's PoW defence, behaviour under attack |
| D-1 (found by the Tor run, fixed)    | On Debian/Ubuntu, AppArmor confines `tor` (`system_tor`) and denied `connect()` to `/run/onyx/onyx.sock`: the onion service published its descriptor and accepted introductions, but every stream failed. `setup-onion-service.sh` now adds a narrow `<socket> rw,` rule to `/etc/apparmor.d/local/system_tor` and reloads the profile. Also fixed: `health-check.sh` rejected the harmless setgid bit on the hidden-service directory (mode 2700)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## Verified vs unverified

See [testing.md](testing.md) for commands and results. In short:

- **Verified by running:** unit and integration tests, browser tests (Chrome), lint/typecheck/format, `npm audit`,
  workflow linting, image build and scan on GitHub runners, regression tests for every fixed finding.
- **Also verified by running (GitHub runner):** a real Tor 0.4.9.11 onion service end to end (see the Tor row above).
- **Not verified:** a real Tor Browser two-client session, production deployment, browsers other than Chrome,
  mobile, load and soak behaviour, the release workflow, and anything an independent cryptographer or
  penetration tester would examine.

## Required before any production claim

1. Independent cryptographic review of `docs/cryptographic-design.md` and the code that implements it.
2. Decide on H-2 (verified client delivery) and H-3 (membership consistency) for the intended threat model.
3. A real Tor v3 deployment verified with Tor Browser clients (`docs/tor-setup.md`), plus an edge DoS plan (M-4).
4. Independent penetration test of a deployed instance.
