import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import type { Clock } from '../clock.js';
import type { Config } from '../config.js';
import { RateLimiter } from './rateLimiter.js';

export type IpLimit = 'connect' | 'sessionStart' | 'roomCreate' | 'join';

/** Shared by every client whose address is missing, malformed or beyond the tracking cap (fail closed). */
export const UNKNOWN_KEY = 'unknown';
export const OVERFLOW_KEY = 'overflow';

/** Expands an IPv6 text address to 8 hextets; undefined when it is not valid. */
function hextets(addr: string): number[] | undefined {
  const [head = '', tail, extra] = addr.split('::');
  if (extra !== undefined) return undefined;
  const side = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const h = side(head);
  const t = tail === undefined ? [] : side(tail);
  const missing = 8 - h.length - t.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return undefined;
  const all = [...h, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...t];
  const nums = all.map((x) => (/^[0-9a-fA-F]{1,4}$/.test(x) ? parseInt(x, 16) : NaN));
  return nums.length === 8 && nums.every((n) => !Number.isNaN(n)) ? nums : undefined;
}

/**
 * Normalises a textual address: IPv4-mapped IPv6 becomes IPv4, and IPv6 collapses to its /64 so that a
 * single host cannot dodge a limit by rotating within its own prefix. Undefined when not an address.
 */
export function normalizeIp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let v = raw.trim();
  if (v.startsWith('[') && v.endsWith(']')) v = v.slice(1, -1);
  const zone = v.indexOf('%');
  if (zone !== -1) v = v.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(v);
  if (mapped?.[1]) v = mapped[1];
  const kind = isIP(v);
  if (kind === 4) return v;
  if (kind !== 6) return undefined;
  // IPv6 with an embedded dotted quad is rare here; treat it as one opaque /64-less value.
  if (v.includes('.')) return v.toLowerCase();
  const h = hextets(v);
  return h
    ? `${h
        .slice(0, 4)
        .map((x) => x.toString(16))
        .join(':')}::/64`
    : undefined;
}

/** Picks the client address out of a (possibly comma separated) proxy header, `hops` from the right. */
export function addressFromHeader(
  value: string | string[] | undefined,
  hops: number,
): string | undefined {
  if (value === undefined) return undefined;
  const parts = (Array.isArray(value) ? value.join(',') : value).split(',').map((p) => p.trim());
  const picked = parts[parts.length - hops];
  return normalizeIp(picked);
}

/**
 * Per-client-address limits, held in RAM only. An address is never stored or logged: it is reduced to a
 * keyed hash (random key created at process start), so a heap dump cannot be reversed to addresses after
 * a restart. Disabled unless `cfg.ip.enabled`; every method is then a no-op that allows the request.
 */
export class IpGuard {
  private readonly secret = randomBytes(32);
  private readonly limiters: Record<IpLimit, RateLimiter>;
  private readonly open = new Map<string, number>();
  private readonly seen = new Set<string>();

  constructor(
    private readonly cfg: Config,
    clock: Clock,
  ) {
    const ip = cfg.ip;
    this.limiters = {
      connect: new RateLimiter(ip.connect, clock),
      sessionStart: new RateLimiter(ip.sessionStart, clock),
      roomCreate: new RateLimiter(ip.roomCreate, clock),
      join: new RateLimiter(ip.join, clock),
    };
  }

  get enabled(): boolean {
    return this.cfg.ip.enabled;
  }

  /** Opaque key for one client. Same address, same key; the address itself is not recoverable. */
  keyOf(headers: IncomingHttpHeaders, remoteAddress: string | undefined): string {
    if (!this.enabled) return 'off';
    const ip = this.cfg.ip;
    const addr = ip.header
      ? addressFromHeader(headers[ip.header], ip.trustedHops)
      : normalizeIp(remoteAddress);
    if (!addr) return UNKNOWN_KEY;
    const key = createHmac('sha256', this.secret).update(addr).digest('hex').slice(0, 24);
    if (!this.seen.has(key)) {
      if (this.seen.size >= ip.maxTracked) return OVERFLOW_KEY;
      this.seen.add(key);
    }
    return key;
  }

  /** Handshake gate: refuses a client that is connecting too fast or already holds too many sockets. */
  allowHandshake(key: string): boolean {
    if (!this.enabled) return true;
    if ((this.open.get(key) ?? 0) >= this.cfg.ip.maxConnections) return false;
    return this.limiters.connect.take(key) === 0;
  }

  /** Registers an established socket. False: over the concurrent cap (the caller must disconnect). */
  opened(key: string): boolean {
    if (!this.enabled) return true;
    const n = this.open.get(key) ?? 0;
    if (n >= this.cfg.ip.maxConnections) return false;
    this.open.set(key, n + 1);
    return true;
  }

  closed(key: string): void {
    if (!this.enabled) return;
    const n = (this.open.get(key) ?? 0) - 1;
    if (n > 0) this.open.set(key, n);
    else this.open.delete(key);
  }

  /** 0 when allowed, otherwise ms until a token is available. */
  take(kind: IpLimit, key: string): number {
    return this.enabled ? this.limiters[kind].take(key) : 0;
  }

  prune(): void {
    for (const l of Object.values(this.limiters)) l.prune();
    for (const key of this.seen) {
      if (this.open.has(key)) continue;
      if (Object.values(this.limiters).some((l) => l.has(key))) continue;
      this.seen.delete(key);
    }
  }

  clear(): void {
    for (const l of Object.values(this.limiters)) l.clear();
    this.open.clear();
    this.seen.clear();
  }
}
