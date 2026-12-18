import { z } from 'zod';
import { DEFAULT_MAX_TEXT_CHARS, MAX_ENVELOPE_CHARS } from '../shared/constants.js';

const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');
const posInt = (def: number, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(1).max(max).default(def);

const schema = z.object({
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  UNIX_SOCKET_PATH: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(['silent', 'error', 'warn', 'info', 'debug']).default('info'),
  ALLOWED_ORIGINS: z.string().default(''),
  HTTPS_ENABLED: bool,
  MESSAGE_TTL_MS: posInt(10 * 60_000),
  ROOM_TTL_MS: posInt(30 * 60_000),
  SESSION_TTL_MS: posInt(30 * 60_000),
  SESSION_MAX_LIFETIME_MS: posInt(8 * 60 * 60_000),
  DISCONNECT_GRACE_MS: posInt(60_000),
  SWEEP_INTERVAL_MS: posInt(5_000),
  MAX_TEXT_CHARS: posInt(DEFAULT_MAX_TEXT_CHARS, 2000),
  PUBLIC_ROOM_CAPACITY: posInt(10, 50),
  MAX_ROOMS: posInt(1000),
  MAX_SESSIONS: posInt(5000),
  MAX_MESSAGES_PER_ROOM: posInt(200),
  MAX_TOTAL_MESSAGES: posInt(50_000),
  MAX_FAILED_JOINS: posInt(10),
  MSG_BURST: posInt(10),
  MSG_PER_SEC: z.coerce.number().positive().default(2),
  ROOM_CREATE_BURST: posInt(3),
  ROOM_CREATE_PER_MIN: z.coerce.number().positive().default(3),
  JOIN_BURST: posInt(10),
  JOIN_PER_MIN: z.coerce.number().positive().default(20),
  // Leader key signals have their own budget: a rotation costs one signal per member, and joins/rejoins
  // must not be able to starve it (audit M-9).
  SIGNAL_BURST: posInt(200),
  SIGNAL_PER_SEC: z.coerce.number().positive().default(20),
  // Key recovery (audit M-9): rejoins allowed per session and room, refilled slowly; room-wide membership
  // churn bucket; member ids kept back for new joiners.
  REJOIN_BUDGET: posInt(3),
  REJOIN_REFILL_MS: posInt(600_000),
  ROOM_CHURN_BURST: posInt(30),
  ROOM_CHURN_PER_MIN: z.coerce.number().positive().default(30),
  MEMBER_ID_RESERVE: posInt(32),
  // Every member id a room has ever admitted is remembered so ids are never reused (audit M-1). A room that has
  // used this many stops admitting new members (and drops out of the public list).
  MAX_MEMBER_IDS_PER_ROOM: z.coerce.number().int().min(16).max(4096).default(256),
  SESSION_START_BURST: posInt(30),
  SESSION_START_PER_SEC: z.coerce.number().positive().default(5),
  // Resuming has its own budget so a flood of new sessions cannot lock out reconnecting users.
  SESSION_RESUME_BURST: posInt(60),
  SESSION_RESUME_PER_SEC: z.coerce.number().positive().default(20),
  MAX_CONNECTIONS: posInt(2000),
  EVENT_BURST: posInt(60),
  EVENT_PER_SEC: z.coerce.number().positive().default(30),
  // Per-client-address limits. OFF by default: behind Tor every client looks like loopback and the server
  // keeps no network identifiers. When enabled, addresses are only ever held in RAM, as keyed hashes.
  IP_LIMITS_ENABLED: bool,
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,64}$/, 'must be a header name')
    .optional(),
  TRUSTED_PROXY_HOPS: posInt(1, 10),
  IP_MAX_CONNECTIONS: posInt(20),
  IP_MAX_TRACKED: posInt(20_000),
  IP_CONNECT_BURST: posInt(20),
  IP_CONNECT_PER_MIN: z.coerce.number().positive().default(30),
  IP_SESSION_START_BURST: posInt(10),
  IP_SESSION_START_PER_MIN: z.coerce.number().positive().default(10),
  IP_ROOM_CREATE_BURST: posInt(6),
  IP_ROOM_CREATE_PER_MIN: z.coerce.number().positive().default(6),
  IP_JOIN_BURST: posInt(40),
  IP_JOIN_PER_MIN: z.coerce.number().positive().default(60),
});

export interface Config {
  host: string;
  port: number;
  unixSocketPath?: string;
  logLevel: 'silent' | 'error' | 'warn' | 'info' | 'debug';
  allowedOrigins: string[];
  httpsEnabled: boolean;
  messageTtlMs: number;
  roomTtlMs: number;
  sessionTtlMs: number;
  sessionMaxLifetimeMs: number;
  disconnectGraceMs: number;
  sweepIntervalMs: number;
  maxTextChars: number;
  maxEnvelopeChars: number;
  publicRoomCapacity: number;
  maxRooms: number;
  maxSessions: number;
  maxConnections: number;
  maxMessagesPerRoom: number;
  maxTotalMessages: number;
  maxFailedJoins: number;
  rejoinBudget: number;
  rejoinRefillMs: number;
  roomChurn: Bucket;
  memberIdReserve: number;
  maxMemberIdsPerRoom: number;
  ip: IpLimitsConfig;
  limits: {
    msg: Bucket;
    signal: Bucket;
    roomCreate: Bucket;
    join: Bucket;
    sessionStart: Bucket;
    sessionResume: Bucket;
    event: Bucket;
  };
}

