/**
 * Log Context integration - provider, logger processor, HTTP scope, queue round trip
 *
 * Exercises the pieces ContextServiceProvider wires together through real
 * framework paths: a Logger writing through the installed processor, the
 * Foundation Kernel's per-request scope (including concurrent requests), and
 * the worker/sync-driver payload round trip (dispatch-time snapshot ->
 * JobProcessing hydration -> job-only visibility -> flush on completion).
 */

import { TestQueueDriver } from '@tests/Queue/support/TestQueueDriver';
import { handle } from '@tests/Session/support';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Handler as LogHandler, LogRecord } from '@/Log/Contracts/Logging';
import type { FailedJobProvider } from '@/Queue/Failed/FailedJobProvider';
import { Dispatcher } from '@/Events/Dispatcher';
import { Context as ContextFacade } from '@/Facades/Context';
import { Application } from '@/Foundation/Application';
import { Config } from '@/Foundation/Config/Config';
import { Kernel } from '@/Foundation/Http/Kernel';
import { ContextServiceProvider } from '@/Log/Context/ContextServiceProvider';
import { Repository } from '@/Log/Context/Repository';
import { Logger } from '@/Log/Logger';
import { SyncDriver } from '@/Queue/Drivers/SyncDriver';
import { JobProcessed } from '@/Queue/Events/JobProcessed';
import { JobProcessing } from '@/Queue/Events/JobProcessing';
import { Job } from '@/Queue/Job';
import { JobPayload } from '@/Queue/JobPayload';
import { QueueManager } from '@/Queue/QueueManager';
import { Worker } from '@/Queue/Workers/Worker';
import { Router } from '@/Routing/Router';
import { Facade } from '@/Support/Facade';
import { context } from '@/Support/helpers';

class RecordingHandler implements LogHandler {
  records: LogRecord[] = [];

  handle(record: LogRecord): void {
    this.records.push(record);
  }

