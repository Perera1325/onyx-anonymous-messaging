import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/server/clock.js';
import { ConfigError, loadConfig } from '../../src/server/config.js';
import {
  addressFromHeader,
  IpGuard,
  normalizeIp,
  OVERFLOW_KEY,
  UNKNOWN_KEY,
} from '../../src/server/services/ipGuard.js';

function guard(env: Record<string, string> = {}) {
  const clock = new FakeClock();
  const cfg = loadConfig({ LOG_LEVEL: 'silent', IP_LIMITS_ENABLED: 'true', ...env });
  return { clock, cfg, ip: new IpGuard(cfg, clock) };
}

describe('normalizeIp', () => {
  it('keeps IPv4 and maps IPv4-in-IPv6 to IPv4', () => {
    expect(normalizeIp('203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  it('collapses IPv6 to its /64 so rotating inside a prefix does not help', () => {
    const a = normalizeIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    const b = normalizeIp('2001:db8:1:2::1');
    const c = normalizeIp('[2001:DB8:1:2:0:0:0:9]');
    expect(a).toBe('2001:db8:1:2::/64');
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(normalizeIp('2001:db8:1:3::1')).not.toBe(a);
  });

  it('strips a zone id and rejects anything that is not an address', () => {
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    for (const bad of [undefined, '', 'unknown', 'localhost', '1.2.3', '999.1.1.1', '1::2::3']) {
      expect(normalizeIp(bad)).toBeUndefined();
    }
  });
});

describe('addressFromHeader', () => {
  it('takes the entry the trusted proxy appended, so client-supplied prefixes are ignored', () => {
    expect(addressFromHeader('6.6.6.6, 198.51.100.4', 1)).toBe('198.51.100.4');
    expect(addressFromHeader('6.6.6.6, 198.51.100.4, 10.0.0.1', 2)).toBe('198.51.100.4');
    expect(addressFromHeader(['6.6.6.6', '198.51.100.4'], 1)).toBe('198.51.100.4');
  });

  it('fails closed on a missing, short or malformed header', () => {
    expect(addressFromHeader(undefined, 1)).toBeUndefined();
    expect(addressFromHeader('198.51.100.4', 2)).toBeUndefined();
    expect(addressFromHeader('not-an-ip', 1)).toBeUndefined();
  });
});

describe('IpGuard', () => {
  it('is a no-op unless enabled', () => {
    const clock = new FakeClock();
    const ip = new IpGuard(loadConfig({ LOG_LEVEL: 'silent' }), clock);
    expect(ip.enabled).toBe(false);
    const key = ip.keyOf({}, '203.0.113.7');
    for (let i = 0; i < 500; i++) {
      expect(ip.allowHandshake(key)).toBe(true);
      expect(ip.opened(key)).toBe(true);
      expect(ip.take('join', key)).toBe(0);
    }
  });

  it('derives an opaque key: stable per address, no address inside, different after restart', () => {
    const { ip } = guard();
    const k1 = ip.keyOf({}, '203.0.113.7');
    expect(ip.keyOf({}, '203.0.113.7')).toBe(k1);
    expect(ip.keyOf({}, '203.0.113.8')).not.toBe(k1);
    expect(k1).toMatch(/^[0-9a-f]{24}$/);
    expect(k1).not.toContain('203');
    expect(guard().ip.keyOf({}, '203.0.113.7')).not.toBe(k1);
  });

  it('reads the configured proxy header, and shares one bucket when it is missing or invalid', () => {
    const { ip } = guard({ CLIENT_IP_HEADER: 'X-Forwarded-For' });
    const a = ip.keyOf({ 'x-forwarded-for': '198.51.100.4' }, '127.0.0.1');
    const spoof = ip.keyOf({ 'x-forwarded-for': '6.6.6.6, 198.51.100.4' }, '127.0.0.1');
    expect(spoof).toBe(a);
    expect(ip.keyOf({}, '127.0.0.1')).toBe(UNKNOWN_KEY);
    expect(ip.keyOf({ 'x-forwarded-for': 'garbage' }, '127.0.0.1')).toBe(UNKNOWN_KEY);
  });

  it('limits each address on its own and refills with the clock', () => {
    const { ip, clock } = guard({ IP_SESSION_START_BURST: '2', IP_SESSION_START_PER_MIN: '60' });
    const a = ip.keyOf({}, '203.0.113.7');
    const b = ip.keyOf({}, '203.0.113.8');
    expect(ip.take('sessionStart', a)).toBe(0);
    expect(ip.take('sessionStart', a)).toBe(0);
    expect(ip.take('sessionStart', a)).toBeGreaterThan(0);
    expect(ip.take('sessionStart', b)).toBe(0);
    clock.advance(1000);
    expect(ip.take('sessionStart', a)).toBe(0);
  });

  it('caps concurrent connections per address and frees a slot on close', () => {
    const { ip } = guard({ IP_MAX_CONNECTIONS: '2' });
    const a = ip.keyOf({}, '203.0.113.7');
    expect(ip.opened(a)).toBe(true);
    expect(ip.opened(a)).toBe(true);
    expect(ip.opened(a)).toBe(false);
    expect(ip.allowHandshake(a)).toBe(false);
    ip.closed(a);
    expect(ip.allowHandshake(a)).toBe(true);
    expect(ip.opened(a)).toBe(true);
    ip.closed(a);
    ip.closed(a);
    ip.closed(a); // extra closes never go negative
    expect(ip.opened(a)).toBe(true);
  });

  it('refuses connection bursts from one address', () => {
    const { ip } = guard({ IP_CONNECT_BURST: '3', IP_CONNECT_PER_MIN: '1' });
    const a = ip.keyOf({}, '203.0.113.7');
    expect([1, 2, 3, 4].map(() => ip.allowHandshake(a))).toEqual([true, true, true, false]);
  });

  it('bounds memory: past the tracking cap new addresses share one overflow bucket', () => {
    const { ip } = guard({ IP_MAX_TRACKED: '3' });
    const keys = [1, 2, 3, 4, 5].map((i) => ip.keyOf({}, `203.0.113.${i}`));
    expect(new Set(keys.slice(0, 3)).size).toBe(3);
    expect(keys[3]).toBe(keys[4]);
    expect(keys[3]).not.toBe(keys[0]);
  });

  it('forgets idle addresses on prune, freeing tracking slots', () => {
    const { ip, clock } = guard({ IP_MAX_TRACKED: '1', IP_JOIN_BURST: '1', IP_JOIN_PER_MIN: '60' });
    const a = ip.keyOf({}, '203.0.113.1');
    ip.take('join', a);
    const b = ip.keyOf({}, '203.0.113.2'); // over the cap
    expect(b).toBe(OVERFLOW_KEY);
    clock.advance(5000); // bucket fully refilled
    ip.prune();
    expect(ip.keyOf({}, '203.0.113.2')).toMatch(/^[0-9a-f]{24}$/);
  });

  it('clear() erases every address-derived entry', () => {
    const { ip } = guard({ IP_MAX_CONNECTIONS: '1' });
    const a = ip.keyOf({}, '203.0.113.7');
    ip.opened(a);
    ip.take('join', a);
    ip.clear();
    expect(ip.opened(a)).toBe(true);
  });
});

describe('config', () => {
  it('is off by default and validates the header name', () => {
    expect(loadConfig({}).ip.enabled).toBe(false);
    expect(() => loadConfig({ CLIENT_IP_HEADER: 'bad header!' })).toThrow(ConfigError);
    expect(loadConfig({ CLIENT_IP_HEADER: 'CF-Connecting-IP' }).ip.header).toBe('cf-connecting-ip');
  });

  it('refuses per-address limits on a Unix socket without a client-address header', () => {
    const env = { IP_LIMITS_ENABLED: 'true', UNIX_SOCKET_PATH: '/tmp/x.sock' };
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, CLIENT_IP_HEADER: 'x-forwarded-for' })).not.toThrow();
  });
});
