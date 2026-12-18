// Local capacity probe for a throwaway ONYX instance. Evidence for tuning limits, NOT a guarantee.
// Usage: node scripts/loadtest.mjs [clients=100] [seconds=20]   (needs `npm run build:server` first)
// Everything runs in this process on loopback with synthetic data; nothing is sent anywhere.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { io } from 'socket.io-client';
import { loadConfig } from '../dist/server/config.js';
import { createOnyxServer } from '../dist/server/server.js';

const CLIENTS = Number(process.argv[2] ?? 100);
const SECONDS = Number(process.argv[3] ?? 20);
const b64 = (n) => randomBytes(n).toString('base64url');
const pub = (type) =>
  generateKeyPairSync(type)
    .publicKey.export({ format: 'der', type: 'spki' })
    .subarray(12)
    .toString('base64url');

const cfg = loadConfig({
  HOST: '127.0.0.1',
  PORT: '0',
  LOG_LEVEL: 'silent',
  // Staging caps, with session-start limits raised so the run measures capacity, not the start limiter.
  MAX_ROOMS: '50',
  MAX_SESSIONS: '100',
  MAX_CONNECTIONS: '100',
  SESSION_START_BURST: '1000',
  SESSION_START_PER_SEC: '1000',
  IP_LIMITS_ENABLED: 'true',
  CLIENT_IP_HEADER: 'x-forwarded-for',
});
const server = createOnyxServer(cfg);
await server.listen();
const url = `http://127.0.0.1:${server.port()}`;
const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();
const rss0 = process.memoryUsage().rss;

const refusals = {};
const note = (code) => (refusals[code] = (refusals[code] ?? 0) + 1);
const lat = [];
let delivered = 0;

const emit = (s, ev, payload) =>
  new Promise((res) => {
    const t = performance.now();
    s.emit(ev, payload, (ack) => {
      lat.push(performance.now() - t);
      if (!ack?.ok) note(ack?.code ?? 'NO_ACK');
      res(ack);
    });
  });

const clients = [];
for (let i = 0; i < CLIENTS; i++) {
  const s = io(url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    extraHeaders: { 'x-forwarded-for': `198.51.100.${(i % 250) + 1}, 203.0.113.${(i % 250) + 1}` },
  });
  s.on('msg:new', () => delivered++);
  s.on('connect_error', () => note('CONNECT_REFUSED'));
  clients.push(s);
}
await new Promise((r) => setTimeout(r, 1500));
const connected = clients.filter((s) => s.connected);
for (const s of connected) await emit(s, 'session:start', undefined);

// Groups of 10 (public room capacity): the first creates, the rest join.
const groups = [];
for (let i = 0; i < connected.length; i += 10) groups.push(connected.slice(i, i + 10));
let roomsFormed = 0;
const members = [];
for (const g of groups) {
  const lead = await emit(g[0], 'room:createPublic', {
    title: `load ${roomsFormed}`,
    listed: true,
    memberId: b64(8),
    boxPk: pub('x25519'),
    signPk: pub('ed25519'),
  });
  if (!lead?.ok) continue;
  roomsFormed++;
  members.push({ s: g[0], roomId: lead.roomId });
  for (const s of g.slice(1)) {
    const j = await emit(s, 'room:joinPublic', {
      roomId: lead.roomId,
      memberId: b64(8),
      boxPk: pub('x25519'),
      signPk: pub('ed25519'),
    });
    if (j?.ok) members.push({ s, roomId: lead.roomId });
  }
}

// Every member tries to send ~5 messages/second for SECONDS (the server allows 2/s sustained).
let sent = 0;
const end = Date.now() + SECONDS * 1000;
await Promise.all(
  members.map(async ({ s, roomId }) => {
    while (Date.now() < end) {
      const ack = await emit(s, 'msg:send', { roomId, envelope: b64(300) });
      if (ack?.ok) sent++;
      await new Promise((r) => setTimeout(r, 200));
    }
  }),
);
await new Promise((r) => setTimeout(r, 500));

const sorted = [...lat].sort((a, b) => a - b);
const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]?.toFixed(1);
const rssMb = (process.memoryUsage().rss - rss0) / 1048576;
console.log(
  JSON.stringify(
    {
      clientsTried: CLIENTS,
      connected: connected.length,
      roomsFormed,
      membersInRooms: members.length,
      messagesAccepted: sent,
      messagesDelivered: delivered,
      refusals,
      ackLatencyMs: { p50: q(0.5), p95: q(0.95), p99: q(0.99) },
      eventLoopLagMs: {
        mean: (lag.mean / 1e6).toFixed(1),
        p99: (lag.percentile(99) / 1e6).toFixed(1),
        max: (lag.max / 1e6).toFixed(1),
      },
      rssGrowthMb: Number(rssMb.toFixed(1)),
      note: 'one process, loopback, synthetic payloads: relative evidence only',
    },
    null,
    2,
  ),
);
for (const s of clients) s.close();
await server.close();
process.exit(0);
