import type { Server, Socket } from 'socket.io';
import type { z } from 'zod';
import type { ErrorCode } from '../../shared/constants.js';
import type {
  Ack,
  ClientToServerEvents,
  ServerToClientEvents,
  SessionInfo,
} from '../../shared/protocol.js';
import type { Clock } from '../clock.js';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { IpGuard, IpLimit } from '../services/ipGuard.js';
import { RateLimiter } from '../services/rateLimiter.js';
import { RoomError } from '../services/roomService.js';
import type { RoomNotifier, RoomService } from '../services/roomService.js';
import { CapacityError } from '../services/sessionService.js';
import type { Session, SessionService } from '../services/sessionService.js';
import { schemas } from './schemas.js';

export type OnyxIo = Server<ClientToServerEvents, ServerToClientEvents>;
type OnyxSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

/** socket.data holds only the opaque internal session reference, never a token or key. */
interface SocketData {
  sid?: string;
  limited?: number;
  /** Opaque keyed hash of the client address (never the address itself). */
  ipKey?: string;
}

export interface Services {
  cfg: Config;
  clock: Clock;
  log: Logger;
  sessions: SessionService;
  rooms: RoomService;
  limiters: {
    msg: RateLimiter;
    signal: RateLimiter;
    roomCreate: RateLimiter;
    join: RateLimiter;
    sessionStart: RateLimiter;
    sessionResume: RateLimiter;
    event: RateLimiter;
  };
  ip: IpGuard;
}

const UNAUTH_TIMEOUT_MS = 10_000;
const MAX_LIMITED_EVENTS_BEFORE_DISCONNECT = 100;

export function createLimiters(cfg: Config, clock: Clock): Services['limiters'] {
  return {
    msg: new RateLimiter(cfg.limits.msg, clock),
    signal: new RateLimiter(cfg.limits.signal, clock),
    roomCreate: new RateLimiter(cfg.limits.roomCreate, clock),
    join: new RateLimiter(cfg.limits.join, clock),
    sessionStart: new RateLimiter(cfg.limits.sessionStart, clock),
    sessionResume: new RateLimiter(cfg.limits.sessionResume, clock),
    event: new RateLimiter(cfg.limits.event, clock),
  };
}

/** Delivers room events to member sockets, addressed by server-side session state only. */
export function createNotifier(io: OnyxIo, sessions: SessionService): RoomNotifier {
  const socketOf = (sessionId: string): string | undefined => sessions.get(sessionId)?.socketId;
  const emit = <E extends keyof ServerToClientEvents>(
    sessionId: string,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): void => {
    const sid = socketOf(sessionId);
    if (sid)
      (io.to(sid) as unknown as { emit: (e: string, ...a: unknown[]) => void }).emit(
        event,
        ...args,
      );
  };
  return {
    roster(room) {
      for (const sessionId of room.sessionIds) {
        emit(sessionId, 'room:members', {
          roomId: room.roomId,
          kind: room.kind,
          leader: room.leader,
          members: room.members,
          expiresAt: room.expiresAt,
        });
      }
    },
    message(room, msg, senderSessionId) {
      for (const sessionId of room.sessionIds) {
        if (sessionId !== senderSessionId) emit(sessionId, 'msg:new', msg);
      }
    },
    signal(roomId, toSessionId, from, payload) {
      emit(toSessionId, 'room:signal', { roomId, from, payload });
    },
    closed(roomId, sessionIds, reason) {
      for (const sessionId of sessionIds) emit(sessionId, 'room:closed', { roomId, reason });
    },
    expiredMessages(roomId, sessionIds, upToId) {
      for (const sessionId of sessionIds) emit(sessionId, 'msg:expired', { roomId, upToId });
    },
  };
}

function fail(code: ErrorCode, message: string, retryAfterMs?: number): Ack<never> {
  return { ok: false, code, message, ...(retryAfterMs ? { retryAfterMs } : {}) };
}

const SAFE_MESSAGES: Record<ErrorCode, string> = {
  INVALID_PAYLOAD: 'Invalid request.',
  UNAUTHENTICATED: 'Start a session first.',
  SESSION_EXPIRED: 'Session expired.',
  RATE_LIMITED: 'Too many requests. Slow down.',
  JOIN_DENIED: 'Unable to join this room.',
  ROOM_NOT_FOUND: 'Room not found.',
  ROOM_FULL: 'Room is full.',
  ROOM_RETIRED: 'This room can no longer admit new members. Create a new room.',
  RECOVERY_LIMIT: 'Key recovery limit reached. Leave the room and join again.',
  ROOM_EXISTS: 'Room already exists.',
  NOT_A_MEMBER: 'Not a member of this room.',
  FORBIDDEN: 'Not allowed.',
  CAPACITY: 'Server is at capacity. Try again later.',
  INTERNAL: 'Internal error.',
};

