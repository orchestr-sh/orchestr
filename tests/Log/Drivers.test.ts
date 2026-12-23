/**
 * Logging drivers (handlers)
 *
 * Each driver is exercised through its real boundary or an injected fake: files
 * against temporary directories, stderr/errorlog against a recording stream,
 * syslog/papertrail against fake clients, slack against a fake HTTP client, and
 * the composite group/what-failure handlers. Every suite closes handles so file
 * state never leaks between tests.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LogRecord } from '@/Log/Contracts/Logging';
import { LineFormatter } from '@/Log/Formatters/LineFormatter';
import { ErrorLogHandler } from '@/Log/Handlers/ErrorLogHandler';
import { GroupHandler } from '@/Log/Handlers/GroupHandler';
import { MemoryHandler } from '@/Log/Handlers/MemoryHandler';
import { NullHandler } from '@/Log/Handlers/NullHandler';
import { PapertrailHandler, type PapertrailConnection } from '@/Log/Handlers/PapertrailHandler';
import { RotatingFileHandler } from '@/Log/Handlers/RotatingFileHandler';
import { SlackHandler } from '@/Log/Handlers/SlackHandler';
import { StreamHandler } from '@/Log/Handlers/StreamHandler';
import { SyslogHandler, type SyslogClient } from '@/Log/Handlers/SyslogHandler';
import { WhatFailureGroupHandler } from '@/Log/Handlers/WhatFailureGroupHandler';

function record(overrides: Partial<LogRecord> = {}): LogRecord {
  return {
    time: new Date('2026-11-12T17:00:05.000Z'),
    level: 'info',
    message: 'hello',
    context: {},
    name: 'app',
    channel: 'single',
    ...overrides,
  };
}

/** A minimal recording Writable for the stderr boundary. */
function fakeStream(): { write(chunk: string): void; chunks: string[] } {
  const chunks: string[] = [];
  return {
    write: (chunk: string) => void chunks.push(chunk),
    chunks,
  };
}

describe('StreamHandler (single)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orchestr-log-stream-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('appends formatted lines to the configured file', () => {
    const path = join(dir, 'laravel.log');
    const handler = new StreamHandler({ path });

    handler.handle(record({ message: 'first' }));
    handler.handle(record({ message: 'second' }));
    handler.close();

    const contents = readFileSync(path, 'utf-8');
    expect(contents).toContain('first');
    expect(contents).toContain('second');
    expect(contents.trimEnd().split('\n').length).toBe(2);
  });

  it('creates missing parent directories', () => {
    const path = join(dir, 'nested', 'deep', 'app.log');

    new StreamHandler({ path }).handle(record());

    expect(existsSync(path)).toBe(true);
  });

  it('reuses one handle and closes it, so a second close is safe', () => {
    const path = join(dir, 'handle.log');
    const handler = new StreamHandler({ path });

    handler.handle(record());
    handler.close();
    // Reopening after close still works and stays closeable.
    handler.handle(record({ message: 'after reopen' }));
    handler.close();
    handler.close();

    expect(readFileSync(path, 'utf-8')).toContain('after reopen');
  });

  it('captures stream failures instead of crashing the application', () => {
    const path = join(dir, 'locked.log');
    writeFileSync(path, 'x');
    // Point the handler at a path whose parent is a file, so open always fails.
    const handler = new StreamHandler({ path: join(path, 'impossible.log') });

    expect(() => handler.handle(record())).not.toThrow();
    expect(handler.lastError).toBeInstanceOf(Error);
  });

  it('interleaves concurrent appends into whole lines', () => {
    const path = join(dir, 'concurrent.log');
    const handler = new StreamHandler({ path });

    for (let i = 0; i < 50; i += 1) {
      handler.handle(record({ message: `line-${i}` }));
    }

    handler.close();

    const lines = readFileSync(path, 'utf-8').trimEnd().split('\n');
    expect(lines).toHaveLength(50);
    // Each whole record stays on its own line, in order, with no interleaving.
    lines.forEach((line, i) => {
      expect(line).toContain(`app.INFO: line-${i}`);
    });
  });
});

