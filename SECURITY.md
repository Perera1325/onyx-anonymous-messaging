# Security policy

## Reporting a vulnerability

**Please do not open a public issue or pull request for an exploitable vulnerability.**

1. Use GitHub's **private vulnerability reporting**: go to the repository's **Security** tab and choose
   **Report a vulnerability** (<https://github.com/Perera1325/onyx-anonymous-messaging/security/advisories/new>).
   This feature must be enabled in the repository settings by the owner (Settings -> Code security).
2. Include affected version/commit, impact, reproduction steps, and a proof of concept that does not
   touch other people's data. **Never include real invitation links, session tokens or message content.**
3. You will get an acknowledgement as soon as a maintainer can respond. No response-time SLA is promised:
   this is a volunteer project and no bug-bounty programme exists.
4. Please allow time for a fix before any public disclosure and coordinate the date with us.

Good-faith research that avoids privacy violations, data destruction and service disruption is welcome.
Testing against someone else's deployment requires their permission.

## Supported versions

| Version                        | Supported                    |
| ------------------------------ | ---------------------------- |
| `main` (pre-release, `0.x`)    | Yes: fixes land on `main`    |
| Anything else / tagged `0.x.y` | No, upgrade to latest `main` |

## What ONYX does and does not protect

ONYX is an early, **unaudited** project. It has not had an independent security review or cryptographic
audit. Do not rely on it where lives or liberty depend on it. Key limitations (details in
[docs/threat-model.md](docs/threat-model.md)):

- Using ONYX, Tor, or a VPN does **not** guarantee anonymity or untraceability.
- A compromised device, malicious browser extension, screenshots, or shoulder-surfing defeat any E2EE.
- The server (operator) sees metadata: room membership counts, timing, padded message sizes, public room
  titles, and (without Tor) client network addresses at the TLS/proxy layer.
- Public rooms rely on a leader and on users comparing the roster fingerprint; a malicious server can add
  a fake member. Group keys have no forward secrecy or post-compromise security.
- JavaScript memory cannot be reliably zeroized; swap, crash dumps and VM snapshots on the host are risks.

## Out of scope

Denial of service by volumetric traffic, social engineering, and findings that require a compromised
endpoint or operator-level access to the host (unless ONYX claims otherwise).
