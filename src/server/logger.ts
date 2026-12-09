import type { Config } from './config.js';

/**
 * Minimal operational logger. It accepts ONLY a fixed event name and optional numeric counters, so
 * message content, tokens, room ids, invitation URLs and addresses cannot be logged by mistake.
 */
export type Level = Config['logLevel'];
const ORDER: Record<Level, number> = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

export interface Logger {
  error(event: string, counters?: Record<string, number>): void;
  warn(event: string, counters?: Record<string, number>): void;
  info(event: string, counters?: Record<string, number>): void;
  debug(event: string, counters?: Record<string, number>): void;
}

export function createLogger(
  level: Level,
  sink: (line: string) => void = (l) => process.stdout.write(`${l}\n`),
): Logger {
  const emit =
    (lvl: Level) =>
    (event: string, counters: Record<string, number> = {}): void => {
      if (ORDER[lvl] > ORDER[level]) return;
      const safe = /^[a-z0-9_.:-]{1,64}$/.test(event) ? event : 'invalid_event_name';
      sink(JSON.stringify({ t: new Date().toISOString(), level: lvl, event: safe, ...counters }));
    };
  return { error: emit('error'), warn: emit('warn'), info: emit('info'), debug: emit('debug') };
}

export const silentLogger: Logger = createLogger('silent');
