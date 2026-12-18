import { afterEach, describe, expect, it } from 'vitest';
import { startTestServer } from '../helpers/harness.js';
import type { TestServer } from '../helpers/harness.js';

let ts: TestServer | undefined;
afterEach(async () => {
  await ts?.close();
  ts = undefined;
});

describe('/.well-known/security.txt', () => {
  it('is served as plain text with a contact URL, no email address and a valid Expires date', async () => {
    ts = await startTestServer();
    const res = await fetch(`${ts.url}/.well-known/security.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    const body = await res.text();
    expect(body).toMatch(/^Contact: https:\/\/github\.com\/.+\/security\/advisories\/new$/m);
    expect(body).not.toMatch(/@/);
    const expires = /^Expires: (.+)$/m.exec(body)?.[1];
    expect(expires && Number.isNaN(Date.parse(expires))).toBeFalsy();
  });

  it('keeps the strict headers and refuses other methods', async () => {
    ts = await startTestServer();
    const res = await fetch(`${ts.url}/.well-known/security.txt`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toBeTruthy();
    const post = await fetch(`${ts.url}/.well-known/security.txt`, { method: 'POST' });
    expect(post.status).toBe(405);
  });
});
