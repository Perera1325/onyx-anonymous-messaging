import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { PRIVATE_ROOM_CAPACITY } from '../../shared/constants.js';
import type {
  RoomClosedReason,
  RoomKind,
  RoomSummary,
  RosterEntry,
  WireMessage,
} from '../../shared/protocol.js';
import type { Clock } from '../clock.js';
import type { Config } from '../config.js';
import { isUsableX25519Key } from './keyCheck.js';
import type { Session } from './sessionService.js';

export class RoomError extends Error {
  constructor(
    public readonly code:
      | 'JOIN_DENIED'
      | 'ROOM_NOT_FOUND'
      | 'ROOM_FULL'
      | 'ROOM_RETIRED'
      | 'RECOVERY_LIMIT'
      | 'RATE_LIMITED'
      | 'ROOM_EXISTS'
      | 'NOT_A_MEMBER'
      | 'FORBIDDEN'
      | 'CAPACITY'
      | 'INVALID_PAYLOAD',
    message: string = code,
  ) {
    super(message);
  }
}

interface Member {
  sessionId: string;
  memberId: string;
  order: number;
  boxPk?: string;
  signPk?: string;
}

interface StoredMessage {
  id: number;
  from: string;
  ts: number;
  expiresAt: number;
  envelope: string;
}

interface Room {
  readonly id: string;
  readonly kind: RoomKind;
  readonly title?: string;
  readonly listed: boolean;
  readonly capacity: number;
  readonly createdAt: number;
  lastActivity: number;
  nextOrder: number;
  nextMessageId: number;
  failedJoins: number;
  /** Private rooms only: BLAKE2b-512 of the join token. Zeroed on deletion. */
  verifier?: Buffer;
  members: Map<string, Member>; // keyed by session id
  /** Every member id ever used in this room: ids are never reused, so nobody can impersonate a departed member. */
  usedMemberIds: Set<string>;
  /** Room-wide membership churn bucket (joins and rejoins); limits rotations and id consumption. */
  churn: { tokens: number; updated: number };
  /** Per member session: remaining rejoins. Lives as long as the room, so reconnecting cannot reset it. */
  rejoin: Map<string, { tokens: number; updated: number }>;
  messages: StoredMessage[];
}

/** Receives side effects so the service itself stays free of any socket code. */
export interface RoomNotifier {
  roster(room: RoomView): void;
  message(room: RoomView, msg: WireMessage, senderSessionId: string): void;
  signal(roomId: string, toSessionId: string, from: string, payload: string): void;
  closed(roomId: string, sessionIds: string[], reason: RoomClosedReason): void;
  expiredMessages(roomId: string, sessionIds: string[], upToId: number): void;
}

export interface RoomView {
  roomId: string;
  kind: RoomKind;
  leader: string;
  members: RosterEntry[];
  sessionIds: string[];
  expiresAt: number;
}

export interface JoinResult {
  expiresAt: number;
}

const blake2b512 = (data: Buffer): Buffer => createHash('blake2b512').update(data).digest();

export class RoomService {
  private readonly rooms = new Map<string, Room>();
  private totalMessages = 0;
  /** session id -> ids of rooms it is currently a member of (no secrets, ids only). */
  private readonly sessionRooms = new Map<string, Set<string>>();

  constructor(
    private readonly cfg: Pick<
      Config,
      | 'roomTtlMs'
      | 'messageTtlMs'
      | 'maxRooms'
      | 'maxMessagesPerRoom'
      | 'maxTotalMessages'
      | 'maxFailedJoins'
      | 'publicRoomCapacity'
      | 'rejoinBudget'
      | 'rejoinRefillMs'
      | 'roomChurn'
      | 'memberIdReserve'
      | 'maxMemberIdsPerRoom'
    >,
    private readonly clock: Clock,
    private readonly notifier: RoomNotifier,
  ) {}

  // ---------------------------------------------------------------- creation / joining

  createPrivate(
    session: Session,
    roomId: string,
    joinVerifierB64: string,
    memberId: string,
  ): JoinResult {
    const verifier = Buffer.from(joinVerifierB64, 'base64url');
    if (verifier.length !== 64) throw new RoomError('INVALID_PAYLOAD', 'verifier size');
    this.assertCanCreate(roomId);
    const room = this.newRoom(roomId, 'private', PRIVATE_ROOM_CAPACITY, true);
    room.verifier = verifier;
    this.addMember(room, session, memberId);
    this.rooms.set(roomId, room);
    this.publishRoster(room);
    return { expiresAt: this.roomExpiry(room) };
  }

