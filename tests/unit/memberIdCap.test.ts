import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/server/clock.js';
import { ConfigError, loadConfig } from '../../src/server/config.js';
import type { RoomNotifier } from '../../src/server/services/roomService.js';
import { RoomError, RoomService } from '../../src/server/services/roomService.js';
import { SessionService } from '../../src/server/services/sessionService.js';

// Member ids are never reused within a room (audit M-1), so a room can admit only a bounded number of
// distinct ids over its life. These tests pin what happens at that bound.

const pk = (): string =>
  generateKeyPairSync('x25519')
    .publicKey.export({ format: 'der', type: 'spki' })
    .subarray(12)
    .toString('base64url');
let counter = 0;
const mid = (): string => `c${String(counter++).padStart(10, '0')}`.slice(0, 11);

function setup(env: Record<string, string> = {}) {
  const config = loadConfig({
    LOG_LEVEL: 'silent',
    MAX_MEMBER_IDS_PER_ROOM: '16',
    MEMBER_ID_RESERVE: '2',
    ROOM_CHURN_BURST: '1000',
    JOIN_BURST: '1000',
    ...env,
  });
  const clock = new FakeClock();
  const noop: RoomNotifier = {
    roster: () => undefined,
    message: () => undefined,
    signal: () => undefined,
    closed: () => undefined,
    expiredMessages: () => undefined,
  };
  const sessions = new SessionService(config, clock);
  const rooms = new RoomService(config, clock, noop);
  const mk = () => sessions.create().session;
  const code = (fn: () => unknown): string | undefined => {
    try {
      fn();
    } catch (err) {
      return err instanceof RoomError ? err.code : 'OTHER';
    }
    return undefined;
  };
  /** Joins and leaves with a fresh id each time, spending one id per round. */
  const churn = (roomId: string, rounds: number): void => {
    const s = mk();
    for (let i = 0; i < rounds; i++) {
      rooms.joinPublic(s, roomId, mid(), pk(), pk());
      rooms.leave(s, roomId);
    }
  };
  return { config, clock, rooms, mk, code, churn };
}

describe('member id cap', () => {
  it('is configurable, with a default of 256, and refuses nonsense', () => {
    expect(loadConfig({}).maxMemberIdsPerRoom).toBe(256);
    expect(loadConfig({ MAX_MEMBER_IDS_PER_ROOM: '1024' }).maxMemberIdsPerRoom).toBe(1024);
    expect(() => loadConfig({ MAX_MEMBER_IDS_PER_ROOM: '8' })).toThrow(ConfigError);
    expect(() => loadConfig({ MAX_MEMBER_IDS_PER_ROOM: '100000' })).toThrow(ConfigError);
    expect(() => loadConfig({ MAX_MEMBER_IDS_PER_ROOM: '20', MEMBER_ID_RESERVE: '20' })).toThrow(
      ConfigError,
    );
  });

  it('refuses new members with a clear ROOM_RETIRED once every id is spent', () => {
    const t = setup();
    const leader = t.mk();
    const { roomId } = t.rooms.createPublic(leader, 'T', true, mid(), pk(), pk()); // 1 id
    t.churn(roomId, 15); // 16 ids used in total
    expect(t.code(() => t.rooms.joinPublic(t.mk(), roomId, mid(), pk(), pk()))).toBe(
      'ROOM_RETIRED',
    );
  });

  it('keeps serving the members who are already inside', () => {
    const t = setup();
    const leader = t.mk();
    const { roomId } = t.rooms.createPublic(leader, 'T', true, mid(), pk(), pk());
    const b = t.mk();
    t.rooms.joinPublic(b, roomId, mid(), pk(), pk());
    t.churn(roomId, 14); // 1 + 1 + 14 = 16
    expect(t.code(() => t.rooms.joinPublic(t.mk(), roomId, mid(), pk(), pk()))).toBe(
      'ROOM_RETIRED',
    );
    expect(t.code(() => t.rooms.post(b, roomId, 'AAAA'))).toBeUndefined();
    expect(t.rooms.summaryFor(b).map((r) => r.roomId)).toContain(roomId);
  });

  it('drops a retired room from the public list but lists a room that still has ids', () => {
    const t = setup();
    const { roomId: dead } = t.rooms.createPublic(t.mk(), 'dead', true, mid(), pk(), pk());
    const { roomId: live } = t.rooms.createPublic(t.mk(), 'live', true, mid(), pk(), pk());
    t.churn(dead, 15);
    expect(t.rooms.listPublic().map((r) => r.roomId)).toEqual([live]);
  });

  it('does not confuse a full room (capacity) with a retired one', () => {
    const t = setup({ PUBLIC_ROOM_CAPACITY: '2' });
    const { roomId } = t.rooms.createPublic(t.mk(), 'T', true, mid(), pk(), pk());
    t.rooms.joinPublic(t.mk(), roomId, mid(), pk(), pk());
    expect(t.code(() => t.rooms.joinPublic(t.mk(), roomId, mid(), pk(), pk()))).toBe('ROOM_FULL');
  });

  it('a larger cap admits proportionally more churn before retiring', () => {
    const t = setup({ MAX_MEMBER_IDS_PER_ROOM: '64', MEMBER_ID_RESERVE: '4' });
    const { roomId } = t.rooms.createPublic(t.mk(), 'T', true, mid(), pk(), pk());
    t.churn(roomId, 40);
    expect(t.code(() => t.rooms.joinPublic(t.mk(), roomId, mid(), pk(), pk()))).toBeUndefined();
  });

  it('never reuses an id even at the bound (M-1 still holds)', () => {
    const t = setup();
    const { roomId } = t.rooms.createPublic(t.mk(), 'T', true, 'reuse000001', pk(), pk());
    expect(t.code(() => t.rooms.joinPublic(t.mk(), roomId, 'reuse000001', pk(), pk()))).toBe(
      'INVALID_PAYLOAD',
    );
  });
});
