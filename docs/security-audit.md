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
| Medium   | 9     | 5                    | 4                             |
| Low      | 8     | 1 (partly)           | 7                             |

Counts describe the feature branch. M-9 is counted as open here because it is fixed **only** on
`hardening/key-recovery-m9` (not merged, not independently reviewed); the feature branch still ships Option A.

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
**Not implemented:** signed membership/transcript consistency checks. A design for them (design only, unreviewed) is in [review/12-h3-signed-roster-design.md](review/12-h3-signed-roster-design.md).

## Medium

| ID  | Finding                                                                                                                                                                                                                                                                                                                                                                                                       | Status                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M-1 | A departed member's id could be reused by a new joiner, impersonating them in the same room (the client's signer directory is keyed by member id).                                                                                                                                                                                                                                                            | **Fixed:** ids are never reused within a room (bounded at 256 ids per room). Test: `services.test.ts`.                                                                                                                                                                                                                                                                             |
| M-2 | `session:resume` shared the global session-start rate budget, so flooding `session:start` locked out reconnecting users.                                                                                                                                                                                                                                                                                      | **Fixed:** separate resume budget. Test: `security.test.ts`.                                                                                                                                                                                                                                                                                                                       |
| M-3 | No bound on simultaneous (unauthenticated) connections.                                                                                                                                                                                                                                                                                                                                                       | **Fixed:** `MAX_CONNECTIONS` (default 2000). Test: `security.test.ts`.                                                                                                                                                                                                                                                                                                             |
| M-4 | Anonymous denial of service: one client can exhaust the global session-start budget or `MAX_SESSIONS`. Rate limits are per session by design (no IP identifiers).                                                                                                                                                                                                                                             | **Open.** Mitigate at the edge: Tor onion-service PoW defence (`HiddenServicePoWDefensesEnabled 1`, needs a Tor build with PoW), reverse-proxy limits for clearnet.                                                                                                                                                                                                                |
| M-5 | No forward secrecy or post-compromise security in public rooms; members keep up to 16 epoch keys in memory; epoch keys are delivered with static-static `crypto_box`, so a leaked member box key reveals every key update sent to that member.                                                                                                                                                                | **Open, documented** (design).                                                                                                                                                                                                                                                                                                                                                     |
| M-6 | Private-room invitation: whoever opens the link first wins the second seat. The verification code is the only detection, and the server also learns the join token (it can occupy the seat, DoS only).                                                                                                                                                                                                        | **Open, documented**; users must compare the verification code.                                                                                                                                                                                                                                                                                                                    |
| M-7 | **Join silently ignored.** The UI used one shared `busy` flag; a slow list refresh made the next Join click return without sending anything and without an error (found by the Tor investigation, see below). The more latency, the more often.                                                                                                                                                               | **Fixed:** in-flight tracking per kind of request (a refresh never blocks Join); a second action now shows a visible message. Tests: `tests/e2e/latency.spec.ts`.                                                                                                                                                                                                                  |
| M-8 | **Group key lost with a dropped connection is never re-sent.** The leader sends each epoch key once; if the joiner's connection drops while it is in flight, the joiner waits forever (reproduced by `tests/integration/latency.test.ts`).                                                                                                                                                                    | **Fixed in the client only:** after a grace period (default 20 s, 45 s on onion) a keyless member re-joins with a fresh identity, which makes the leader distribute a new key (max 3 attempts, then a visible error). No cryptography changed. **Needs review** (see remaining risks).                                                                                             |
| M-9 | **Option A (rejoin recovery) can be abused for repeated rotations and starves key distribution.** The retry budget (3) resets on every reconnect, each attempt costs 2 key rotations and one of the room's 256 member ids, and the leader's key signals share the `join` rate limiter (burst 10, 20/min), so churn leaves later key updates refused. Measured in `tests/integration/recovery-review.test.ts`. | **Fixed on `hardening/key-recovery-m9` only (not merged); the feature branch still ships Option A.** Atomic `room:rejoinPublic`, persistent per-session budget, room churn bucket, id reserve and a separate leader signal limiter; tested, **not independently reviewed**. See [review/README.md](review/README.md). Residual: many-session churn is rate-limited, not prevented. |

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

