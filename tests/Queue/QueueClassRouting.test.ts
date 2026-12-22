/**
 * Class-based queue routing (Laravel 13 `Queue::route`)
 *
 * `Queue.route(JobClass, { connection, queue })` registers a default route per
 * job class. Every dispatch through the queue manager - immediate, delayed,
 * chained, batched, queued listeners, notifications, mailables and broadcasts -
 * resolves the route at dispatch time, with a strict precedence:
 *
 *   explicit queue argument / per-instance (pending-dispatch) values
 *     > class route
 *       > connection defaults
 *
 * Routes resolve through the job's real class inheritance chain (most specific
 * registration wins) and never consult the job-deserialization registry, so a
 * registered alias can never masquerade as a route target. Registrations are
 * central and resettable (`forgetRoute` / `flushRoutes`), so they never leak.
 */

import { QueuedInvoicePaid, recipient } from '@tests/Notifications/support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ShouldBroadcast } from '@/Broadcasting/Contracts/ShouldBroadcast';
import type { TransactionAwareConnection } from '@/Queue/Contracts/QueueDriver';
import { BroadcastEvent } from '@/Broadcasting/BroadcastEvent';
import { BroadcastManager } from '@/Broadcasting/BroadcastManager';
import { BatchFactory } from '@/Bus/BatchFactory';
import { BATCH_REPOSITORY } from '@/Bus/BatchRepositoryResolver';
import { Dispatcher as BusDispatcher } from '@/Bus/Dispatcher';
import { InMemoryBatchRepository } from '@/Bus/InMemoryBatchRepository';
import { CallQueuedListener } from '@/Events/CallQueuedListener';
import { Dispatcher as EventDispatcher } from '@/Events/Dispatcher';
import { Event } from '@/Events/Event';
import { clearListenerRegistry } from '@/Events/ListenerRegistry';
import { Queue as QueueFacade } from '@/Facades/Queue';
import { Application } from '@/Foundation/Application';
import { Mailable } from '@/Mail/Mailable';
import { Mailer } from '@/Mail/Mailer';
import { MessageRenderer } from '@/Mail/MessageRenderer';
import { SendQueuedMailable } from '@/Mail/SendQueuedMailable';
import { ArrayTransport } from '@/Mail/Transports/ArrayTransport';
import { NotificationSender } from '@/Notifications/NotificationSender';
import { SendQueuedNotification } from '@/Notifications/SendQueuedNotification';
import { Job } from '@/Queue/Job';
import { QueueManager } from '@/Queue/QueueManager';
import { QueueRoutes } from '@/Queue/QueueRoutes';
import { Facade } from '@/Support/Facade';
import { TestQueueDriver } from './support/TestQueueDriver';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

class ProcessPodcast extends Job {
  constructor(public podcastId: number = 1) {
    super();
  }

  async handle(): Promise<void> {}
}

class OptimizePodcast extends Job {
  async handle(): Promise<void> {}
}

class PublishPodcast extends Job {
  async handle(): Promise<void> {}
}

/** Base class for the inheritance-chain tests */
abstract class PodcastPipelineJob extends Job {}

class EncodePodcast extends PodcastPipelineJob {
  async handle(): Promise<void> {}
}

class MasterPodcast extends PodcastPipelineJob {
  async handle(): Promise<void> {}
}

/** Shares no chain with the podcast jobs beyond Job itself */
class UnrelatedJob extends Job {
  async handle(): Promise<void> {}
}

class PodcastFinished extends Event {
  constructor(public readonly podcastId: number) {
    super();
  }
}

class RecordPlayStats {
  async handle(_event: Event): Promise<void> {}
}

class InvoiceMailable extends Mailable {
  envelope(): void {
    this.subject('Invoice');
  }

  content(): void {
    this.html('<p>paid</p>');
  }
}

class OrderShippedBroadcast extends Event implements ShouldBroadcast {
  broadcastOn(): string {
    return 'orders';
  }
}

class PriorityShippedBroadcast extends Event implements ShouldBroadcast {
  broadcastOn(): string {
    return 'orders';
  }

