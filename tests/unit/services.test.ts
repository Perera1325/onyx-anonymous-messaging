import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/server/clock.js';
import { loadConfig } from '../../src/server/config.js';
import type { RoomNotifier } from '../../src/server/services/roomService.js';
import { RoomError, RoomService } from '../../src/server/services/roomService.js';
import { RateLimiter } from '../../src/server/services/rateLimiter.js';
import { CapacityError, SessionService } from '../../src/server/services/sessionService.js';
import { createHash } from 'node:crypto';

const cfg = loadConfig({ LOG_LEVEL: 'silent' });
// A real, usable X25519 public key: the service rejects malformed and low-order keys.
const PK = generateKeyPairSync('x25519')
  .publicKey.export({ format: 'der', type: 'spki' })
  .subarray(12)
  .toString('base64url');
const verifierOf = (token: Buffer): string =>
  createHash('blake2b512').update(token).digest('base64url');

function setup(env: Record<string, string> = {}) {
  const config = loadConfig({ LOG_LEVEL: 'silent', ...env });
  const clock = new FakeClock();
  const events: { type: string; args: unknown[] }[] = [];
  const notifier: RoomNotifier = {
    roster: (...args) => events.push({ type: 'roster', args }),
    message: (...args) => events.push({ type: 'message', args }),
    signal: (...args) => events.push({ type: 'signal', args }),
    closed: (...args) => events.push({ type: 'closed', args }),
    expiredMessages: (...args) => events.push({ type: 'expired', args }),
  };
  const sessions = new SessionService(config, clock);
  const rooms = new RoomService(config, clock, notifier);
  return { config, clock, events, sessions, rooms };
}

describe('SessionService', () => {
  it('issues unguessable tokens and stores only their hash', () => {
    const { sessions } = setup();
    const a = sessions.create();
    const b = sessions.create();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.session.tokenHash).not.toContain(a.token);
    expect(sessions.resolve(a.token)?.id).toBe(a.session.id);
    expect(sessions.resolve('A'.repeat(43))).toBeUndefined();
  });

  it('expires after inactivity, but activity extends the session', () => {
    const { sessions, clock } = setup({
      SESSION_TTL_MS: '1000',
      SESSION_MAX_LIFETIME_MS: '100000',
    });
    const { token, session } = sessions.create();
    clock.advance(900);
    sessions.touch(session);
    clock.advance(900);
    expect(sessions.resolve(token)).toBeDefined();
    clock.advance(1000);
    expect(sessions.resolve(token)).toBeUndefined();
    expect(sessions.sweep()).toHaveLength(1);
    expect(sessions.size).toBe(0);
  });

  it('enforces an absolute lifetime regardless of activity', () => {
    const { sessions, clock } = setup({ SESSION_TTL_MS: '1000', SESSION_MAX_LIFETIME_MS: '2500' });
    const { token, session } = sessions.create();
    for (let i = 0; i < 2; i++) {
      clock.advance(900);
      sessions.touch(session);
    }
    expect(sessions.resolve(token)).toBeDefined();
    clock.advance(900);
    sessions.touch(session);
    expect(sessions.resolve(token)).toBeUndefined();
  });

  it('expires a disconnected session after the grace window and revokes on end()', () => {
    const { sessions, clock } = setup({ DISCONNECT_GRACE_MS: '500' });
    const { token, session } = sessions.create();
    sessions.attach(session, 'sock1');
    sessions.detach(session, 'sock1');
    clock.advance(400);
    expect(sessions.resolve(token)).toBeDefined();
    sessions.attach(session, 'sock2');
    sessions.detach(session, 'sock1'); // stale detach from the replaced socket is ignored
    expect(session.socketId).toBe('sock2');
    sessions.end(session.id);
    expect(sessions.resolve(token)).toBeUndefined();
    expect(sessions.get(session.id)).toBeUndefined();
  });

  it('refuses new sessions at capacity', () => {
    const { sessions } = setup({ MAX_SESSIONS: '2' });
    sessions.create();
    sessions.create();
    expect(() => sessions.create()).toThrow(CapacityError);
  });
});

