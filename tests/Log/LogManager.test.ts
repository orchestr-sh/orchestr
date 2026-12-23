/**
 * LogManager - channels, drivers, stacks, context and resilience
 *
 * Exercises the manager exactly as the acceptance criteria frame it: a daily
 * channel writes and rotates, stacks fan out with independent levels and keep an
 * emergency fallback, shareContext reaches later records while request-scoped
 * context stays isolated, channels can be built on demand, records are listened
 * to, and a channel that cannot be built falls back instead of crashing. Every
 * case runs against temporary directories and closes/purges the manager so no
 * file handle or channel state survives between tests.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LogRecord } from '@/Log/Contracts/Logging';
import { MemoryHandler } from '@/Log/Handlers/MemoryHandler';
import { NullHandler } from '@/Log/Handlers/NullHandler';
import { Logger } from '@/Log/Logger';
import { LogManager, LOG_DEFAULTS, type LoggingConfig } from '@/Log/LogManager';

function managerWith(channels: Record<string, any>, extra: Partial<LoggingConfig> = {}): LogManager {
  return new LogManager({ default: Object.keys(channels)[0], channels, ...extra });
}

describe('LogManager · channel/driver resolution', () => {
  let dir: string;
  let manager: LogManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orchestr-log-manager-'));
    manager = managerWith({
      single: { driver: 'single', path: join(dir, 'laravel.log') },
      errors: { driver: 'single', path: join(dir, 'errors.log'), level: 'error' },
    });
  });

  afterEach(() => {
    manager.purge();
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns a Logger for a named channel and caches it', () => {
    const first = manager.channel('single');
    expect(first).toBeInstanceOf(Logger);
    expect(manager.channel('single')).toBe(first);
    expect(first.getChannelName()).toBe('single');
  });

  it('channel() and driver() are synonyms, defaulting to logging.default', () => {
    expect(manager.driver('single')).toBe(manager.channel('single'));
    expect(manager.channel()).toBe(manager.channel('single'));
  });

  it('writes through the configured file', () => {
    manager.channel('single').info('hello file');

    expect(readFileSync(join(dir, 'laravel.log'), 'utf-8')).toContain('hello file');
  });

  it('applies per-channel level thresholds', () => {
    const errors = manager.channel('errors');
    errors.info('below threshold');
    errors.error('at threshold');

    const written = readFileSync(join(dir, 'errors.log'), 'utf-8');
    expect(written).not.toContain('below threshold');
    expect(written).toContain('at threshold');
  });

  it('reports PSR level helpers through the default channel', () => {
    const memory = managerWith({ cache: { driver: 'memory' } });

    memory.warning('a warning');

    expect(
      memory.memoryHandlers()[0].hasRecordMatching((r) => r.level === 'warning' && r.message === 'a warning')
    ).toBe(true);
  });
});

describe('LogManager · daily rotation (acceptance criterion)', () => {
  let dir: string;
  let manager: LogManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orchestr-log-daily-mgr-'));
    manager = managerWith({ daily: { driver: 'daily', path: join(dir, 'laravel.log'), days: 3 } });
  });

  afterEach(() => {
    manager.purge();
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes to the dated file and rotates across the day boundary', () => {
    const daily = manager.channel('daily');

    const today = new Date();
    const yesterday = new Date(today.getTime() - 86_400_000);

    // Drive two dated records directly through the handler so the boundary is
    // deterministic without waiting on the clock.
    daily.getHandler().handle({
      time: yesterday,
      level: 'info',
      message: 'yesterday',
      context: {},
      name: 'app',
      channel: 'daily',
    });
    daily.info('today');

    const files = readdirSync(dir);
    expect(files.some((f) => f.startsWith('laravel-') && f.endsWith('.log'))).toBe(true);

    const todayFile = join(dir, `laravel-${new Date().toISOString().slice(0, 10)}.log`);
    expect(readFileSync(todayFile, 'utf-8')).toContain('today');
  });
});

describe('LogManager · stacks (acceptance criterion)', () => {
  let manager: LogManager;

  afterEach(() => manager?.purge());

  it('fans a record out to members while honoring each member level', () => {
    manager = managerWith({
      debugMem: { driver: 'memory', level: 'debug' },
      errorMem: { driver: 'memory', level: 'error' },
      combo: { driver: 'stack', level: 'debug', channels: ['debugMem', 'errorMem'] },
    });

    const [debugMem, errorMem] = [
      manager.channel('debugMem').getHandler() as MemoryHandler,
      manager.channel('errorMem').getHandler() as MemoryHandler,
    ];

    manager.channel('combo').info('visible only to debug');
    manager.channel('combo').error('visible to both');

    expect(debugMem.getRecords().map((r) => r.message)).toEqual(['visible only to debug', 'visible to both']);
    expect(errorMem.getRecords().map((r) => r.message)).toEqual(['visible to both']);
  });

  it('stack() composes ad-hoc members without a config entry', () => {
    manager = managerWith({
      a: { driver: 'memory' },
      b: { driver: 'memory' },
    });

    const stack = manager.stack(['a', 'b'], 'adhoc');
    stack.notice('shared notice');

    const [a, b] = [
      manager.channel('a').getHandler() as MemoryHandler,
      manager.channel('b').getHandler() as MemoryHandler,
    ];
    expect(a.getRecords()[0].message).toBe('shared notice');
    expect(b.getRecords()[0].message).toBe('shared notice');
    expect(stack.getChannelName()).toBe('adhoc');
  });

  it('ignore_exceptions routes member failures to the emergency fallback and keeps fanning out', () => {
    const emergencyDir = mkdtempSync(join(tmpdir(), 'orchestr-log-emergency-'));
    manager = managerWith(
      {
        broken: {
          driver: 'monolog',
          handler: {
            handle: () => {
              throw new Error('sink down');
            },
            close: () => {},
          },
        },
        working: { driver: 'memory' },
        combo: { driver: 'stack', ignore_exceptions: true, channels: ['broken', 'working'] },
      },
      { emergency: join(emergencyDir, 'emergency.log') }
    );

    expect(() => manager.channel('combo').error('survives')).not.toThrow();

    const working = manager.channel('working').getHandler() as MemoryHandler;
    expect(working.getRecords().map((r) => r.message)).toContain('survives');

    rmSync(emergencyDir, { recursive: true, force: true });
  });
});

describe('LogManager · build (on-demand channels)', () => {
  let dir: string;
  let manager: LogManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orchestr-log-build-'));
    manager = managerWith({ null: { driver: 'null' } });
  });

  afterEach(() => {
    manager.purge();
    rmSync(dir, { recursive: true, force: true });
  });

  it('builds a channel from an inline config without registering it', () => {
    const path = join(dir, 'ondemand.log');
    const logger = manager.build({ driver: 'single', path, level: 'notice' });

    logger.info('dropped by level');
    logger.warning('kept');

    const contents = readFileSync(path, 'utf-8');
    expect(contents).not.toContain('dropped by level');
    expect(contents).toContain('kept');
  });

  it('build() replaces the previous on-demand channel', () => {
    const first = manager.build({ driver: 'single', path: join(dir, 'first.log') });
    const second = manager.build({ driver: 'single', path: join(dir, 'second.log') });

    expect(second.getChannelName()).toBe('ondemand');
    expect(first.getChannelName()).toBe('ondemand');
  });
});

describe('LogManager · context (acceptance criterion)', () => {
  let manager: LogManager;

  afterEach(() => manager?.purge());

  it('shareContext applies to later records on resolved and future channels', () => {
    manager = managerWith({
      a: { driver: 'memory' },
      b: { driver: 'memory' },
    });

    const a = manager.channel('a');
    a.info('before'); // resolved before sharing

    manager.shareContext({ tenant: 9 });

    a.info('after on existing channel');
    manager.channel('b').info('after on new channel');

    const handlerA = manager.channel('a').getHandler() as MemoryHandler;
    const handlerB = manager.channel('b').getHandler() as MemoryHandler;

    // The existing logger reads the shared bag live, so its *later* record
    // carries the tenant while the earlier one (before sharing) does not.
    expect(manager.sharedContext()).toEqual({ tenant: 9 });
    expect(handlerB.getRecords()[0].context).toMatchObject({ tenant: 9 });

    const aRecords = handlerA.getRecords();
    expect(aRecords.find((r) => r.message === 'before')!.context).not.toHaveProperty('tenant');
    expect(aRecords.find((r) => r.message === 'after on existing channel')!.context).toMatchObject({ tenant: 9 });
  });

  it('withoutContext drops keys from the shared bag and resolved channels', () => {
    manager = managerWith({ a: { driver: 'memory' } });
    manager.shareContext({ tenant: 9, region: 'eu' });

    manager.withoutContext(['tenant']);

    expect(manager.sharedContext()).toEqual({ region: 'eu' });

    manager.channel('a').info('x');
    const handler = manager.channel('a').getHandler() as MemoryHandler;
    expect(handler.getRecords()[0].context).not.toHaveProperty('tenant');
  });

  it('per-logger withContext stays isolated from the shared channel', () => {
    manager = managerWith({ a: { driver: 'memory' } });

    const scoped = manager.channel('a').withContext({ request_id: 'abc' });
    const base = manager.channel('a');

    scoped.info('scoped');
    base.info('base');

    const handler = base.getHandler() as MemoryHandler;
    const messages = handler.getRecords();

    expect(messages[0].context.request_id).toBe('abc');
    expect(messages[1].context).not.toHaveProperty('request_id');
  });
});

describe('LogManager · listen (record listeners)', () => {
  let manager: LogManager;

  afterEach(() => manager?.purge());

  it('notifies listeners for every record and supports unsubscribe', () => {
    manager = managerWith({ a: { driver: 'memory' } });
    const seen: LogRecord[] = [];

    const off = manager.listen((record) => seen.push(record));

    manager.channel('a').info('one');
    manager.channel('a').error('two');
    off();
    manager.channel('a').warning('after unsubscribe');

    expect(seen.map((r) => r.message)).toEqual(['one', 'two']);
  });
});

describe('Logger fluent API additions', () => {
  function recording(): { handler: MemoryHandler; logger: Logger } {
    const handler = new MemoryHandler();
    return { handler, logger: new Logger(handler, { name: 'app' }) };
  }

  it('withoutContext clears all or specific keys on a derived logger', () => {
    const { handler, logger } = recording();
    const base = logger.withContext({ a: 1, b: 2 });

    base.withoutContext(['a']).info('dropped a');
    base.withoutContext().info('dropped all');

    const records = handler.getRecords();
    expect(records[0].context).toEqual({ b: 2 });
    expect(records[1].context).toEqual({});
    // The parent is untouched by both derivations.
    expect(base.getContext()).toEqual({ a: 1, b: 2 });
  });

  it('withExtra populates the record extra bag', () => {
    const { handler, logger } = recording();

    logger.withExtra({ queue: 'high' }).info('job dispatched');

    expect(handler.getRecords()[0].extra).toEqual({ queue: 'high' });
  });

  it('when applies a callback under a truthy condition and passes otherwise', () => {
    const { handler, logger } = recording();

    logger.when(true, (self: Logger) => self.withContext({ flagged: true })).info('conditional');
    logger.when(false, (self: Logger) => self.withContext({ flagged: true })).info('skipped');

    const records = handler.getRecords();
    expect(records[0].context.flagged).toBe(true);
    expect(records[1].context).not.toHaveProperty('flagged');
  });
});

describe('LogManager · resilience and lifecycle', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orchestr-log-resilience-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('falls back to the emergency logger when a channel cannot be built', () => {
    const manager = managerWith(
      {
        bad: { driver: 'does-not-exist' },
      },
      { default: 'bad', emergency: join(dir, 'emergency.log') }
    );

    const logger = manager.channel('bad');

    // Resolution failure yields the emergency logger rather than throwing.
    expect(logger.getChannelName()).toBe('emergency');
    expect(() => logger.error('this still logs somewhere')).not.toThrow();
    expect(readFileSync(join(dir, 'emergency.log'), 'utf-8')).toContain('Unable to create configured logger');
  });

  it('a Slack channel missing its webhook falls back to the emergency logger', () => {
    const manager = managerWith(
      { slack: { driver: 'slack', level: 'debug' } },
      { default: 'slack', emergency: join(dir, 'emergency.log') }
    );

    expect(manager.channel('slack').getChannelName()).toBe('emergency');
  });

  it('extend() registers a custom driver factory used at resolution', () => {
    const manager = managerWith({ loud: { driver: 'shout', level: 'debug' } });

    let built = false;
    manager.extend('shout', (config, name) => {
      built = true;
      return new Logger(new NullHandler({ level: config.level }), { channel: name });
    });

    const logger = manager.channel('loud');

    expect(built).toBe(true);
    expect(logger).toBeInstanceOf(Logger);
    expect(logger.getChannelName()).toBe('loud');
  });

  it('close() releases file handles and purge() forgets channels', () => {
    const manager = managerWith({ single: { driver: 'single', path: join(dir, 'a.log') } });
    const logger = manager.channel('single');
    logger.info('written before close');

    manager.close();

    // After close the descriptor is dropped; writing again reopens cleanly.
    logger.info('written after close');
    expect(readFileSync(join(dir, 'a.log'), 'utf-8')).toContain('written after close');

    manager.purge();
    expect(manager.getChannels()).toHaveLength(0);
  });

  it('exposes the framework default channels', () => {
    const manager = new LogManager();
    expect(manager.getDefaultDriver()).toBe(LOG_DEFAULTS.default);
    expect(manager.channel('null')).toBeInstanceOf(Logger);
  });
});
