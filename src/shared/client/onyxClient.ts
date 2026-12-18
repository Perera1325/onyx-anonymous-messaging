import type { Socket } from 'socket.io-client';
import { DEFAULT_MAX_TEXT_CHARS } from '../constants.js';
import type { ErrorCode } from '../constants.js';
import {
  GroupChannel,
  generateGroupIdentity,
  groupIdentityPublic,
} from '../crypto/groupChannel.js';
import type { GroupIdentity } from '../crypto/groupChannel.js';
import { deriveInviteKeys, generateInviteSecret, joinVerifierFor } from '../crypto/kdf.js';
import { PrivateChannel } from '../crypto/privateChannel.js';
import type { Sodium } from '../crypto/sodium.js';
import { CryptoError, fromB64, loadSodium, toB64 } from '../crypto/sodium.js';
import type {
  ClientToServerEvents,
  RoomClosedReason,
  RoomKind,
  RoomSummary,
  RosterEntry,
  ServerToClientEvents,
  SessionInfo,
  WireMessage,
} from '../protocol.js';

export type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export class OnyxError extends Error {
  constructor(
    public readonly code: ErrorCode | 'TIMEOUT' | 'CRYPTO' | 'USAGE',
    message: string,
  ) {
    super(message);
  }
}

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'expired' | 'closed';

export interface ChatMessage {
  roomId: string;
  id: number;
  from: string;
  text: string;
  ts: number;
  expiresAt: number;
  own: boolean;
}

export interface RoomSnapshot {
  roomId: string;
  kind: RoomKind;
  title?: string;
  selfId: string;
  members: RosterEntry[];
  leader: string;
  /** True once messages can be sent (peer key confirmed / group key installed). */
  secure: boolean;
  verification?: string;
  expiresAt: number;
}

export interface ClientEvents {
  status: { state: ConnectionState };
  room: RoomSnapshot;
  message: ChatMessage;
  expired: { roomId: string; upToId: number };
  closed: { roomId: string; reason: RoomClosedReason };
  notice: { roomId?: string; level: 'info' | 'error'; text: string };
}

type Handler<T> = (e: T) => void;

interface RoomState {
  roomId: string;
  kind: RoomKind;
  title?: string;
  selfId: string;
  roster: RosterEntry[];
  leader: string;
  expiresAt: number;
  lastId: number;
  priv?: {
    channel: PrivateChannel;
    handshakeSent: boolean;
    confirmSent: boolean;
    confirmed: boolean;
  };
  group?: GroupChannel<{ id: number; ts: number; expiresAt: number }>;
  /** Key-recovery state; survives reconnects, cleared when a key arrives. */
  recovery?: { attempts: number; stopped: boolean };
}

// How long to wait for a server acknowledgement. Configurable because Tor rendezvous/circuit setup is far
// slower than clearnet. It is only a liveness bound, not a security control, and is clamped so it can
// neither be disabled (a hung request would never fail) nor made absurdly long.
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MIN_REQUEST_TIMEOUT_MS = 2_000;
const MAX_REQUEST_TIMEOUT_MS = 120_000;
// A public-room member without a group key waits this long before re-joining to request a new one.
const DEFAULT_KEY_WAIT_MS = 20_000;
const MIN_KEY_WAIT_MS = 500;
const MAX_KEY_WAIT_MS = 300_000;
const MAX_KEY_ATTEMPTS = 3;
export interface OnyxClientOptions {
  requestTimeoutMs?: number;
  keyWaitMs?: number;
}
const MAX_EARLY_EVENTS = 32;

/**
 * Protocol client used by the browser UI and by the integration tests. It owns every key (in memory
 * only), performs all encryption/decryption, and talks to the relay through the typed Socket.IO API.
 */
export class OnyxClient {
  private readonly rooms = new Map<string, RoomState>();
  private readonly listeners = new Map<keyof ClientEvents, Set<Handler<never>>>();
  private readonly early: { roomId: string; run: () => void }[] = [];
  private token?: string;
  private everConnected = false;
  private disposed = false;
  private readonly requestTimeoutMs: number;
  private readonly keyWaitMs: number;
  private readonly keyWatch = new Map<string, { timer: ReturnType<typeof setTimeout> }>();