  broadcastQueue(): string {
    return 'priority-broadcasts';
  }
}

/** Transaction double mirroring the after-commit contract (idle => now) */
class FakeTransactionConnection implements TransactionAwareConnection {
  public level = 0;
  public pending: Array<() => any> = [];

  getTransactionLevel(): number {
    return this.level;
  }

  async afterCommit(callback: () => any): Promise<void> {
    if (this.level === 0) {
      await callback();
      return;
    }

    this.pending.push(callback);
  }

  begin(): void {
    this.level += 1;
  }

  async commit(): Promise<void> {
    this.level = Math.max(0, this.level - 1);

    if (this.level === 0) {
      const callbacks = this.pending;
      this.pending = [];

      for (const callback of callbacks) {
        await callback();
      }
    }
  }

  rollback(): void {
    this.level = Math.max(0, this.level - 1);

    if (this.level === 0) {
      this.pending = [];
    }
  }
}

// ---------------------------------------------------------------------------
// Harness: two named connections on recording in-memory drivers
// ---------------------------------------------------------------------------

let app: Application;
let manager: QueueManager;
let primary: TestQueueDriver;
let secondary: TestQueueDriver;

beforeEach(() => {
  app = new Application('/test-queue-routing');
  Facade.setFacadeApplication(app);

  primary = new TestQueueDriver();
  secondary = new TestQueueDriver();

  manager = new QueueManager(
    {
      default: 'primary',
      connections: {
        primary: { driver: 'test' },
        secondary: { driver: 'test2' },
      },
    },
    app
  );

  manager.registerDriver('test', () => primary);
  manager.registerDriver('test2', () => secondary);
  app.instance('queue', manager);
});

afterEach(() => {
  QueueRoutes.flush();
  clearListenerRegistry();
  Facade.clearResolvedInstances();
  Facade.setFacadeApplication(undefined as any);
});

/** Stored (queued) jobs for a driver, paired with their parsed payloads */
function storedOn(driver: TestQueueDriver) {
  return driver.jobs.map((job) => ({ id: job.id, queue: job.queue, payload: driver.payloadOf(job.id)! }));
}

// ---------------------------------------------------------------------------

describe('QueueRoutes registry', () => {
  it('resolves a registered route as a copy, never the live rule', () => {
    QueueRoutes.route(ProcessPodcast, { connection: 'redis', queue: 'podcasts' });

    const route = QueueRoutes.resolve(new ProcessPodcast());

    expect(route).toEqual({ connection: 'redis', queue: 'podcasts' });

    route!.queue = 'mutated';

    expect(QueueRoutes.resolve(new ProcessPodcast())!.queue).toBe('podcasts');
  });

  it('accepts the options object and Laravel positional forms', () => {
    QueueRoutes.route(ProcessPodcast, { queue: 'podcasts' });
    QueueRoutes.route(OptimizePodcast, 'encodes');
    QueueRoutes.route(PublishPodcast, 'releases', 'secondary');

    expect(QueueRoutes.resolve(new ProcessPodcast())).toEqual({ connection: undefined, queue: 'podcasts' });
    expect(QueueRoutes.resolve(new OptimizePodcast())).toEqual({ connection: undefined, queue: 'encodes' });
    expect(QueueRoutes.resolve(new PublishPodcast())).toEqual({ connection: 'secondary', queue: 'releases' });
  });

  it('registers one rule for an array of job classes', () => {
    QueueRoutes.route([ProcessPodcast, OptimizePodcast], { queue: 'media' });

    expect(QueueRoutes.resolve(new ProcessPodcast())!.queue).toBe('media');
    expect(QueueRoutes.resolve(new OptimizePodcast())!.queue).toBe('media');
    expect(QueueRoutes.resolve(new UnrelatedJob())).toBeNull();
  });

  it('rejects a registration with neither connection nor queue', () => {
    expect(() => QueueRoutes.route(ProcessPodcast, {})).toThrow('connection or queue');
  });
});