describe('RoomService lifecycle, expiry and cleanup', () => {
  const secretToken = Buffer.alloc(32, 7);

  it('creates, joins and closes a private room; failed joins reveal nothing', () => {
    const { rooms, sessions } = setup();
    const a = sessions.create().session;
    const b = sessions.create().session;
    const c = sessions.create().session;
    rooms.createPrivate(a, 'R'.repeat(22), verifierOf(secretToken), 'AAAAAAAAAAA');
    const bad = Buffer.alloc(32, 1).toString('base64url');
    const good = secretToken.toString('base64url');
    for (const attempt of [
      () => rooms.joinPrivate(b, 'X'.repeat(22), good, 'BBBBBBBBBBB'),
      () => rooms.joinPrivate(b, 'R'.repeat(22), bad, 'BBBBBBBBBBB'),
    ]) {
      expect(attempt).toThrow(expect.objectContaining({ code: 'JOIN_DENIED' }));
    }
    rooms.joinPrivate(b, 'R'.repeat(22), good, 'BBBBBBBBBBB');
    expect(() => rooms.joinPrivate(c, 'R'.repeat(22), good, 'CCCCCCCCCCC')).toThrow(
      expect.objectContaining({ code: 'JOIN_DENIED' }),
    );
    expect(() =>
      rooms.createPrivate(c, 'R'.repeat(22), verifierOf(secretToken), 'CCCCCCCCCCC'),
    ).toThrow(expect.objectContaining({ code: 'ROOM_EXISTS' }));
  });

  it('rejects malformed verifiers and duplicate member ids', () => {
    const { rooms, sessions } = setup();
    const a = sessions.create().session;
    expect(() => rooms.createPrivate(a, 'R'.repeat(22), 'AAAA', 'AAAAAAAAAAA')).toThrow(RoomError);
    const id = rooms.createPublic(a, 'x', true, 'AAAAAAAAAAA', PK, PK).roomId;
    const b = sessions.create().session;
    expect(() => rooms.joinPublic(b, id, 'AAAAAAAAAAA', PK, PK)).toThrow(
      expect.objectContaining({ code: 'INVALID_PAYLOAD' }),
    );
  });

  it('deletes messages after the TTL and notifies members', () => {
    const { rooms, sessions, clock, events } = setup({ MESSAGE_TTL_MS: '1000' });
    const a = sessions.create().session;
    const b = sessions.create().session;
    const { roomId } = rooms.createPublic(a, 'ttl', true, 'AAAAAAAAAAA', PK, PK);
    rooms.joinPublic(b, roomId, 'BBBBBBBBBBB', PK, PK);
    rooms.post(a, roomId, 'AAAA');
    rooms.post(a, roomId, 'BBBB');
    expect(rooms.stats.messages).toBe(2);
    expect(rooms.messagesAfter(b, roomId, 0)).toHaveLength(2);
    clock.advance(999);
    rooms.sweep();
    expect(rooms.stats.messages).toBe(2);
    clock.advance(2);
    expect(rooms.messagesAfter(b, roomId, 0)).toHaveLength(0); // lazily hidden even before sweep
    const result = rooms.sweep();
    expect(result.messages).toBe(2);
    expect(rooms.stats.messages).toBe(0);
    expect(events.some((e) => e.type === 'expired')).toBe(true);
  });

  it('deletes inactive rooms, keeps active ones, and erases the join verifier', () => {
    const { rooms, sessions, clock, events } = setup({ ROOM_TTL_MS: '1000' });
    const a = sessions.create().session;
    const b = sessions.create().session;
    rooms.createPrivate(a, 'P'.repeat(22), verifierOf(secretToken), 'AAAAAAAAAAA');
    const live = rooms.createPublic(b, 'live', true, 'BBBBBBBBBBB', PK, PK).roomId;
    const verifier = (rooms as unknown as { rooms: Map<string, { verifier?: Buffer }> }).rooms.get(
      'P'.repeat(22),
    )?.verifier;
    expect(verifier?.some((x) => x !== 0)).toBe(true);
    clock.advance(600);
    rooms.post(b, live, 'AAAA'); // activity keeps the public room alive
    clock.advance(600);
    const r = rooms.sweep();
    expect(r.rooms).toBe(1);
    expect(rooms.hasRoom('P'.repeat(22))).toBe(false);
    expect(rooms.hasRoom(live)).toBe(true);
    expect(verifier?.every((x) => x === 0)).toBe(true);
    expect(events.some((e) => e.type === 'closed' && e.args[2] === 'expired')).toBe(true);
  });

  it('bounds per-room and global message counts', () => {
    const { rooms, sessions } = setup({ MAX_MESSAGES_PER_ROOM: '3', MAX_TOTAL_MESSAGES: '5' });
    const a = sessions.create().session;
    const r1 = rooms.createPublic(a, 'a', true, 'AAAAAAAAAAA', PK, PK).roomId;
    for (let i = 0; i < 10; i++) rooms.post(a, r1, 'AAAA');
    expect(rooms.stats.messages).toBe(3);
    const b = sessions.create().session;
    const r2 = rooms.createPublic(b, 'b', true, 'BBBBBBBBBBB', PK, PK).roomId;
    rooms.post(b, r2, 'AAAA');
    rooms.post(b, r2, 'AAAA');
    expect(() => rooms.post(b, r2, 'AAAA')).toThrow(expect.objectContaining({ code: 'CAPACITY' }));
  });

  it('bounds the number of rooms', () => {
    const { rooms, sessions } = setup({ MAX_ROOMS: '2' });
    const s = [sessions.create().session, sessions.create().session, sessions.create().session];
    rooms.createPublic(s[0]!, 'a', true, 'AAAAAAAAAAA', PK, PK);
    rooms.createPublic(s[1]!, 'b', true, 'BBBBBBBBBBB', PK, PK);
    expect(() => rooms.createPublic(s[2]!, 'c', true, 'CCCCCCCCCCC', PK, PK)).toThrow(
      expect.objectContaining({ code: 'CAPACITY' }),
    );
  });

  it('removes a session from all rooms (expiry / revocation) and closes empty rooms', () => {
    const { rooms, sessions } = setup();
    const a = sessions.create().session;
    const b = sessions.create().session;
    const r1 = rooms.createPublic(a, 'a', true, 'AAAAAAAAAAA', PK, PK).roomId;
    rooms.joinPublic(b, r1, 'BBBBBBBBBBB', PK, PK);
    const r2 = rooms.createPublic(a, 'b', true, 'CCCCCCCCCCC', PK, PK).roomId;
    rooms.removeSession(a);
    expect(rooms.hasRoom(r2)).toBe(false);
    expect(rooms.hasRoom(r1)).toBe(true);
    expect(rooms.summaryFor(b)[0]?.members).toBe(1);
    rooms.removeSession(b);
    expect(rooms.stats).toEqual({ rooms: 0, messages: 0 });
  });

  it('destroy() erases everything', () => {
    const { rooms, sessions } = setup();
    const a = sessions.create().session;
    const id = rooms.createPublic(a, 'a', true, 'AAAAAAAAAAA', PK, PK).roomId;
    rooms.post(a, id, 'AAAA');
    rooms.destroy();
    expect(rooms.stats).toEqual({ rooms: 0, messages: 0 });
  });

  it('authorizes every operation against server-side membership', () => {
    const { rooms, sessions } = setup();
    const a = sessions.create().session;
    const outsider = sessions.create().session;
    const id = rooms.createPublic(a, 'a', true, 'AAAAAAAAAAA', PK, PK).roomId;
    for (const op of [
      () => rooms.post(outsider, id, 'AAAA'),
      () => rooms.messagesAfter(outsider, id, 0),
      () => rooms.leave(outsider, id),
      () => rooms.kick(outsider, id, 'AAAAAAAAAAA'),
      () => rooms.relaySignal(outsider, id, 'AAAAAAAAAAA', 'AAAA'),
    ]) {
      expect(op).toThrow(expect.objectContaining({ code: 'NOT_A_MEMBER' }));
    }
  });

  it('does not list unlisted rooms', () => {
    const { rooms, sessions } = setup();
    const a = sessions.create().session;
    rooms.createPublic(a, 'hidden', false, 'AAAAAAAAAAA', PK, PK);
    expect(rooms.listPublic()).toEqual([]);
  });
});

