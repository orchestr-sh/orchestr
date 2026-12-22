/**
 * Command bus dispatcher tests
 *
 * Covers routing decisions (sync vs queued), self-handled commands, mapped
 * handlers with container injection, explicit handler arguments, and the
 * chain/batch entry points delegating to the existing queue primitives.
 */

import { TestQueueDriver } from '@tests/Queue/support/TestQueueDriver';
import { describe, it, expect, beforeEach } from 'vitest';
import { Dispatcher } from '@/Bus/Dispatcher';
import { Application } from '@/Foundation/Application';
import { PendingBatch } from '@/Queue/Batching/PendingBatch';
import { Job } from '@/Queue/Job';
import { PendingChain } from '@/Queue/PendingChain';
import { QueueManager } from '@/Queue/QueueManager';
import { Injectable } from '@/Support/Injectable';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A plain, synchronous self-handled command (never queueable) */
class AddTodo {
  public ran = false;

  constructor(public title: string) {}

  handle(): string {
    this.ran = true;
    return `added:${this.title}`;
  }
}

/** A queueable job: dispatch() must push it, not run it */
class ProcessPodcast extends Job {
  public static handled = 0;

  constructor(public id: number = 1) {
    super();
  }

  async handle(): Promise<void> {
    ProcessPodcast.handled += 1;
  }
}

/** Command marked queueable via the `queued` runtime marker */
class MarkedQueueableCommand {
  public readonly queued = true;

  handle(): void {}
}

/** Command without any handle method, for the no-handler failure path */
class OrphanCommand {
  constructor(public id = 1) {}
}

/** A mapped handler's injectable dependency */
class PodcastRegistry {
  public readonly name = 'registry';
}

@Injectable()
class UpdatePodcastHandler {
  public seen: unknown[] = [];

  constructor(public registry: PodcastRegistry) {}

  handle(command: { id: number }): string {
    this.seen.push(command);
    return `handled:${command.id}:${this.registry.name}`;
  }
}

class UpdatePodcast {
  constructor(public id: number) {}
}

class InvokableHandler {
  __invoke(command: { id: number }): string {
    return `invoked:${command.id}`;
  }
}

// ---------------------------------------------------------------------------