describe('inheritance-chain resolution', () => {
  it('routes subclasses through a base-class rule (Laravel-compatible)', () => {
    QueueRoutes.route(PodcastPipelineJob, { connection: 'secondary', queue: 'pipeline' });

    expect(QueueRoutes.resolve(new EncodePodcast())).toEqual({ connection: 'secondary', queue: 'pipeline' });
    expect(QueueRoutes.resolve(new MasterPodcast())).toEqual({ connection: 'secondary', queue: 'pipeline' });
  });

  it('lets the most specific registration win over the base-class rule', () => {
    QueueRoutes.route(PodcastPipelineJob, { connection: 'secondary', queue: 'pipeline' });
    QueueRoutes.route(EncodePodcast, { queue: 'encodes' });

    expect(QueueRoutes.resolve(new EncodePodcast())).toEqual({ connection: undefined, queue: 'encodes' });
    expect(QueueRoutes.resolve(new MasterPodcast())!.queue).toBe('pipeline');
  });

  it('matches a string target against the real inheritance chain', () => {
    QueueRoutes.route('PodcastPipelineJob', { queue: 'pipeline' });

    expect(QueueRoutes.resolve(new EncodePodcast())!.queue).toBe('pipeline');
  });

  it('never routes unrelated job classes through a base-class rule', () => {
    QueueRoutes.route(PodcastPipelineJob, { queue: 'pipeline' });
    QueueRoutes.route(ProcessPodcast, { queue: 'podcasts' });

    // UnrelatedJob's chain is UnrelatedJob -> Job; neither registered rule
    // touches it, even though ProcessPodcast shares the Job base.
    expect(QueueRoutes.resolve(new UnrelatedJob())).toBeNull();
  });

  it('does not confuse class names with registered deserialization names', async () => {
    // registerJob() aliases are a separate registry: routing by an alias must
    // not resolve, and routing by real class name must not be shadowed.
    manager.registerJob('podcast-alias', ProcessPodcast);
    QueueRoutes.route('podcast-alias', { queue: 'tricked' });

    const job = new ProcessPodcast();

    expect(manager.resolveRoute(job)).toBeNull();

    await manager.dispatch(job);

    const [stored] = storedOn(primary);

    expect(stored.queue).toBe('default');
    expect(stored.payload.job).toBe('ProcessPodcast');
    expect(secondary.jobs).toHaveLength(0);
  });
});