  close(): void {
    // nothing to release
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Boots an application with the event dispatcher and the context provider */
async function contextApp(): Promise<{ app: Application; repository: Repository; events: Dispatcher }> {
  const app = new Application('/test');
  app.instance('config', new Config({}));
  app.instance('events', new Dispatcher(app));

  app.register(ContextServiceProvider);
  await app.boot();

  return { app, repository: app.make<Repository>('log.context'), events: app.make<Dispatcher>('events') };
}

function createFailerStub(): FailedJobProvider {
  return {
    log: vi.fn(async () => 'failed-1'),
    all: vi.fn(async () => []),
    find: vi.fn(async () => null),
    forget: vi.fn(async () => true),
    flush: vi.fn(async () => undefined),
    count: vi.fn(async () => 0),
  };
}

afterEach(() => {
  // The payload modifier list and the facade instance cache are process-level;
  // every test owns a freshly booted application, so drop the seams between runs.
  JobPayload.createPayloadUsing(null);
  Facade.clearResolvedInstances();
});

describe('ContextServiceProvider registration', () => {
  it('binds the shared repository under the context key and the class alias', async () => {
    const { app, repository } = await contextApp();

    expect(app.bound('log.context')).toBe(true);
    expect(app.make('log.context')).toBe(repository);
    expect(app.make<Repository>(Repository)).toBe(repository);
    expect(app.bound('log.context.processor')).toBe(true);
  });

  it('exposes the facade and helper over the same repository', async () => {
    const { app, repository } = await contextApp();
    Facade.setFacadeApplication(app);

    ContextFacade.add('request_id', 'facade-1');
    expect(context('request_id')).toBe('facade-1');
    expect(context()).toBe(repository);

    context({ via_helper: true });
    expect(ContextFacade.get('via_helper')).toBe(true);
    expect(ContextFacade.pull('request_id')).toBe('facade-1');
    expect(repository.all()).toEqual({ via_helper: true });
  });

  it('explains itself from the helper when the provider is missing', () => {
    // The just-constructed application has no context binding, and building it
    // made it the global app the helper resolves through.
    new Application('/test');

    expect(() => context('anything')).toThrow(/ContextServiceProvider/);
    expect(() => context()).toThrow(/ContextServiceProvider/);
  });
});

describe('log processor', () => {
  it('merges the scope context into every record (AC)', async () => {
    const { repository } = await contextApp();
    const handler = new RecordingHandler();
    const logger = new Logger(handler, { name: 'app', channel: 'single' });

    repository.add('outside', 'ambient-only');

    repository.scope(() => {
      repository.add('request_id', 'req-1');
      logger.info('inside scope');
    });

    logger.info('outside scope');

    expect(handler.records[0].context).toEqual({ outside: 'ambient-only', request_id: 'req-1' });
    expect(handler.records[1].context).toEqual({ outside: 'ambient-only' });
  });

  it('keeps logger and call-site context authoritative over ambient values (AC)', async () => {
    const { repository } = await contextApp();
    const handler = new RecordingHandler();
    const logger = new Logger(handler).withContext({ who: 'logger' });

    repository.add('who', 'ambient');
    repository.add('only_ambient', true);

    logger.info('no call context');
    logger.info('call context', { who: 'call' });

    expect(handler.records[0].context).toEqual({ who: 'logger', only_ambient: true });
    expect(handler.records[1].context).toEqual({ who: 'call', only_ambient: true });
  });

  it('never renders hidden context into records (AC)', async () => {
    const { repository } = await contextApp();
    const handler = new RecordingHandler();
    const logger = new Logger(handler);

    repository.add('request_id', 'req-1');
    repository.addHidden('api_key', 'sk_live_top_secret');

    logger.info('charged');

    expect(handler.records[0].context).toEqual({ request_id: 'req-1' });
    expect(JSON.stringify(handler.records[0])).not.toContain('sk_live_top_secret');
  });

  it('replaces same-class processors instead of stacking them across boots', async () => {
    await contextApp();
    await contextApp();

    class CountingProcessor {
      static calls = 0;
      process(record: LogRecord): LogRecord {
        CountingProcessor.calls++;
        return record;
      }
    }

    Logger.addProcessor(new CountingProcessor());
    Logger.addProcessor(new CountingProcessor());

    const handler = new RecordingHandler();
    new Logger(handler).info('once');

    expect(CountingProcessor.calls).toBe(1);

    Logger.removeProcessor(new CountingProcessor());
    new Logger(handler).info('after removal');
    expect(CountingProcessor.calls).toBe(1);
  });
});

describe('HTTP request context', () => {
  interface HttpHarness {
    kernel: Kernel;
    router: Router;
    repository: Repository;
    logger: Logger;
    handler: RecordingHandler;
  }

  async function httpApp(): Promise<HttpHarness> {
    const { app, repository } = await contextApp();

    const router = new Router(app);
    app.singleton('router', () => router);

    const kernel = new Kernel(app);
    app.instance('kernel', kernel);

    const handler = new RecordingHandler();

    return { kernel, router, repository, logger: new Logger(handler), handler };
  }

  it('includes request context in that request logs and nothing else (AC)', async () => {
    const { kernel, router, repository, logger, handler } = await httpApp();

    router.get('/tagged', () => {
      repository.add('request_id', 'req-a');
      logger.info('handled');
      return 'ok';
    });
    router.get('/plain', () => {
      logger.info('handled');
      return 'ok';
    });

    await handle(kernel, 'GET', '/tagged');
    await handle(kernel, 'GET', '/plain');

    expect(handler.records.map((record) => record.context)).toEqual([{ request_id: 'req-a' }, {}]);
    // the first request's value never survived its own scope
    expect(repository.isEmpty()).toBe(true);
  });

  it('isolates concurrent requests from each other (AC)', async () => {
    const { kernel, router, repository, logger, handler } = await httpApp();

    router.get('/slow', async () => {
      repository.add('request_id', 'slow');
      await sleep(20);
      logger.info('slow end');
      return 'slow';
    });
    router.get('/fast', async () => {
      repository.add('request_id', 'fast');
      await sleep(1);
      logger.info('fast end');
      return 'fast';
    });

    await Promise.all([handle(kernel, 'GET', '/slow'), handle(kernel, 'GET', '/fast')]);

    const tagged = handler.records.map((record) => [record.message, record.context.request_id]);
    expect(tagged).toContainEqual(['slow end', 'slow']);
    expect(tagged).toContainEqual(['fast end', 'fast']);
    expect(repository.isEmpty()).toBe(true);
  });

  it('drops context added by a request that threw (AC)', async () => {
    const { kernel, router, repository, logger, handler } = await httpApp();

    router.get('/boom', () => {
      repository.add('request_id', 'doomed');
      logger.info('before the explosion');
      throw new Error('route exploded');
    });
    router.get('/after', () => {
      logger.info('after');
      return 'ok';
    });

    await handle(kernel, 'GET', '/boom');
    await handle(kernel, 'GET', '/after');

    expect(handler.records[0].context).toEqual({ request_id: 'doomed' });
    expect(repository.missing('request_id')).toBe(true);
    expect(handler.records[handler.records.length - 1].context).toEqual({});
  });

  it('works unchanged when no context provider is registered', async () => {
    const app = new Application('/test');
    app.instance('config', new Config({}));

    const router = new Router(app);
    app.singleton('router', () => router);
    const kernel = new Kernel(app);
    app.instance('kernel', kernel);

    router.get('/plain', () => 'ok');

    const response = await handle(kernel, 'GET', '/plain');

    expect(response.body).toBe('ok');
  });
});

describe('queued job context', () => {
  /** Job whose handle() reports what the context looks like from inside */
  class ContextProbeJob extends Job {
    static observed: Array<{ normal: Record<string, any>; hidden: Record<string, any>; added: unknown }> = [];
    static handler = new RecordingHandler();

    async handle(): Promise<void> {
      new Logger(ContextProbeJob.handler).info('job handled');

      ContextProbeJob.observed.push({
        normal: context().all(),
        hidden: context().allHidden(),
        added: context().remember('inside_job', 'yes'),
      });
    }
  }

  async function queueHarness(): Promise<{
    app: Application;
    repository: Repository;
    events: Dispatcher;
    manager: QueueManager;
    driver: TestQueueDriver;
    worker: Worker;
  }> {
    const { app, repository, events } = await contextApp();
    app.instance('queue.failer', createFailerStub());

    ContextProbeJob.observed = [];
    ContextProbeJob.handler = new RecordingHandler();

    const manager = new QueueManager({
      default: 'test',
      connections: { test: { driver: 'test', queue: 'default' } },
    });
    const driver = new TestQueueDriver();
    manager.registerDriver('test', () => driver);
    manager.registerJob(ContextProbeJob.name, ContextProbeJob);

    return { app, repository, events, manager, driver, worker: new Worker(manager, app) };
  }

  it('embeds the dispatching context in the payload and restores it in the job (AC)', async () => {
    const { repository, manager, driver, worker } = await queueHarness();

    await repository.scope(async () => {
      repository.add('request_id', 'req-9');
      repository.addHidden('api_key', 'sk-9');
      await manager.push(new ContextProbeJob(), 'default');
    });

    const stored = JobPayload.deserialize(driver.jobs[0].payload);
    expect(stored['illuminate:log:context']).not.toBeNull();
    expect(stored['illuminate:log:context']!.data.request_id).toBe('"req-9"');
    expect(stored['illuminate:log:context']!.hidden.api_key).toBe('"sk-9"');

    await worker.runOnce('test', 'default');

    // The job's log lines carry the dispatching normal context, never hidden
    expect(ContextProbeJob.handler.records.map((record) => record.context)).toEqual([{ request_id: 'req-9' }]);
    // and the job itself reaches hidden values only through the hidden APIs
    expect(ContextProbeJob.observed).toEqual([
      { normal: { request_id: 'req-9' }, hidden: { api_key: 'sk-9' }, added: 'yes' },
    ]);
  });

  it('flushes the hydrated context after the job (AC)', async () => {
    const { repository, manager, worker } = await queueHarness();

    await repository.scope(async () => {
      repository.add('request_id', 'req-9');
      await manager.push(new ContextProbeJob(), 'default');
    });

    await worker.runOnce('test', 'default');
    expect(repository.isEmpty()).toBe(true);

    // A later job dispatched without that context never inherits it (AC)
    await manager.push(new ContextProbeJob());
    await worker.runOnce('test', 'default');

    expect(ContextProbeJob.handler.records.map((record) => record.context)).toEqual([{ request_id: 'req-9' }, {}]);
    expect(ContextProbeJob.observed[1]).toEqual({ normal: {}, hidden: {}, added: 'yes' });
    expect(repository.isEmpty()).toBe(true);
  });

  it('keeps concurrently dispatched peers isolated in their payloads (AC)', async () => {
    const { repository, manager, driver } = await queueHarness();

    await Promise.all([
      repository.scope(async () => {
        repository.add('request_id', 'alpha');
        await sleep(2);
        await manager.push(new ContextProbeJob(), 'default');
      }),
      repository.scope(async () => {
        repository.add('request_id', 'beta');
        await manager.push(new ContextProbeJob(), 'default');
      }),
    ]);

    const ids = driver.jobs
      .map((job) => JobPayload.deserialize(job.payload))
      .map((payload) => JSON.parse(payload['illuminate:log:context']!.data.request_id));

    expect(ids).toHaveLength(2);
    expect(new Set(ids)).toEqual(new Set(['alpha', 'beta']));
  });

  it('lets dehydrating listeners adjust the outbound copy only (AC)', async () => {
    const { repository, manager, driver } = await queueHarness();

    repository.dehydrating((outbound) => outbound.add('dispatch_tag', 'payload-only'));

    let liveDuringScope: Record<string, any> = {};
    await repository.scope(async () => {
      repository.add('request_id', 'req-1');
      await manager.push(new ContextProbeJob(), 'default');
      liveDuringScope = repository.all();
    });

    const stored = JobPayload.deserialize(driver.jobs[0].payload);
    expect(Object.keys(stored['illuminate:log:context']!.data).sort()).toEqual(['dispatch_tag', 'request_id']);
    // the live scope never saw the outbound-only edit
    expect(liveDuringScope).toEqual({ request_id: 'req-1' });
  });

  it('fires JobProcessing before the hydrated job and JobProcessed after it (AC)', async () => {
    const { repository, manager, worker, events } = await queueHarness();

    const seen: Array<[string, unknown]> = [];
    events.listen(JobProcessing, () => void seen.push(['processing', repository.get('request_id')]));
    events.listen(JobProcessed, () => void seen.push(['processed', repository.get('request_id')]));

    await repository.scope(async () => {
      repository.add('request_id', 'req-9');
      await manager.push(new ContextProbeJob(), 'default');
    });

    await worker.runOnce('test', 'default');

    // The provider's hydration listener runs first, so the JobProcessing
    // witness already sees the restored context, and JobProcessed fires while
    // the job scope is still alive.
    expect(seen).toEqual([
      ['processing', 'req-9'],
      ['processed', 'req-9'],
    ]);
    expect(repository.isEmpty()).toBe(true);
  });

  it('does not fire JobProcessed for a job that fails', async () => {
    class FailingJob extends Job {
      public tries = 1;

      async handle(): Promise<void> {
        throw new Error('job exploded');
      }
    }

    const { app, manager, worker, events } = await queueHarness();
    manager.registerJob(FailingJob.name, FailingJob);

    const seen: string[] = [];
    events.listen(JobProcessing, () => void seen.push('processing'));
    events.listen(JobProcessed, () => void seen.push('processed'));

    await manager.push(new FailingJob());
    await worker.runOnce('test', 'default');

    expect(seen).toEqual(['processing']);
    expect((app.make('queue.failer') as any).log).toHaveBeenCalled();
  });
});

describe('sync driver context', () => {
  async function syncHarness(): Promise<{
    app: Application;
    repository: Repository;
    manager: QueueManager;
    events: Dispatcher;
  }> {
    const { app, repository, events } = await contextApp();

    const manager = new QueueManager({
      default: 'sync',
      connections: { sync: { driver: 'sync' } },
    });
    manager.registerDriver('sync', (config) => new SyncDriver(config, app));

    return { app, repository, events, manager };
  }

  it('runs inline jobs with the dispatching context, isolated from the caller (AC)', async () => {
    const handler = new RecordingHandler();

    class SyncProbeJob extends Job {
      async handle(): Promise<void> {
        new Logger(handler).info('sync handled');
        context().add('added_by_job', true);
      }
    }

    const { repository, manager } = await syncHarness();

    await repository.scope(async () => {
      repository.add('request_id', 'sync-1');
      await manager.connection('sync').push(new SyncProbeJob());
      // the job's own additions stayed inside the job scope
      expect(repository.missing('added_by_job')).toBe(true);
    });

    expect(handler.records[0].context).toEqual({ request_id: 'sync-1' });
    expect(repository.missing('added_by_job')).toBe(true);
    expect(repository.isEmpty()).toBe(true);
  });

  it('dispatches JobProcessing and JobProcessed inline', async () => {
    const { repository, manager, events } = await syncHarness();

    class QuietJob extends Job {
      async handle(): Promise<void> {}
    }

    const seen: string[] = [];
    events.listen(JobProcessing, () => void seen.push('processing'));
    events.listen(JobProcessed, () => void seen.push('processed'));

    await repository.scope(async () => {
      repository.add('request_id', 'sync-events');
      await manager.connection('sync').push(new QuietJob());
    });

    expect(seen).toEqual(['processing', 'processed']);
  });

  it('restores hydrated context only for the inline job', async () => {
    const { repository, manager } = await syncHarness();

    class LeakJob extends Job {
      async handle(): Promise<void> {
        context().add('job_only', true);
      }
    }

    repository.add('ambient', 'visible-to-job');

    await repository.scope(async () => {
      repository.add('scope_only', true);
      await manager.connection('sync').push(new LeakJob());
      expect(context().missing('job_only')).toBe(true);
    });

    expect(repository.all()).toEqual({ ambient: 'visible-to-job' });
  });

  it('runs unchanged when no context provider is registered', async () => {
    const app = new Application('/test');
    app.instance('config', new Config({}));

    let handled = false;
    class PlainJob extends Job {
      async handle(): Promise<void> {
        handled = true;
      }
    }

    const manager = new QueueManager({
      default: 'sync',
      connections: { sync: { driver: 'sync' } },
    });
    manager.registerDriver('sync', (config) => new SyncDriver(config, app));

    await manager.connection('sync').push(new PlainJob());

    expect(handled).toBe(true);
  });
});

describe('event consistency across de/hydration', () => {
  it('dispatches dehydrating per payload and hydrated per restore, in order (AC)', async () => {
    const { app, repository } = await contextApp();

    const order: string[] = [];
    repository.dehydrating(() => void order.push('dehydrating'));
    repository.hydrated(() => void order.push('hydrated'));

    const manager = new QueueManager({
      default: 'sync',
      connections: { sync: { driver: 'sync' } },
    });
    manager.registerDriver('sync', (config) => new SyncDriver(config, app));

    class NoopJob extends Job {
      async handle(): Promise<void> {}
    }

    await repository.scope(async () => {
      repository.add('request_id', 'ordered');
      await manager.connection('sync').push(new NoopJob());
    });

    expect(order).toEqual(['dehydrating', 'hydrated']);
  });

  it('hydrated listeners run inside the job scope and can extend it (AC)', async () => {
    const { app, repository } = await contextApp();

    const handler = new RecordingHandler();
    repository.hydrated((restored) => {
      restored.add('job_run', true);
      restored.addIf('user_id', restored.getHidden('user_id') ?? 'anonymous');
    });

    class LoggedJob extends Job {
      async handle(): Promise<void> {
        new Logger(handler).info('hydrated job');
      }
    }

    const manager = new QueueManager({
      default: 'sync',
      connections: { sync: { driver: 'sync' } },
    });
    manager.registerDriver('sync', (config) => new SyncDriver(config, app));

    await repository.scope(async () => {
      repository.addHidden('user_id', 42);
      await manager.connection('sync').push(new LoggedJob());
    });

    expect(handler.records[0].context).toEqual({ job_run: true, user_id: 42 });
    expect(repository.isEmpty()).toBe(true);
  });

  it('normal and hidden stacks behave the same through a queue round trip', async () => {
    const { app, repository } = await contextApp();
    const observed: Array<{ stack: unknown; secretStack: unknown }> = [];

    class StacksJob extends Job {
      async handle(): Promise<void> {
        observed.push({
          stack: context().get('stack'),
          secretStack: context().allHidden().secrets,
        });
        context().push('stack', 'after');
        context().pushHidden('secrets', 'after-secret');
        expect(context().pop('stack')).toBe('after');
        expect(context().popHidden('secrets')).toBe('after-secret');
      }
    }

    const manager = new QueueManager({
      default: 'sync',
      connections: { sync: { driver: 'sync' } },
    });
    manager.registerDriver('sync', (config) => new SyncDriver(config, app));

    await repository.scope(async () => {
      repository.push('stack', 'before');
      repository.pushHidden('secrets', 'before-secret');
      await manager.connection('sync').push(new StacksJob());

      // the stacks travelling to the job are the ones registered before the push
      expect(observed).toEqual([{ stack: ['before'], secretStack: ['before-secret'] }]);
      // ...and neither the pushes nor the pops the job performed left a mark here
      expect(repository.get('stack')).toEqual(['before']);
      expect(repository.getHidden('secrets')).toEqual(['before-secret']);
    });

    // leaving the request-like scope drops the stacks entirely
    expect(repository.isEmpty()).toBe(true);
  });
});
