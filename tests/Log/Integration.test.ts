/**
 * Logging integration: manager + provider + facade + log context (ticket 049)
 *
 * Boots a real application with the LogServiceProvider (channel system) and the
 * ContextServiceProvider (async-scoped context), then exercises the seams the
 * acceptance criteria name: `Log.channel('daily')` writing a dated file, the
 * `Log` facade proxying to the manager, `Log.listen` observing records via
 * MessageLogged, and - crucially - that a request's scoped context reaches that
 * request's records while *hidden* context never leaks into any output.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Dispatcher } from '@/Events/Dispatcher';
import { Log } from '@/Facades/Log';
import { Application } from '@/Foundation/Application';
import { Config } from '@/Foundation/Config/Config';
import { ContextServiceProvider } from '@/Log/Context/ContextServiceProvider';
import { Repository } from '@/Log/Context/Repository';
import { MessageLogged } from '@/Log/Events/MessageLogged';
import { MemoryHandler } from '@/Log/Handlers/MemoryHandler';
import { LogManager } from '@/Log/LogManager';
import { LogServiceProvider } from '@/Log/LogServiceProvider';
import { Facade } from '@/Support/Facade';
import { context } from '@/Support/helpers';

let dir: string;
let app: Application;
let repository: Repository;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'orchestr-log-integration-'));

  app = new Application(dir);
  app.instance(
    'config',
    new Config({ app: { name: 'Integration' }, logging: { default: 'null', channels: { null: { driver: 'null' } } } })
  );
  app.instance('events', new Dispatcher(app));

  app.register(LogServiceProvider);
  app.register(ContextServiceProvider);
  await app.boot();

  repository = app.make<Repository>('log.context');
  Facade.setFacadeApplication(app);
  Facade.clearResolvedInstances();
});

afterEach(() => {
  (app.make<LogManager>('log') as LogManager).purge();
  // Facades memoize roots process-wide; drop them so the next test's app is used.
  Facade.clearResolvedInstances();
  rmSync(dir, { recursive: true, force: true });
});

describe('logging integration', () => {
  it('registers the manager under the log key and aliases it', () => {
    expect(app.make('log')).toBeInstanceOf(LogManager);
    expect(app.make(LogManager)).toBe(app.make('log'));
  });

  it('the Log facade drives channels and the PSR surface', () => {
    const manager = app.make<LogManager>('log');
    manager.config.channels!.daily = { driver: 'daily', path: join(dir, 'app.log'), days: 7 };

    Log.channel('daily').info('facade wrote this');

    const today = new Date().toISOString().slice(0, 10);
    expect(readFileSync(join(dir, `app-${today}.log`), 'utf-8')).toContain('facade wrote this');
  });

  it('listen receives every record the manager writes', () => {
    const manager = app.make<LogManager>('log');
    manager.config.channels!.mem = { driver: 'memory' };
    manager.setDefaultDriver('mem');

    const seen: string[] = [];
    manager.listen((record) => seen.push(record.message));

    manager.info('alpha');
    manager.error('beta');

    expect(seen).toEqual(['alpha', 'beta']);
  });

  it('dispatches MessageLogged through the events dispatcher', async () => {
    const events = app.make<Dispatcher>('events');
    const logged: MessageLogged[] = [];
    events.listen(MessageLogged, (event: MessageLogged) => logged.push(event));

    const manager = app.make<LogManager>('log');
    manager.config.channels!.mem = { driver: 'memory' };
    manager.setDefaultDriver('mem');

    manager.warning('an event fires');
    await Promise.resolve();

    expect(logged.some((event) => event.level === 'warning' && event.message === 'an event fires')).toBe(true);
  });

  it('request-scoped context reaches that request records, hidden context never leaks', async () => {
    const manager = app.make<LogManager>('log');
    manager.config.channels!.mem = { driver: 'memory' };
    manager.setDefaultDriver('mem');

    // Two concurrent "requests", each with a normal and a hidden value.
    await Promise.all(
      ['a', 'b'].map((id) =>
        repository.scope(async () => {
          context().add('request_id', id);
          context().addHidden('api_key', `secret-${id}`);

          manager.info(`handled ${id}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
        })
      )
    );

    const handler = manager.channel('mem').getHandler() as MemoryHandler;
    const records = handler.getRecords();

    expect(records).toHaveLength(2);

    // Each record carries its own scope's request id (isolation), and never the
    // hidden value, nor the other scope's request id.
    for (const record of records) {
      const id = record.message.replace('handled ', '');
      expect(record.context.request_id).toBe(id);
      expect(record.context).not.toHaveProperty('api_key');
      expect(JSON.stringify(record.context)).not.toContain('secret-');
    }

    const ids = new Set(records.map((record) => record.context.request_id));
    expect(ids).toEqual(new Set(['a', 'b']));
  });
});