  private constructor(
    private readonly s: Sodium,
    private readonly socket: ClientSocket,
    private readonly maxTextChars: number,
    options: OnyxClientOptions = {},
  ) {
    const t = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.requestTimeoutMs = Number.isFinite(t)
      ? Math.min(MAX_REQUEST_TIMEOUT_MS, Math.max(MIN_REQUEST_TIMEOUT_MS, t))
      : DEFAULT_REQUEST_TIMEOUT_MS;
    const k = options.keyWaitMs ?? DEFAULT_KEY_WAIT_MS;
    this.keyWaitMs = Number.isFinite(k)
      ? Math.min(MAX_KEY_WAIT_MS, Math.max(MIN_KEY_WAIT_MS, k))
      : DEFAULT_KEY_WAIT_MS;
    socket.on('connect', () => {
      if (this.disposed) return;
      if (this.token && this.everConnected) void this.resume();
    });
    socket.on('disconnect', () => {
      if (!this.disposed && this.token) this.emit('status', { state: 'reconnecting' });
    });
    socket.on('session:expired', () => this.handleSessionLost());
    socket.on('server:shutdown', () =>
      this.emit('notice', { level: 'info', text: 'Server is shutting down.' }),
    );
    socket.on('room:members', (e) => this.routeEvent(e.roomId, () => this.onRoster(e)));
    socket.on('room:signal', (e) => this.routeEvent(e.roomId, () => this.onSignal(e)));
    socket.on('msg:new', (m) => this.routeEvent(m.roomId, () => this.onWireMessage(m)));
    socket.on('msg:expired', (e) => this.emit('expired', e));
    socket.on('room:closed', (e) => this.onClosed(e.roomId, e.reason));
  }

  static async create(
    socket: ClientSocket,
    maxTextChars = DEFAULT_MAX_TEXT_CHARS,
    options: OnyxClientOptions = {},
  ): Promise<OnyxClient> {
    return new OnyxClient(await loadSodium(), socket, maxTextChars, options);
  }

  // ---------------------------------------------------------------- events

