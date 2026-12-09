# Tor v3 onion service setup

**Status: configured and statically validated only.** ONYX's Tor support is **not** declared complete until
the verification in section 5 passes against a real onion service you configured. No `.onion` address is
hardcoded anywhere; every operator generates their own.

## 1. Install

```bash
sudo apt install -y tor
```

## 2. Configure

`tor/torrc.example` shows the intended configuration (v3 service, forwarding to a Unix socket or loopback
only, key directory outside the repository, mode 0700 owned by the tor user). Apply it with the helper:

```bash
deployment/tor/setup-onion-service.sh                 # dry run: prints what it would do
sudo deployment/tor/setup-onion-service.sh --apply    # backs up and appends a marked block to /etc/tor/torrc, creates the key dir (0700), verifies config, reloads tor
sudo -u debian-tor tor --verify-config -f /etc/tor/torrc   # must run as the tor user, not root
sudo cat /var/lib/tor/onyx/hostname                   # your v3 address (the *private* key stays in that directory)
```

The script refuses non-loopback targets, relative paths, and `--apply` without root.

## 3. Run ONYX behind it

Start ONYX bound to loopback (default `127.0.0.1:3000`) or to the Unix socket configured in the torrc, and set
`ALLOWED_ORIGINS=http://<your-address>.onion` (the origin check compares scheme and host). To use a Unix socket set `UNIX_SOCKET_PATH`, matching the torrc.

## 4. Key handling

The directory `HiddenServiceDir` holds `hs_ed25519_secret_key`. Anyone with it can impersonate your service.
Never commit it, paste it into tickets, or bake it into an image. Back it up only encrypted, offline. If it
leaks, delete the directory (a new address is generated) and notify users. `.gitignore` excludes common key
file names as a safeguard, which is not a substitute for care.

## 5. Verification with two Tor Browser clients (required before claiming Tor support)

1. On the server: `deployment/tor/health-check.sh` (checks local app health, tor service state, hostname file exists).
2. Machine A and machine B (or two Tor Browser profiles/windows): open `http://<your-address>.onion`.
3. A: "Create private room"; copy the link; send it to B over a channel you trust.
4. B: open the link. Both should show "secure channel established" and the same verification code.
5. Send messages both ways; confirm delivery and that text renders as typed.
6. Confirm the address bar no longer shows `#join=...` after loading.
7. Confirm in the Tor Browser network tools that only same-origin requests occur.
8. Repeat with a public room and a third client; leave and rejoin and confirm key rotation (the removed client stops decoding).
9. Restart ONYX and confirm all rooms are gone.

Record the date, Tor Browser version and outcome in your own deployment notes. Until you have done so, treat
Tor support as unverified.

## AppArmor (Debian/Ubuntu)

The packaged `tor` runs under the `system_tor` AppArmor profile. A `unix:` target outside tor's own directories is
denied unless the profile allows it. Symptom: the onion service publishes and accepts introductions, but every
request fails (`apparmor="DENIED" operation="connect" ... comm="tor"` in `journalctl -k`). The setup script adds
`/run/onyx/onyx.sock rw,` to `/etc/apparmor.d/local/system_tor` and reloads the profile. If you use another target
path or a different MAC system (SELinux), allow it yourself. A loopback `127.0.0.1:port` target avoids the issue but
is reachable by every local user.

## 6. Limits

Tor Browser's safer settings can disable WebAssembly; libsodium needs WASM, so ONYX may not work at the
"Safest" level. Use "Standard" or "Safer" and know the trade-off. Onion services reduce IP exposure to the
operator but do not hide message timing from a global adversary.
