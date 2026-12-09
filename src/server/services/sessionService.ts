import { createHash, randomBytes } from 'node:crypto';
import type { Clock } from '../clock.js';
import type { Config } from '../config.js';

export interface Session {
  /** Internal reference. Not a credential: authorization always re-checks the session here. */
  readonly id: string;
  readonly tokenHash: string;
  readonly createdAt: number;
  lastActive: number;
  socketId?: string;
  disconnectedAt?: number;
}

export class CapacityError extends Error {}

const hashToken = (token: string): string => createHash('sha256').update(token).digest('base64url');

/**
 * Anonymous bearer sessions.
 *
 *  - The token is 256 random bits, shown to its owner once, and only its SHA-256 is stored.
 *  - Inactivity expiry (SESSION_TTL_MS), absolute expiry (SESSION_MAX_LIFETIME_MS) and a
 *    disconnect grace window (DISCONNECT_GRACE_MS) bound every session's life.
 *  - Revocation: end() deletes the session; its token stops resolving immediately.
 */
export class SessionService {
  private readonly byHash = new Map<string, Session>();
  private readonly byId = new Map<string, Session>();

  constructor(
    private readonly cfg: Pick<
      Config,
      'maxSessions' | 'sessionTtlMs' | 'sessionMaxLifetimeMs' | 'disconnectGraceMs'
    >,
    private readonly clock: Clock,
  ) {}

  create(): { token: string; session: Session } {
    if (this.byId.size >= this.cfg.maxSessions) throw new CapacityError('too many sessions');
    const token = randomBytes(32).toString('base64url');
    const now = this.clock.now();
    const session: Session = {
      id: randomBytes(16).toString('hex'),
      tokenHash: hashToken(token),
      createdAt: now,
      lastActive: now,
    };
    this.byHash.set(session.tokenHash, session);
    this.byId.set(session.id, session);
    return { token, session };
  }

  private isExpired(s: Session): boolean {
    const now = this.clock.now();
    return (
      now - s.lastActive >= this.cfg.sessionTtlMs ||
      now - s.createdAt >= this.cfg.sessionMaxLifetimeMs ||
      (s.disconnectedAt !== undefined && now - s.disconnectedAt >= this.cfg.disconnectGraceMs)
    );
  }

  /** Resolves a bearer token. Expired sessions never resolve (they are removed by sweep()). */
  resolve(token: string): Session | undefined {
    const s = this.byHash.get(hashToken(token));
    return s && !this.isExpired(s) ? s : undefined;
  }

  get(id: string): Session | undefined {
    const s = this.byId.get(id);
    return s && !this.isExpired(s) ? s : undefined;
  }

  touch(s: Session): void {
    s.lastActive = this.clock.now();
  }

  attach(s: Session, socketId: string): void {
    s.socketId = socketId;
    delete s.disconnectedAt;
    this.touch(s);
  }

  detach(s: Session, socketId: string): void {
    if (s.socketId !== socketId) return; // a newer socket already took over
    delete s.socketId;
    s.disconnectedAt = this.clock.now();
  }

  expiresAt(s: Session): number {
    return Math.min(
      s.lastActive + this.cfg.sessionTtlMs,
      s.createdAt + this.cfg.sessionMaxLifetimeMs,
    );
  }

  maxExpiresAt(s: Session): number {
    return s.createdAt + this.cfg.sessionMaxLifetimeMs;
  }

  end(id: string): Session | undefined {
    const s = this.byId.get(id);
    if (!s) return undefined;
    this.byId.delete(id);
    this.byHash.delete(s.tokenHash);
    return s;
  }

  /** Removes and returns expired sessions so the caller can clean up their rooms. */
  sweep(): Session[] {
    const expired: Session[] = [];
    for (const s of this.byId.values()) if (this.isExpired(s)) expired.push(s);
    for (const s of expired) this.end(s.id);
    return expired;
  }

  get size(): number {
    return this.byId.size;
  }

  clear(): void {
    this.byId.clear();
    this.byHash.clear();
  }
}
