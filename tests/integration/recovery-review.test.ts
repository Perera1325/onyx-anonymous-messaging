import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as connect } from 'socket.io-client';
import type { ClientSocket } from '../../src/shared/client/onyxClient.js';
import { OnyxClient } from '../../src/shared/client/onyxClient.js';
import type { DelayProxy } from '../helpers/delayProxy.js';
import { startDelayProxy } from '../helpers/delayProxy.js';
import type { TestServer } from '../helpers/harness.js';
import { startTestServer, until } from '../helpers/harness.js';

// Review of "Option A" (the member-side rejoin recovery) against a hostile or lossy relay.
// These tests MEASURE current behaviour; several pin known limitations (see docs/key-recovery-review.md).
// They do not change the protocol.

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

async function peer(opts: { reconnect?: boolean; keyWaitMs?: number } = {}): Promise<Peer> {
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

/** A leader (A) and an already-keyed observer (C); returns ids needed to selectively drop B's signals. */
async function setup(
  b: { reconnect?: boolean; keyWaitMs?: number },
  env: Record<string, string> = { JOIN_BURST: '1000' },
) {
  // The leader's key signals share the per-session 'join' rate limiter (see the last Option A test), so
  // the counting tests lift that limit to measure rotations in isolation.
  ts = await startTestServer(env);
  const a = await peer();
  const { roomId } = await a.client.createPublicRoom('Review');
  const c = await peer();
  await c.client.joinPublicRoom(roomId);
  await until(() => keyed(a.client, roomId) && keyed(c.client, roomId), 5000, 'A and C keyed');
  const hooks = hookRelay();
  const cId = c.client.snapshot(roomId)!.selfId;
  hooks.dropTo = (to) => to !== cId; // drop everything except what C receives (i.e. all of B's)
  const bp = await peer(b);
  return { a, c, bp, roomId, hooks, cId };
}

describe('Option A: rejoin recovery under a relay that drops every key update to one member', () => {
  it('stops after exactly 3 attempts; each attempt costs 2 group-key rotations and 1 member id', async () => {
    const { a, bp, roomId, hooks, cId } = await setup({ keyWaitMs: 600 });
    const idsBefore = internals().rooms.get(roomId)!.usedMemberIds.size; // A, C
    await bp.client.joinPublicRoom(roomId);
    await until(
      () => bp.notices.some((n) => n.includes('Leave the room and join again')),
      20_000,
      'attempt bound reached',
    );
    expect(rejoins(bp)).toBe(3);
    // C (a bystander) saw 1 rotation for B's first join + 2 per rejoin attempt (leave, then join).
    expect(hooks.calls.filter((t) => t === cId).length).toBe(1 + 2 * 3);
    // Each attempt burns one of the room's 256 member ids (ids are never reused).
    expect(internals().rooms.get(roomId)!.usedMemberIds.size).toBe(idsBefore + 1 + 3);
    // Roster stays consistent: exactly A, C and one B identity.
    expect(a.client.snapshot(roomId)!.members.length).toBe(3);
  }, 40_000);

  it('KNOWN LIMITATION: the attempt budget resets on every reconnect, so a relay can force unbounded rotations', async () => {
    const { bp, roomId, hooks, cId } = await setup({ reconnect: true, keyWaitMs: 600 });
    await bp.client.joinPublicRoom(roomId);
    await until(
      () => bp.notices.some((n) => n.includes('Leave the room and join again')),
      20_000,
      'first budget exhausted',
    );
    const before = hooks.calls.filter((t) => t === cId).length;
    bp.proxy.dropAll(); // the relay (or network) simply cuts the connection
    await until(() => rejoins(bp) > 3, 20_000, 'rejoining resumed after reconnect');
    expect(rejoins(bp)).toBeGreaterThan(3); // would be exactly 3 if the budget were per room, not per connection
    await until(() => hooks.calls.filter((t) => t === cId).length > before, 5000, 'more rotations');
  }, 60_000);

  it('KNOWN LIMITATION: with default limits, rejoin churn exhausts the leader signal budget and key updates are silently refused', async () => {
    const { bp, roomId, hooks, cId } = await setup({ keyWaitMs: 600 }, {});
    await bp.client.joinPublicRoom(roomId);
    await until(
      () => bp.notices.some((n) => n.includes('Leave the room and join again')),
      20_000,
      'attempt bound reached',
    );
    // Leader signals use the 'join' bucket (burst 10, 20/min): the join-3 rotation never reaches the relay.
    expect(hooks.calls.filter((t) => t === cId).length).toBe(1 + 2 * 3 - 1);
    expect(keyed(bp.client, roomId)).toBe(false);
  }, 40_000);

  it('a lost room:leave cannot create a second membership: the rejoin is refused and the client gives up', async () => {
    const { a, bp, roomId } = await setup({ keyWaitMs: 600 });
    const rooms = ts.server.services.rooms;
    await bp.client.joinPublicRoom(roomId);
    const origLeave = rooms.leave.bind(rooms);
    rooms.leave = () => undefined; // relay ignores leave requests
    await until(() => bp.client.snapshot(roomId) === undefined, 15_000, 'client drops the room');
    rooms.leave = origLeave;
    // Server side: still one membership per session (the old identity lingers until the session ends).
    expect(internals().rooms.get(roomId)!.members.size).toBe(3);
    expect(a.client.snapshot(roomId)!.members.length).toBe(3);
  }, 40_000);

  it('an identity that never received a key cannot read earlier traffic; the recovered identity reads only new traffic', async () => {
    const { a, bp, roomId, hooks, cId } = await setup({ keyWaitMs: 1500 });
    await bp.client.joinPublicRoom(roomId);
    await until(() => a.client.snapshot(roomId)!.members.length === 3, 5000, 'B in roster');
    await a.client.send(roomId, 'before-recovery');
    await new Promise((r) => setTimeout(r, 300));
    hooks.dropTo = (to) => to === 'never'; // relay stops dropping: the next rotation reaches B
    void cId;
    await until(() => keyed(bp.client, roomId), 20_000, 'B recovered');
    await a.client.send(roomId, 'after-recovery');
    await until(() => bp.messages.includes('after-recovery'), 8000, 'post-recovery message');
    expect(bp.messages).not.toContain('before-recovery');
  }, 40_000);
});

describe('Option B (leader-side retransmission): required tests once the design is reviewed', () => {
  // Not implemented. Specified here so the independent reviewer can see the intended acceptance criteria.
  it.todo(
    'dropped key update: member requests it, leader resends the current epoch, member becomes keyed with no roster change',
  );
  it.todo('duplicate key update delivered twice: second copy is REPLAY-rejected, state unchanged');
  it.todo(
    'delayed acknowledgement: late ack after a retry does not cause a second resend beyond the rate limit',
  );
  it.todo('request from a non-member or from a removed member is ignored and never answered');
  it.todo('request bound to a stale rosterHash or epoch is ignored; no old key is ever resent');
  it.todo(
    'reflection: a leader-authored KEY_UPDATE replayed back to the leader as a request is rejected (domain separation)',
  );
  it.todo(
    'leader disconnects mid-recovery: request is retried; on leader replacement a roster change rotates the key and recovers the member',
  );
  it.todo(
    'relay drops requests or acks: bounded retries with backoff, no unbounded rotation, no member-id consumption',
  );
  it.todo('relay replays an old request after the member left: ignored');
  it.todo(
    'reconnection (session:resume): outstanding request is re-armed with the same budget, not reset',
  );
});
