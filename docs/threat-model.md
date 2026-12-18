# Threat model

ONYX reduces what a relay operator and passive network observers can learn about a conversation. It does
**not** make users anonymous or untraceable, and it has **not** been independently audited.

## Assets

1. Message plaintext. 2. Invitation secrets, room keys, epoch keys, private keys (client memory only).
2. Session tokens. 4. Membership and timing metadata. 5. Availability of the service.

## Actors and what they can do

| Actor                                      | Capability                                                     | ONYX outcome                                                                                                                                                                                           |
| ------------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Passive network observer (ISP, Wi-Fi)      | sees TLS/Tor traffic, sizes, timing                            | content hidden by TLS/Tor and E2EE; traffic analysis possible                                                                                                                                          |
| Honest-but-curious operator                | reads server RAM, logs, proxy                                  | sees ciphertext, room ids, public titles, member ids, timing, padded sizes; no plaintext or keys; logs hold only fixed event names and counters                                                        |
| Malicious operator / compromised server    | can alter the served JavaScript, roster, drop/reorder messages | **can break confidentiality by serving malicious client code** (inherent to web apps); can insert a fake member into a public room; cannot forge private-room handshakes without the invitation secret |
| Malicious room member                      | send junk, flood, try to forge others                          | rate limits, size limits, signatures (public) and AEAD (private)                                                                                                                                       |
| Malicious public-room leader               | can exclude members or hand keys to extra parties              | members compare roster fingerprints out of band                                                                                                                                                        |
| Invitation interceptor                     | has the link before the recipient                              | can join first and impersonate; detectable only via verification code comparison                                                                                                                       |
| Remote attacker against the host           | exploit server bugs                                            | stateless-ish RAM service, strict validation, container hardening; no disk data to steal                                                                                                               |
| Endpoint attacker                          | malware, shoulder surfing, malicious extensions, screenshots   | **out of scope**: plaintext is visible on the device                                                                                                                                                   |
| Global passive adversary (Tor correlation) | correlates entry and exit times                                | **out of scope**                                                                                                                                                                                       |

## What ONYX does protect

- Server never receives plaintext, invitation secrets or room/epoch keys (an integration test checks that the
  relayed frames do not contain the plaintext or the invitation secret; it does not prove the absence of leaks elsewhere).
- Tampering, replay, reordering and cross-room replay of messages are detected (unit tests).
- Removed public-room members cannot read later messages (unit test), subject to the leader/server caveats.
- No identifiers are requested or stored: no account, username, email, phone, avatar. Rate limiting is keyed
  by session id, not IP, and by default the application does not read or log client IP addresses. The optional
  per-address limits (`IP_LIMITS_ENABLED`, clearnet only) read the address a trusted proxy supplies and keep only a
  keyed hash of it in RAM (never logged, erased on restart); the proxy and any CDN in front still see addresses.

## What ONYX does not protect

- Anonymity against a motivated adversary. Tor Browser use is strongly recommended but is the user's
  responsibility; ONYX does not detect or enforce it, and normal Internet access exposes the user's IP to
  the server or reverse proxy operator.
- Metadata: who is connected when, room existence, member counts, message timing and approximate sizes.
- Browser fingerprinting, writing style, or content that identifies the author.
- Malicious or compromised client code delivery; there is no signed-code or reproducible-build verification
  in this version.
- Memory forensics: keys live in JS memory; swap, crash dumps, VM snapshots and hibernation can persist them.
  `memzero` is best effort.
- Group forward secrecy and post-compromise security.
- Denial of service at scale: limits exist, but a determined flood or an attacker holding many sessions can
  degrade a single-instance service.
- Legal or regulatory compliance: no compliance claims are made.

## Abuse considerations

Anonymous, ephemeral messaging can be misused. The software deliberately has no surveillance, IP harvesting
or deanonymisation features. Operators decide whether and how to host it and are responsible for their own
legal obligations and acceptable-use policy. See [incident-response.md](incident-response.md).

## Accepted risks (current version)

Leader trust in public rooms; fake-member insertion by a malicious server; join token visible to the server
(denial of service only); `'wasm-unsafe-eval'` required by libsodium's WASM in the CSP; per-session rate
limits that new sessions can bypass within `MAX_SESSIONS`; single instance only.
