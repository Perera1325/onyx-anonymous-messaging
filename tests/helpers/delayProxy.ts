import net from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * A TCP proxy that adds a fixed one-way delay per direction (to emulate Tor) and can drop every
 * connection at once (to emulate a circuit failure). Delay is constant per direction, so Node's timers
 * keep bytes strictly in order, exactly like a real TCP stream.
 */
export interface DelayProxy {
  port: number;
  url: string;
  /** Destroys all open connections immediately; bytes still waiting in a delay queue are lost. */
  dropAll(): void;
  setDelay(opts: { upMs?: number; downMs?: number }): void;
  close(): Promise<void>;
}

export async function startDelayProxy(
  targetPort: number,
  delay: { upMs?: number; downMs?: number } = {},
): Promise<DelayProxy> {
  let upMs = delay.upMs ?? 0;
  let downMs = delay.downMs ?? 0;
  const sockets = new Set<net.Socket>();
  const pipe = (from: net.Socket, to: net.Socket, ms: () => number): void => {
    from.on('data', (chunk) => {
      const d = ms();
      if (d <= 0) {
        if (!to.destroyed) to.write(chunk);
      } else {
        setTimeout(() => {
          if (!to.destroyed) to.write(chunk);
        }, d);
      }
    });
    from.on('close', () => to.destroy());
    from.on('error', () => to.destroy());
  };
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    sockets.add(client);
    sockets.add(upstream);
    client.once('close', () => sockets.delete(client));
    upstream.once('close', () => sockets.delete(upstream));
    pipe(client, upstream, () => upMs);
    pipe(upstream, client, () => downMs);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    dropAll: () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
    },
    setDelay: (o) => {
      if (o.upMs !== undefined) upMs = o.upMs;
      if (o.downMs !== undefined) downMs = o.downMs;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