describe('QueueManager routing and precedence', () => {
  it('routes a default dispatch to the registered connection and queue', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    await manager.dispatch(new ProcessPodcast());

    expect(primary.jobs).toHaveLength(0);

    const [stored] = storedOn(secondary);

    expect(stored.queue).toBe('podcasts');
    expect(stored.payload.route).toEqual({ connection: 'secondary', queue: 'podcasts' });
  });

  it('routes a queue-only rule onto the default connection', async () => {
    manager.route(ProcessPodcast, { queue: 'podcasts' });

    await manager.dispatch(new ProcessPodcast());

    expect(storedOn(primary)[0].queue).toBe('podcasts');
    expect(secondary.jobs).toHaveLength(0);
  });

  it('lets an instance connection override the routed connection', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    const job = new ProcessPodcast();
    job.connection = 'primary';

    await manager.dispatch(job);

    // The explicit instance connection wins; the routed queue still applies.
    expect(storedOn(primary)[0].queue).toBe('podcasts');
    expect(secondary.jobs).toHaveLength(0);
  });

  it('never overwrites an instance queue with the class route', async () => {
    manager.route(ProcessPodcast, { queue: 'podcasts' });

    const job = new ProcessPodcast();
    job.queue = 'urgent';

    await manager.dispatch(job);

    expect(storedOn(primary)[0].queue).toBe('urgent');
  });

  it('lets an explicit push queue argument win over job and route', async () => {
    manager.route(ProcessPodcast, { queue: 'podcasts' });

    const job = new ProcessPodcast();
    job.queue = 'mine';

    await manager.push(job, 'explicit');

    expect(storedOn(primary)[0].queue).toBe('explicit');
  });

  it('falls back to the job queue when push has no queue argument', async () => {
    const job = new ProcessPodcast();
    job.queue = 'mine';

    await manager.push(job);

    expect(storedOn(primary)[0].queue).toBe('mine');
  });

  it('honours pushOn over the route without mutating the rule', async () => {
    manager.route(ProcessPodcast, { queue: 'podcasts' });

    await manager.pushOn('urgent', new ProcessPodcast());
    await manager.dispatch(new ProcessPodcast());

    expect(storedOn(primary).map((job) => job.queue)).toEqual(['urgent', 'podcasts']);
  });

  it('routes delayed dispatch and keeps it available later', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    await manager.later(60, new ProcessPodcast());

    const [stored] = secondary.jobs;

    expect(stored.queue).toBe('podcasts');
    expect(stored.availableAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(secondary.payloadOf(stored.id)!.route).toEqual({ connection: 'secondary', queue: 'podcasts' });
  });

  it('lets an explicit later() queue override the route', async () => {
    manager.route(ProcessPodcast, { queue: 'podcasts' });

    await manager.later(10, new ProcessPodcast(), 'urgent');

    expect(storedOn(primary)[0].queue).toBe('urgent');
  });

  it('routes each job of a bulk dispatch by its own class rule', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });
    manager.route(OptimizePodcast, { queue: 'encodes' });

    await manager.bulk([new ProcessPodcast(), new OptimizePodcast(), new UnrelatedJob()]);

    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['podcasts']);
    expect(storedOn(primary).map((job) => job.queue)).toEqual(['encodes', 'default']);
  });

  it('applies an explicit bulk queue to every job', async () => {
    manager.route(ProcessPodcast, { queue: 'podcasts' });

    await manager.bulk([new ProcessPodcast(), new OptimizePodcast()], 'shared');

    expect(storedOn(primary).map((job) => job.queue)).toEqual(['shared', 'shared']);
  });

  it('keeps dispatching by rule after routes change for other classes', async () => {
    manager.route(ProcessPodcast, { queue: 'podcasts' });
    await manager.dispatch(new ProcessPodcast());

    manager.route(OptimizePodcast, { queue: 'encodes' });
    await manager.dispatch(new ProcessPodcast());

    expect(storedOn(primary).map((job) => job.queue)).toEqual(['podcasts', 'podcasts']);
  });
});

describe('pending-dispatch overrides', () => {
  it('onQueue() overrides the routed queue without mutating the global rule', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    await ProcessPodcast.dispatch(1).onQueue('urgent');
    await ProcessPodcast.dispatch(2);

    // The pending-dispatch value only affected its own job instance.
    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['urgent', 'podcasts']);
    expect(primary.jobs).toHaveLength(0);
  });

  it('onConnection() overrides the routed connection', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    await ProcessPodcast.dispatch(1).onConnection('primary');

    const [stored] = storedOn(primary);

    expect(stored.queue).toBe('podcasts');
    expect(stored.payload.route!.connection).toBe('primary');
    expect(secondary.jobs).toHaveLength(0);
  });

  it('forgetRoute() removes one rule, flushRoutes() removes all', async () => {
    manager.route(ProcessPodcast, { queue: 'podcasts' });
    manager.route(OptimizePodcast, { queue: 'encodes' });

    manager.forgetRoute(ProcessPodcast);
    await manager.dispatch(new ProcessPodcast());
    await manager.dispatch(new OptimizePodcast());

    expect(storedOn(primary).map((job) => job.queue)).toEqual(['default', 'encodes']);

    manager.flushRoutes();
    await manager.dispatch(new OptimizePodcast());

    expect(storedOn(primary)[2].queue).toBe('default');
    expect(QueueRoutes.all()).toHaveLength(0);
  });
});