  joinPrivate(
    session: Session,
    roomId: string,
    joinTokenB64: string,
    memberId: string,
  ): JoinResult {
    const room = this.rooms.get(roomId);
    // One generic error for unknown room / wrong token / full room so a prober learns nothing.
    if (!room || room.kind !== 'private' || !room.verifier) throw new RoomError('JOIN_DENIED');
    const token = Buffer.from(joinTokenB64, 'base64url');
    const ok = token.length === 32 && timingSafeEqual(blake2b512(token), room.verifier);
    token.fill(0);
    if (!ok) {
      room.failedJoins += 1;
      if (room.failedJoins >= this.cfg.maxFailedJoins) this.close(room, 'locked');
      throw new RoomError('JOIN_DENIED');
    }
    if (room.members.size >= room.capacity || room.members.has(session.id)) {
      throw new RoomError('JOIN_DENIED');
    }
    this.addMember(room, session, memberId);
    this.touch(room);
    this.publishRoster(room);
    return { expiresAt: this.roomExpiry(room) };
  }

  createPublic(
    session: Session,
    title: string,
    listed: boolean,
    memberId: string,
    boxPk: string,
    signPk: string,
  ): JoinResult & { roomId: string } {
    const roomId = randomBytes(16).toString('base64url');
    this.assertCanCreate(roomId);
    const room = this.newRoom(roomId, 'public', this.cfg.publicRoomCapacity, listed, title);
    this.addMember(room, session, memberId, boxPk, signPk);
    this.rooms.set(roomId, room);
    this.publishRoster(room);
    return { roomId, expiresAt: this.roomExpiry(room) };
  }

  joinPublic(
    session: Session,
    roomId: string,
    memberId: string,
    boxPk: string,
    signPk: string,
  ): JoinResult {
    const room = this.rooms.get(roomId);
    if (!room || room.kind !== 'public') throw new RoomError('ROOM_NOT_FOUND');
    if (room.members.has(session.id)) throw new RoomError('FORBIDDEN', 'already a member');
    if (room.members.size >= room.capacity) throw new RoomError('ROOM_FULL');
    this.takeChurn(room);
    this.addMember(room, session, memberId, boxPk, signPk);
    this.touch(room);
    this.publishRoster(room);
    return { expiresAt: this.roomExpiry(room) };
  }

  /**
   * Key recovery for a member that never received its group key: atomically replaces the session's
   * identity (one roster change, so one rotation) instead of leave + join (two). It cannot create a
   * duplicate or stale membership, is bounded per session and room by a slowly refilling budget that
   * lives with the room (a reconnect does not reset it), counts against the room churn bucket, and never
   * uses the last `memberIdReserve` member ids, which stay available for new joiners.
   */
  rejoinPublic(
    session: Session,
    roomId: string,
    memberId: string,
    boxPk: string,
    signPk: string,
  ): JoinResult {
    const room = this.rooms.get(roomId);
    if (!room || room.kind !== 'public') throw new RoomError('ROOM_NOT_FOUND');
    const old = room.members.get(session.id);
    if (!old) throw new RoomError('NOT_A_MEMBER');
    if (room.usedMemberIds.size >= this.cfg.maxMemberIdsPerRoom - this.cfg.memberIdReserve) {
      throw new RoomError('ROOM_FULL');
    }
    // Changing identity would hand leadership to the next member and rotate for everyone. A leader always
    // holds its own key, so it has no recovery to do.
    if (this.leaderOf(room)?.sessionId === session.id) throw new RoomError('FORBIDDEN');
    this.takeRejoin(room, session.id);
    try {
      this.takeChurn(room);
    } catch (err) {
      const st = room.rejoin.get(session.id);
      if (st) st.tokens += 1; // a room-wide refusal must not also spend this member's own budget
      throw err;
    }
    room.members.delete(session.id);
    try {
      this.addMember(room, session, memberId, boxPk, signPk);
    } catch (err) {
      room.members.set(session.id, old); // fail closed: keep the previous membership untouched
      throw err;
    }
    this.touch(room);
    this.publishRoster(room);
    return { expiresAt: this.roomExpiry(room) };
  }