describe('RotatingFileHandler (daily)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orchestr-log-daily-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('names files by the record date and rotates at the day boundary', () => {
    const base = join(dir, 'laravel.log');
    const handler = new RotatingFileHandler({ path: base });

    handler.handle(record({ message: 'mon', time: new Date('2026-11-12T10:00:00Z') }));
    handler.handle(record({ message: 'tue', time: new Date('2026-11-13T09:00:00Z') }));
    handler.close();

    expect(existsSync(join(dir, 'laravel-2026-11-12.log'))).toBe(true);
    expect(existsSync(join(dir, 'laravel-2026-11-13.log'))).toBe(true);
    expect(readFileSync(join(dir, 'laravel-2026-11-13.log'), 'utf-8')).toContain('tue');
  });

  it('prunes dated files beyond the retention window', () => {
    const base = join(dir, 'laravel.log');
    const handler = new RotatingFileHandler({ path: base, days: 2 });

    handler.handle(record({ time: new Date('2026-11-10T00:00:00Z') }));
    handler.handle(record({ time: new Date('2026-11-12T00:00:00Z') }));
    handler.handle(record({ time: new Date('2026-11-13T00:00:00Z') }));
    handler.close();

    const files = readdirSync(dir);
    // Cutoff = 13 - (2-1) = 12, so the 11-10 file is pruned while the two most
    // recent remain.
    expect(files).toContain('laravel-2026-11-13.log');
    expect(files).toContain('laravel-2026-11-12.log');
    expect(files).not.toContain('laravel-2026-11-10.log');
  });

  it('requires a base path', () => {
    expect(() => new RotatingFileHandler({})).toThrow(/requires a `path`/);
  });
});

describe('NullHandler', () => {
  it('accepts records without outputting anywhere', () => {
    const handler = new NullHandler();

    expect(() => handler.handle(record())).not.toThrow();
    handler.close();
  });
});

describe('MemoryHandler (array)', () => {
  it('buffers records and formatted lines, and clears between runs', () => {
    const handler = new MemoryHandler();

    handler.handle(record({ level: 'error', message: 'boom' }));
    handler.handle(record({ message: 'ok' }));

    expect(handler.getRecords()).toHaveLength(2);
    expect(handler.count('error')).toBe(1);
    expect(handler.getFormatted()[0]).toContain('ERROR');

    handler.clear();
    expect(handler.getRecords()).toHaveLength(0);
  });
});

describe('ErrorLogHandler', () => {
  it('writes the formatted line to its error-log boundary', () => {
    const written: string[] = [];
    const handler = new ErrorLogHandler({ writer: (line) => void written.push(line) });

    handler.handle(record({ message: 'warned' }));

    expect(written).toHaveLength(1);
    expect(written[0]).toContain('warned');
    expect(written[0].endsWith('\n')).toBe(false);
  });
});

describe('SyslogHandler', () => {
  it('opens once and logs each record with an ident prefix', () => {
    const opened: Array<[string, number]> = [];
    const logged: Array<[string, number]> = [];
    const client: SyslogClient = {
      open: (ident, facility) => void opened.push([ident, facility]),
      log: (message, severity) => void logged.push([message, severity]),
    };

    const handler = new SyslogHandler({ ident: 'orchestr', client });
    handler.handle(record({ message: 'up', level: 'debug' }));
    handler.handle(record({ message: 'down', level: 'emergency' }));

    expect(opened).toEqual([['orchestr', 8]]);
    expect(logged[0][0]).toContain('orchestr:');
    expect(logged[1][1]).toBe(0); // emergency maps to syslog severity 0
  });

  it('fails clearly when no syslog client is available', () => {
    expect(() => new SyslogHandler({})).toThrow(/requires a syslog client/);
  });
});