  on<K extends keyof ClientEvents>(type: K, fn: Handler<ClientEvents[K]>): () => void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn as Handler<never>);
    return () => set.delete(fn as Handler<never>);
  }

  private emit<K extends keyof ClientEvents>(type: K, payload: ClientEvents[K]): void {
    for (const fn of this.listeners.get(type) ?? []) (fn as Handler<ClientEvents[K]>)(payload);
  }

  // ---------------------------------------------------------------- session

  async start(): Promise<SessionInfo> {
    this.emit('status', { state: 'connecting' });
    await this.whenConnected();
    const info = await this.request('session:start');
    this.token = info.token;
    this.everConnected = true;
    this.emit('status', { state: 'connected' });
    return info;
  }

  private whenConnected(): Promise<void> {
    if (this.socket.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new OnyxError('TIMEOUT', 'connection timed out')),
        this.requestTimeoutMs,
      );
      this.socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.connect();
    });
  }

  private async resume(): Promise<void> {
    try {
      const res = await this.request('session:resume', { token: this.token as string });
      this.emit('status', { state: 'connected' });
      const live = new Set(res.rooms.map((r) => r.roomId));
      for (const roomId of [...this.rooms.keys()])
        if (!live.has(roomId)) this.dropRoom(roomId, 'expired');
      for (const room of this.rooms.values()) await this.sync(room);
      // Key updates sent while we were offline are not re-sent by the leader.
      for (const room of this.rooms.values()) this.watchGroupKey(room.roomId);
    } catch {
      this.handleSessionLost();
    }
  }

  private async sync(room: RoomState): Promise<void> {
    const { messages } = await this.request('msg:sync', {
      roomId: room.roomId,
      afterId: room.lastId,
    });
    for (const m of messages) this.onWireMessage(m);
  }

  private handleSessionLost(): void {
    this.token = undefined;
    for (const roomId of [...this.rooms.keys()]) this.dropRoom(roomId, 'session_ended');
    this.emit('status', { state: 'expired' });
    this.socket.disconnect();
  }

  /** Revokes the session on the server and erases all local keys and state. */
  async endSession(): Promise<void> {
    try {
      if (this.token && this.socket.connected) await this.request('session:end');
    } finally {
      this.dispose();
    }
  }

  /** Local teardown: wipes keys and listeners. Does not require the server. */
  dispose(): void {
    this.disposed = true;
    for (const roomId of [...this.rooms.keys()]) this.dropRoom(roomId);
    this.token = undefined;
    this.early.length = 0;
    this.emit('status', { state: 'closed' });
    this.listeners.clear();
    this.socket.disconnect();
  }

  // ---------------------------------------------------------------- private rooms

  /** Creates a one-to-one room. The returned secret is the invitation: share it out of band. */
  async createPrivateRoom(): Promise<{ roomId: string; inviteSecret: string }> {
    const s = this.s;
    const secret = generateInviteSecret(s);
    const keys = deriveInviteKeys(s, secret);
    const selfId = this.newMemberId();
    const channel = new PrivateChannel(s, {
      roomId: keys.roomId,
      role: 'creator',
      selfId,
      macKey: keys.macKey,
      pskKey: keys.pskKey,
    });
    this.registerRoom({
      roomId: keys.roomId,
      kind: 'private',
      selfId,
      roster: [],
      leader: '',
      expiresAt: 0,
      lastId: 0,
      priv: { channel, handshakeSent: false, confirmSent: false, confirmed: false },
    });
    try {
      const res = await this.request('room:createPrivate', {
        roomId: keys.roomId,
        joinVerifier: joinVerifierFor(s, keys.joinToken),
        memberId: selfId,
      });
      this.touchExpiry(keys.roomId, res.expiresAt);
    } catch (err) {
      this.dropRoom(keys.roomId);
      throw err;
    } finally {
      s.memzero(keys.joinToken);
    }
    const inviteSecret = toB64(s, secret);
    s.memzero(secret);
    this.flushEarly(keys.roomId);
    return { roomId: keys.roomId, inviteSecret };
  }

  async joinPrivateRoom(inviteSecret: string): Promise<{ roomId: string }> {
    const s = this.s;
    let secret: Uint8Array;
    try {
      secret = fromB64(s, inviteSecret.trim());
    } catch {
      throw new OnyxError('USAGE', 'The invitation is not valid.');
    }
    if (secret.length !== 32) throw new OnyxError('USAGE', 'The invitation is not valid.');
    const keys = deriveInviteKeys(s, secret);
    s.memzero(secret);
    const selfId = this.newMemberId();
    const channel = new PrivateChannel(s, {
      roomId: keys.roomId,
      role: 'joiner',
      selfId,
      macKey: keys.macKey,
      pskKey: keys.pskKey,
    });
    this.registerRoom({
      roomId: keys.roomId,
      kind: 'private',
      selfId,
      roster: [],
      leader: '',
      expiresAt: 0,
      lastId: 0,
      priv: { channel, handshakeSent: false, confirmSent: false, confirmed: false },
    });
    try {
      const res = await this.request('room:joinPrivate', {
        roomId: keys.roomId,
        joinToken: toB64(s, keys.joinToken),
        memberId: selfId,
      });
      this.touchExpiry(keys.roomId, res.expiresAt);
    } catch (err) {
      this.dropRoom(keys.roomId);
      throw err;
    } finally {
      s.memzero(keys.joinToken);
    }
    this.flushEarly(keys.roomId);
    return { roomId: keys.roomId };
  }

  // ---------------------------------------------------------------- public rooms

  async listPublicRooms(): Promise<RoomSummary[]> {
    return (await this.request('room:listPublic')).rooms;
  }

  async createPublicRoom(title: string, listed = true): Promise<{ roomId: string }> {
    const identity = generateGroupIdentity(this.s);
    const selfId = this.newMemberId();
    const res = await this.request('room:createPublic', {
      title,
      listed,
      memberId: selfId,
      ...groupIdentityPublic(this.s, identity),
    });
    this.registerGroupRoom(res.roomId, selfId, identity, title);
    this.touchExpiry(res.roomId, res.expiresAt);
    this.flushEarly(res.roomId);
    return { roomId: res.roomId };
  }

  async joinPublicRoom(roomId: string, title?: string): Promise<void> {
    const identity = generateGroupIdentity(this.s);
    const selfId = this.newMemberId();
    // Register first: the roster event may be delivered before the acknowledgement.
    this.registerGroupRoom(roomId, selfId, identity, title);
    try {
      const res = await this.request('room:joinPublic', {
        roomId,
        memberId: selfId,
        ...groupIdentityPublic(this.s, identity),
      });
      this.touchExpiry(roomId, res.expiresAt);
    } catch (err) {
      this.dropRoom(roomId);
      // After a timeout the server may still have admitted us; leave so no orphan member is left behind.
      if (err instanceof OnyxError && err.code === 'TIMEOUT') {
        void this.request('room:leave', { roomId }).catch(() => undefined);
      }
      throw err;
    }
    this.flushEarly(roomId);
    this.watchGroupKey(roomId);
  }

  /**
   * The leader sends each epoch key exactly once, so a key update lost in transit (a dropped connection,
   * a circuit failure) would leave this member waiting forever. After a grace period we re-join with a
   * fresh identity: that roster change makes the leader distribute a new key. Uses only the existing
   * leave/join requests; no new cryptography.
   */
  private watchGroupKey(roomId: string): void {
    this.unwatchGroupKey(roomId);
    const room = this.rooms.get(roomId);
    if (this.disposed || !room?.group || room.group.ready || room.recovery?.stopped) return;
    const timer = setTimeout(() => void this.recoverGroupKey(roomId), this.keyWaitMs);
    this.keyWatch.set(roomId, { timer });
  }

  private unwatchGroupKey(roomId: string): void {
    const w = this.keyWatch.get(roomId);
    if (w) clearTimeout(w.timer);
    this.keyWatch.delete(roomId);
  }

  /**
   * The attempt budget lives on the room (not in a timer closure), so a reconnect or resume cannot reset
   * it; it is cleared only when a key actually arrives. The server enforces its own persistent budget for
   * the session in the room, so a client that ignores this one is still bounded (audit M-9).
   */
  private stopRecovery(room: RoomState, text: string): void {
    room.recovery = { attempts: room.recovery?.attempts ?? MAX_KEY_ATTEMPTS, stopped: true };
    this.emit('notice', { roomId: room.roomId, level: 'error', text });
  }

  private async recoverGroupKey(roomId: string): Promise<void> {
    this.keyWatch.delete(roomId);
    const room = this.rooms.get(roomId);
    if (this.disposed || !room?.group || room.group.ready || room.recovery?.stopped) return;
    if (!this.socket.connected) {
      this.watchGroupKey(roomId); // offline: look again later, after the resume
      return;
    }
    const attempts = room.recovery?.attempts ?? 0;
    if (attempts >= MAX_KEY_ATTEMPTS) {
      this.stopRecovery(room, 'The group key did not arrive. Leave the room and join again.');
      return;
    }
    room.recovery = { attempts: attempts + 1, stopped: false }; // counted before the request, so failures count
    this.emit('notice', {
      roomId,
      level: 'info',
      text: 'The group key did not arrive. Rejoining to request a new one.',
    });
    try {
      await this.rejoinPublic(room);
    } catch (err) {
      if (this.rooms.get(roomId) !== room || this.disposed) return; // already gone
      const code = err instanceof OnyxError ? err.code : 'INTERNAL';
      if (
        code === 'RECOVERY_LIMIT' ||
        code === 'ROOM_FULL' ||
        code === 'ROOM_RETIRED' ||
        code === 'FORBIDDEN'
      ) {
        this.stopRecovery(room, 'The group key did not arrive. Leave the room and join again.');
      } else if (code === 'RATE_LIMITED') {
        this.watchGroupKey(roomId); // temporary; the attempt stays counted
      } else if (code === 'TIMEOUT') {
        // The server may or may not have applied it. Leaving removes whichever identity it holds.
        void this.request('room:leave', { roomId }).catch(() => undefined);
        this.dropRoom(roomId, 'removed');
      } else {
        this.dropRoom(roomId, 'removed');
      }
      return;
    }
    this.watchGroupKey(roomId);
  }

  /** Atomic server-side replacement of this session's identity (one roster change, no leave/join gap). */
  private async rejoinPublic(room: RoomState): Promise<void> {
    const previous = {
      selfId: room.selfId,
      roster: room.roster,
      leader: room.leader,
      group: room.group,
    };
    const identity = generateGroupIdentity(this.s);
    const selfId = this.newMemberId();
    // The new identity is installed before the request: the server publishes the roster (and the leader
    // may answer) before our acknowledgement arrives.
    room.selfId = selfId;
    room.roster = [];
    room.leader = '';
    room.group = new GroupChannel(this.s, room.roomId, selfId, identity);
    try {
      const res = await this.request('room:rejoinPublic', {
        roomId: room.roomId,
        memberId: selfId,
        ...groupIdentityPublic(this.s, identity),
      });
      previous.group?.destroy();
      this.touchExpiry(room.roomId, res.expiresAt);
      this.emit('room', this.toSnapshot(room));
    } catch (err) {
      if (err instanceof OnyxError && err.code !== 'TIMEOUT') {
        // Refused outright: the server kept the old identity, so keep using it.
        room.group.destroy();
        room.selfId = previous.selfId;
        room.roster = previous.roster;
        room.leader = previous.leader;
        if (previous.group) room.group = previous.group;
      }
      throw err;
    }
  }

  async kick(roomId: string, memberId: string): Promise<void> {
    await this.request('room:kick', { roomId, memberId });
  }

  private registerGroupRoom(
    roomId: string,
    selfId: string,
    identity: GroupIdentity,
    title?: string,
  ): void {
    this.registerRoom({
      roomId,
      kind: 'public',
      ...(title ? { title } : {}),
      selfId,
      roster: [],
      leader: '',
      expiresAt: 0,
      lastId: 0,
      group: new GroupChannel(this.s, roomId, selfId, identity),
    });
  }

  // ---------------------------------------------------------------- messaging

  async send(roomId: string, text: string): Promise<ChatMessage> {
    const room = this.requireRoom(roomId);
    let envelope: string;
    try {
      if (room.priv) {
        if (!room.priv.confirmed)
          throw new OnyxError('USAGE', 'The secure channel is not ready yet.');
        envelope = room.priv.channel.encryptText(text, this.maxTextChars);
      } else if (room.group) {
        envelope = room.group.encryptText(text, this.maxTextChars);
      } else {
        throw new OnyxError('USAGE', 'Unknown room type.');
      }
    } catch (err) {
      if (err instanceof CryptoError) {
        throw new OnyxError(
          'CRYPTO',
          err.code === 'NO_KEY'
            ? 'The group key is not ready yet.'
            : 'Message is invalid or too long.',
        );
      }
      throw err;
    }
    const ack = await this.request('msg:send', { roomId, envelope });
    return {
      roomId,
      id: ack.id,
      from: room.selfId,
      text,
      ts: Date.now(),
      expiresAt: ack.expiresAt,
      own: true,
    };
  }

  async leave(roomId: string): Promise<void> {
    this.requireRoom(roomId);
    try {
      await this.request('room:leave', { roomId });
    } finally {
      this.dropRoom(roomId, 'left');
    }
  }

  snapshot(roomId: string): RoomSnapshot | undefined {
    const room = this.rooms.get(roomId);
    return room ? this.toSnapshot(room) : undefined;
  }

  roomIds(): string[] {
    return [...this.rooms.keys()];
  }

  // ---------------------------------------------------------------- inbound events

  private onRoster(e: Parameters<ServerToClientEvents['room:members']>[0]): void {
    const room = this.rooms.get(e.roomId);
    if (!room) return;
    room.roster = e.members;
    room.leader = e.leader;
    room.expiresAt = e.expiresAt;
    try {
      if (room.priv) this.privateOnRoster(room);
      else if (room.group) this.groupOnRoster(room);
    } catch (err) {
      this.cryptoNotice(room.roomId, err);
    }
    this.emit('room', this.toSnapshot(room));
  }

  private privateOnRoster(room: RoomState): void {
    const p = room.priv;
    if (!p) return;
    const peer = room.roster.find((m) => m.memberId !== room.selfId);
    if (!peer || p.handshakeSent) return;
    p.handshakeSent = true;
    this.fire('room:signal', {
      roomId: room.roomId,
      to: peer.memberId,
      payload: p.channel.makeHandshake(),
    });
  }

  private groupOnRoster(room: RoomState): void {
    const g = room.group;
    if (!g) return;
    for (const sig of g.updateRoster(room.roster)) {
      this.fire('room:signal', { roomId: room.roomId, to: sig.to, payload: sig.payload });
    }
    if (g.isLeader && g.membersWithoutKey.length > 0) {
      this.emit('notice', {
        roomId: room.roomId,
        level: 'error',
        text: `${g.membersWithoutKey.length} member(s) have an unusable key and receive no messages.`,
      });
    }
    this.drainGroup(room);
  }

  private onSignal(e: { roomId: string; from: string; payload: string }): void {
    const room = this.rooms.get(e.roomId);
    if (!room) return;
    try {
      if (room.priv) {
        room.priv.channel.acceptHandshake(e.from, e.payload);
        this.privateOnRoster(room); // make sure our own handshake went out
        if (!room.priv.confirmSent && room.priv.channel.established) {
          room.priv.confirmSent = true;
          this.fire('msg:send', {
            roomId: room.roomId,
            envelope: room.priv.channel.encryptConfirm(),
          });
        }
      } else if (room.group) {
        room.group.handleSignal(e.from, e.payload);
        this.drainGroup(room);
        if (room.group.ready) room.recovery = undefined;
      }
    } catch (err) {
      this.cryptoNotice(room.roomId, err);
    }
    this.emit('room', this.toSnapshot(room));
  }

  private onWireMessage(m: WireMessage): void {
    const room = this.rooms.get(m.roomId);
    if (!room || m.from === room.selfId) return;
    room.lastId = Math.max(room.lastId, m.id);
    try {
      if (room.priv) {
        const out = room.priv.channel.decrypt(m.from, m.envelope);
        if (out.missed > 0) {
          this.emit('notice', {
            roomId: room.roomId,
            level: 'error',
            text: `${out.missed} message(s) from your peer did not arrive (dropped by the relay or expired).`,
          });
        }
        if (out.kind === 'confirm') {
          room.priv.confirmed = true;
          this.emit('room', this.toSnapshot(room));
        } else {
          this.emitMessage(room, m, out.text);
        }
      } else if (room.group) {
        const out = room.group.decrypt(m.from, m.envelope, {
          id: m.id,
          ts: m.ts,
          expiresAt: m.expiresAt,
        });
        if (out.status === 'ok') this.emitMessage(room, m, out.text);
      }
    } catch (err) {
      this.cryptoNotice(room.roomId, err);
    }
  }

  private drainGroup(room: RoomState): void {
    const g = room.group;
    if (!g) return;
    for (const d of g.drainPending()) {
      if (d.result instanceof CryptoError) {
        this.cryptoNotice(room.roomId, d.result);
      } else if (d.result.status === 'ok') {
        this.emit('message', {
          roomId: room.roomId,
          id: d.ctx.id,
          from: d.from,
          text: d.result.text,
          ts: d.ctx.ts,
          expiresAt: d.ctx.expiresAt,
          own: false,
        });
      }
    }
  }

  private emitMessage(room: RoomState, m: WireMessage, text: string): void {
    this.emit('message', {
      roomId: room.roomId,
      id: m.id,
      from: m.from,
      text,
      ts: m.ts,
      expiresAt: m.expiresAt,
      own: false,
    });
  }

  private onClosed(roomId: string, reason: RoomClosedReason): void {
    if (this.rooms.has(roomId)) this.dropRoom(roomId, reason);
  }

  // ---------------------------------------------------------------- helpers

  /** Events can arrive before the acknowledgement that registers a room; hold them briefly. */
  private routeEvent(roomId: string, run: () => void): void {
    if (this.rooms.has(roomId)) return run();
    this.early.push({ roomId, run });
    if (this.early.length > MAX_EARLY_EVENTS) this.early.shift();
  }

  private flushEarly(roomId: string): void {
    const mine = this.early.filter((e) => e.roomId === roomId);
    this.early.splice(0, this.early.length, ...this.early.filter((e) => e.roomId !== roomId));
    for (const e of mine) e.run();
  }

  private registerRoom(state: RoomState): void {
    this.rooms.set(state.roomId, state);
  }

  private touchExpiry(roomId: string, expiresAt: number): void {
    const room = this.rooms.get(roomId);
    if (room) room.expiresAt = Math.max(room.expiresAt, expiresAt);
  }

  private dropRoom(roomId: string, reason?: RoomClosedReason): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    this.unwatchGroupKey(roomId);
    room.priv?.channel.destroy();
    room.group?.destroy();
    this.rooms.delete(roomId);
    if (reason) this.emit('closed', { roomId, reason });
  }

  private requireRoom(roomId: string): RoomState {
    const room = this.rooms.get(roomId);
    if (!room) throw new OnyxError('NOT_A_MEMBER', 'You are not in this room.');
    return room;
  }

  private toSnapshot(room: RoomState): RoomSnapshot {
    const secure = room.priv ? room.priv.confirmed : (room.group?.ready ?? false);
    const verification = room.priv?.channel.verificationCode || room.group?.rosterFingerprint;
    return {
      roomId: room.roomId,
      kind: room.kind,
      ...(room.title ? { title: room.title } : {}),
      selfId: room.selfId,
      members: room.roster,
      leader: room.leader,
      secure,
      ...(verification ? { verification } : {}),
      expiresAt: room.expiresAt,
    };
  }

  private newMemberId(): string {
    return toB64(this.s, this.s.randombytes_buf(8));
  }

  private cryptoNotice(roomId: string, err: unknown): void {
    if (!(err instanceof CryptoError)) throw err;
    // Never include message content or key material; code and generic text only.
    this.emit('notice', {
      roomId,
      level: 'error',
      text: `A message or key update failed verification and was discarded (${err.code}).`,
    });
  }

  /** Fire-and-forget request whose failure is surfaced as a notice. */
  private fire<E extends 'room:signal' | 'msg:send'>(
    event: E,
    payload: Parameters<ClientToServerEvents[E]>[0],
  ): void {
    this.request(event as 'msg:send', payload as never).catch((err: unknown) => {
      const text = err instanceof OnyxError ? err.message : 'Request failed.';
      this.emit('notice', { level: 'error', text });
    });
  }

  private request<E extends keyof ClientToServerEvents>(
    event: E,
    ...args: RequestArgs<E>
  ): Promise<AckData<E>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new OnyxError('TIMEOUT', 'The server did not respond.')),
        this.requestTimeoutMs,
      );
      const cb = (res: { ok: boolean; code?: ErrorCode; message?: string }): void => {
        clearTimeout(timer);
        if (res.ok) resolve(res as AckData<E>);
        else reject(new OnyxError(res.code ?? 'INTERNAL', res.message ?? 'Request failed.'));
      };
      (this.socket as unknown as { emit: (e: string, ...a: unknown[]) => void }).emit(
        event,
        ...args,
        cb,
      );
    });
  }
}

type FirstParam<E extends keyof ClientToServerEvents> =
  Parameters<ClientToServerEvents[E]> extends [infer A, ...unknown[]] ? A : never;
type RequestArgs<E extends keyof ClientToServerEvents> =
  FirstParam<E> extends (...a: never[]) => unknown ? [] : [FirstParam<E>];
type AckData<E extends keyof ClientToServerEvents> =
  Parameters<ClientToServerEvents[E]> extends [...unknown[], (r: infer R) => void]
    ? Extract<R, { ok: true }>
    : never;