describe('Bus\\Dispatcher', () => {
  let app: Application;
  let manager: QueueManager;
  let driver: TestQueueDriver;
  let dispatcher: Dispatcher;

  beforeEach(() => {
    app = new Application('/test');
    driver = new TestQueueDriver();
    manager = new QueueManager({ default: 'test', connections: { test: { driver: 'test', queue: 'default' } } }, app);
    manager.registerDriver('test', () => driver);
    app.instance('queue', manager);
    dispatcher = new Dispatcher(app);
  });

  describe('sync vs queue selection', () => {
    it('runs a synchronous command handle immediately without touching the queue', async () => {
      const command = new AddTodo('write tests');

      const result = await dispatcher.dispatch(command);

      expect(result).toBe('added:write tests');
      expect(command.ran).toBe(true);
      expect(driver.jobs).toHaveLength(0);
    });

    it('pushes a queueable job through the QueueManager instead of running it', async () => {
      ProcessPodcast.handled = 0;
      const job = new ProcessPodcast(7);

      const id = await dispatcher.dispatch(job);

      expect(id).toBe(job.uuid);
      expect(driver.jobs).toHaveLength(1);
      expect(ProcessPodcast.handled).toBe(0);
    });

    it('never silently pushes plain commands onto the default queue', async () => {
      await dispatcher.dispatch(new AddTodo('stay in process'));

      expect(driver.jobs).toHaveLength(0);
    });

    it('respects queue routing properties on jobs (connection, queue, delay)', async () => {
      const job = new ProcessPodcast(2);
      job.queue = 'high';
      job.delay = 60;
      const pushedAt = Math.floor(Date.now() / 1000);

      await dispatcher.dispatch(job);

      expect(driver.jobs[0].queue).toBe('high');
      expect(driver.jobs[0].availableAt).toBeGreaterThanOrEqual(pushedAt + 59);
    });

    it('dispatchToQueue rejects commands that cannot be serialized onto a queue', async () => {
      await expect(dispatcher.dispatchToQueue(new AddTodo('x'))).rejects.toThrow(/only classes extending Job/);
    });

    it('dispatchToQueue rejects `queued`-marked commands that are not jobs', async () => {
      await expect(dispatcher.dispatch(new MarkedQueueableCommand())).rejects.toThrow(/only classes extending Job/);
    });

    it('registers job classes on the manager so workers can deserialize them', async () => {
      expect(manager.getJobClass('ProcessPodcast')).toBeUndefined();

      await dispatcher.dispatch(new ProcessPodcast(3));

      expect(manager.getJobClass('ProcessPodcast')).toBe(ProcessPodcast);
    });

    it('dispatchSync runs a job inline without queueing it', async () => {
      ProcessPodcast.handled = 0;

      await dispatcher.dispatchSync(new ProcessPodcast(4));

      expect(ProcessPodcast.handled).toBe(1);
      expect(driver.jobs).toHaveLength(0);
    });
  });

  describe('self-handled commands', () => {
    it('dispatchNow runs the command handle in-process', async () => {
      const command = new AddTodo('now');

      expect(await dispatcher.dispatchNow(command)).toBe('added:now');
    });

    it('falls back to __invoke on the command when there is no handle method', async () => {
      const command = {
        run: false,
        __invoke(): string {
          (this as any).run = true;
          return 'invoked-command';
        },
      };

      expect(await dispatcher.dispatch(command)).toBe('invoked-command');
      expect(command.run).toBe(true);
    });

    it('throws a descriptive error for commands without a handle method or mapping', async () => {
      await expect(dispatcher.dispatch(new OrphanCommand())).rejects.toThrow(
        /No handler for command \[OrphanCommand\]/
      );
    });
  });

  describe('mapped handlers', () => {
    it('Bus.map([[Command, Handler]]) routes to the mapped handler', async () => {
      dispatcher.map([[UpdatePodcast, UpdatePodcastHandler]]);
      const command = new UpdatePodcast(11);

      const result = await dispatcher.dispatch(command);

      expect(result).toBe('handled:11:registry');
      expect(dispatcher.hasCommandHandler(command)).toBe(true);
      expect(dispatcher.getCommandHandler(command)).toBeInstanceOf(UpdatePodcastHandler);
    });

    it('injects container dependencies into the handler', async () => {
      const instance = new PodcastRegistry();
      app.instance(PodcastRegistry, instance);
      dispatcher.map([[UpdatePodcast, UpdatePodcastHandler]]);

      await dispatcher.dispatch(new UpdatePodcast(12));

      const handler = dispatcher.getCommandHandler(new UpdatePodcast(0)) as UpdatePodcastHandler;
      expect(handler.registry).toBe(instance);
    });

    it('maps handlers by container binding name', async () => {
      app.singleton('podcast.handler', () => new UpdatePodcastHandler(new PodcastRegistry()));
      dispatcher.map([[UpdatePodcast, 'podcast.handler']]);

      expect(await dispatcher.dispatch(new UpdatePodcast(13))).toBe('handled:13:registry');
    });

    it('accepts a handler instance directly', async () => {
      const handler = new UpdatePodcastHandler(new PodcastRegistry());
      dispatcher.map([[UpdatePodcast, handler]]);

      await dispatcher.dispatch(new UpdatePodcast(14));

      expect(handler.seen).toHaveLength(1);
    });

    it('mapped handlers keep working through dispatchSync', async () => {
      dispatcher.map([[UpdatePodcast, UpdatePodcastHandler]]);

      expect(await dispatcher.dispatchSync(new UpdatePodcast(15))).toBe('handled:15:registry');
    });

    it('prefers handle() and falls back to __invoke() on handlers', async () => {
      dispatcher.map([[UpdatePodcast, new InvokableHandler()]]);

      expect(await dispatcher.dispatchNow(new UpdatePodcast(16))).toBe('invoked:16');
    });

    it('accepts an explicit handler argument on dispatchNow', async () => {
      expect(await dispatcher.dispatchNow(new UpdatePodcast(17), UpdatePodcastHandler)).toBe('handled:17:registry');
    });

    it('rejects handlers without an invocable method', async () => {
      dispatcher.map([[UpdatePodcast, { notAHandler: true }]]);

      await expect(dispatcher.dispatch(new UpdatePodcast(18))).rejects.toThrow(
        /must expose a handle\(command\) or __invoke\(command\) method/
      );
    });
  });

  describe('chains and batches (delegation)', () => {
    it('chain() dispatches the first job through the queue manager with the chain stored', async () => {
      const jobs = [new ProcessPodcast(1), new ProcessPodcast(2)];
      const chain = dispatcher.chain(jobs);
      expect(chain).toBeInstanceOf(PendingChain);

      await chain.dispatch();

      expect(driver.jobs).toHaveLength(1);
      expect((jobs[0] as any)._chainJobs).toHaveLength(1);
    });

    it('batch() creates a PendingBatch bound to the application', async () => {
      const pending = dispatcher.batch([new ProcessPodcast(1), new ProcessPodcast(2)]);
      expect(pending).toBeInstanceOf(PendingBatch);

      const batch = await pending.dispatch();

      expect(batch.totalJobs).toBe(2);
      expect(driver.jobs).toHaveLength(2);
    });
  });
});