describe('route retention through delayed and after-commit dispatch', () => {
  let transaction: FakeTransactionConnection;

  beforeEach(() => {
    transaction = new FakeTransactionConnection();
    secondary.transactionConnection = transaction;
  });

  it('keeps the dispatch-time route for an after-commit job even when routes are flushed before the commit', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    const job = new ProcessPodcast();
    job.afterCommit = true;

    transaction.begin();

    const id = await manager.dispatch(job);

    expect(secondary.jobs).toHaveLength(0);

    // The rule disappears after dispatch but before the push runs.
    manager.flushRoutes();

    await transaction.commit();

    const [stored] = storedOn(secondary);

    expect(stored.id).toBe(id);
    expect(stored.queue).toBe('podcasts');
    expect(stored.payload.route).toEqual({ connection: 'secondary', queue: 'podcasts' });
  });

  it('drops the deferred job on rollback', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    const job = new ProcessPodcast();
    job.afterCommit = true;

    transaction.begin();
    await manager.dispatch(job);
    transaction.rollback();

    expect(secondary.jobs).toHaveLength(0);
    expect(primary.jobs).toHaveLength(0);
  });

  it('routes a pending-dispatch afterCommit job to the same connection as an immediate one', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    transaction.begin();
    await ProcessPodcast.dispatch(1).afterCommit();
    await transaction.commit();

    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['podcasts']);
  });
});

describe('chain routing', () => {
  let bus: BusDispatcher;

  beforeEach(() => {
    bus = new BusDispatcher(app);
    app.instance('bus', bus);
  });

  it('routes the head job of a chain by its class rule', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    await bus.chain([new ProcessPodcast(), new OptimizePodcast()]).dispatch();

    const [stored] = storedOn(secondary);

    expect(stored.queue).toBe('podcasts');
    expect(stored.payload.route).toEqual({ connection: 'secondary', queue: 'podcasts' });
    expect(stored.payload.displayName).toBe('ProcessPodcast');
  });

  it('lets a pending chain override the class route', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    await bus.chain([new ProcessPodcast()]).onQueue('urgent').dispatch();

    // onQueue applies to the instance, so the routed queue is superseded.
    const [stored] = storedOn(secondary);

    expect(stored.queue).toBe('urgent');
  });
});

describe('batch routing', () => {
  let bus: BusDispatcher;

  beforeEach(() => {
    app.instance(BATCH_REPOSITORY, new InMemoryBatchRepository(new BatchFactory(app)));
    bus = new BusDispatcher(app);
    app.instance('bus', bus);
  });

  it('routes batched jobs by their class rules and records the route in the payload', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    const batch = await bus.batch([new ProcessPodcast(), new OptimizePodcast()]).dispatch();

    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['podcasts']);
    expect(storedOn(primary).map((job) => job.queue)).toEqual(['default']);
    expect(storedOn(secondary)[0].payload.route).toEqual({ connection: 'secondary', queue: 'podcasts' });
    expect(storedOn(secondary)[0].payload.batchId).toBe(batch.id);
  });

  it('lets a pending batch override the class route', async () => {
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    await bus.batch([new ProcessPodcast()]).onQueue('imports').dispatch();

    // PendingBatch stamps the queue onto each job - an explicit instance value.
    expect(primary.jobs).toHaveLength(0);
    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['imports']);
  });
});

