# Deployment (Ubuntu 24.04 LTS)

ONYX must **not** be deployed publicly without your explicit decision and configuration. Nothing in this
repository deploys anything. Defaults bind to loopback only. **Status:** the steps below are documented but
the Docker image build and hardened-runtime smoke test passed in GitHub Actions (CI, not a production
run). The systemd unit and the Tor integration have **not been executed**; follow [testing.md](testing.md) to verify each stage yourself before exposing anything.

## 1. Host preparation

```bash
sudo apt update && sudo apt install -y ca-certificates curl git ufw
sudo ufw default deny incoming && sudo ufw allow OpenSSH && sudo ufw enable
sudo swapoff -a                       # keep process memory off disk; also remove swap from /etc/fstab
echo '* hard core 0' | sudo tee /etc/security/limits.d/onyx-nocore.conf
echo 'kernel.core_pattern=|/bin/false' | sudo tee /etc/sysctl.d/60-onyx-nocore.conf && sudo sysctl --system
```

If a VM provider snapshots memory, treat snapshots as sensitive.

## 2. Option A: Docker Compose

```bash
sudo apt install -y docker.io docker-compose-v2
git clone https://github.com/Perera1325/onyx-anonymous-messaging.git && cd onyx-anonymous-messaging
cp docker-compose.prod.example.yml docker-compose.prod.yml   # review every line
docker compose -f docker-compose.prod.yml up -d --build
curl -fsS http://127.0.0.1:3000/healthz
```

The service listens on `127.0.0.1:3000` only. Put Tor (section 4) or an HTTPS reverse proxy in front.

## 3. Option B: systemd (no Docker)

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -   # or install Node >= 22.12 your preferred way
sudo apt install -y nodejs
sudo useradd --system --home /opt/onyx --shell /usr/sbin/nologin onyx
sudo git clone https://github.com/Perera1325/onyx-anonymous-messaging.git /opt/onyx
cd /opt/onyx && sudo npm ci && sudo npm run build && sudo npm prune --omit=dev
sudo install -m 0644 deployment/systemd/onyx.service /etc/systemd/system/onyx.service
sudo systemctl daemon-reload && sudo systemctl enable --now onyx
```

Inspect `deployment/systemd/onyx.service` before enabling it. Configuration is through environment
variables (see `.env.example`); never put secrets in the repository.

## 4. Tor onion service

See [tor-setup.md](tor-setup.md). Summary: install `tor`, run `deployment/tor/setup-onion-service.sh`
(dry run by default), review, re-run with `--apply`, read the generated hostname from the server, and
verify with two Tor Browser clients.

## 5. HTTPS reverse proxy (optional, clearnet)

Terminate TLS with a proxy you control (Caddy or nginx), forward to `127.0.0.1:3000`, **enable WebSocket
upgrade**, set `HTTPS_ENABLED=true`, `ALLOWED_ORIGINS=https://your.domain` and **disable access logs** (or
log without client addresses). A clearnet proxy sees client IP addresses; state this in your privacy
notice. VPN use is optional and never required by ONYX.

## 5a. Per-address limits (optional, clearnet only)

The default build keeps no network identifiers, because behind Tor every client appears as loopback. For a
clearnet deployment behind a proxy you control, `IP_LIMITS_ENABLED=true` adds per-address limits on
handshakes, concurrent sockets, session starts, room creation and joins. These protect the shared global
budgets, which a single address could otherwise drain.

- Set `CLIENT_IP_HEADER` to the header your proxy writes (`x-forwarded-for`, or `cf-connecting-ip` behind
  Cloudflare) and `TRUSTED_PROXY_HOPS` to the number of proxies. The server counts that many entries from the
  **right**, so a prefix added by the client is ignored. The app port must not be reachable except through
  that proxy, or the header can be forged.
- If the header is missing or malformed, the client falls into one shared "unknown" bucket (fail closed).
- Addresses are reduced to a keyed hash with a per-process random key, held in RAM, never logged and erased on
  shutdown. IPv6 is grouped by /64. Tracking is capped (`IP_MAX_TRACKED`).
- Do **not** enable it on the onion service: all Tor clients would share one bucket. With a Unix socket the
  server refuses to start unless `CLIENT_IP_HEADER` is set.
- Limits are shared by everyone behind one address (a school or office network). The defaults are untuned
  guesses and have not been load tested.

## 6. Operating

Updates: `git pull`, rebuild, restart (this ends all active conversations by design). Monitor
`/healthz`. Review [incident-response.md](incident-response.md). Single instance only.
