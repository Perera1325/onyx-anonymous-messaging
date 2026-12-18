import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import type { Config } from './config.js';
import { SECURITY_TXT } from './securityTxt.js';

/** Locates the built frontend (dist/public) both when running from dist/ and via tsx from src/. */
export function resolvePublicDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '../public'), path.resolve(here, '../../dist/public')];
  return candidates.find((c) => existsSync(path.join(c, 'index.html'))) ?? candidates[0] ?? here;
}

export const CSP_DIRECTIVES = {
  defaultSrc: ["'none'"],
  // 'wasm-unsafe-eval' only permits compiling WebAssembly (libsodium); it does NOT allow eval().
  scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
  styleSrc: ["'self'"],
  connectSrc: ["'self'"], // same-origin fetch and WebSocket only
  imgSrc: ["'self'"],
  fontSrc: ["'none'"],
  manifestSrc: ["'self'"],
  baseUri: ["'none'"],
  formAction: ["'none'"],
  frameAncestors: ["'none'"],
  objectSrc: ["'none'"],
} as const;

/**
 * Same-origin policy for browser-initiated connections. Browsers always send Origin on WebSocket
 * handshakes; requests without Origin (non-browser clients) are allowed because authorization never
 * depends on cookies or ambient credentials. This is defence in depth, not access control.
 */
export function isOriginAllowed(
  origin: string | undefined,
  host: string | undefined,
  allowed: readonly string[],
): boolean {
  if (origin === undefined) return true;
  if (allowed.includes(origin)) return true;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function createApp(cfg: Config, publicDir: string): Express {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');

  app.use(
    helmet({
      contentSecurityPolicy: { useDefaults: false, directives: { ...CSP_DIRECTIVES } },
      referrerPolicy: { policy: 'no-referrer' },
      strictTransportSecurity: cfg.httpsEnabled
        ? { maxAge: 31_536_000, includeSubDomains: false }
        : false,
      crossOriginEmbedderPolicy: { policy: 'require-corp' },
      crossOriginOpenerPolicy: { policy: 'same-origin' },
      crossOriginResourcePolicy: { policy: 'same-origin' },
    }),
  );
  app.use((_req, res, next) => {
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    );
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // The API is Socket.IO only; reject everything but safe methods before any routing.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).set('Allow', 'GET, HEAD').type('text/plain').send('Method Not Allowed');
      return;
    }
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' }); // deliberately no version, uptime, counts or host details
  });

  app.get('/.well-known/security.txt', (_req, res) => {
    res.type('text/plain; charset=utf-8').send(SECURITY_TXT);
  });

  app.use(express.static(publicDir, { index: 'index.html', dotfiles: 'ignore', redirect: false }));

  app.use((_req, res) => {
    res.status(404).type('text/plain').send('Not Found');
  });
  // Safe error handler: never leaks stack traces or internals.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express identifies error handlers by arity (4)
  app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).type('text/plain').send('Internal Server Error');
  });
  return app;
}