describe('framework entry points', () => {
  it('routes queued event listeners through the CallQueuedListener rule', async () => {
    const events = new EventDispatcher(app);
    app.instance('events', events);

    manager.route(CallQueuedListener, { connection: 'secondary', queue: 'listeners' });

    events.listen(PodcastFinished.name, RecordPlayStats, true);
    await events.dispatch(new PodcastFinished(9));

    const [stored] = storedOn(secondary);

    expect(stored.queue).toBe('listeners');
    expect(stored.payload.displayName).toBe('CallQueuedListener@RecordPlayStats');
    expect(stored.payload.route).toEqual({ connection: 'secondary', queue: 'listeners' });
  });

  it('never overrides an explicit listener queue with the class route', async () => {
    const events = new EventDispatcher(app);
    app.instance('events', events);

    class QueuedStatsListener extends RecordPlayStats {
      public queue = 'stats';
    }

    manager.route(CallQueuedListener, { queue: 'listeners' });

    events.listen(PodcastFinished.name, QueuedStatsListener, true);
    await events.dispatch(new PodcastFinished(9));

    expect(storedOn(primary).map((job) => job.queue)).toEqual(['stats']);
  });

  it('routes queued notifications through the SendQueuedNotification rule', async () => {
    const sender = new NotificationSender({}, app);

    manager.route(SendQueuedNotification, { connection: 'secondary', queue: 'notify' });

    await sender.send(recipient('ada@example.com'), new QueuedInvoicePaid({ id: 1, total: '£1' }));

    const [stored] = storedOn(secondary);

    expect(stored.queue).toBe('notify');
    expect(stored.payload.job).toBe('SendQueuedNotification');
  });

  it('lets a notification viaQueue()/viaConnection() override the route', async () => {
    class VipPaid extends QueuedInvoicePaid {
      viaQueue(): string {
        return 'vip';
      }
    }

    const sender = new NotificationSender({}, app);

    manager.route(SendQueuedNotification, { connection: 'secondary', queue: 'notify' });

    await sender.send(recipient('ada@example.com'), new VipPaid({ id: 2, total: '£2' }));

    expect(primary.jobs).toHaveLength(0);
    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['vip']);
  });

  it('routes queued mailables through the SendQueuedMailable rule', async () => {
    const mailer = new Mailer(new ArrayTransport(), new MessageRenderer(), { queue: () => manager });

    manager.route(SendQueuedMailable, { connection: 'secondary', queue: 'mail' });

    await mailer.queue(new InvoiceMailable(), ['ada@example.com']);

    const [stored] = storedOn(secondary);

    expect(stored.queue).toBe('mail');
    expect(stored.payload.job).toBe('SendQueuedMailable');
  });

  it('routes queued broadcasts through the BroadcastEvent rule', async () => {
    const broadcasts = new BroadcastManager({}, app);

    manager.route(BroadcastEvent, { connection: 'secondary', queue: 'broadcasts' });

    await broadcasts.queue(new OrderShippedBroadcast());

    const [stored] = storedOn(secondary);

    expect(stored.queue).toBe('broadcasts');
    expect(stored.payload.job).toBe('BroadcastEvent');
  });

  it('never overrides an explicit broadcastQueue() with the class route', async () => {
    const broadcasts = new BroadcastManager({}, app);

    manager.route(BroadcastEvent, { connection: 'secondary', queue: 'broadcasts' });

    await broadcasts.queue(new PriorityShippedBroadcast());

    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['priority-broadcasts']);
  });
});

describe('Queue.fake() and the facade', () => {
  it('records routes registered while faked, and overrides win', async () => {
    const fake = QueueFacade.fake();

    QueueFacade.route(ProcessPodcast, { connection: 'redis', queue: 'podcasts' });

    await ProcessPodcast.dispatch(1);
    await ProcessPodcast.dispatch(2).onQueue('urgent');

    fake.assertPushedOn('podcasts', ProcessPodcast);
    fake.assertPushedOn('urgent', ProcessPodcast);
    expect(fake.records(ProcessPodcast)[0].connection).toBe('redis');
    expect(fake.records(ProcessPodcast)[1].connection).toBe('redis');

    QueueFacade.flushRoutes();

    await ProcessPodcast.dispatch(3);

    fake.assertPushedOn('default', ProcessPodcast);
    expect(fake.records(ProcessPodcast)[2].connection).toBe('sync');
  });

  it('shares the central registry between the fake and the real manager', async () => {
    // Registered against the real manager before faking - the fake must honour it.
    manager.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    QueueFacade.fake();

    await ProcessPodcast.dispatch(1);

    const fake = app.make<QueueManager>('queue') as unknown as { records: (j: any) => Array<{ queue: string }> };

    expect(fake.records(ProcessPodcast)[0].queue).toBe('podcasts');
  });

  it('routes through the facade against the real manager', async () => {
    QueueFacade.route(ProcessPodcast, { connection: 'secondary', queue: 'podcasts' });

    await QueueFacade.dispatch(new ProcessPodcast());

    expect(storedOn(secondary).map((job) => job.queue)).toEqual(['podcasts']);
  });
});