| Item                                 | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actionlint` on all workflows        | clean                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `zizmor` (workflow security scanner) | 2 findings fixed (release job used a dependency cache; Dependabot had no cooldown); now clean; remaining output is informational                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Permissions / pinning                | every workflow has `contents: read` by default; the only write permission is on the draft-release job; all actions are pinned to SHAs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| CI, Docker, Security workflows       | passed on GitHub runners (see `docs/testing.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Docker image                         | built, ran as non-root, passed the hardened-runtime smoke test and the Trivy scan **on a GitHub runner**. A local build was impossible here: the sandbox proxy blocks Docker Hub, so no base image could be pulled even though a daemon could be started                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Tor                                  | **Verified on a GitHub runner with the real Tor 0.4.9.11 (Ubuntu 24.04), workflow `tor.yml`:** the repository's setup script (dry run, then `--apply`) produced a valid config (`tor --verify-config` as the tor user), Tor generated a v3 onion address, ONYX served on a unix socket, a _separate_ Tor client fetched the descriptor and reached `/healthz` through the Tor network, `health-check.sh` passed, and Chromium browser tests ran through Tor over SOCKS. The public-room test had been intermittent; its root cause was found and fixed (M-7, see the investigation below) and it then passed **20 of 20 consecutive runs** through the onion service (workflow run 48258919906). The run found and fixed a real deployment defect (D-1 below). **Not verified:** Tor Browser itself, a pre-fix 20x baseline over Tor, a second physical machine, long-running stability, Tor's PoW defence, behaviour under attack |
| D-1 (found by the Tor run, fixed)    | On Debian/Ubuntu, AppArmor confines `tor` (`system_tor`) and denied `connect()` to `/run/onyx/onyx.sock`: the onion service published its descriptor and accepted introductions, but every stream failed. `setup-onion-service.sh` now adds a narrow `<socket> rw,` rule to `/etc/apparmor.d/local/system_tor` and reloads the profile. Also fixed: `health-check.sh` rejected the harmless setgid bit on the hidden-service directory (mode 2700)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Investigation: intermittent public-room failure over Tor

**Symptom.** The public-room browser test failed intermittently through Tor: after clicking Join, the joiner's
status stayed empty for the whole 150 s timeout with no error shown and nothing in the server log.

**Root cause (confirmed): a swallowed click, not a timeout, a server race or key ordering.** `guard()` in
`src/client/main.ts` used one shared `busy` flag. The joiner's page loads, lists rooms (startup refresh), and the
test clicks Refresh and then Join. If the Refresh response was still in flight, Join returned early without
sending `room:joinPublic` and without any message. Evidence:

- A temporary log in the busy path printed `GUARD_DROPPED_CLICK` in every failing local run (16 of 16 at 500 ms,
  all failures at 1 s, 2 s and 5 s), and a frame log showed **no `room:joinPublic` was ever sent**, and the room
  still had 1 member on the server. A request timeout (30 s at that point) would have produced an error; none appeared.
- Runs #18 (pass) and #19 (fail) of `tor.yml` used the identical commit `d40adf3`. Both reached the same state
  (onion reachable, health check passed, tests 1 and 2 passed); only test 3 differed, in the window between the
  list responses and the click. This fits a timing race, not a code or Tor-state difference.

