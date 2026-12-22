/**
 * Bus facade & backwards-compatibility tests
 *
 * The facade now resolves the separately-bound `bus` dispatcher instead of
 * the queue manager, while every historic entry point keeps working:
 * Job dispatching, Queue passthrough, Bus.chain/Bus.batch (including against
 * Queue.fake()), and lazy wiring for apps that never registered the provider.
 */

import { TestQueueDriver } from '@tests/Queue/support/TestQueueDriver';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BusServiceProvider } from '@/Bus/BusServiceProvider';
import { Dispatcher } from '@/Bus/Dispatcher';
import { DeferredCallbackRegistry } from '@/Concurrency/DeferredCallbackRegistry';
import { Bus } from '@/Facades/Bus';
import { Queue } from '@/Facades/Queue';
import { Application } from '@/Foundation/Application';
import { Job } from '@/Queue/Job';
import { PendingDispatch } from '@/Queue/PendingDispatch';
import { QueueManager } from '@/Queue/QueueManager';
import { Facade } from '@/Support/Facade';
import { QueueFake } from '@/Support/Testing/Fakes/QueueFake';

class ProcessPodcast extends Job {
  public static ran = 0;

  constructor(public id: number = 1) {
    super();
  }

  async handle(): Promise<void> {
    ProcessPodcast.ran += 1;
  }
}

class NotifySupport {
  public static ran = false;

  constructor(public ticket: string) {}

  handle(): string {
    NotifySupport.ran = true;
    return `notified:${this.ticket}`;
  }
}

class ArchiveThread {
  public archived = false;
}

class ArchiveThreadHandler {
  handle(command: ArchiveThread): void {
    command.archived = true;
  }
}

describe('Bus facade', () => {
  let app: Application;
  let manager: QueueManager;
  let driver: TestQueueDriver;

  beforeEach(() => {
    ProcessPodcast.ran = 0;
    NotifySupport.ran = false;

    app = new Application('/test');
    Facade.setFacadeApplication(app);
    driver = new TestQueueDriver();
    manager = new QueueManager({ default: 'test', connections: { test: { driver: 'test', queue: 'default' } } }, app);
    manager.registerDriver('test', () => driver);
    app.instance('queue', manager);
  });

  afterEach(() => {
    Facade.clearResolvedInstances();
    Facade.setFacadeApplication(undefined as any);
  });

  it('binds bus separately from queue through the service provider', () => {
    app.register(BusServiceProvider);

    const bus = app.make<Dispatcher>('bus');
    expect(bus).toBeInstanceOf(Dispatcher);
    expect(bus).not.toBe(manager);
    expect(app.make('bus')).toBe(app.make(Dispatcher)); // class alias -> bus
    expect(app.make('queue')).toBe(manager); // queue untouched
  });

  it('lazily wires a dispatcher for apps without the provider', async () => {
    expect(app.bound('bus')).toBe(false);

    const result = await Bus.dispatch(new NotifySupport('T-1'));

    expect(result).toBe('notified:T-1');
    expect(app.bound('bus')).toBe(true);
    expect(driver.jobs).toHaveLength(0);
  });

  it('still queues Job dispatches through the bus', async () => {
    const job = new ProcessPodcast(3);

    const id = await Bus.dispatch(job);

    expect(id).toBe(job.uuid);
    expect(driver.jobs).toHaveLength(1);
    expect(ProcessPodcast.ran).toBe(0);
  });

  it('runs Job handle inline via dispatchSync/dispatchNow', async () => {
    await Bus.dispatchSync(new ProcessPodcast(4));
    expect(ProcessPodcast.ran).toBe(1);
    expect(driver.jobs).toHaveLength(0);

    await Bus.dispatchNow(new ProcessPodcast(5));
    expect(ProcessPodcast.ran).toBe(2);
    expect(driver.jobs).toHaveLength(0);
  });

  it('maps commands to handlers and dispatches through the facade', async () => {
    Bus.map([[ArchiveThread, ArchiveThreadHandler]]);
    const command = new ArchiveThread();

    await Bus.dispatch(command);

    expect(command.archived).toBe(true);
  });

  it('exposes bus middleware via Bus.pipeThrough', async () => {
    const trace: string[] = [];
    Bus.pipeThrough([
      async (command: any, next: any) => {
        trace.push(`before:${command.constructor.name}`);
        return next(command);
      },
    ]);

    await Bus.dispatch(new NotifySupport('T-2'));
    await Bus.dispatch(new ProcessPodcast(6));

    expect(trace).toEqual(['before:NotifySupport', 'before:ProcessPodcast']);
    expect(driver.jobs).toHaveLength(1);
  });

  it('keeps QueueManager passthrough on the facade', async () => {
    // Bus historically proxied QueueManager; callers like Bus.push keep working
    const job = new ProcessPodcast(7);

    const id = await Bus.push(job, 'default');

    expect(id).toBe(job.uuid);
    expect(driver.jobs).toHaveLength(1);
    expect(manager.getConnections()).toContain('test');
  });

  it('preserves Job::dispatch PendingDispatch behaviour', async () => {
    const pending = ProcessPodcast.dispatch(8);
    expect(pending).toBeInstanceOf(PendingDispatch);

    const id = await pending.onQueue('high');

    expect(typeof id).toBe('string');
    expect(driver.jobs).toHaveLength(1);
    expect(driver.jobs[0].queue).toBe('high');
  });

  it('chain() and batch() keep working against Queue.fake()', async () => {
    const fake: QueueFake = Queue.fake();

    await Bus.chain([new ProcessPodcast(1), new ProcessPodcast(2)]).dispatch();
    fake.assertPushedWithChain(ProcessPodcast, ['ProcessPodcast']);

    const batch = await Bus.batch([new ProcessPodcast(3), new ProcessPodcast(4)]).dispatch();
    fake.assertPushedWithBatch(ProcessPodcast, batch.id);
    // Chain dispatches only its head job; the batch dispatches both of its own
    expect(fake.pushed(ProcessPodcast)).toHaveLength(3);
  });

  it('dispatchAfterResponse runs after the response via the bus seam', async () => {
    const registry = new DeferredCallbackRegistry();
    app.instance('concurrency.deferred', registry);

    await registry.scope(async () => {
      Bus.dispatchAfterResponse(new NotifySupport('T-9'));

      expect(NotifySupport.ran).toBe(false);
    });

    expect(NotifySupport.ran).toBe(true);
  });

  it('dispatchToQueue pushes onto the queue explicitly', async () => {
    const job = new ProcessPodcast(9);

    const id = await Bus.dispatchToQueue(job);

    expect(id).toBe(job.uuid);
    expect(driver.jobs).toHaveLength(1);
  });
});