  private takeChurn(room: Room): void {
    const b = this.cfg.roomChurn;
    const now = this.clock.now();
    room.churn.tokens = Math.min(
      b.burst,
      room.churn.tokens + ((now - room.churn.updated) / 1000) * b.refillPerSec,
    );
    room.churn.updated = now;
    if (room.churn.tokens < 1) throw new RoomError('RATE_LIMITED');
    room.churn.tokens -= 1;
  }

  private takeRejoin(room: Room, sessionId: string): void {
    const now = this.clock.now();
    let st = room.rejoin.get(sessionId);
    if (!st) {
      st = { tokens: this.cfg.rejoinBudget, updated: now };
      room.rejoin.set(sessionId, st);
    }
    st.tokens = Math.min(
      this.cfg.rejoinBudget,
      st.tokens + (now - st.updated) / this.cfg.rejoinRefillMs,
    );
    st.updated = now;
    if (st.tokens < 1) throw new RoomError('RECOVERY_LIMIT');
    st.tokens -= 1;
  }

  listPublic(): RoomSummary[] {
    const out: RoomSummary[] = [];
    for (const r of this.rooms.values()) {
      // A room whose ids are spent can never admit anyone again: do not offer it to new users.
      if (r.kind === 'public' && r.listed && r.usedMemberIds.size < this.cfg.maxMemberIdsPerRoom) {
        out.push({
          roomId: r.id,
          kind: 'public',
          ...(r.title ? { title: r.title } : {}),
          members: r.members.size,
          capacity: r.capacity,
        });
      }
    }
    return out.slice(0, 100);
  }

