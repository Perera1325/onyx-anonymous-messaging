import type { Bucket } from '../config.js';
import type { Clock } from '../clock.js';

interface State {
  tokens: number;
  updated: number;
}

/**
 * Token-bucket limiter keyed by an opaque string (a session id, never an IP address: behind Tor
 * every client appears as loopback, and the server deliberately keeps no network identifiers).
 */
export class RateLimiter {
  private readonly buckets = new Map<string, State>();

  constructor(
    private readonly bucket: Bucket,
    private readonly clock: Clock,
  ) {}

  /** Returns 0 when allowed, otherwise the number of ms until a token is available. */
  take(key: string): number {
    const now = this.clock.now();
    let st = this.buckets.get(key);
    if (!st) {
      st = { tokens: this.bucket.burst, updated: now };
      this.buckets.set(key, st);
    }
    st.tokens = Math.min(
      this.bucket.burst,
      st.tokens + ((now - st.updated) / 1000) * this.bucket.refillPerSec,
    );
    st.updated = now;
    if (st.tokens >= 1) {
      st.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - st.tokens) / this.bucket.refillPerSec) * 1000);
  }

  has(key: string): boolean {
    return this.buckets.has(key);
  }

  forget(key: string): void {
    this.buckets.delete(key);
  }

  /** Drops buckets that have fully refilled (they are indistinguishable from fresh ones). */
  prune(): void {
    const now = this.clock.now();
    for (const [key, st] of this.buckets) {
      const refilled = st.tokens + ((now - st.updated) / 1000) * this.bucket.refillPerSec;
      if (refilled >= this.bucket.burst) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }

  clear(): void {
    this.buckets.clear();
  }
}
