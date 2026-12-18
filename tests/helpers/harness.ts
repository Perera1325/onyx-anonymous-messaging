import { io as connect } from 'socket.io-client';
import type { ClientSocket } from '../../src/shared/client/onyxClient.js';
import { OnyxClient } from '../../src/shared/client/onyxClient.js';
import type { ChatMessage } from '../../src/shared/client/onyxClient.js';
import { loadConfig } from '../../src/server/config.js';
import type { Config } from '../../src/server/config.js';
import { FakeClock } from '../../src/server/clock.js';
import { createOnyxServer } from '../../src/server/server.js';
import type { OnyxServer } from '../../src/server/server.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface TestServer {
  server: OnyxServer;
  clock: FakeClock;
  cfg: Config;
  url: string;
  close(): Promise<void>;
}

export async function startTestServer(env: Record<string, string> = {}): Promise<TestServer> {
  const cfg = loadConfig({ HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', ...env });
  const clock = new FakeClock();
  const dir = mkdtempSync(path.join(tmpdir(), 'onyx-public-'));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>t</title>');
  const server = createOnyxServer(cfg, { clock, autoSweep: false, publicDir: dir });
  await server.listen();
  return {
    server,
    clock,
    cfg,
    url: `http://127.0.0.1:${server.port()}`,
    close: () => server.close(),
  };
}

export interface TestClient {
  client: OnyxClient;
  socket: ClientSocket;
  messages: ChatMessage[];
  notices: string[];
  closed: { roomId: string; reason: string }[];
}

export async function newClient(
  url: string,
  opts: { origin?: string; start?: boolean; headers?: Record<string, string> } = {},
): Promise<TestClient> {
  const socket: ClientSocket = connect(url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    autoConnect: false,
    ...(opts.origin || opts.headers
      ? { extraHeaders: { ...(opts.origin ? { Origin: opts.origin } : {}), ...opts.headers } }
      : {}),
  });
  const client = await OnyxClient.create(socket);
  const tc: TestClient = { client, socket, messages: [], notices: [], closed: [] };
  client.on('message', (m) => tc.messages.push(m));
  client.on('notice', (n) => tc.notices.push(n.text));
  client.on('closed', (c) => tc.closed.push(c));
  if (opts.start !== false) await client.start();
  return tc;
}

export async function until(cond: () => boolean, ms = 3000, label = 'condition'): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
