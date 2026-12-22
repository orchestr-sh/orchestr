/**
 * Command middleware tests
 *
 * Two layers: the generic bus Pipeline (send/through/then, pipe shapes,
 * short-circuiting, command replacement) and `Dispatcher.pipeThrough`
 * integration - middleware order for synchronous AND queued dispatches,
 * without bypassing queue routing.
 *
 * Bus middleware is distinct from per-job worker middleware (JobMiddleware):
 * these pipes receive the command plus a `next` callback at dispatch time.
 */

import { TestQueueDriver } from '@tests/Queue/support/TestQueueDriver';
import { describe, it, expect, beforeEach } from 'vitest';
import type { BusMiddleware } from '@/Bus/Contracts/BusMiddleware';
import { Dispatcher } from '@/Bus/Dispatcher';
import { Pipeline } from '@/Bus/Pipeline';
import { Application } from '@/Foundation/Application';
import { Job } from '@/Queue/Job';
import { QueueManager } from '@/Queue/QueueManager';
import { Injectable } from '@/Support/Injectable';

class ExportJob extends Job {
  async handle(): Promise<void> {}
}

class SyncCommand {
  public ran = false;

  handle(): string {
    this.ran = true;
    return 'sync';
  }
}

describe('Bus\\Pipeline', () => {
  let app: Application;

  beforeEach(() => {
    app = new Application('/test');
  });

  it('runs the destination alone when no pipes are registered', async () => {
    const result = await new Pipeline(app)
      .send({ id: 1 })
      .through([])
      .then((passable) => passable.id + 1);

    expect(result).toBe(2);
  });

  it('runs closure pipes in declared (onion) order', async () => {
    const trace: string[] = [];

    await new Pipeline(app)
      .send({ name: 'cmd' })
      .through([
        async (command: any, next: any) => {
          trace.push(`A:${command.name}`);
          const result = await next(command);
          trace.push(`A:exit:${result}`);
          return result;
        },
        async (command: any, next: any) => {
          trace.push('B');
          return next(command);
        },
      ])
      .then(async (command: any) => {
        trace.push('dest');
        return `done:${command.name}`;
      });

    expect(trace).toEqual(['A:cmd', 'B', 'dest', 'A:exit:done:cmd']);
  });

  it('supports middleware instances with a handle method', async () => {
    const trace: string[] = [];

    class Audit {
      handle(command: any, next: any): Promise<any> {
        trace.push('instance');
        return next(command);
      }
    }

    await new Pipeline(app)
      .send({})
      .through([new Audit()])
      .then(() => trace.push('dest'));

    expect(trace).toEqual(['instance', 'dest']);
  });

  it('resolves class pipes through the container with dependency injection', async () => {
    class AuditLog {
      public entries: string[] = [];
    }

    @Injectable()
    class AuditPipe {
      constructor(public log: AuditLog) {}

      handle(command: any, next: any): Promise<any> {
        this.log.entries.push(command.constructor.name);
        return next(command);
      }
    }

    const log = new AuditLog();
    app.instance(AuditLog, log);

    await new Pipeline(app)
      .send(new SyncCommand())
      .through([AuditPipe])
      .then(() => undefined);

    expect(log.entries).toEqual(['SyncCommand']);
  });

  it('resolves string pipes from container bindings, invokable pipes too', async () => {
    const trace: string[] = [];
    app.singleton('bus.pipe', () => ({
      handle: (command: any, next: any) => {
        trace.push('named');
        return next(command);
      },
    }));

    class InvokablePipe {
      __invoke(command: any, next: any): Promise<any> {
        trace.push('invokable');
        return next(command);
      }
    }

    await new Pipeline(app)
      .send({})
      .through(['bus.pipe', new InvokablePipe()])
      .then(() => trace.push('dest'));

    expect(trace).toEqual(['named', 'invokable', 'dest']);
  });

  it('short-circuits when a pipe never calls next', async () => {
    let destinationRan = false;

    const result = await new Pipeline(app)
      .send({})
      .through([
        (_command, _next) => {
          return 'halted';
        },
      ])
      .then(() => {
        destinationRan = true;
        return 'reached';
      });

    expect(result).toBe('halted');
    expect(destinationRan).toBe(false);
  });

  it('lets a pipe replace the command for downstream pipes', async () => {
    const seen: any[] = [];
    const replacement = { marker: true };

    await new Pipeline(app)
      .send({ marker: false })
      .through([
        (_command, next) => next(replacement),
        (command: any, next: any) => {
          seen.push(command);
          return next(command);
        },
      ])
      .then((command: any) => {
        seen.push(command);
      });

    expect(seen).toEqual([replacement, replacement]);
  });

  it('rejects pipes that expose neither handle nor __invoke', async () => {
    const broken = { weird: true } as unknown as BusMiddleware;
    await expect(
      new Pipeline(app)
        .send({})
        .through([broken])
        .then(() => undefined)
    ).rejects.toThrow(/handle\(command, next\) or __invoke\(command, next\)/);
  });
});