type Limit = 'msg' | 'signal' | 'roomCreate' | 'join' | null;

/** Wires every event of one connection. Each event is validated, authenticated and rate limited. */
export function registerConnection(io: OnyxIo, socket: OnyxSocket, svc: Services): void {
  const data = socket.data as SocketData;
  data.ipKey = svc.ip.keyOf(socket.request.headers, socket.request.socket.remoteAddress);
  // Over the per-address connection cap: drop before anything else is registered (fail closed).
  if (!svc.ip.opened(data.ipKey)) {
    socket.disconnect(true);
    return;
  }
  const ipKey = data.ipKey;
  const raw = socket as unknown as {
    on: (event: string, fn: (...args: unknown[]) => void) => void;
  };

  const unauthTimer = setTimeout(() => {
    if (!data.sid) socket.disconnect(true);
  }, UNAUTH_TIMEOUT_MS);
  unauthTimer.unref();

  const on = <T>(
    event: string,
    opts: {
      schema?: z.ZodType<T>;
      auth: boolean;
      limit: Limit;
    },
    fn: (session: Session | undefined, req: T) => object,
  ): void => {
    raw.on(event, (...args: unknown[]) => {
      const last = args[args.length - 1];
      const ack = typeof last === 'function' ? (last as (r: unknown) => void) : undefined;
      const respond = (r: unknown): void => ack?.(r);
      try {
        const wait = svc.limiters.event.take(socket.id);
        if (wait > 0) {
          data.limited = (data.limited ?? 0) + 1;
          if (data.limited >= MAX_LIMITED_EVENTS_BEFORE_DISCONNECT) socket.disconnect(true);
          respond(fail('RATE_LIMITED', SAFE_MESSAGES.RATE_LIMITED, wait));
          return;
        }
        let req: T = undefined as T;
        if (opts.schema) {
          const parsed = opts.schema.safeParse(args[0]);
          if (!parsed.success) {
            respond(fail('INVALID_PAYLOAD', SAFE_MESSAGES.INVALID_PAYLOAD));
            return;
          }
          req = parsed.data;
        }
        let session: Session | undefined;
        if (opts.auth) {
          session = data.sid ? svc.sessions.get(data.sid) : undefined;
          if (!session) {
            if (data.sid) {
              expireSocket(socket, data);
              respond(fail('SESSION_EXPIRED', SAFE_MESSAGES.SESSION_EXPIRED));
            } else {
              respond(fail('UNAUTHENTICATED', SAFE_MESSAGES.UNAUTHENTICATED));
            }
            return;
          }
          if (opts.limit) {
            if (opts.limit === 'roomCreate' || opts.limit === 'join') {
              const wIp = svc.ip.take(opts.limit, ipKey);
              if (wIp > 0) {
                respond(fail('RATE_LIMITED', SAFE_MESSAGES.RATE_LIMITED, wIp));
                return;
              }
            }
            const w = svc.limiters[opts.limit].take(session.id);
            if (w > 0) {
              respond(fail('RATE_LIMITED', SAFE_MESSAGES.RATE_LIMITED, w));
              return;
            }
          }
          svc.sessions.touch(session);
        }
        const result = fn(session, req);
        respond({ ok: true, ...result });
      } catch (err) {
        if (err instanceof RoomError) {
          respond(fail(err.code, SAFE_MESSAGES[err.code]));
        } else if (err instanceof RateLimitedError) {
          respond(fail('RATE_LIMITED', SAFE_MESSAGES.RATE_LIMITED, err.retryAfterMs));
        } else if (err instanceof CapacityError) {
          respond(fail('CAPACITY', SAFE_MESSAGES.CAPACITY));
        } else {
          svc.log.error('handler_error'); // no error text: it could embed request data
          respond(fail('INTERNAL', SAFE_MESSAGES.INTERNAL));
        }
      }
    });
  };

  const info = (s: Session): SessionInfo & { token?: string } => ({
    token: '',
    expiresAt: svc.sessions.expiresAt(s),
    maxExpiresAt: svc.sessions.maxExpiresAt(s),
  });

  // ------------------------------------------------------------------ session
  on('session:start', { auth: false, limit: null }, () => {
    if (data.sid) throw new RoomError('FORBIDDEN');
    takeIp(svc.ip, 'sessionStart', ipKey); // first, so one address cannot drain the global budget
    takeGlobal(svc.limiters.sessionStart, 'global');
    const { token, session } = svc.sessions.create();
    data.sid = session.id;
    svc.sessions.attach(session, socket.id);
    return { ...info(session), token };
  });

  on('session:resume', { schema: schemas.resume, auth: false, limit: null }, (_s, req) => {
    if (data.sid) throw new RoomError('FORBIDDEN');
    takeGlobal(svc.limiters.sessionResume, 'global');
    const session = svc.sessions.resolve(req.token);
    if (!session) throw new RoomError('FORBIDDEN');
    if (session.socketId && session.socketId !== socket.id) {
      const old = io.sockets.sockets.get(session.socketId);
      if (old) {
        (old.data as SocketData).sid = undefined; // detach before disconnect so it can't end the session
        old.disconnect(true);
      }
    }
    data.sid = session.id;
    svc.sessions.attach(session, socket.id);
    const rooms = svc.rooms.summaryFor(session);
    svc.rooms.republishRosters(session);
    return { ...info(session), token: req.token, rooms };
  });

  on('session:end', { auth: true, limit: null }, (session) => {
    const s = need(session);
    svc.rooms.removeSession(s);
    svc.sessions.end(s.id);
    svc.limiters.msg.forget(s.id);
    svc.limiters.signal.forget(s.id);
    data.sid = undefined;
    return {};
  });

  // ------------------------------------------------------------------ rooms
  on(
    'room:createPrivate',
    { schema: schemas.createPrivate, auth: true, limit: 'roomCreate' },
    (s, r) => svc.rooms.createPrivate(need(s), r.roomId, r.joinVerifier, r.memberId),
  );
  on('room:joinPrivate', { schema: schemas.joinPrivate, auth: true, limit: 'join' }, (s, r) =>
    svc.rooms.joinPrivate(need(s), r.roomId, r.joinToken, r.memberId),
  );
  on(
    'room:createPublic',
    { schema: schemas.createPublic, auth: true, limit: 'roomCreate' },
    (s, r) => svc.rooms.createPublic(need(s), r.title, r.listed, r.memberId, r.boxPk, r.signPk),
  );
  on('room:joinPublic', { schema: schemas.joinPublic, auth: true, limit: 'join' }, (s, r) =>
    svc.rooms.joinPublic(need(s), r.roomId, r.memberId, r.boxPk, r.signPk),
  );
  on('room:rejoinPublic', { schema: schemas.rejoinPublic, auth: true, limit: 'join' }, (s, r) =>
    svc.rooms.rejoinPublic(need(s), r.roomId, r.memberId, r.boxPk, r.signPk),
  );
  on('room:listPublic', { auth: true, limit: 'join' }, () => ({ rooms: svc.rooms.listPublic() }));
  on('room:leave', { schema: schemas.roomRef, auth: true, limit: null }, (s, r) => {
    svc.rooms.leave(need(s), r.roomId);
    return {};
  });
  on('room:kick', { schema: schemas.kick, auth: true, limit: 'join' }, (s, r) => {
    svc.rooms.kick(need(s), r.roomId, r.memberId);
    return {};
  });
  on('room:signal', { schema: schemas.signal, auth: true, limit: 'signal' }, (s, r) => {
    svc.rooms.relaySignal(need(s), r.roomId, r.to, r.payload);
    return {};
  });

  // ------------------------------------------------------------------ messages
  on('msg:send', { schema: schemas.send, auth: true, limit: 'msg' }, (s, r) =>
    svc.rooms.post(need(s), r.roomId, r.envelope),
  );
  on('msg:sync', { schema: schemas.sync, auth: true, limit: 'join' }, (s, r) => ({
    messages: svc.rooms.messagesAfter(need(s), r.roomId, r.afterId),
  }));

  socket.on('disconnect', () => {
    clearTimeout(unauthTimer);
    svc.ip.closed(ipKey);
    svc.limiters.event.forget(socket.id);
    const session = data.sid ? svc.sessions.get(data.sid) : undefined;
    if (session) svc.sessions.detach(session, socket.id); // kept for the reconnect grace window
  });
}

class RateLimitedError extends Error {
  constructor(public readonly retryAfterMs: number) {
    super('rate limited');
  }
}

function takeIp(ip: IpGuard, kind: IpLimit, key: string): void {
  const wait = ip.take(kind, key);
  if (wait > 0) throw new RateLimitedError(wait);
}

function takeGlobal(limiter: RateLimiter, key: string): void {
  const wait = limiter.take(key);
  if (wait > 0) throw new RateLimitedError(wait);
}

function need(s: Session | undefined): Session {
  if (!s) throw new RoomError('FORBIDDEN');
  return s;
}

function expireSocket(socket: OnyxSocket, data: SocketData): void {
  data.sid = undefined;
  socket.emit('session:expired');
  socket.disconnect(true);
}
