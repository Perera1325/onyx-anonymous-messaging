// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  describeRoom,
  extractInvite,
  formatRemaining,
  removeUpTo,
  renderMembers,
  renderMessage,
  renderPublicList,
  tickExpiry,
} from '../../src/client/render.js';
import type { ChatMessage, RoomSnapshot } from '../../src/shared/client/onyxClient.js';

const XSS = [
  '<img src=x onerror="window.__pwned=1">',
  '<script>window.__pwned=2</script>',
  '"><svg onload=window.__pwned=3>',
  'javascript:window.__pwned=4',
  '<a href="javascript:window.__pwned=5">x</a>',
];

const base: ChatMessage = {
  roomId: 'r',
  id: 1,
  from: 'AAAAAAAAAAA',
  text: '',
  ts: Date.now(),
  expiresAt: Date.now() + 60_000,
  own: false,
};

describe('XSS-safe rendering', () => {
  it.each(XSS)('renders message text inertly: %s', (payload) => {
    const li = renderMessage(document, { ...base, text: payload }, 'BBBBBBBBBBB');
    document.body.append(li);
    expect(li.querySelector('.body')?.textContent).toBe(payload);
    expect(li.querySelectorAll('img, script, svg, a, iframe').length).toBe(0);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('renders hostile member ids and room titles as text', () => {
    const list = document.createElement('ul');
    renderPublicList(
      document,
      list,
      [
        {
          roomId: 'r',
          kind: 'public',
          title: '<b onmouseover=alert(1)>t</b>',
          members: 1,
          capacity: 10,
        },
      ],
      () => undefined,
    );
    expect(list.querySelector('b')).toBeNull();
    expect(list.textContent).toContain('<b onmouseover=alert(1)>t</b>');
    const snap: RoomSnapshot = {
      roomId: 'r',
      kind: 'public',
      selfId: 'AAAAAAAAAAA',
      members: [{ memberId: '<img src=x>', order: 1 }],
      leader: 'AAAAAAAAAAA',
      secure: true,
      expiresAt: 0,
    };
    const ml = document.createElement('ul');
    renderMembers(document, ml, snap, () => undefined);
    expect(ml.querySelector('img')).toBeNull();
  });

  it('does not use unsafe HTML sinks anywhere in the client sources', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const path = await import('node:path');
    const dir = path.join(process.cwd(), 'src', 'client');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const src = readFileSync(path.join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
    }
  });
});

describe('message expiry display', () => {
  it('formats the countdown', () => {
    expect(formatRemaining(61_000)).toBe('1:01');
    expect(formatRemaining(-5)).toBe('0:00');
  });

  it('removes expired messages and updates timers', () => {
    const log = document.createElement('ol');
    const now = Date.now();
    log.append(
      renderMessage(document, { ...base, id: 1, expiresAt: now - 1, text: 'old' }, 'x'),
      renderMessage(document, { ...base, id: 2, expiresAt: now + 90_000, text: 'new' }, 'x'),
    );
    expect(tickExpiry(log, now)).toBe(1);
    expect(log.children).toHaveLength(1);
    expect(log.querySelector('.timer')?.textContent).toBe('1:30');
    removeUpTo(log, 2);
    expect(log.children).toHaveLength(0);
  });
});

describe('invitation parsing and status text', () => {
  const secret = 'A'.repeat(43);
  it('extracts secrets from links and bare values only', () => {
    expect(extractInvite(`https://x.onion/#join=${secret}`)).toBe(secret);
    expect(extractInvite(secret)).toBe(secret);
    expect(extractInvite(`https://x.example/?join=${secret}`)).toBeUndefined();
    expect(extractInvite('short')).toBeUndefined();
    expect(extractInvite(`#join=${secret}x`)).toBeUndefined();
  });

  it('describes room state without overclaiming', () => {
    const waiting: RoomSnapshot = {
      roomId: 'r',
      kind: 'private',
      selfId: 'a',
      members: [{ memberId: 'a', order: 1 }],
      leader: 'a',
      secure: false,
      expiresAt: 0,
    };
    expect(describeRoom(waiting)).toContain('Waiting');
    expect(describeRoom({ ...waiting, kind: 'public', secure: true })).toContain(
      'server can see room titles and membership',
    );
  });
});
