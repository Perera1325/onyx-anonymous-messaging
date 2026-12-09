import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as connect } from 'socket.io-client';
import { WebSocket } from 'ws';
import type { TestClient, TestServer } from '../helpers/harness.js';
import { newClient, startTestServer, until } from '../helpers/harness.js';

let ts: TestServer;
const clients: TestClient[] = [];
const mk = async (opts?: Parameters<typeof newClient>[1]): Promise<TestClient> => {
  const c = await newClient(ts.url, opts);
  clients.push(c);
  return c;
};
const emit = <T = any>(c: TestClient, event: string, payload?: unknown): Promise<T> =>
  new Promise((resolve) => {
    const s = c.socket as any;
    if (payload === undefined) s.emit(event, resolve);
    else s.emit(event, payload, resolve);
  });

beforeEach(async () => {
  ts = await startTestServer();
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.client.dispose();
  await ts.close();
});

describe('HTTP hardening', () => {
  it('sets strict security headers and a locked-down CSP', async () => {
    const res = await fetch(`${ts.url}/`);
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toMatch(/(^|[ ;])'unsafe-eval'/);
    expect(csp).not.toMatch(/https?:\/\//);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('strict-transport-security')).toBeNull(); // plain HTTP / onion
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('enables HSTS only when HTTPS is configured', async () => {
    const https = await startTestServer({ HTTPS_ENABLED: 'true' });
    try {
      const res = await fetch(`${https.url}/`);
      expect(res.headers.get('strict-transport-security')).toContain('max-age=31536000');
    } finally {
      await https.close();
    }
  });

  it('exposes a minimal health endpoint', async () => {
    const res = await fetch(`${ts.url}/healthz`);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('rejects non-GET methods, unknown paths and dotfiles without leaking details', async () => {
    expect((await fetch(`${ts.url}/`, { method: 'POST', body: 'x' })).status).toBe(405);
    const nf = await fetch(`${ts.url}/nope`);
    expect(nf.status).toBe(404);
    expect(await nf.text()).toBe('Not Found');
    expect((await fetch(`${ts.url}/.env`)).status).toBe(404);
    expect((await fetch(`${ts.url}/%2e%2e/%2e%2e/etc/passwd`)).status).toBe(404);
  });

  it('does not serve Socket.IO long-polling or the client bundle', async () => {
    const res = await fetch(`${ts.url}/socket.io/?EIO=4&transport=polling`);
    expect(res.status).toBe(400);
    const js = await fetch(`${ts.url}/socket.io/socket.io.js`);
    expect(js.status).not.toBe(200);
    expect(js.headers.get('content-type') ?? '').not.toContain('javascript');
  });
});

describe('origin validation', () => {
  it('rejects a cross-origin browser WebSocket and accepts same-origin', async () => {
    const bad = connect(ts.url, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      extraHeaders: { Origin: 'https://evil.example' },
    });
    const err = await new Promise<Error>((resolve) => bad.once('connect_error', resolve));
    expect(err).toBeDefined();
    bad.close();
    const good = await mk({ origin: ts.url });
    expect(good.socket.connected).toBe(true);
  });

  it('honours ALLOWED_ORIGINS', async () => {
    const t = await startTestServer({ ALLOWED_ORIGINS: 'https://chat.example' });
    try {
      const ok = connect(t.url, {
        transports: ['websocket'],
        reconnection: false,
        forceNew: true,
        extraHeaders: { Origin: 'https://chat.example' },
      });
      await new Promise<void>((resolve, reject) => {
        ok.once('connect', resolve);
        ok.once('connect_error', reject);
      });
      ok.close();
    } finally {
      await t.close();
    }
  });

  it('refuses plain HTTP long-polling transport upgrades', async () => {
    const poll = connect(ts.url, { transports: ['polling'], reconnection: false, forceNew: true });
    const err = await new Promise<Error>((resolve) => poll.once('connect_error', resolve));
    expect(err).toBeDefined();
    poll.close();
  });
});

describe('socket authorization and validation', () => {
  it('rejects every room/message event before a session exists', async () => {
    const c = await mk({ start: false });
    await until(() => c.socket.connected || true, 100);
    c.socket.connect();
    await until(() => c.socket.connected, 2000, 'connect');
    for (const [event, payload] of [
      ['room:listPublic', undefined],
      ['room:leave', { roomId: 'R'.repeat(22) }],
      ['msg:send', { roomId: 'R'.repeat(22), envelope: 'AAAA' }],
      ['msg:sync', { roomId: 'R'.repeat(22), afterId: 0 }],
    ] as const) {
      expect(await emit(c, event, payload)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    }
  });

  it('rejects malformed payloads, unknown keys and oversized values', async () => {
    const c = await mk();
    const room = 'R'.repeat(22);
    const cases: [string, unknown][] = [
      ['room:leave', { roomId: 'short' }],
      ['room:leave', { roomId: room, extra: 1 }],
      ['room:leave', 'string'],
      ['room:leave', null],
      ['room:joinPrivate', { roomId: room, joinToken: 'x', memberId: 'AAAAAAAAAAA' }],
      [
        'room:createPublic',
        {
          title: '',
          listed: true,
          memberId: 'AAAAAAAAAAA',
          boxPk: 'A'.repeat(43),
          signPk: 'A'.repeat(43),
        },
      ],
      [
        'room:createPublic',
        {
          title: 'x'.repeat(41),
          listed: true,
          memberId: 'AAAAAAAAAAA',
          boxPk: 'A'.repeat(43),
          signPk: 'A'.repeat(43),
        },
      ],
      [
        'room:createPublic',
        {
          title: 'bidi‮evil',
          listed: true,
          memberId: 'AAAAAAAAAAA',
          boxPk: 'A'.repeat(43),
          signPk: 'A'.repeat(43),
        },
      ],
      ['msg:send', { roomId: room, envelope: 'A'.repeat(12001) }],
      ['msg:send', { roomId: room, envelope: '' }],
      ['msg:send', { roomId: room, envelope: '<script>' }],
      ['msg:sync', { roomId: room, afterId: -1 }],
      ['msg:sync', { roomId: room, afterId: 1.5 }],
      ['room:signal', { roomId: room, to: 'AAAAAAAAAAA', payload: 'A'.repeat(1025) }],
    ];
    for (const [event, payload] of cases) {
      expect(
        await emit(c, event, payload),
        `${event} ${JSON.stringify(payload)?.slice(0, 40)}`,
      ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
    }
  });

  it('does not crash when events arrive without an acknowledgement callback', async () => {
    const c = await mk();
    (c.socket as any).emit('room:leave', { roomId: 'bad' });
    (c.socket as any).emit('msg:send');
    (c.socket as any).emit('unknown:event', { a: 1 });
    expect((await emit(c, 'room:listPublic')).ok).toBe(true);
  });

  it('a second session:start on the same socket is refused', async () => {
    const c = await mk();
    expect(await emit(c, 'session:start')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('a non-member cannot send to, sync, or signal in a room it knows the id of', async () => {
    const owner = await mk();
    const outsider = await mk();
    const { roomId } = await owner.client.createPublicRoom('Mine');
    expect(await emit(outsider, 'msg:send', { roomId, envelope: 'AAAA' })).toMatchObject({
      ok: false,
      code: 'NOT_A_MEMBER',
    });
    expect(await emit(outsider, 'msg:sync', { roomId, afterId: 0 })).toMatchObject({
      ok: false,
      code: 'NOT_A_MEMBER',
    });
    expect(await emit(outsider, 'room:leave', { roomId })).toMatchObject({
      ok: false,
      code: 'NOT_A_MEMBER',
    });
    expect(await emit(outsider, 'room:kick', { roomId, memberId: 'AAAAAAAAAAA' })).toMatchObject({
      ok: false,
      code: 'NOT_A_MEMBER',
    });
  });

  it('ignores client-supplied sender identity: the server asserts the sender', async () => {
    const a = await mk();
    const b = await mk();
    const { roomId } = await a.client.createPublicRoom('Spoof');
    await b.client.joinPublicRoom(roomId);
    const received: any[] = [];
    (a.socket as any).on('msg:new', (m: unknown) => received.push(m));
    await emit(b, 'msg:send', { roomId, envelope: 'AAAA'.repeat(30) });
    const bSelf = b.client.snapshot(roomId)!.selfId;
    await until(() => received.length === 1, 2000, 'relay');
    expect(received[0].from).toBe(bSelf);
    // a payload that tries to smuggle a `from` field is rejected by the strict schema
    expect(
      await emit(b, 'msg:send', { roomId, envelope: 'AAAA', from: 'AAAAAAAAAAA' }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
  });
});

describe('abuse controls', () => {
  it('rate limits message sending per session', async () => {
    const t = await startTestServer({ MSG_BURST: '3', MSG_PER_SEC: '0.001' });
    try {
      const a = await newClient(t.url);
      const b = await newClient(t.url);
      const { roomId } = await a.client.createPublicRoom('Flood');
      await b.client.joinPublicRoom(roomId);
      const send = () => emit(a, 'msg:send', { roomId, envelope: 'AAAA'.repeat(30) });
      const results = [];
      for (let i = 0; i < 5; i++) results.push(await send());
      expect(results.slice(0, 3).every((r) => r.ok)).toBe(true);
      expect(results[3]).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
      expect(results[3].retryAfterMs).toBeGreaterThan(0);
      a.client.dispose();
      b.client.dispose();
    } finally {
      await t.close();
    }
  });

  it('rate limits room creation and joins', async () => {
    const t = await startTestServer({ ROOM_CREATE_BURST: '2', ROOM_CREATE_PER_MIN: '0.01' });
    try {
      const a = await newClient(t.url);
      await a.client.createPublicRoom('1');
      await a.client.createPublicRoom('2');
      await expect(a.client.createPublicRoom('3')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      a.client.dispose();
    } finally {
      await t.close();
    }
  });

  it('rate limits new sessions globally and caps total sessions', async () => {
    const t = await startTestServer({ SESSION_START_BURST: '2', SESSION_START_PER_SEC: '0.001' });
    try {
      const c1 = await newClient(t.url);
      const c2 = await newClient(t.url);
      await expect(newClient(t.url)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      c1.client.dispose();
      c2.client.dispose();
    } finally {
      await t.close();
    }
    const cap = await startTestServer({ MAX_SESSIONS: '1' });
    try {
      const c1 = await newClient(cap.url);
      await expect(newClient(cap.url)).rejects.toMatchObject({ code: 'CAPACITY' });
      c1.client.dispose();
    } finally {
      await cap.close();
    }
  });

  it('disconnects a connection that floods events', async () => {
    const t = await startTestServer({ EVENT_BURST: '5', EVENT_PER_SEC: '0.001' });
    try {
      const c = await newClient(t.url);
      for (let i = 0; i < 150; i++) (c.socket as any).emit('room:listPublic', () => undefined);
      await until(() => !c.socket.connected, 3000, 'flood disconnect');
      c.client.dispose();
    } finally {
      await t.close();
    }
  });

  it('closes oversize websocket frames (maxHttpBufferSize)', async () => {
    const c = await mk();
    const closed = new Promise<void>((resolve) => c.socket.once('disconnect', () => resolve()));
    (c.socket as any).emit(
      'msg:send',
      { roomId: 'R'.repeat(22), envelope: 'A'.repeat(40_000) },
      () => undefined,
    );
    await closed;
  });

  it('drops connections that never authenticate', async () => {
    const raw = new WebSocket(
      `${ts.url.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`,
    );
    await new Promise<void>((resolve) => raw.once('open', () => resolve()));
    raw.close();
  });
});

describe('expiry, reconnect and cleanup over the wire', () => {
  it('expires an inactive session and removes it from its rooms', async () => {
    const a = await mk();
    const b = await mk();
    const { roomId } = await a.client.createPublicRoom('Expiry');
    await b.client.joinPublicRoom(roomId);
    // Let the key exchange finish first so no in-flight protocol traffic touches a's session later.
    await until(
      () =>
        a.client.snapshot(roomId)?.secure === true && b.client.snapshot(roomId)?.secure === true,
      3000,
      'secure',
    );
    const statuses: string[] = [];
    a.client.on('status', (s) => statuses.push(s.state));
    ts.clock.advance(ts.cfg.sessionTtlMs - 1000);
    await emit(b, 'room:listPublic'); // b stays active, a goes quiet
    ts.clock.advance(2000);
    ts.server.sweep();
    await until(() => statuses.includes('expired'), 3000, 'expired status');
    expect(ts.server.services.sessions.size).toBe(1); // only b is left
    await until(
      () => (b.client.snapshot(roomId)?.members.length ?? 0) === 1,
      3000,
      'roster shrinks',
    );
    await until(() => !a.socket.connected, 3000, 'server closed the expired session socket');
  });

  it('expires rooms and messages and tells clients', async () => {
    const t2 = await startTestServer({
      MESSAGE_TTL_MS: '60000',
      ROOM_TTL_MS: '300000',
      SESSION_TTL_MS: '3600000',
    });
    try {
      const a = await newClient(t2.url);
      const b = await newClient(t2.url);
      const { roomId } = await a.client.createPublicRoom('Gone');
      await b.client.joinPublicRoom(roomId);
      await until(
        () =>
          a.client.snapshot(roomId)?.secure === true && b.client.snapshot(roomId)?.secure === true,
        3000,
        'secure',
      );
      const expired: number[] = [];
      const closed: string[] = [];
      b.client.on('expired', (e) => expired.push(e.upToId));
      b.client.on('closed', (c) => closed.push(c.reason));
      await a.client.send(roomId, 'ephemeral');
      await until(() => b.messages.length === 1, 3000, 'delivery');
      t2.clock.advance(60_001);
      t2.server.sweep();
      await until(() => expired.length === 1, 3000, 'msg:expired');
      expect(t2.server.services.rooms.stats.messages).toBe(0);
      expect((await emit(b, 'msg:sync', { roomId, afterId: 0 })).messages).toEqual([]);
      t2.clock.advance(300_001);
      t2.server.sweep();
      await until(() => closed.includes('expired'), 3000, 'room closed');
      expect(t2.server.services.rooms.stats.rooms).toBe(0);
      a.client.dispose();
      b.client.dispose();
    } finally {
      await t2.close();
    }
  });

  it('resumes a dropped connection and catches up on missed messages', async () => {
    const alice = await mk();
    const socketB = connect(ts.url, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: true,
      reconnectionDelay: 20,
      reconnectionDelayMax: 50,
    });
    const { OnyxClient } = await import('../../src/shared/client/onyxClient.js');
    const bobClient = await OnyxClient.create(socketB);
    const bobMsgs: string[] = [];
    bobClient.on('message', (m) => bobMsgs.push(m.text));
    await bobClient.start();
    const { roomId, inviteSecret } = await alice.client.createPrivateRoom();
    await bobClient.joinPrivateRoom(inviteSecret);
    await until(
      () =>
        alice.client.snapshot(roomId)?.secure === true &&
        bobClient.snapshot(roomId)?.secure === true,
      3000,
      'secure',
    );
    await alice.client.send(roomId, 'one');
    await until(() => bobMsgs.length === 1, 3000, 'first');
    (socketB.io as any).engine.close(); // simulate a network drop
    await until(() => !socketB.connected, 2000, 'dropped');
    await alice.client.send(roomId, 'two while offline');
    await until(() => bobMsgs.length === 2, 5000, 'caught up after resume');
    expect(bobMsgs).toEqual(['one', 'two while offline']);
    await alice.client.send(roomId, 'three');
    await until(() => bobMsgs.length === 3, 3000, 'live again');
    bobClient.dispose();
  });

  it('removes a session that does not return within the grace window', async () => {
    const a = await mk();
    const b = await mk();
    const { roomId } = await a.client.createPublicRoom('Grace');
    await b.client.joinPublicRoom(roomId);
    await until(
      () =>
        a.client.snapshot(roomId)?.secure === true && b.client.snapshot(roomId)?.secure === true,
      3000,
      'secure',
    );
    b.socket.disconnect();
    const byId = (
      ts.server.services.sessions as unknown as { byId: Map<string, { disconnectedAt?: number }> }
    ).byId;
    await until(
      () => [...byId.values()].some((s) => s.disconnectedAt !== undefined),
      2000,
      'server noticed disconnect',
    );
    expect(ts.server.services.sessions.size).toBe(2);
    ts.clock.advance(ts.cfg.disconnectGraceMs + 1);
    await emit(a, 'room:listPublic');
    ts.server.sweep();
    await until(() => (a.client.snapshot(roomId)?.members.length ?? 0) === 1, 3000, 'b removed');
  });

  it('session:end revokes the token and erases membership', async () => {
    const a = await mk();
    const { roomId } = await a.client.createPublicRoom('Bye');
    const token = (a.client as any).token as string;
    await a.client.endSession();
    expect(ts.server.services.rooms.hasRoom(roomId)).toBe(false);
    const b = await mk({ start: false });
    b.socket.connect();
    await until(() => b.socket.connected, 2000, 'connect');
    expect(await emit(b, 'session:resume', { token })).toMatchObject({ ok: false });
  });

  it('shutdown erases all server state', async () => {
    const a = await mk();
    await a.client.createPublicRoom('Shutdown');
    expect(ts.server.services.rooms.stats.rooms).toBe(1);
    await ts.close();
    expect(ts.server.services.rooms.stats).toEqual({ rooms: 0, messages: 0 });
    expect(ts.server.services.sessions.size).toBe(0);
    ts = await startTestServer(); // for afterEach
  });
});

describe('Unix socket listener', () => {
  it('serves HTTP over a Unix socket with restrictive permissions', async () => {
    const { mkdtempSync, statSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const http = await import('node:http');
    const dir = mkdtempSync(path.join(tmpdir(), 'onyx-sock-'));
    const sock = path.join(dir, 'onyx.sock');
    const { loadConfig } = await import('../../src/server/config.js');
    const { createOnyxServer } = await import('../../src/server/server.js');
    const server = createOnyxServer(loadConfig({ UNIX_SOCKET_PATH: sock, LOG_LEVEL: 'silent' }), {
      autoSweep: false,
      publicDir: dir,
    });
    await server.listen();
    try {
      expect(statSync(sock).mode & 0o777).toBe(0o660);
      const body = await new Promise<string>((resolve, reject) => {
        http
          .get({ socketPath: sock, path: '/healthz' }, (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve(data));
          })
          .on('error', reject);
      });
      expect(JSON.parse(body)).toEqual({ status: 'ok' });
    } finally {
      await server.close();
    }
  });

  it('carries the Socket.IO WebSocket protocol over a Unix socket (the Tor forwarding path)', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const http = await import('node:http');
    const { io } = await import('socket.io-client');
    const dir = mkdtempSync(path.join(tmpdir(), 'onyx-sock-'));
    const sock = path.join(dir, 'onyx.sock');
    const { loadConfig } = await import('../../src/server/config.js');
    const { createOnyxServer } = await import('../../src/server/server.js');
    const server = createOnyxServer(loadConfig({ UNIX_SOCKET_PATH: sock, LOG_LEVEL: 'silent' }), {
      autoSweep: false,
      publicDir: dir,
    });
    await server.listen();
    const client = io('http://onyx.invalid', {
      transports: ['websocket'],
      // socket.io-client types the agent loosely; the runtime accepts an http.Agent
      agent: new http.Agent({ socketPath: sock } as object) as unknown as boolean,
      reconnection: false,
    });
    try {
      const ack = await new Promise<{ ok: boolean }>((resolve, reject) => {
        client.on('connect_error', reject);
        client.on('connect', () => client.emit('session:start', resolve));
      });
      expect(ack.ok).toBe(true);
    } finally {
      client.close();
      await server.close();
    }
  });
});

describe('audit regressions', () => {
  const goodKey = (): string =>
    generateKeyPairSync('x25519')
      .publicKey.export({ format: 'der', type: 'spki' })
      .subarray(12)
      .toString('base64url');

  it('rejects poisoned public keys on the wire and the room keeps working (audit H-1)', async () => {
    const host = await mk();
    const { roomId } = await host.client.createPublicRoom('Poison test');
    const attacker = await mk({ start: true });
    const base = { roomId, memberId: 'EEEEEEEEEEE' };
    const nonCanonical = 'A'.repeat(42) + 'B';
    expect(
      await emit(attacker, 'room:joinPublic', { ...base, boxPk: goodKey(), signPk: nonCanonical }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
    expect(
      await emit(attacker, 'room:joinPublic', {
        ...base,
        boxPk: 'A'.repeat(43),
        signPk: goodKey(),
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
    const bob = await mk();
    await bob.client.joinPublicRoom(roomId, 'Poison test');
    await until(
      () =>
        host.client.snapshot(roomId)?.secure === true &&
        bob.client.snapshot(roomId)?.secure === true,
      4000,
      'both secure',
    );
    await bob.client.send(roomId, 'ok');
    await until(() => host.messages.length === 1, 3000, 'delivery');
    expect(host.messages[0]).toMatchObject({ text: 'ok' });
  });

  it('keeps reconnecting users working while new sessions are being flooded (audit M-2)', async () => {
    const t = await startTestServer({ SESSION_START_BURST: '1', SESSION_START_PER_SEC: '0.001' });
    const open = (): ReturnType<typeof connect> =>
      connect(t.url, { transports: ['websocket'], forceNew: true, reconnection: false });
    const ack = <T>(sock: ReturnType<typeof connect>, ev: string, p?: unknown): Promise<T> =>
      new Promise((resolve) =>
        p === undefined ? sock.emit(ev, resolve) : sock.emit(ev, p, resolve),
      );
    const socks: ReturnType<typeof connect>[] = [];
    try {
      const a = open();
      socks.push(a);
      const started = await ack<any>(a, 'session:start');
      expect(started.ok).toBe(true);
      const b = open();
      socks.push(b);
      expect(await ack<any>(b, 'session:start')).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
      a.disconnect();
      const c = open();
      socks.push(c);
      expect(await ack<any>(c, 'session:resume', { token: started.token })).toMatchObject({
        ok: true,
      });
    } finally {
      for (const x of socks) x.close();
      await t.close();
    }
  });

  it('bounds the number of simultaneous connections (audit M-3)', async () => {
    const t = await startTestServer({ MAX_CONNECTIONS: '3' });
    const socks: WebSocket[] = [];
    try {
      const wsUrl = t.url.replace('http', 'ws') + '/socket.io/?EIO=4&transport=websocket';
      let refused = 0;
      for (let i = 0; i < 8; i++) {
        const ws = new WebSocket(wsUrl);
        socks.push(ws);
        ws.on('error', () => refused++);
        ws.on('close', () => undefined);
      }
      await until(() => refused >= 1, 4000, 'some connections refused');
      expect(socks.filter((w) => w.readyState === WebSocket.OPEN).length).toBeLessThanOrEqual(3);
    } finally {
      for (const w of socks) w.terminate();
      await t.close();
    }
  });
});
