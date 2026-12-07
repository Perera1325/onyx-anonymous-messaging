import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/server/logger.js';

describe('logger', () => {
  it('emits only fixed event names and numeric counters', () => {
    const lines: string[] = [];
    const log = createLogger('info', (l) => lines.push(l));
    log.info('listening', { port: 3000 });
    log.info('Bad Event With Secret abc123');
    log.debug('hidden');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'listening', port: 3000 });
    expect(JSON.parse(lines[1]!).event).toBe('invalid_event_name');
    expect(lines.join('')).not.toContain('abc123');
  });
});