  summaryFor(session: Session): RoomSummary[] {
    const out: RoomSummary[] = [];
    for (const id of this.sessionRooms.get(session.id) ?? []) {
      const r = this.rooms.get(id);
      if (r) {
        out.push({
          roomId: r.id,
          kind: r.kind,
          ...(r.title ? { title: r.title } : {}),
          members: r.members.size,
          capacity: r.capacity,
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- membership changes

  leave(session: Session, roomId: string, reason: RoomClosedReason = 'left'): void {
    const room = this.requireMember(session, roomId);
    this.removeMember(room, session, reason);
  }

  kick(session: Session, roomId: string, targetMemberId: string): void {
    const room = this.requireMember(session, roomId);
    if (room.kind !== 'public') throw new RoomError('FORBIDDEN');
    const leader = this.leaderOf(room);
    if (!leader || leader.sessionId !== session.id) throw new RoomError('FORBIDDEN', 'not leader');
    const target = [...room.members.values()].find((m) => m.memberId === targetMemberId);
    if (!target || target.sessionId === session.id) throw new RoomError('NOT_A_MEMBER');
    this.notifier.closed(room.id, [target.sessionId], 'removed');
    room.members.delete(target.sessionId);
    this.forgetRoom(target.sessionId, room.id);
    this.touch(room);
    this.publishRoster(room);
  }

  /** Ends a session's participation everywhere (disconnect grace elapsed, expiry, or revocation). */
  removeSession(session: Session, reason: RoomClosedReason = 'session_ended'): void {
    for (const roomId of [...(this.sessionRooms.get(session.id) ?? [])]) {
      const room = this.rooms.get(roomId);
      if (room && room.members.has(session.id)) this.removeMember(room, session, reason);
      room?.rejoin.delete(session.id); // the session id is never reused
    }
    this.sessionRooms.delete(session.id);
  }

  /** After a reconnect: send the session the current roster of each of its rooms. */
  republishRosters(session: Session): void {
    for (const roomId of this.sessionRooms.get(session.id) ?? []) {
      const room = this.rooms.get(roomId);
      if (room) this.notifier.roster({ ...this.view(room), sessionIds: [session.id] });
    }
  }

  // ---------------------------------------------------------------- messaging

  relaySignal(session: Session, roomId: string, toMemberId: string, payload: string): void {
    const room = this.requireMember(session, roomId);
    const sender = room.members.get(session.id);
    if (!sender) throw new RoomError('NOT_A_MEMBER');
    // Public rooms: only the leader may distribute group keys.
    if (room.kind === 'public' && this.leaderOf(room)?.sessionId !== session.id) {
      throw new RoomError('FORBIDDEN', 'only the leader may signal');
    }
    const target = [...room.members.values()].find((m) => m.memberId === toMemberId);
    if (!target || target.sessionId === session.id) throw new RoomError('NOT_A_MEMBER');
    this.touch(room);
    this.notifier.signal(room.id, target.sessionId, sender.memberId, payload);
  }

  post(session: Session, roomId: string, envelope: string): { id: number; expiresAt: number } {
    const room = this.requireMember(session, roomId);
    const sender = room.members.get(session.id);
    if (!sender) throw new RoomError('NOT_A_MEMBER');
    if (room.kind === 'private' && room.members.size < 2) {
      // Nothing to deliver to yet and no key exchange could have completed.
      throw new RoomError('FORBIDDEN', 'peer not present');
    }
    if (this.totalMessages >= this.cfg.maxTotalMessages) this.purgeExpired();
    if (this.totalMessages >= this.cfg.maxTotalMessages) throw new RoomError('CAPACITY');
    const now = this.clock.now();
    const msg: StoredMessage = {
      id: room.nextMessageId++,
      from: sender.memberId,
      ts: now,
      expiresAt: now + this.cfg.messageTtlMs,
      envelope,
    };
    room.messages.push(msg);
    this.totalMessages += 1;
    while (room.messages.length > this.cfg.maxMessagesPerRoom) {
      room.messages.shift();
      this.totalMessages -= 1;
    }
    this.touch(room);
    this.notifier.message(this.view(room), this.toWire(room.id, msg), session.id);
    return { id: msg.id, expiresAt: msg.expiresAt };
  }

  messagesAfter(session: Session, roomId: string, afterId: number): WireMessage[] {
    const room = this.requireMember(session, roomId);
    const now = this.clock.now();
    return room.messages
      .filter((m) => m.id > afterId && m.expiresAt > now)
      .map((m) => this.toWire(room.id, m));
  }

  // ---------------------------------------------------------------- expiry and cleanup

  /** Deletes expired messages and rooms. Called by the sweeper and lazily when capacity is hit. */
  sweep(): { rooms: number; messages: number } {
    const before = this.totalMessages;
    const closedRooms = this.closeExpiredRooms();
    this.purgeExpired();
    return { rooms: closedRooms, messages: before - this.totalMessages };
  }

  private closeExpiredRooms(): number {
    const now = this.clock.now();
    let n = 0;
    for (const room of [...this.rooms.values()]) {
      if (now - room.lastActivity >= this.cfg.roomTtlMs) {
        this.close(room, 'expired');
        n += 1;
      }
    }
    return n;
  }

  private purgeExpired(): void {
    const now = this.clock.now();
    for (const room of this.rooms.values()) {
      let removed = 0;
      let lastId = 0;
      while (room.messages[0] && room.messages[0].expiresAt <= now) {
        lastId = room.messages[0].id;
        room.messages.shift();
        removed += 1;
      }
      if (removed > 0) {
        this.totalMessages -= removed;
        this.notifier.expiredMessages(room.id, [...room.members.keys()], lastId);
      }
    }
  }

  /** Drops every room and message (graceful shutdown). */
  destroy(): void {
    for (const room of [...this.rooms.values()]) this.close(room, 'shutdown');
    this.rooms.clear();
    this.totalMessages = 0;
  }

  get stats(): { rooms: number; messages: number } {
    return { rooms: this.rooms.size, messages: this.totalMessages };
  }

  /** Test/diagnostic hook: does the room still exist? */
  hasRoom(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  // ---------------------------------------------------------------- internals

  private assertCanCreate(roomId: string): void {
    if (this.rooms.has(roomId)) throw new RoomError('ROOM_EXISTS');
    if (this.rooms.size >= this.cfg.maxRooms) {
      this.closeExpiredRooms();
      if (this.rooms.size >= this.cfg.maxRooms) throw new RoomError('CAPACITY');
    }
  }

  private newRoom(
    id: string,
    kind: RoomKind,
    capacity: number,
    listed: boolean,
    title?: string,
  ): Room {
    const now = this.clock.now();
    return {
      id,
      kind,
      ...(title ? { title } : {}),
      listed,
      capacity,
      createdAt: now,
      lastActivity: now,
      nextOrder: 1,
      nextMessageId: 1,
      failedJoins: 0,
      members: new Map(),
      usedMemberIds: new Set(),
      churn: { tokens: this.cfg.roomChurn.burst, updated: now },
      rejoin: new Map(),
      messages: [],
    };
  }

  private addMember(
    room: Room,
    session: Session,
    memberId: string,
    boxPk?: string,
    signPk?: string,
  ): void {
    if (room.usedMemberIds.has(memberId))
      throw new RoomError('INVALID_PAYLOAD', 'member id in use');
    if (room.usedMemberIds.size >= this.cfg.maxMemberIdsPerRoom)
      throw new RoomError('ROOM_RETIRED');
    if (boxPk !== undefined && !isUsableX25519Key(boxPk)) {
      throw new RoomError('INVALID_PAYLOAD', 'unusable public key');
    }
    room.usedMemberIds.add(memberId);
    room.members.set(session.id, {
      sessionId: session.id,
      memberId,
      order: room.nextOrder++,
      ...(boxPk ? { boxPk } : {}),
      ...(signPk ? { signPk } : {}),
    });
    let set = this.sessionRooms.get(session.id);
    if (!set) this.sessionRooms.set(session.id, (set = new Set()));
    set.add(room.id);
  }

  private removeMember(room: Room, session: Session, reason: RoomClosedReason): void {
    room.members.delete(session.id);
    this.forgetRoom(session.id, room.id);
    if (reason === 'left' || reason === 'session_ended') {
      this.notifier.closed(room.id, [session.id], reason);
    }
    if (room.kind === 'private' || room.members.size === 0) {
      // A one-to-one room is a one-shot rendezvous: it ends as soon as either side goes.
      this.close(room, room.members.size === 0 ? reason : 'peer_left');
      return;
    }
    this.touch(room);
    this.publishRoster(room);
  }

  /** Closes a room: notifies remaining members, then erases its contents. */
  private close(room: Room, reason: RoomClosedReason): void {
    this.notifier.closed(room.id, [...room.members.keys()], reason);
    for (const sessionId of room.members.keys()) this.forgetRoom(sessionId, room.id);
    this.totalMessages -= room.messages.length;
    for (const m of room.messages) m.envelope = '';
    room.messages.length = 0;
    room.verifier?.fill(0);
    delete room.verifier;
    room.members.clear();
    room.rejoin.clear();
    room.usedMemberIds.clear();
    this.rooms.delete(room.id);
  }

  private forgetRoom(sessionId: string, roomId: string): void {
    const set = this.sessionRooms.get(sessionId);
    set?.delete(roomId);
    if (set?.size === 0) this.sessionRooms.delete(sessionId);
  }

  private requireMember(session: Session, roomId: string): Room {
    const room = this.rooms.get(roomId);
    if (!room || !room.members.has(session.id)) throw new RoomError('NOT_A_MEMBER');
    return room;
  }

  private leaderOf(room: Room): Member | undefined {
    let leader: Member | undefined;
    for (const m of room.members.values()) if (!leader || m.order < leader.order) leader = m;
    return leader;
  }

  private touch(room: Room): void {
    room.lastActivity = this.clock.now();
  }

  private roomExpiry(room: Room): number {
    return room.lastActivity + this.cfg.roomTtlMs;
  }

  private view(room: Room): RoomView {
    const members = [...room.members.values()]
      .sort((a, b) => a.order - b.order)
      .map<RosterEntry>((m) => ({
        memberId: m.memberId,
        order: m.order,
        ...(m.boxPk ? { boxPk: m.boxPk } : {}),
        ...(m.signPk ? { signPk: m.signPk } : {}),
      }));
    return {
      roomId: room.id,
      kind: room.kind,
      leader: members[0]?.memberId ?? '',
      members,
      sessionIds: [...room.members.keys()],
      expiresAt: this.roomExpiry(room),
    };
  }

  private publishRoster(room: Room): void {
    this.notifier.roster(this.view(room));
  }

  private toWire(roomId: string, m: StoredMessage): WireMessage {
    return {
      roomId,
      id: m.id,
      from: m.from,
      ts: m.ts,
      expiresAt: m.expiresAt,
      envelope: m.envelope,
    };
  }
}
