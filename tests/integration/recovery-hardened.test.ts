import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as connect } from 'socket.io-client';
import type { ClientSocket } from '../../src/shared/client/onyxClient.js';
import { OnyxClient } from '../../src/shared/client/onyxClient.js';
import type { DelayProxy } from '../helpers/delayProxy.js';
import { startDelayProxy } from '../helpers/delayProxy.js';
import type { TestServer } from '../helpers/harness.js';
import { startTestServer, until } from '../helpers/harness.js';

// Option A-Hardened (audit M-9): recovery against a lossy or hostile relay. The same scenarios were measured
// against the shipped Option A on branch analysis/key-recovery-options (tests/integration/recovery-review.test.ts).
// Everything here is deterministic apart from the real-socket timing of short key-wait timers.

let ts: TestServer;
const proxies: DelayProxy[] = [];
const clients: OnyxClient[] = [];

beforeEach(() => undefined);
afterEach(async () => {
  for (const c of clients.splice(0)) c.dispose();
  for (const p of proxies.splice(0)) await p.close();
  await ts?.close();
});

interface Peer {
  client: OnyxClient;
  proxy: DelayProxy;
  notices: string[];
  messages: string[];
}

async function peer(
  opts: { reconnect?: boolean; keyWaitMs?: number; requestTimeoutMs?: number } = {},
): Promise<Peer> {
  const proxy = await startDelayProxy(Number(new URL(ts.url).port), {});
  proxies.push(proxy);
  const socket: ClientSocket = connect(proxy.url, {
    transports: ['websocket'],
    forceNew: true,
    autoConnect: false,
    reconnection: opts.reconnect ?? false,
    reconnectionDelay: 20,
    reconnectionDelayMax: 60,
  });
  const client = await OnyxClient.create(socket, undefined, {
    ...(opts.keyWaitMs ? { keyWaitMs: opts.keyWaitMs } : {}),
    ...(opts.requestTimeoutMs ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
  });
  const notices: string[] = [];
  const messages: string[] = [];
  client.on('notice', (n) => notices.push(n.text));
  client.on('message', (m) => messages.push(m.text));
  clients.push(client);
  await client.start();
  return { client, proxy, notices, messages };
}

const keyed = (c: OnyxClient, id: string): boolean => c.snapshot(id)?.secure === true;
const rejoins = (p: Peer): number => p.notices.filter((n) => n.includes('Rejoining')).length;

/** The relay as an adversary: sees (and may drop) every leader signal. */
interface RelayHooks {
  calls: string[];
  dropTo: (memberId: string) => boolean;
}
function hookRelay(): RelayHooks {
  const rooms = ts.server.services.rooms;
  const orig = rooms.relaySignal.bind(rooms);
  const hooks: RelayHooks = { calls: [], dropTo: () => false };
  rooms.relaySignal = (session, roomId, to, payload) => {
    hooks.calls.push(to);
    if (hooks.dropTo(to)) return; // silently lost, as a malicious relay could do
    orig(session, roomId, to, payload);
  };
  return hooks;
}

interface RoomInternals {
  rooms: Map<string, { usedMemberIds: Set<string>; members: Map<string, unknown> }>;
}
const internals = (): RoomInternals => ts.server.services.rooms as unknown as RoomInternals;

async function setup(
  b: { reconnect?: boolean; keyWaitMs?: number; requestTimeoutMs?: number },
  env: Record<string, string> = {},
) {
  ts = await startTestServer(env);
  const a = await peer();
  const { roomId } = await a.client.createPublicRoom('Hardened');
  const c = await peer();
  await c.client.joinPublicRoom(roomId);
  await until(() => keyed(a.client, roomId) && keyed(c.client, roomId), 5000, 'A and C keyed');
  const hooks = hookRelay();
  const cId = c.client.snapshot(roomId)!.selfId;
  hooks.dropTo = (to) => to !== cId; // the relay drops every key update except those for C
  const bp = await peer(b);
  return { a, c, bp, roomId, hooks, cId };
}
const stopped = (p: Peer): boolean =>
  p.notices.some((n) => n.includes('Leave the room and join again'));

describe('Option A-Hardened: repeated disconnects and relay abuse', () => {
  it('3 attempts in total, one rotation each, even across repeated reconnect cycles', async () => {
    const { a, bp, roomId, hooks, cId } = await setup({ reconnect: true, keyWaitMs: 600 });
    await bp.client.joinPublicRoom(roomId);
    await until(() => stopped(bp), 20_000, 'budget exhausted');
    expect(rejoins(bp)).toBe(3);
    for (let i = 0; i < 3; i++) {
      bp.proxy.dropAll(); // the relay cuts the connection again and again
      await until(() => bp.client.snapshot(roomId) !== undefined, 5000, 'room kept');
      await new Promise((r) => setTimeout(r, 1400)); // > two key-wait periods per cycle
    }
    expect(rejoins(bp)).toBe(3); // the baseline Option A gave more than 3 here
    // Bystander C saw 1 rotation for the join and exactly 1 per attempt (not 2).
    expect(hooks.calls.filter((t) => t === cId).length).toBe(1 + 3);
    expect(a.client.snapshot(roomId)!.members.length).toBe(3); // no stale or duplicate B
    expect(a.notices.concat(bp.notices).some((n) => n.includes('Rejoining'))).toBe(true);
  }, 60_000);

  it('after the budget is spent the member keeps its room and is told to leave and join again', async () => {
    const { bp, roomId } = await setup({ keyWaitMs: 600 });
    await bp.client.joinPublicRoom(roomId);
    await until(() => stopped(bp), 20_000, 'budget exhausted');
    expect(bp.client.snapshot(roomId)).toBeDefined(); // not silently dropped
    expect(keyed(bp.client, roomId)).toBe(false); // and never pretends to be secure
    await expect(bp.client.send(roomId, 'x')).rejects.toBeDefined(); // fail closed: nothing sent unencrypted
  }, 40_000);

  it('the server budget bounds a client that ignores its own: refused attempts keep the old identity', async () => {
    const { a, bp, roomId } = await setup({ keyWaitMs: 600 }, { REJOIN_BUDGET: '1' });
    await bp.client.joinPublicRoom(roomId);
    await until(() => stopped(bp), 20_000, 'server limit reached');
    expect(rejoins(bp)).toBe(2); // second attempt refused by the server (RECOVERY_LIMIT)
    expect(a.client.snapshot(roomId)!.members.length).toBe(3); // still exactly one B in the roster
    expect(bp.client.snapshot(roomId)).toBeDefined();
  }, 40_000);

  it('a lost room:leave is irrelevant: recovery no longer uses leave, so no stale member can appear', async () => {
    const { a, bp, roomId, hooks } = await setup({ keyWaitMs: 600 });
    const rooms = ts.server.services.rooms;
    rooms.leave = () => undefined; // relay ignores leave requests
    await bp.client.joinPublicRoom(roomId);
    await until(() => rejoins(bp) >= 1, 10_000, 'first attempt');
    hooks.dropTo = () => false; // the relay stops dropping
    await until(() => keyed(bp.client, roomId), 15_000, 'recovered');
    expect(a.client.snapshot(roomId)!.members.length).toBe(3);
    expect(internals().rooms.get(roomId)!.members.size).toBe(3);
  }, 40_000);

  it('an acknowledgement lost to the network leaves no ghost identity', async () => {
    const { a, bp, roomId } = await setup({ keyWaitMs: 600, requestTimeoutMs: 2000 });
    await bp.client.joinPublicRoom(roomId);
    await until(() => rejoins(bp) >= 1, 10_000, 'first attempt');
    bp.proxy.setDelay({ downMs: 3500 }); // acks now arrive after the client's timeout
    await until(() => bp.client.snapshot(roomId) === undefined, 15_000, 'client dropped the room');
    bp.proxy.setDelay({ downMs: 0 });
    await until(
      () => a.client.snapshot(roomId)!.members.length === 2,
      15_000,
      'leader sees only A and C',
    );
  }, 60_000);

  it('an earlier-epoch message is never readable by the recovered identity', async () => {
    const { a, bp, roomId, hooks } = await setup({ keyWaitMs: 1500 });
    await bp.client.joinPublicRoom(roomId);
    await until(() => a.client.snapshot(roomId)!.members.length === 3, 5000, 'B in roster');
    await a.client.send(roomId, 'before-recovery');
    await new Promise((r) => setTimeout(r, 300));
    hooks.dropTo = () => false;
    await until(() => keyed(bp.client, roomId), 20_000, 'B recovered');
    await a.client.send(roomId, 'after-recovery');
    await until(() => bp.messages.includes('after-recovery'), 8000, 'post-recovery message');
    expect(bp.messages).not.toContain('before-recovery');
  }, 40_000);
});

describe('Option A-Hardened: rate-limit exhaustion and temporary failures', () => {
  it('leader key signals are not starved when the leader has no join budget left', async () => {
    ts = await startTestServer({ JOIN_BURST: '3', JOIN_PER_MIN: '1' });
    const a = await peer();
    const { roomId } = await a.client.createPublicRoom('Budgets');
    // The leader burns its whole join bucket (3 tokens). With the old shared limiter, its key signals
    // were refused from here on.
    for (let i = 0; i < 3; i++) await a.client.listPublicRooms();
    await expect(a.client.listPublicRooms()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    const b = await peer();
    await b.client.joinPublicRoom(roomId);
    await until(() => keyed(a.client, roomId) && keyed(b.client, roomId), 5000, 'both keyed');
  }, 20_000);

  it('a temporarily rate-limited rejoin is retried later without extra rotations', async () => {
    // The server runs on a FakeClock, so a token bucket never refills until the test advances the clock:
    // the outcome does not depend on real timing. B's session has 2 join tokens: the join and the first
    // rejoin use both, so the second rejoin is refused (RATE_LIMITED) with no rotation.
    const { a, bp, roomId, hooks, cId } = await setup(
      { keyWaitMs: 600 },
      { JOIN_BURST: '2', JOIN_PER_MIN: '600' },
    );
    // The refusal happens in the handler's per-session join limiter, so observe the limiter itself.
    const limiter = ts.server.services.limiters.join;
    const outcomes: string[] = [];
    const origTake = limiter.take.bind(limiter);
    limiter.take = (key) => {
      const wait = origTake(key);
      if (wait > 0) outcomes.push('RATE_LIMITED');
      return wait;
    };
    await bp.client.joinPublicRoom(roomId);
    // Wait for the server's own record of the refusal, not for a client notice (which precedes the request).
    await until(() => outcomes.includes('RATE_LIMITED'), 10_000, 'second attempt refused');
    hooks.dropTo = () => false; // the relay stops dropping
    ts.clock.advance(5000); // refill, at least one key wait before the third attempt
    await until(() => keyed(bp.client, roomId), 15_000, 'keyed by the third attempt');
    expect(outcomes).toEqual(['RATE_LIMITED']); // exactly one refusal, then the refilled bucket admits
    expect(rejoins(bp)).toBe(3);
    expect(a.client.snapshot(roomId)!.members.length).toBe(3);
    // Join + first rejoin + third rejoin. The refused attempt caused no rotation.
    expect(hooks.calls.filter((t) => t === cId).length).toBe(3);
  }, 40_000);

  it('a connection dropped while the key update is in flight recovers with exactly one extra rotation', async () => {
    ts = await startTestServer();
    const a = await peer();
    const { roomId } = await a.client.createPublicRoom('Drop');
    const hooks = hookRelay();
    const b = await peer({ reconnect: true, keyWaitMs: 1000 });
    b.proxy.setDelay({ downMs: 400 });
    await b.client.joinPublicRoom(roomId);
    b.proxy.dropAll(); // the update already left the server and is lost with the connection
    b.proxy.setDelay({ downMs: 0 });
    await until(() => keyed(b.client, roomId), 15_000, 'joiner keyed after reconnect');
    expect(hooks.calls.length).toBe(2); // the join's key update and the recovery's, nothing more
    expect(a.client.snapshot(roomId)!.members.length).toBe(2);
    await a.client.send(roomId, 'ok');
    await until(() => b.messages.includes('ok'), 5000, 'delivery');
  }, 40_000);
});

describe('Option B and Option C: specifications only (nothing implemented, not passing tests)', () => {
  it.todo(
    'B: dropped key update: member requests it, leader resends the current epoch, no roster change',
  );
  it.todo(
    'B: duplicate key update delivered twice: second copy is REPLAY-rejected, state unchanged',
  );
  it.todo(
    'B: delayed acknowledgement: late ack after a retry does not cause a resend beyond the rate limit',
  );
  it.todo('B: request from a non-member or a removed member is ignored and never answered');
  it.todo('B: request bound to a stale rosterHash or epoch is ignored; no old key is ever resent');
  it.todo(
    'B: reflection: a leader-authored KEY_UPDATE replayed to the leader as a request is rejected',
  );
  it.todo(
    'B: leader disconnects mid-recovery: request retried; on leader replacement a rotation recovers the member',
  );
  it.todo(
    'B: relay drops requests or acks: bounded retries, no unbounded rotation, no member-id consumption',
  );
  it.todo('B: relay replays an old request after the member left: ignored');
  it.todo('B: reconnection keeps the same retry budget');
  it.todo('C: redelivery on session:resume re-emits only the latest undelivered signal, once');
  it.todo(
    'C: a signal for a member that has since left or been replaced is dropped, never redelivered',
  );
  it.todo('C: redelivery memory is bounded per room and per session and is erased with the room');
  it.todo('C: a relay that replays a redelivered signal is rejected as REPLAY by the receiver');
});