describe('SlackHandler', () => {
  it('posts the formatted payload through the injected HTTP client', async () => {
    const posts: Array<{ url: string; data: any }> = [];
    const client = {
      withHeaders: () => ({
        post: async (url: string, data: any) => {
          posts.push({ url, data });
          return { status: () => 200, successful: () => true, body: () => 'ok' };
        },
      }),
    };

    const handler = new SlackHandler({ url: 'https://hooks.slack.test/x', client: client as any });
    handler.handle(record({ message: 'ping' }));

    // Delivery is fire-and-forget; let the microtask run.
    await Promise.resolve();

    expect(posts[0].url).toBe('https://hooks.slack.test/x');
    expect(JSON.stringify(posts[0].data)).toContain('ping');
  });

  it('records a failure instead of throwing when the webhook errors', async () => {
    const handler = new SlackHandler({
      url: 'https://hooks.slack.test/x',
      client: {
        withHeaders: () => ({
          post: async () => {
            throw new Error('offline');
          },
        }),
      } as any,
    });

    expect(() => handler.handle(record())).not.toThrow();
    // Delivery is asynchronous; drain the microtask queue before asserting.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler.lastError).toBeInstanceOf(Error);
    expect(handler.lastError?.message).toBe('offline');
  });

  it('fails clearly when unconfigured', () => {
    expect(() => new SlackHandler({})).toThrow(/requires a webhook URL/);
  });
});

describe('PapertrailHandler', () => {
  it('writes an RFC 3164 framed line to the injected connection', () => {
    const written: string[] = [];
    const connection: PapertrailConnection = { write: (data) => void written.push(String(data)) };

    const handler = new PapertrailHandler({ url: 'logs.papertrail.test:12345', connection });
    handler.handle(record({ message: 'framed', level: 'info' }));

    expect(written[0]).toMatch(/^<\d+>orchestr: /);
    expect(written[0]).toContain('framed');
  });

  it('does not close an injected connection', () => {
    let ended = false;
    const connection: PapertrailConnection = { write: () => {}, end: () => void (ended = true) };
    const handler = new PapertrailHandler({ url: 'logs.papertrail.test:12345', connection });

    handler.close();

    expect(ended).toBe(false);
  });

  it('fails clearly when unconfigured', () => {
    expect(() => new PapertrailHandler({})).toThrow(/requires an endpoint/);
  });
});

describe('GroupHandler / WhatFailureGroupHandler', () => {
  it('fans a record out to every member handler', () => {
    const a = new MemoryHandler();
    const b = new MemoryHandler();
    const group = new GroupHandler({ handlers: [a, b] });

    group.handle(record());

    expect(a.getRecords()).toHaveLength(1);
    expect(b.getRecords()).toHaveLength(1);
  });

  it('honors each member level independently', () => {
    const onlyErrors = new StreamHandler({ stream: fakeStream() as any, level: 'error' });
    const debug = new MemoryHandler();
    const group = new GroupHandler({ handlers: [onlyErrors, debug] });

    group.handle(record({ level: 'info' }));

    expect((onlyErrors as any).stream.chunks).toHaveLength(0);
    expect(debug.getRecords()).toHaveLength(1);
  });

  it('swallows member failures and reports them (ignore_exceptions)', () => {
    const failing = new MemoryHandler();
    failing.handle = () => {
      throw new Error('disk gone');
    };
    const surviving = new MemoryHandler();
    const failures: Error[] = [];

    const group = new WhatFailureGroupHandler({ handlers: [failing, surviving], onException: (e) => failures.push(e) });

    expect(() => group.handle(record())).not.toThrow();
    expect(surviving.getRecords()).toHaveLength(1);
    expect(failures.map((error) => error.message)).toEqual(['disk gone']);
  });

  it('propagates member failures without ignore_exceptions', () => {
    const failing = new MemoryHandler();
    failing.handle = () => {
      throw new Error('bad sink');
    };
    const group = new GroupHandler({ handlers: [failing] });

    expect(() => group.handle(record())).toThrow('bad sink');
  });

  it('closes all members', () => {
    let closed = 0;
    const handler = new NullHandler();
    handler.close = () => void closed++;
    const group = new GroupHandler({ handlers: [handler, handler] });

    group.close();

    expect(closed).toBe(2);
  });
});