describe('Dispatcher command middleware', () => {
  let app: Application;
  let manager: QueueManager;
  let driver: TestQueueDriver;
  let dispatcher: Dispatcher;
  let trace: string[];

  const tracePipe = (label: string) => async (command: any, next: any) => {
    trace.push(`${label}:in`);
    const result = await next(command);
    trace.push(`${label}:out`);
    return result;
  };

  beforeEach(() => {
    app = new Application('/test');
    driver = new TestQueueDriver();
    manager = new QueueManager({ default: 'test', connections: { test: { driver: 'test', queue: 'default' } } }, app);
    manager.registerDriver('test', () => driver);
    app.instance('queue', manager);
    dispatcher = new Dispatcher(app);
    trace = [];
  });

  it('runs pipes in declared order around a synchronous dispatch', async () => {
    dispatcher.pipeThrough([tracePipe('first'), tracePipe('second')]);

    const result = await dispatcher.dispatch(new SyncCommand());

    expect(result).toBe('sync');
    expect(trace).toEqual(['first:in', 'second:in', 'second:out', 'first:out']);
  });

  it('runs the same pipes for queued dispatch without bypassing queue routing', async () => {
    dispatcher.pipeThrough([tracePipe('first'), tracePipe('second')]);
    const job = new ExportJob();

    const id = await dispatcher.dispatch(job);

    // The job still lands on the driver, exactly once, despite middleware
    expect(id).toBe(job.uuid);
    expect(driver.jobs).toHaveLength(1);
    expect(trace).toEqual(['first:in', 'second:in', 'second:out', 'first:out']);
  });

  it('applies pipes to dispatchSync and dispatchNow as well', async () => {
    dispatcher.pipeThrough([tracePipe('only')]);

    await dispatcher.dispatchSync(new ExportJob());
    expect(trace).toEqual(['only:in', 'only:out']);

    trace = [];
    await dispatcher.dispatchNow(new SyncCommand());
    expect(trace).toEqual(['only:in', 'only:out']);
  });

  it('pipeThrough replaces previously registered pipes', async () => {
    dispatcher.pipeThrough([tracePipe('one')]);
    dispatcher.pipeThrough([tracePipe('two')]);

    await dispatcher.dispatch(new SyncCommand());

    expect(trace).toEqual(['two:in', 'two:out']);
  });

  it('a short-circuiting pipe prevents the command from running or queueing', async () => {
    const command = new SyncCommand();
    dispatcher.pipeThrough([
      () => 'blocked', // never calls next
    ]);

    const result = await dispatcher.dispatch(command);

    expect(result).toBe('blocked');
    expect(command.ran).toBe(false);
    expect(driver.jobs).toHaveLength(0);
  });

  it('does not double-run pipes when dispatch routes to the queue', async () => {
    let calls = 0;
    dispatcher.pipeThrough([
      async (command: any, next: any) => {
        calls += 1;
        return next(command);
      },
    ]);

    await dispatcher.dispatch(new ExportJob());
    await dispatcher.dispatch(new SyncCommand());

    expect(calls).toBe(2); // once per dispatch, never twice within one
  });
});
