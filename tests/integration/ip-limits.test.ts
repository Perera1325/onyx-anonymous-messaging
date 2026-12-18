import { io as connect } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import { newClient, startTestServer, until } from '../helpers/harness.js';
import type { TestServer } from '../helpers/harness.js';

type Ack = { ok: boolean; code?: string };
const XFF = (ip: string): Record<string, string> => ({ 'x-forwarded-for': ip });
const ENABLED = { IP_LIMITS_ENABLED: 'true', CLIENT_IP_HEADER: 'x-forwarded-for' };

let ts: TestServer | undefined;
const sockets: { close(): void }[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  await ts?.close();
  ts = undefined;
});

/** Raw connection (no client library) so the test controls exactly what the server sees. */
async function rawConnect(url: string, headers: Record<string, string>) {
  const socket = connect(url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    extraHeaders: headers,
  });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}
const start = (s: Awaited<ReturnType<typeof rawConnect>>): Promise<Ack> =>
  new Promise((resolve) => s.emit('session:start', resolve));

describe('per-address limits (opt-in)', () => {
  it('limits one address without touching another, and spares the global budget', async () => {
    ts = await startTestServer({
      ...ENABLED,
      IP_SESSION_START_BURST: '2',
      IP_SESSION_START_PER_MIN: '1',
      SESSION_START_BURST: '4',
      SESSION_START_PER_SEC: '0.001',
    });
    const results: Ack[] = [];
    for (let i = 0; i < 5; i++) {
      results.push(await start(await rawConnect(ts.url, XFF('198.51.100.1'))));
    }
    expect(results.map((r) => r.ok)).toEqual([true, true, false, false, false]);
    expect(results[2]?.code).toBe('RATE_LIMITED');
    // The abuser used 2 of the 4 global tokens; two other users still get in, the third is globally limited.
    expect((await start(await rawConnect(ts.url, XFF('198.51.100.2')))).ok).toBe(true);
    expect((await start(await rawConnect(ts.url, XFF('198.51.100.3')))).ok).toBe(true);
    expect((await start(await rawConnect(ts.url, XFF('198.51.100.4')))).code).toBe('RATE_LIMITED');
  });

  it('ignores prefixes a client adds to the proxy header', async () => {
    ts = await startTestServer({
      ...ENABLED,
      IP_SESSION_START_BURST: '1',
      IP_SESSION_START_PER_MIN: '1',
    });
    expect((await start(await rawConnect(ts.url, XFF('1.1.1.1, 198.51.100.9')))).ok).toBe(true);
    // Same real address behind a different forged prefix: still the same bucket.
    expect((await start(await rawConnect(ts.url, XFF('2.2.2.2, 198.51.100.9')))).code).toBe(
      'RATE_LIMITED',
    );
  });

  it('fails closed: clients with no usable address share one bucket', async () => {
    ts = await startTestServer({
      ...ENABLED,
      IP_SESSION_START_BURST: '2',
      IP_SESSION_START_PER_MIN: '1',
    });
    const a = await start(await rawConnect(ts.url, {}));
    const b = await start(await rawConnect(ts.url, XFF('garbage')));
    const c = await start(await rawConnect(ts.url, {}));
    expect([a.ok, b.ok, c.ok]).toEqual([true, true, false]);
  });

  it('caps concurrent connections per address and frees the slot on disconnect', async () => {
    ts = await startTestServer({ ...ENABLED, IP_MAX_CONNECTIONS: '2', IP_CONNECT_BURST: '50' });
    const one = await rawConnect(ts.url, XFF('198.51.100.1'));
    await rawConnect(ts.url, XFF('198.51.100.1'));
    await expect(rawConnect(ts.url, XFF('198.51.100.1'))).rejects.toBeDefined();
    await rawConnect(ts.url, XFF('198.51.100.2')); // another address is unaffected
    one.close();
    await until(() => ts!.server.io.engine.clientsCount < 3, 3000, 'slot released');
    await rawConnect(ts.url, XFF('198.51.100.1'));
  });

  it('limits room creation per address across different sessions', async () => {
    ts = await startTestServer({
      ...ENABLED,
      IP_ROOM_CREATE_BURST: '2',
      IP_ROOM_CREATE_PER_MIN: '1',
    });
    const mk = async () => (await newClient(ts!.url, { headers: XFF('198.51.100.1') })).client;
    const a = await mk();
    const b = await mk();
    const c = await mk();
    await a.createPrivateRoom();
    await b.createPrivateRoom();
    // Each session still has its own budget, but the address is spent.
    await expect(c.createPrivateRoom()).rejects.toBeDefined();
    const other = (await newClient(ts.url, { headers: XFF('198.51.100.2') })).client;
    await expect(other.createPrivateRoom()).resolves.toBeDefined();
  });

  it('refills over time (deterministic fake clock)', async () => {
    ts = await startTestServer({
      ...ENABLED,
      IP_SESSION_START_BURST: '1',
      IP_SESSION_START_PER_MIN: '60',
    });
    expect((await start(await rawConnect(ts.url, XFF('198.51.100.1')))).ok).toBe(true);
    expect((await start(await rawConnect(ts.url, XFF('198.51.100.1')))).ok).toBe(false);
    ts.clock.advance(1500);
    expect((await start(await rawConnect(ts.url, XFF('198.51.100.1')))).ok).toBe(true);
  });

  it('stays off by default: no per-address cap or limit', async () => {
    ts = await startTestServer();
    for (let i = 0; i < 22; i++) await rawConnect(ts.url, XFF('198.51.100.1'));
    expect(ts.server.services.ip.enabled).toBe(false);
  });

  it('erases per-address state when the server closes', async () => {
    ts = await startTestServer({ ...ENABLED, IP_MAX_CONNECTIONS: '1', IP_CONNECT_BURST: '50' });
    await rawConnect(ts.url, XFF('198.51.100.1'));
    const ip = ts.server.services.ip;
    const key = ip.keyOf({ 'x-forwarded-for': '198.51.100.1' }, undefined);
    expect(ip.opened(key)).toBe(false);
    await ts.close();
    ts = undefined;
    expect(ip.opened(key)).toBe(true);
  });
});
