import type { ErrorCode } from './constants.js';

/** Wire types for the Socket.IO API. The server validates every request at runtime (zod). */

export type Ack<T extends object = object> =
  ({ ok: true } & T) | { ok: false; code: ErrorCode; message: string; retryAfterMs?: number };

export type RoomKind = 'private' | 'public';

export interface RosterEntry {
  memberId: string;
  /** Join order, strictly increasing per room. The lowest order is the public-room leader. */
  order: number;
  boxPk?: string;
  signPk?: string;
}

export interface RoomSummary {
  roomId: string;
  kind: RoomKind;
  title?: string;
  members: number;
  capacity: number;
}

export interface SessionInfo {
  token: string;
  expiresAt: number;
  maxExpiresAt: number;
}

export interface CreatePrivateReq {
  roomId: string;
  /** BLAKE2b-512(joinToken), base64url. The server never learns the invitation secret. */
  joinVerifier: string;
  memberId: string;
}
export interface JoinPrivateReq {
  roomId: string;
  joinToken: string;
  memberId: string;
}
export interface CreatePublicReq {
  title: string;
  listed: boolean;
  memberId: string;
  boxPk: string;
  signPk: string;
}
export interface JoinPublicReq {
  roomId: string;
  memberId: string;
  boxPk: string;
  signPk: string;
}
export interface RoomRef {
  roomId: string;
}
export interface KickReq extends RoomRef {
  memberId: string;
}
export interface SignalReq extends RoomRef {
  to: string;
  payload: string;
}
export interface SendReq extends RoomRef {
  envelope: string;
}
export interface SyncReq extends RoomRef {
  afterId: number;
}

export interface WireMessage {
  roomId: string;
  id: number;
  from: string;
  ts: number;
  expiresAt: number;
  envelope: string;
}

export interface ClientToServerEvents {
  'session:start': (cb: (r: Ack<SessionInfo>) => void) => void;
  'session:resume': (
    req: { token: string },
    cb: (r: Ack<SessionInfo & { rooms: RoomSummary[] }>) => void,
  ) => void;
  'session:end': (cb: (r: Ack) => void) => void;
  'room:createPrivate': (
    req: CreatePrivateReq,
    cb: (r: Ack<{ expiresAt: number }>) => void,
  ) => void;
  'room:joinPrivate': (req: JoinPrivateReq, cb: (r: Ack<{ expiresAt: number }>) => void) => void;
  'room:createPublic': (
    req: CreatePublicReq,
    cb: (r: Ack<{ roomId: string; expiresAt: number }>) => void,
  ) => void;
  'room:joinPublic': (req: JoinPublicReq, cb: (r: Ack<{ expiresAt: number }>) => void) => void;
  'room:rejoinPublic': (req: JoinPublicReq, cb: (r: Ack<{ expiresAt: number }>) => void) => void;
  'room:listPublic': (cb: (r: Ack<{ rooms: RoomSummary[] }>) => void) => void;
  'room:leave': (req: RoomRef, cb: (r: Ack) => void) => void;
  'room:kick': (req: KickReq, cb: (r: Ack) => void) => void;
  'room:signal': (req: SignalReq, cb: (r: Ack) => void) => void;
  'msg:send': (req: SendReq, cb: (r: Ack<{ id: number; expiresAt: number }>) => void) => void;
  'msg:sync': (req: SyncReq, cb: (r: Ack<{ messages: WireMessage[] }>) => void) => void;
}

export interface ServerToClientEvents {
  'room:members': (e: {
    roomId: string;
    kind: RoomKind;
    leader: string;
    members: RosterEntry[];
    expiresAt: number;
  }) => void;
  'room:signal': (e: { roomId: string; from: string; payload: string }) => void;
  'room:closed': (e: { roomId: string; reason: RoomClosedReason }) => void;
  'msg:new': (e: WireMessage) => void;
  'msg:expired': (e: { roomId: string; upToId: number }) => void;
  'session:expired': () => void;
  'server:shutdown': () => void;
}

export type RoomClosedReason =
  'expired' | 'left' | 'peer_left' | 'removed' | 'locked' | 'shutdown' | 'session_ended';
