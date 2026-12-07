import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TestClient, TestServer } from '../helpers/harness.js';
import { newClient, startTestServer, until } from '../helpers/harness.js';

let ts: TestServer;
const clients: TestClient[] = [];
const mk = async (opts?: Parameters<typeof newClient>[1]): Promise<TestClient> => {
  const c = await newClient(ts.url, opts);
  clients.push(c);
  return c;
};

beforeEach(async () => {
  ts = await startTestServer();
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.client.dispose();
  await ts.close();
});

async function privatePair() {
  const alice = await mk();
  const bob = await mk();
  const { roomId, inviteSecret } = await alice.client.createPrivateRoom();
  await bob.client.joinPrivateRoom(inviteSecret);
  await until(
    () =>
      alice.client.snapshot(roomId)?.secure === true &&
      bob.client.snapshot(roomId)?.secure === true,
    3000,
    'both sides secure',
  );
  return { alice, bob, roomId, inviteSecret };
}

describe('private rooms (end to end through the relay)', () => {
  it('establishes an authenticated channel and delivers messages both ways', async () => {
    const { alice, bob, roomId } = await privatePair();
    expect(alice.client.snapshot(roomId)?.verification).toBe(
      bob.client.snapshot(roomId)?.verification,
    );
    await alice.client.send(roomId, 'hello bob');
    await bob.client.send(roomId, 'hello alice');
    await until(() => alice.messages.length === 1 && bob.messages.length === 1, 3000, 'delivery');
    expect(bob.messages[0]?.text).toBe('hello bob');
    expect(alice.messages[0]?.text).toBe('hello alice');
    expect(bob.messages[0]?.expiresAt).toBeGreaterThan(bob.messages[0]!.ts);
  });

  it('server only ever sees ciphertext and never the plaintext or the invitation secret', async () => {
    const seen: string[] = [];
    const alice = await mk();
    const bob = await mk();
    const orig = ts.server.services.rooms.post.bind(ts.server.services.rooms);
    ts.server.services.rooms.post = (s, r, env) => {
      seen.push(env);
      return orig(s, r, env);
    };
    const { roomId, inviteSecret } = await alice.client.createPrivateRoom();
    await bob.client.joinPrivateRoom(inviteSecret);
    await until(() => bob.client.snapshot(roomId)?.secure === true, 3000, 'secure');
    await alice.client.send(roomId, 'TOP-SECRET-MARKER');
    await until(() => bob.messages.length === 1, 3000, 'delivery');
    expect(seen.length).toBeGreaterThan(0);
    for (const e of seen) {
      expect(e).not.toContain('TOP-SECRET');
      expect(Buffer.from(e, 'base64url').toString('latin1')).not.toContain('TOP-SECRET');
    }
    const dump = JSON.stringify([...seen]);
    expect(dump).not.toContain(inviteSecret);
  });

  it('rejects a join with the wrong invitation secret and a third party after the room is full', async () => {
    const alice = await mk();
    const bob = await mk();
    const mallory = await mk();
    const { roomId, inviteSecret } = await alice.client.createPrivateRoom();
    const { loadSodium, toB64 } = await import('../../src/shared/crypto/sodium.js');
    const sodium = await loadSodium();
    const wrong = toB64(sodium, sodium.randombytes_buf(32)); // well-formed but never registered
    await expect(mallory.client.joinPrivateRoom(wrong)).rejects.toMatchObject({
      code: 'JOIN_DENIED',
    });
    await bob.client.joinPrivateRoom(inviteSecret);
    await expect(mallory.client.joinPrivateRoom(inviteSecret)).rejects.toMatchObject({
      code: 'JOIN_DENIED',
    });
    expect(mallory.client.roomIds()).toEqual([]);
    expect(ts.server.services.rooms.stats.rooms).toBeGreaterThanOrEqual(1);
    void roomId;
  });

  it('rejects malformed invitations locally', async () => {
    const c = await mk();
    await expect(c.client.joinPrivateRoom('not-a-secret')).rejects.toMatchObject({ code: 'USAGE' });
    await expect(c.client.joinPrivateRoom('A'.repeat(43))).rejects.toBeDefined();
  });

  it('locks a room after too many failed join attempts', async () => {
    const alice = await mk();
    const { inviteSecret } = await alice.client.createPrivateRoom();
    const attacker = await mk();
    // Guess join tokens against the real room id through the raw socket.
    const { deriveInviteKeys } = await import('../../src/shared/crypto/kdf.js');
    const { loadSodium, fromB64, toB64 } = await import('../../src/shared/crypto/sodium.js');
    const s = await loadSodium();
    const keys = deriveInviteKeys(s, fromB64(s, inviteSecret));
    const bad = toB64(s, new Uint8Array(32));
    const attempt = () =>
      new Promise<{ ok: boolean; code?: string }>((resolve) =>
        (attacker.socket as any).emit(
          'room:joinPrivate',
          { roomId: keys.roomId, joinToken: bad, memberId: 'AAAAAAAAAAA' },
          resolve,
        ),
      );
    for (let i = 0; i < ts.cfg.maxFailedJoins; i++) {
      ts.clock.advance(10_000); // keep the per-session join limiter out of the way
      expect((await attempt()).code).toBe('JOIN_DENIED');
    }
    await until(() => alice.closed.some((c) => c.reason === 'locked'), 3000, 'room locked');
    expect(ts.server.services.rooms.hasRoom(keys.roomId)).toBe(false);
  });

  it('ends the room for the peer when one side leaves', async () => {
    const { alice, bob, roomId } = await privatePair();
    await alice.client.leave(roomId);
    await until(() => bob.closed.some((c) => c.reason === 'peer_left'), 3000, 'peer_left');
    expect(ts.server.services.rooms.hasRoom(roomId)).toBe(false);
  });

  it('refuses to send before the channel is confirmed', async () => {
    const alice = await mk();
    const { roomId } = await alice.client.createPrivateRoom();
    await expect(alice.client.send(roomId, 'too early')).rejects.toMatchObject({ code: 'USAGE' });
  });
});

