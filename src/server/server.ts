import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { Server as IoServer } from 'socket.io';
import { createApp, isOriginAllowed, resolvePublicDir } from './app.js';
import { systemClock } from './clock.js';
import type { Clock } from './clock.js';
import type { Config } from './config.js';
import { silentLogger } from './logger.js';
import type { Logger } from './logger.js';
import { IpGuard } from './services/ipGuard.js';
import { RoomService } from './services/roomService.js';
import { SessionService } from './services/sessionService.js';
import { createLimiters, createNotifier, registerConnection } from './socket/handlers.js';
import type { OnyxIo, Services } from './socket/handlers.js';

export interface OnyxServer {
  http: HttpServer;
  io: OnyxIo;
  services: Services;
  /** Runs one cleanup pass (also invoked on a timer). */
  sweep(): void;
  listen(): Promise<void>;
  /** TCP port actually bound (undefined for a Unix socket). */
  port(): number | undefined;
  close(): Promise<void>;
}

export interface Deps {
  clock?: Clock;
  log?: Logger;
  publicDir?: string;
  /** Disable the background timer (tests drive sweep() manually). */
  autoSweep?: boolean;
}

export function createOnyxServer(cfg: Config, deps: Deps = {}): OnyxServer {
  const clock = deps.clock ?? systemClock;
  const log = deps.log ?? silentLogger;
  const app = createApp(cfg, deps.publicDir ?? resolvePublicDir());
  const http = createServer(app);
  // Bound open connections (every one costs memory/fds even before it authenticates).
  http.maxConnections = cfg.maxConnections;

  const ip = new IpGuard(cfg, clock);

  const io: OnyxIo = new IoServer(http, {
    serveClient: false,
    // WebSocket only: no HTTP long-polling sessions to attack, and no CORS headers are ever sent.
    transports: ['websocket'],
    perMessageDeflate: false,
    maxHttpBufferSize: 16 * 1024,
    pingInterval: 20_000,
    pingTimeout: 20_000,
    connectTimeout: 10_000,
    // Deliberately NOT enabling connectionStateRecovery: it would buffer packets server-side.
    allowRequest: (req, cb) => {
      const ok = isOriginAllowed(req.headers.origin, req.headers.host, cfg.allowedOrigins);
      cb(null, ok && ip.allowHandshake(ip.keyOf(req.headers, req.socket.remoteAddress)));
    },
  });

  const sessions = new SessionService(cfg, clock);
  const rooms = new RoomService(cfg, clock, createNotifier(io, sessions));
  const services: Services = {
    cfg,
    clock,
    log,
    sessions,
    rooms,
    limiters: createLimiters(cfg, clock),
    ip,
  };

  io.on('connection', (socket) => registerConnection(io, socket, services));

  const sweep = (): void => {
    for (const session of sessions.sweep()) {
      const sock = session.socketId ? io.sockets.sockets.get(session.socketId) : undefined;
      rooms.removeSession(session, 'session_ended');
      services.limiters.msg.forget(session.id);
      services.limiters.signal.forget(session.id);
      if (sock) {
        sock.emit('session:expired');
        sock.disconnect(true);
      }
    }
    rooms.sweep();
    for (const l of Object.values(services.limiters)) l.prune();
    ip.prune();
  };

  let timer: NodeJS.Timeout | undefined;
  if (deps.autoSweep !== false) {
    timer = setInterval(sweep, cfg.sweepIntervalMs);
    timer.unref();
  }

  const listen = (): Promise<void> =>
    new Promise((resolve, reject) => {
      http.once('error', reject);
      const done = (): void => {
        http.off('error', reject);
        resolve();
      };
      if (cfg.unixSocketPath) {
        if (existsSync(cfg.unixSocketPath)) unlinkSync(cfg.unixSocketPath);
        http.listen(cfg.unixSocketPath, () => {
          chmodSync(cfg.unixSocketPath as string, 0o660);
          done();
        });
      } else {
        http.listen(cfg.port, cfg.host, done);
      }
    });

  const close = async (): Promise<void> => {
    if (timer) clearInterval(timer);
    io.emit('server:shutdown');
    rooms.destroy(); // erases every room and message before sockets are torn down
    sessions.clear();
    for (const l of Object.values(services.limiters)) l.clear();
    ip.clear();
    await io.close(); // also closes the underlying HTTP server
    if (cfg.unixSocketPath && existsSync(cfg.unixSocketPath)) unlinkSync(cfg.unixSocketPath);
  };

  const port = (): number | undefined => {
    const addr = http.address();
    return typeof addr === 'object' && addr ? addr.port : undefined;
  };

  return { http, io, services, sweep, listen, port, close };
}