describe('RateLimiter', () => {
  it('allows a burst, then refills over time', () => {
    const clock = new FakeClock();
    const rl = new RateLimiter({ burst: 3, refillPerSec: 1 }, clock);
    expect([rl.take('k'), rl.take('k'), rl.take('k')]).toEqual([0, 0, 0]);
    expect(rl.take('k')).toBeGreaterThan(0);
    expect(rl.take('other')).toBe(0); // keys are independent
    clock.advance(1000);
    expect(rl.take('k')).toBe(0);
    expect(rl.take('k')).toBeGreaterThan(0);
  });

  it('prunes fully refilled buckets to bound memory', () => {
    const clock = new FakeClock();
    const rl = new RateLimiter({ burst: 2, refillPerSec: 1 }, clock);
    for (let i = 0; i < 100; i++) rl.take(`k${i}`);
    expect(rl.size).toBe(100);
    clock.advance(5000);
    rl.prune();
    expect(rl.size).toBe(0);
  });
});

describe('configuration', () => {
  it('has the documented defaults', () => {
    expect(cfg).toMatchObject({
      host: '127.0.0.1',
      messageTtlMs: 600_000,
      roomTtlMs: 1_800_000,
      sessionTtlMs: 1_800_000,
      maxTextChars: 2000,
      publicRoomCapacity: 10,
      httpsEnabled: false,
    });
  });

  it('fails closed on invalid values', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/Invalid configuration/);
    expect(() => loadConfig({ MESSAGE_TTL_MS: '0' })).toThrow(/Invalid configuration/);
    expect(() => loadConfig({ MAX_TEXT_CHARS: '5000' })).toThrow(/Invalid configuration/);
    expect(() => loadConfig({ HTTPS_ENABLED: 'yes' })).toThrow(/Invalid configuration/);
    expect(() => loadConfig({ ALLOWED_ORIGINS: 'not-an-origin' })).toThrow(/Invalid configuration/);
    expect(() => loadConfig({ ALLOWED_ORIGINS: 'https://a.example/path' })).toThrow(
      /Invalid configuration/,
    );
    expect(
      loadConfig({ ALLOWED_ORIGINS: 'https://a.example, http://b.onion' }).allowedOrigins,
    ).toEqual(['https://a.example', 'http://b.onion']);
  });

  it('never reuses a member id inside a room, so nobody can impersonate a departed member (audit M-1)', () => {
    const { rooms, sessions } = setup();
    const a = sessions.create().session;
    const b = sessions.create().session;
    const c = sessions.create().session;
    const id = rooms.createPublic(a, 'x', true, 'AAAAAAAAAAA', PK, PK).roomId;
    rooms.joinPublic(b, id, 'BBBBBBBBBBB', PK, PK);
    rooms.leave(b, id);
    expect(() => rooms.joinPublic(c, id, 'BBBBBBBBBBB', PK, PK)).toThrow(RoomError);
    expect(() => rooms.joinPublic(b, id, 'BBBBBBBBBBB', PK, PK)).toThrow(RoomError);
    rooms.joinPublic(c, id, 'CCCCCCCCCCC', PK, PK); // a fresh id is fine
  });

  it('rejects unusable public keys: identity point and other low-order points (audit H-1)', () => {
    const { rooms, sessions } = setup();
    const a = sessions.create().session;
    const zero = 'A'.repeat(43);
    expect(() => rooms.createPublic(a, 'x', true, 'AAAAAAAAAAA', zero, PK)).toThrow(RoomError);
    const id = rooms.createPublic(a, 'x', true, 'AAAAAAAAAAA', PK, PK).roomId;
    const b = sessions.create().session;
    const one = Buffer.alloc(32);
    one[0] = 1; // order-1 point
    expect(() => rooms.joinPublic(b, id, 'BBBBBBBBBBB', one.toString('base64url'), PK)).toThrow(
      RoomError,
    );
    expect(rooms.summaryFor(b)).toEqual([]);
  });
});