describe('public rooms', () => {
  async function publicRoom(n: number) {
    const members: TestClient[] = [];
    const host = await mk();
    members.push(host);
    const { roomId } = await host.client.createPublicRoom('Test Room');
    for (let i = 1; i < n; i++) {
      const m = await mk();
      await m.client.joinPublicRoom(roomId, 'Test Room');
      members.push(m);
    }
    await until(
      () => members.every((m) => m.client.snapshot(roomId)?.secure === true),
      4000,
      'all secure',
    );
    return { members, roomId };
  }

  it('lists rooms and delivers encrypted group messages to every member', async () => {
    const { members, roomId } = await publicRoom(3);
    const lister = await mk();
    const rooms = await lister.client.listPublicRooms();
    expect(rooms).toEqual([
      { roomId, kind: 'public', title: 'Test Room', members: 3, capacity: 10 },
    ]);
    await members[1]!.client.send(roomId, 'hi all');
    await until(
      () => members[0]!.messages.length === 1 && members[2]!.messages.length === 1,
      3000,
      'delivery',
    );
    expect(members[0]!.messages[0]).toMatchObject({
      text: 'hi all',
      from: members[1]!.client.snapshot(roomId)!.selfId,
    });
    expect(members[1]!.messages).toHaveLength(0); // sender does not receive an echo
  });

  it('enforces the room capacity', async () => {
    const small = await startTestServer({ PUBLIC_ROOM_CAPACITY: '2' });
    try {
      const a = await newClient(small.url);
      const b = await newClient(small.url);
      const c = await newClient(small.url);
      const { roomId } = await a.client.createPublicRoom('Tiny');
      await b.client.joinPublicRoom(roomId);
      await expect(c.client.joinPublicRoom(roomId)).rejects.toMatchObject({ code: 'ROOM_FULL' });
      for (const x of [a, b, c]) x.client.dispose();
    } finally {
      await small.close();
    }
  });

  it('rotates keys on leave and a removed member cannot read later messages', async () => {
    const { members, roomId } = await publicRoom(3);
    const [host, other, leaver] = members as [TestClient, TestClient, TestClient];
    const kicked = leaver.client.snapshot(roomId)!.selfId;
    const epochBefore = (host.client as any).rooms.get(roomId).group.epoch as number;
    await host.client.kick(roomId, kicked);
    await until(() => leaver.closed.some((c) => c.reason === 'removed'), 3000, 'removed');
    await until(
      () => ((host.client as any).rooms.get(roomId).group.epoch as number) > epochBefore,
      3000,
      'rotation',
    );
    await until(() => other.client.snapshot(roomId)?.secure === true, 3000, 'other still secure');
    await host.client.send(roomId, 'after removal');
    await until(
      () => other.messages.some((m) => m.text === 'after removal'),
      3000,
      'other receives',
    );
    expect(leaver.messages.some((m) => m.text === 'after removal')).toBe(false);
    // The server no longer authorizes the removed member for this room.
    await expect(leaver.client.send(roomId, 'x')).rejects.toBeDefined();
  });

  it('only the leader may kick and only the leader may distribute keys', async () => {
    const { members, roomId } = await publicRoom(3);
    const [host, member, third] = members as [TestClient, TestClient, TestClient];
    await expect(
      member.client.kick(roomId, third.client.snapshot(roomId)!.selfId),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const emit = (e: string, p: unknown) =>
      new Promise<any>((resolve) => (member.socket as any).emit(e, p, resolve));
    const res = await emit('room:signal', {
      roomId,
      to: host.client.snapshot(roomId)!.selfId,
      payload: 'AAAA',
    });
    expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('hands leadership over and keeps the room working when the leader leaves', async () => {
    const { members, roomId } = await publicRoom(3);
    const [host, second, third] = members as [TestClient, TestClient, TestClient];
    await host.client.leave(roomId);
    await until(
      () => second.client.snapshot(roomId)?.leader === second.client.snapshot(roomId)?.selfId,
      3000,
      'new leader',
    );
    await until(
      () =>
        second.client.snapshot(roomId)?.secure === true &&
        third.client.snapshot(roomId)?.secure === true,
      4000,
      'secure again',
    );
    await second.client.send(roomId, 'new era');
    await until(() => third.messages.some((m) => m.text === 'new era'), 3000, 'delivery');
  });

  it('closes the room when the last member leaves', async () => {
    const a = await mk();
    const { roomId } = await a.client.createPublicRoom('Solo');
    await a.client.leave(roomId);
    expect(ts.server.services.rooms.hasRoom(roomId)).toBe(false);
  });
});
