import { ConfigError, loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createOnyxServer } from './server.js';

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(78);
    }
    throw err;
  }
  const log = createLogger(cfg.logLevel);
  const server = createOnyxServer(cfg, { log });
  await server.listen();
  log.info('listening', cfg.unixSocketPath ? {} : { port: server.port() ?? 0 });

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info(`shutdown:${signal.toLowerCase()}`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    server
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  // Never write error details: stacks can contain request data. Crash and let the supervisor restart.
  process.on('uncaughtException', () => {
    log.error('uncaught_exception');
    process.exit(1);
  });
  process.on('unhandledRejection', () => {
    log.error('unhandled_rejection');
    process.exit(1);
  });
}

void main();
