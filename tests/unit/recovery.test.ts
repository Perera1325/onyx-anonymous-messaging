import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/server/clock.js';
import { loadConfig } from '../../src/server/config.js';
import type { RoomNotifier } from '../../src/server/services/roomService.js';
import { RoomError, RoomService } from '../../src/server/services/roomService.js';
import { SessionService } from '../../src/server/services/sessionService.js';

// Deterministic (fake clock) tests of the server-side key-recovery bounds (audit M-9).

const pk = (): string =>
  generateKeyPairSync('x25519')
    .publicKey.export({ format: 'der', type: 'spki' })
    .subarray(12)
    .toString('base64url');
let counter = 0;
const mid = (): string => `m${String(counter++).padStart(10, '0')}`.slice(0, 11);

function setup(env: Record<string, string> = {}) {
  const config = loadConfig({ LOG_LEVEL: 'silent', ...env });
  const clock = new FakeClock();
  const events: string[] = [];
  const notifier: RoomNotifier = {
    roster: () => events.push('roster'),
    message: () => events.push('message'),
    signal: () => events.push('signal'),
    closed: () => events.push('closed'),
    expiredMessages: () => events.push('expired'),
  };
  const sessions = new SessionService(config, clock);
  const rooms = new RoomService(config, clock, notifier);
  const internals = rooms as unknown as {
    rooms: Map<string, { usedMemberIds: Set<string>; members: Map<string, unknown> }>;
  };
  const room = (id: string) => internals.rooms.get(id)!;
  const mk = (): ReturnType<SessionService['create']>['session'] => sessions.create().session;
  const open = (leader = mk()) => {
    const { roomId } = rooms.createPublic(leader, 'T', true, mid(), pk(), pk());
    return { roomId, leader };
  };
  const rejoin = (s: ReturnType<typeof mk>, roomId: string) =>
    rooms.rejoinPublic(s, roomId, mid(), pk(), pk());
  return { config, clock, events, sessions, rooms, room, mk, open, rejoin };
}

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof RoomError ? e.code : 'OTHER';
  }
  return undefined;
};

describe('rejoinPublic (atomic key recovery)', () => {
  it('replaces the identity with ONE roster change, no closure, and the same member count', () => {
    const t = setup();
    const { roomId } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    t.events.length = 0;
    t.rejoin(b, roomId);
    expect(t.events).toEqual(['roster']); // one rotation for the leader, not two
    expect(t.room(roomId).members.size).toBe(2); // no duplicate, no stale entry
  });

  it('is only for current members and only for public rooms that exist', () => {
    const t = setup();
    const { roomId } = t.open();
    expect(code(() => t.rejoin(t.mk(), roomId))).toBe('NOT_A_MEMBER');
    expect(code(() => t.rejoin(t.mk(), 'A'.repeat(22)))).toBe('ROOM_NOT_FOUND');
  });

  it('a server restart loses rooms and budgets together: nothing is left to exhaust or resume', () => {
    const t = setup();
    const { roomId, leader } = t.open();
    const fresh = setup(); // models a restarted, RAM-only server
    expect(code(() => fresh.rejoin(leader, roomId))).toBe('ROOM_NOT_FOUND');
  });

  it('a failed replacement keeps the previous membership (fail closed)', () => {
    const t = setup();
    const { roomId } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    const used = [...t.room(roomId).usedMemberIds][1]!; // B's current id: ids are never reused
    expect(code(() => t.rooms.rejoinPublic(b, roomId, used, pk(), pk()))).toBe('INVALID_PAYLOAD');
    expect(t.room(roomId).members.size).toBe(2);
    expect(code(() => t.rooms.rejoinPublic(b, roomId, mid(), 'AAAA', pk()))).toBeDefined();
    expect(t.room(roomId).members.size).toBe(2);
  });
});

describe('per-session, per-room recovery budget', () => {
  it('allows 3, then refuses with RECOVERY_LIMIT; reconnecting or re-joining cannot reset it', () => {
    const t = setup();
    const { roomId } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    for (let i = 0; i < 3; i++) t.rejoin(b, roomId);
    expect(code(() => t.rejoin(b, roomId))).toBe('RECOVERY_LIMIT');
    // A reconnect keeps the same session id, so the budget is untouched.
    t.sessions.detach(b, 'sock');
    expect(code(() => t.rejoin(b, roomId))).toBe('RECOVERY_LIMIT');
    // Leaving and joining again does not restore it either.
    t.rooms.leave(b, roomId);
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    expect(code(() => t.rejoin(b, roomId))).toBe('RECOVERY_LIMIT');
  });

  it('refills slowly (one per REJOIN_REFILL_MS), never above the budget', () => {
    const t = setup({ REJOIN_REFILL_MS: '60000' });
    const { roomId } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    for (let i = 0; i < 3; i++) t.rejoin(b, roomId);
    t.clock.advance(59_000);
    expect(code(() => t.rejoin(b, roomId))).toBe('RECOVERY_LIMIT');
    t.clock.advance(2_000);
    expect(code(() => t.rejoin(b, roomId))).toBeUndefined();
    expect(code(() => t.rejoin(b, roomId))).toBe('RECOVERY_LIMIT');
    t.clock.advance(10 * 60_000); // a long idle period refills to the budget, not beyond it
    for (let i = 0; i < 3; i++) t.rejoin(b, roomId);
    expect(code(() => t.rejoin(b, roomId))).toBe('RECOVERY_LIMIT');
  });

  it('budgets are per session: one member exhausting its own does not affect another', () => {
    const t = setup();
    const { roomId } = t.open();
    const b = t.mk();
    const c = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    t.rooms.joinPublic(c, roomId, mid(), pk(), pk());
    for (let i = 0; i < 3; i++) t.rejoin(b, roomId);
    expect(code(() => t.rejoin(b, roomId))).toBe('RECOVERY_LIMIT');
    expect(code(() => t.rejoin(c, roomId))).toBeUndefined();
  });
});

