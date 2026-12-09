import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as connect } from 'socket.io-client';
import type { ClientSocket } from '../../src/shared/client/onyxClient.js';
import { OnyxClient } from '../../src/shared/client/onyxClient.js';
import type { OnyxClientOptions } from '../../src/shared/client/onyxClient.js';
import type { DelayProxy } from '../helpers/delayProxy.js';
import { startDelayProxy } from '../helpers/delayProxy.js';
import type { TestClient, TestServer } from '../helpers/harness.js';
import { newClient, startTestServer, until } from '../helpers/harness.js';

// Regression tests for the Tor-style failure of public rooms: slow acknowledgements, late key updates
// and dropped connections. Delay is injected at TCP level, so ordering behaves like a real connection.

let ts: TestServer;
const proxies: DelayProxy[] = [];
const toClose: OnyxClient[] = [];
const plain: TestClient[] = [];

beforeEach(async () => {
  ts = await startTestServer();
});
afterEach(async () => {
  for (const c of toClose.splice(0)) c.dispose();
  for (const c of plain.splice(0)) c.client.dispose();
  for (const p of proxies.splice(0)) await p.close();
  await ts.close();
});

async function viaProxy(
  delay: { upMs?: number; downMs?: number },
  opts: { reconnect?: boolean; client?: OnyxClientOptions } = {},
): Promise<{ client: OnyxClient; socket: ClientSocket; proxy: DelayProxy; notices: string[] }> {
  const proxy = await startDelayProxy(Number(new URL(ts.url).port), delay);
  proxies.push(proxy);
  const socket: ClientSocket = connect(proxy.url, {
    transports: ['websocket'],
    forceNew: true,
    autoConnect: false,
    reconnection: opts.reconnect ?? false,
    reconnectionDelay: 20,
    reconnectionDelayMax: 60,
  });
  const client = await OnyxClient.create(socket, undefined, opts.client);
  const notices: string[] = [];
  client.on('notice', (n) => notices.push(n.text));
  toClose.push(client);
  await client.start();
  return { client, socket, proxy, notices };
}

const hasKey = (c: OnyxClient, roomId: string): boolean => c.snapshot(roomId)?.secure === true;

describe('public rooms under network delay', () => {
  it('create, join and exchange a message with 150 ms one-way delay on both ends', async () => {
    const a = await viaProxy({ upMs: 150, downMs: 150 });
    const b = await viaProxy({ upMs: 150, downMs: 150 });
    const { roomId } = await a.client.createPublicRoom('Delayed');
    const got: string[] = [];
    a.client.on('message', (m) => got.push(m.text));
    await b.client.joinPublicRoom(roomId, 'Delayed');
    await until(() => hasKey(a.client, roomId) && hasKey(b.client, roomId), 8000, 'both keyed');
    await b.client.send(roomId, 'hello through delay');
    await until(() => got.length === 1, 8000, 'delivery');
    expect(got[0]).toBe('hello through delay');
  }, 20_000);

  it('a slow join acknowledgement still succeeds when it arrives within the request timeout', async () => {
    const a = await viaProxy({});
    const b = await viaProxy({}, { client: { requestTimeoutMs: 5000 } });
    const { roomId } = await a.client.createPublicRoom('SlowAck');
    b.proxy.setDelay({ downMs: 700 });
    await b.client.joinPublicRoom(roomId); // ack arrives ~700 ms late, well inside the bound
    await until(() => hasKey(a.client, roomId) && hasKey(b.client, roomId), 8000, 'both keyed');
  }, 20_000);

  it('the request timeout is clamped: a tiny configured value cannot make slow-but-fine requests fail', async () => {
    const a = await viaProxy({});
    // 1 ms is far below the 2 s floor; with a 600 ms ack delay the join must still succeed.
    const b = await viaProxy({}, { client: { requestTimeoutMs: 1 } });
    const { roomId } = await a.client.createPublicRoom('Clamp');
    b.proxy.setDelay({ downMs: 600 });
    await expect(b.client.joinPublicRoom(roomId)).resolves.toBeUndefined();
  }, 20_000);

  it('an acknowledgement slower than the timeout fails with TIMEOUT, leaves no ghost member, and retry works', async () => {
    const a = await viaProxy({});
    const b = await viaProxy({}, { client: { requestTimeoutMs: 2000 } });
    const { roomId } = await a.client.createPublicRoom('Ghost');
    b.proxy.setDelay({ downMs: 3200 }); // after the session is up, so only the join ack is late
    await expect(b.client.joinPublicRoom(roomId)).rejects.toMatchObject({ code: 'TIMEOUT' });
    // The server admitted B before the ack was lost; the client must have asked to leave again.
    await until(
      () => (a.client.snapshot(roomId)?.members.length ?? 0) === 1,
      8000,
      'ghost removed',
    );
    b.proxy.setDelay({ downMs: 0 });
    await b.client.joinPublicRoom(roomId);
    await until(
      () => hasKey(a.client, roomId) && hasKey(b.client, roomId),
      8000,
      'keyed after retry',
    );
  }, 30_000);
});

describe('public rooms across a dropped connection', () => {
  it('a joiner whose connection drops while the key update is in flight recovers the group key', async () => {
    const a = await viaProxy({});
    const b = await viaProxy({}, { reconnect: true, client: { keyWaitMs: 1000 } });
    const { roomId } = await a.client.createPublicRoom('Drop');
    // Slow downstream so the leader's key update is still queued in the proxy when the link drops.
    b.proxy.setDelay({ downMs: 400 });
    await b.client.joinPublicRoom(roomId);
    b.proxy.dropAll(); // the server already forwarded the key update; it is lost with the connection
    b.proxy.setDelay({ downMs: 0 });
    await until(() => hasKey(a.client, roomId), 8000, 'leader keyed');
    await until(() => hasKey(b.client, roomId), 15_000, 'joiner keyed after reconnect');
    expect(b.notices.some((n) => n.includes('Rejoining'))).toBe(true);
    // Both directions work afterwards, and the room has exactly two members (no ghost of the old identity).
    const gotA: string[] = [];
    const gotB: string[] = [];
    a.client.on('message', (m) => gotA.push(m.text));
    b.client.on('message', (m) => gotB.push(m.text));
    await until(() => a.client.snapshot(roomId)?.members.length === 2, 5000, 'two members');
    await b.client.send(roomId, 'from joiner');
    await a.client.send(roomId, 'from leader');
    await until(() => gotA.length === 1 && gotB.length === 1, 8000, 'both directions');
    expect([gotA[0], gotB[0]]).toEqual(['from joiner', 'from leader']);
  }, 40_000);

  it('does not rejoin when the key arrives normally', async () => {
    const a = await viaProxy({});
    const b = await viaProxy({}, { client: { keyWaitMs: 600 } });
    const { roomId } = await a.client.createPublicRoom('Calm');
    await b.client.joinPublicRoom(roomId);
    await until(() => hasKey(b.client, roomId), 5000, 'keyed');
    await new Promise((r) => setTimeout(r, 1500)); // well past the watchdog interval
    expect(b.notices.some((n) => n.includes('Rejoining'))).toBe(false);
    expect(a.client.snapshot(roomId)?.members.length).toBe(2);
  }, 20_000);
});

describe('harness sanity', () => {
  it('works without a proxy too', async () => {
    const a = await newClient(ts.url);
    plain.push(a);
    const { roomId } = await a.client.createPublicRoom('Plain');
    expect(a.client.snapshot(roomId)?.members.length).toBe(1);
  });
});