**An apparent second cause was a test artefact.** My first latency emulator scheduled frames with separate timers
and could reorder two frames due in the same millisecond. That produced `AUTH_FAILED` ("key update not from the
current leader") because a key update overtook the roster. A real WebSocket never reorders; with a strictly FIFO
emulator that failure disappeared (0 of 50 runs). Not an application bug, though it shows `handleSignal` discards
(rather than queues) a key update that arrives before the roster.

**Local latency matrix** (two real browsers, WebSocket frames delayed by a uniform random 0 to N ms per direction,
strict FIFO; `Join` clicked right after `Refresh`, the sequence the failing test performs):

| One-way delay (max) | Before the fix | After the fix                                           |
| ------------------- | -------------- | ------------------------------------------------------- |
| 500 ms              | 34 of 50 ok    | 30 of 30 ok                                             |
| 1 s                 | 11 of 18 ok    | 24 of 24 ok                                             |
| 2 s                 | 5 of 12 ok     | 16 of 16 ok                                             |
| 5 s                 | 1 of 6 ok      | 8 of 10 ok; both failures `connection timed out` (note) |

Every pre-fix failure was `JOIN_NEVER_SENT`. Note: at 5 s one-way jitter the handshake alone can exceed the 10 s
clearnet request bound (`connection timed out` during session setup, 2 of 10 after the fix; one more setup
failure occurred in an earlier 5 s batch). Onion pages use 45 s. I could not exercise the onion hostname locally
(my emulator could not reach the server under a `.onion` name), so that profile is only covered by the real Tor
runs. Packet loss is not emulated (TCP hides it).

**Real Tor, after the fix:** 20 of 20 consecutive public-room runs passed (12.5 to 15.7 s each). Before the fix the
same test failed in at least three attempts and passed in two. A 20x pre-fix baseline over Tor was not run; the
local matrix and the instrumented proof carry the causal claim.

**Is the timeout too short?** Not shown to be the cause of the failures. It is now configurable
(`OnyxClientOptions.requestTimeoutMs`, clamped to 2 to 120 s; clearnet default 10 s, onion 45 s). It is only a
liveness bound, so lengthening it does not weaken any security property. After a timed-out join the client now
sends `room:leave`, so the server cannot keep a ghost member.

**A real reconnect defect found on the way (M-8).** A key update lost with a dropped connection is never re-sent.
`tests/integration/latency.test.ts` reproduces it with a TCP proxy that drops the connection while the update
is queued; without the fix the joiner never gets a key. Fixed in the client by re-joining after a grace period.

**Regression tests:** `tests/e2e/latency.spec.ts` (Join during a slow Refresh; a second action explains itself),
`tests/integration/latency.test.ts` (150 ms delay on both ends, slow-but-in-time ack, timeout clamp, ack slower
than the timeout leaves no ghost member, dropped connection recovers the key, no needless rejoin). The new tests
fail when their fix is removed (checked by mutation: disabling the watchdog fails the reconnect test; removing
the post-timeout leave fails the ghost-member test; restoring the shared flag fails the Join test).

**Remaining risks from this investigation**

- The key-recovery re-join is a client behaviour change next to the key-distribution protocol and has **not** been
  independently reviewed. A malicious or lossy relay can make a member drop key updates, forcing up to 3 re-joins
  (each rotates the group key and changes the roster fingerprint); bounded, but visible to other members.
- If the leader never answers, the member ends with a visible "group key did not arrive" error and must leave
  and re-join manually.
- `handleSignal` discards a key update that arrives before the roster (unreachable with in-order delivery; a
  defence-in-depth gap, not changed).
- Local latency emulation is not Tor. Tor Browser, a second machine and long-run stability are still untested.

## Key-recovery review (analysis branch)

[key-recovery-review.md](key-recovery-review.md) compares the shipped member rejoin (Option A) with a designed,
**unimplemented** leader-side retransmission (Option B), with threat models and required tests. Findings: M-9
above; a lost `room:leave` cannot create a duplicate membership (the join is refused, leaving a stale roster
entry); no earlier traffic became readable after recovery in the tests. Recommendation: send Option A as shipped
to independent review, treat Option B as the target design once its threat model (especially domain separation
of the new request type) is reviewed, and have the reviewers also consider server-side redelivery of the last
signal on `session:resume`. No cryptography or protocol was changed.

## CI status note

The `Dependency review` job failed with HTTP 403 until the repository's dependency graph was enabled (a repository
configuration issue, not a finding). After enabling it the job was re-run on PR #7 (commit `48504f3`) and
**passed** (run 48272071860). It checks the dependency diff against the PR base; that diff is empty here, so it is
not a whole-repository audit. See [review/11-dependency-review-403.md](review/11-dependency-review-403.md).

## Verified vs unverified

See [testing.md](testing.md) for commands and results. In short:

- **Verified by running:** unit and integration tests, browser tests (Chrome), lint/typecheck/format, `npm audit`,
  workflow linting, image build and scan on GitHub runners, regression tests for every fixed finding.
- **Also verified by running (GitHub runner):** a real Tor 0.4.9.11 onion service end to end (see the Tor row above).
- **Not verified:** the key-recovery re-join (M-8 fix) beyond the tests above, a real Tor Browser two-client session, production deployment, browsers other than Chrome,
  mobile, load and soak behaviour, the release workflow, and anything an independent cryptographer or
  penetration tester would examine.

## Required before any production claim

1. Independent cryptographic review of `docs/cryptographic-design.md` and the code that implements it.
2. Decide on H-2 (verified client delivery) and H-3 (membership consistency) for the intended threat model.
3. A real Tor v3 deployment verified with Tor Browser clients (`docs/tor-setup.md`), plus an edge DoS plan (M-4).
4. Independent penetration test of a deployed instance.