describe('room churn bucket and member-id reserve', () => {
  it('limits room-wide membership churn (joins and rejoins) and recovers as time passes', () => {
    const t = setup({ ROOM_CHURN_BURST: '4', ROOM_CHURN_PER_MIN: '60', REJOIN_BUDGET: '50' });
    const { roomId } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk()); // 1
    t.rejoin(b, roomId); // 2
    t.rejoin(b, roomId); // 3
    t.rejoin(b, roomId); // 4
    expect(code(() => t.rejoin(b, roomId))).toBe('RATE_LIMITED');
    expect(code(() => t.rooms.joinPublic(t.mk(), roomId, mid(), pk(), pk()))).toBe('RATE_LIMITED');
    t.clock.advance(1500); // 60/min = 1 per second
    expect(code(() => t.rejoin(b, roomId))).toBeUndefined();
  });

  it('never spends the reserved ids on recovery, so new members can still join', () => {
    const t = setup({
      MEMBER_ID_RESERVE: '250', // recovery may only use ids while fewer than 6 have been used
      REJOIN_BUDGET: '50',
      ROOM_CHURN_BURST: '1000',
    });
    const { roomId } = t.open(); // 1 id
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk()); // 2
    for (let i = 0; i < 4; i++) t.rejoin(b, roomId); // 3..6
    expect(t.room(roomId).usedMemberIds.size).toBe(6);
    expect(code(() => t.rejoin(b, roomId))).toBe('ROOM_FULL');
    expect(code(() => t.rooms.joinPublic(t.mk(), roomId, mid(), pk(), pk()))).toBeUndefined();
  });

  it('a single session can never consume more than budget + 1 ids per refill period', () => {
    const t = setup();
    const { roomId } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    for (let i = 0; i < 20; i++) code(() => t.rejoin(b, roomId));
    expect(t.room(roomId).usedMemberIds.size).toBe(2 + 3);
  });
});

describe('authorization and lifecycle of recovery state', () => {
  it('the leader cannot change identity (that would move leadership and rotate for everyone)', () => {
    const t = setup();
    const { roomId, leader } = t.open();
    t.rooms.joinPublic(t.mk(), roomId, mid(), pk(), pk());
    expect(code(() => t.rejoin(leader, roomId))).toBe('FORBIDDEN');
    expect(t.room(roomId).members.size).toBe(2);
  });

  it('private rooms cannot use it', () => {
    const t = setup();
    const a = t.mk();
    const b = t.mk();
    t.rooms.createPrivate(a, 'P'.repeat(22), Buffer.alloc(64).toString('base64url'), mid());
    expect(code(() => t.rejoin(b, 'P'.repeat(22)))).toBe('ROOM_NOT_FOUND');
  });

  it("a room-wide churn refusal does not spend the member's own budget", () => {
    const t = setup({ ROOM_CHURN_BURST: '2', ROOM_CHURN_PER_MIN: '60' });
    const { roomId } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk()); // churn 1
    t.rejoin(b, roomId); // churn 2, budget 3 -> 2
    expect(code(() => t.rejoin(b, roomId))).toBe('RATE_LIMITED');
    expect(code(() => t.rejoin(b, roomId))).toBe('RATE_LIMITED');
    t.clock.advance(5000);
    t.rejoin(b, roomId); // 2 -> 1
    t.clock.advance(5000);
    t.rejoin(b, roomId); // 1 -> 0
    t.clock.advance(5000);
    expect(code(() => t.rejoin(b, roomId))).toBe('RECOVERY_LIMIT');
  });

  it('session end or expiry removes the membership and its budget; the id is never reused', () => {
    const t = setup();
    const { roomId } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    t.rejoin(b, roomId);
    expect((t.room(roomId) as unknown as { rejoin: Map<string, unknown> }).rejoin.size).toBe(1);
    t.rooms.removeSession(b);
    expect((t.room(roomId) as unknown as { rejoin: Map<string, unknown> }).rejoin.size).toBe(0);
    expect(code(() => t.rejoin(b, roomId))).toBe('NOT_A_MEMBER');
    // A new session is a new identity with its own join and its own budget; it is not a continuation.
    const b2 = t.mk();
    t.rooms.joinPublic(b2, roomId, mid(), pk(), pk());
    for (let i = 0; i < 3; i++) t.rejoin(b2, roomId);
    expect(code(() => t.rejoin(b2, roomId))).toBe('RECOVERY_LIMIT');
  });

  it('room destruction erases membership, budgets and id bookkeeping', () => {
    const t = setup();
    const { roomId, leader } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    t.rejoin(b, roomId);
    const room = t.room(roomId);
    t.rooms.leave(b, roomId);
    t.rooms.leave(leader, roomId); // last member: the room closes
    expect(code(() => t.rejoin(b, roomId))).toBe('ROOM_NOT_FOUND');
    expect(room.usedMemberIds.size).toBe(0);
    expect((room as unknown as { rejoin: Map<string, unknown> }).rejoin.size).toBe(0);
  });

  it('room expiry by inactivity also ends recovery', () => {
    const t = setup({ ROOM_TTL_MS: '1000' });
    const { roomId } = t.open();
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    t.clock.advance(5000);
    t.rooms.sweep();
    expect(code(() => t.rejoin(b, roomId))).toBe('ROOM_NOT_FOUND');
  });
});