export interface IpLimitsConfig {
  enabled: boolean;
  /** Lower-case header carrying the client address, set by a trusted proxy. Unset: the socket address. */
  header?: string;
  /** Which entry from the right of a comma-separated header is the client (1 = the last). */
  trustedHops: number;
  maxConnections: number;
  maxTracked: number;
  connect: Bucket;
  sessionStart: Bucket;
  roomCreate: Bucket;
  join: Bucket;
}

export interface Bucket {
  burst: number;
  refillPerSec: number;
}

export class ConfigError extends Error {}

/** Validates the environment and fails closed with a readable (secret-free) message. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new ConfigError(`Invalid configuration: ${problems.join('; ')}`);
  }
  const e = parsed.data;
  const allowedOrigins = e.ALLOWED_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  for (const o of allowedOrigins) {
    try {
      const u = new URL(o);
      if (u.origin !== o) throw new Error('not an origin');
    } catch {
      throw new ConfigError(`Invalid configuration: ALLOWED_ORIGINS entry is not an origin`);
    }
  }
  if (e.MEMBER_ID_RESERVE >= e.MAX_MEMBER_IDS_PER_ROOM) {
    throw new ConfigError(
      'Invalid configuration: MEMBER_ID_RESERVE must be below MAX_MEMBER_IDS_PER_ROOM',
    );
  }
  if (e.IP_LIMITS_ENABLED && e.UNIX_SOCKET_PATH && !e.CLIENT_IP_HEADER) {
    // On a Unix socket there is no peer address, so every client would share one bucket.
    throw new ConfigError(
      'Invalid configuration: IP_LIMITS_ENABLED on a Unix socket requires CLIENT_IP_HEADER',
    );
  }
  return {
    host: e.HOST,
    port: e.PORT,
    ...(e.UNIX_SOCKET_PATH ? { unixSocketPath: e.UNIX_SOCKET_PATH } : {}),
    logLevel: e.LOG_LEVEL,
    allowedOrigins,
    httpsEnabled: e.HTTPS_ENABLED,
    messageTtlMs: e.MESSAGE_TTL_MS,
    roomTtlMs: e.ROOM_TTL_MS,
    sessionTtlMs: e.SESSION_TTL_MS,
    sessionMaxLifetimeMs: e.SESSION_MAX_LIFETIME_MS,
    disconnectGraceMs: e.DISCONNECT_GRACE_MS,
    sweepIntervalMs: e.SWEEP_INTERVAL_MS,
    maxTextChars: e.MAX_TEXT_CHARS,
    maxEnvelopeChars: MAX_ENVELOPE_CHARS,
    publicRoomCapacity: e.PUBLIC_ROOM_CAPACITY,
    maxRooms: e.MAX_ROOMS,
    maxSessions: e.MAX_SESSIONS,
    maxConnections: e.MAX_CONNECTIONS,
    maxMessagesPerRoom: e.MAX_MESSAGES_PER_ROOM,
    maxTotalMessages: e.MAX_TOTAL_MESSAGES,
    maxFailedJoins: e.MAX_FAILED_JOINS,
    rejoinBudget: e.REJOIN_BUDGET,
    rejoinRefillMs: e.REJOIN_REFILL_MS,
    roomChurn: { burst: e.ROOM_CHURN_BURST, refillPerSec: e.ROOM_CHURN_PER_MIN / 60 },
    memberIdReserve: e.MEMBER_ID_RESERVE,
    maxMemberIdsPerRoom: e.MAX_MEMBER_IDS_PER_ROOM,
    ip: {
      enabled: e.IP_LIMITS_ENABLED,
      ...(e.CLIENT_IP_HEADER ? { header: e.CLIENT_IP_HEADER.toLowerCase() } : {}),
      trustedHops: e.TRUSTED_PROXY_HOPS,
      maxConnections: e.IP_MAX_CONNECTIONS,
      maxTracked: e.IP_MAX_TRACKED,
      connect: { burst: e.IP_CONNECT_BURST, refillPerSec: e.IP_CONNECT_PER_MIN / 60 },
      sessionStart: {
        burst: e.IP_SESSION_START_BURST,
        refillPerSec: e.IP_SESSION_START_PER_MIN / 60,
      },
      roomCreate: { burst: e.IP_ROOM_CREATE_BURST, refillPerSec: e.IP_ROOM_CREATE_PER_MIN / 60 },
      join: { burst: e.IP_JOIN_BURST, refillPerSec: e.IP_JOIN_PER_MIN / 60 },
    },
    limits: {
      msg: { burst: e.MSG_BURST, refillPerSec: e.MSG_PER_SEC },
      signal: { burst: e.SIGNAL_BURST, refillPerSec: e.SIGNAL_PER_SEC },
      roomCreate: { burst: e.ROOM_CREATE_BURST, refillPerSec: e.ROOM_CREATE_PER_MIN / 60 },
      join: { burst: e.JOIN_BURST, refillPerSec: e.JOIN_PER_MIN / 60 },
      sessionStart: { burst: e.SESSION_START_BURST, refillPerSec: e.SESSION_START_PER_SEC },
      sessionResume: { burst: e.SESSION_RESUME_BURST, refillPerSec: e.SESSION_RESUME_PER_SEC },
      event: { burst: e.EVENT_BURST, refillPerSec: e.EVENT_PER_SEC },
    },
  };
}
